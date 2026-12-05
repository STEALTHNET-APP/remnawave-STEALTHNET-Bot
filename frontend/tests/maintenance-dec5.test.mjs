import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'node:http';
import { readFile, readdir } from 'node:fs/promises';
import { build } from 'esbuild';
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE_PATH || 'playwright');
const root = new URL('../', import.meta.url).pathname;
const bundle = await build({absWorkingDir:root,tsconfig:root+'tsconfig.app.json',bundle:true,write:false,jsx:'automatic',loader:{'.css':'empty'},define:{'process.env.NODE_ENV':'"development"'},stdin:{resolveDir:root,loader:'tsx',contents:`
import React,{StrictMode} from 'react';import {createRoot} from 'react-dom/client';import {BrowserRouter,Routes,Route} from 'react-router-dom';import {QueryClient,QueryClientProvider} from '@tanstack/react-query';
import './src/i18n/init';import {ClientAuthProvider,useClientAuth} from './src/contexts/client-auth';import {ThemeProvider} from './src/contexts/theme';import {CabinetLayout} from './src/pages/cabinet/cabinet-layout';import {ClientDashboardPage} from './src/pages/cabinet/client-dashboard';import {ClientSubscribePage} from './src/pages/cabinet/client-subscribe';
function Probe(){const auth=useClientAuth();window.auth=auth;return <pre id="state">{JSON.stringify(auth.state)}</pre>}
createRoot(document.getElementById('root')).render(<StrictMode><BrowserRouter><QueryClientProvider client={new QueryClient({defaultOptions:{queries:{retry:false}}})}><ThemeProvider><ClientAuthProvider><Routes><Route path="/auth" element={<Probe/>}/><Route path="/cabinet" element={<CabinetLayout/>}><Route path="dashboard" element={<ClientDashboardPage/>}/><Route path="subscribe" element={<ClientSubscribePage/>}/></Route></Routes></ClientAuthProvider></ThemeProvider></QueryClientProvider></BrowserRouter></StrictMode>);
`}});
const css=(await Promise.all((await readdir(root+'dist/assets')).filter(f=>f.endsWith('.css')).map(f=>readFile(root+'dist/assets/'+f,'utf8')))).join('\n');
const server=createServer((req,res)=>{res.setHeader('Content-Type',req.url==='/bundle.js'?'text/javascript':req.url==='/style.css'?'text/css':'text/html');res.end(req.url==='/bundle.js'?bundle.outputFiles[0].text:req.url==='/style.css'?css:'<!doctype html><html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/style.css"></head><body><div id="root"></div><script src="/bundle.js"></script></body></html>');});
await new Promise(r=>server.listen(0,'127.0.0.1',r));
const browser=await chromium.launch({executablePath:process.env.PLAYWRIGHT_EXECUTABLE_PATH});
const newPage=browser.newPage.bind(browser);browser.newPage=async opts=>{const page=await newPage(opts);page.setDefaultTimeout(15000);page.on('pageerror',e=>console.error(e.stack));return page;};
const base=`http://127.0.0.1:${server.address().port}`;
const token='fixture.'+Buffer.from(JSON.stringify({exp:4102444800})).toString('base64')+'.fixture';
const client={id:'existing-bot-client',telegramId:'123',balance:25,preferredCurrency:'RUB',preferredLang:'ru',trialUsed:false};
const config={serviceName:'Моя сеть',defaultCurrency:'RUB',defaultLanguage:'ru',cabinetDesign:'classic',trialEnabled:true,trialDays:3,supportEnabled:false,aiChatEnabled:false};
async function apiRoutes(page, overrides={}) {
 await page.route('**/api/**',async route=>{
  const path=new URL(route.request().url()).pathname;
  if(overrides[path])return overrides[path](route);
  const payload=path==='/api/public/config'?config:path==='/api/client/auth/me'?client:path==='/api/client/subscription'?{subscription:null}:path==='/api/client/subscription/all'?{items:[]}:path==='/api/client/referral/stats'?{totalReferrals:0,totalReward:0}: {items:[],total:0,configured:false};
  await route.fulfill({json:payload});
 });
}
try {
 await test('late Telegram SDK logs into the same bot account, even with blocked storage and StrictMode',async()=>{
  const page=await browser.newPage({viewport:{width:390,height:844}});let registered=0;
  await apiRoutes(page,{'/api/client/auth/telegram-miniapp':route=>route.fulfill({json:{token,client}}),'/api/client/auth/register':route=>{registered++;return route.fulfill({status:500,json:{}})}});
  await page.addInitScript(()=>{
   Storage.prototype.getItem=()=>{throw new Error('blocked')};Storage.prototype.setItem=()=>{throw new Error('blocked')};Storage.prototype.removeItem=()=>{throw new Error('blocked')};
   setTimeout(()=>window.Telegram={WebApp:{initData:'fixture-signed-data',ready(){},expand(){}}},600);
  });
  await page.goto(base+'/auth');await page.waitForFunction(()=>window.auth?.state.client?.id==='existing-bot-client');
  const state=await page.evaluate(()=>window.auth.state);assert.equal(state.token,token);assert.equal(state.miniappAuthLoading,false);assert.equal(state.isNewTelegramUser,false);assert.equal(registered,0);await page.close();
 });
 await test('Mini App authentication preserves the second factor',async()=>{
  const page=await browser.newPage();await page.addInitScript(()=>window.Telegram={WebApp:{initData:'fixture'}});
  await apiRoutes(page,{'/api/client/auth/telegram-miniapp':route=>route.fulfill({json:{requires2FA:true,tempToken:'pending-2fa'}})});
  await page.goto(base+'/auth');await page.waitForFunction(()=>window.auth?.state.pending2FAToken==='pending-2fa');
  assert.equal(await page.evaluate(()=>window.auth.state.token),null);assert.equal(await page.evaluate(()=>window.auth.state.miniappAuthLoading),false);await page.close();
 });
 await test('a stalled Mini App request stops loading and offers a readable error',async()=>{
  const page=await browser.newPage();await page.addInitScript(()=>window.Telegram={WebApp:{initData:'fixture'}});
  await apiRoutes(page,{'/api/client/auth/telegram-miniapp':()=>{}});
  await page.goto(base+'/auth');await page.waitForFunction(()=>window.auth?.state.miniappAuthLoading);
  await page.waitForFunction(()=>Boolean(window.auth?.state.miniappAuthError),{},{timeout:20000});
  assert.equal(await page.evaluate(()=>window.auth.state.miniappAuthLoading),false);assert.equal(await page.evaluate(()=>window.auth.state.token),null);await page.close();
 });
 await test('a late Mini App response cannot replace a session already chosen by the user',async()=>{
  const page=await browser.newPage();let pending=[];
  await page.addInitScript(()=>window.Telegram={WebApp:{initData:'fixture'}});
  await apiRoutes(page,{'/api/client/auth/telegram-miniapp':route=>{pending.push(route)}});
  await page.goto(base+'/auth');await page.waitForFunction(()=>window.auth?.state.miniappAuthLoading);
  await page.evaluate(({token})=>window.auth.loginByTelegramDeepLink({token,client:{id:'chosen-client'}}),{token});
  for(const route of pending)await route.fulfill({json:{token,client}}).catch(()=>{});
  await page.waitForTimeout(100);assert.equal(await page.evaluate(()=>window.auth.state.client.id),'chosen-client');await page.close();
 });
 for(const trialUsed of [false,true]) await test('classic cabinet keeps branding and trial visibility correct: used='+trialUsed,async()=>{
  const page=await browser.newPage({viewport:{width:390,height:844}});const errors=[];page.on('pageerror',e=>errors.push(e.message));
  await page.addInitScript(({token,client,trialUsed})=>{localStorage.setItem('stealthnet_client_token',token);localStorage.setItem('stealthnet_client_profile',JSON.stringify({...client,trialUsed}));},{token,client,trialUsed});
  let releaseConfig;const configGate=new Promise(r=>releaseConfig=r);
  await apiRoutes(page,{'/api/public/config':async route=>{await configGate;return route.fulfill({json:config})},'/api/client/auth/me':route=>route.fulfill({json:{...client,trialUsed}})});
  await page.goto(base+'/cabinet/dashboard',{waitUntil:'domcontentloaded'});await page.locator('.cabinet-workspace').waitFor({state:'attached'});
  assert.doesNotMatch(await page.locator('header').first().innerText(),/STEALTHNET/);releaseConfig();
  await page.locator('.cabinet-mobile-brand').getByText('Моя сеть',{exact:true}).waitFor();await page.locator('.cabinet-empty').first().waitFor();
  assert.equal(await page.locator('.cabinet-trial-row').count(),trialUsed?0:1);
  if(!trialUsed){const trial=await page.locator('.cabinet-trial-row').boundingBox(),empty=await page.locator('.cabinet-empty').first().boundingBox();assert.ok(trial.y<empty.y);}
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);assert.deepEqual(errors,[]);
  if(process.env.QA_SCREENSHOT_DIR)await page.screenshot({path:process.env.QA_SCREENSHOT_DIR+'/trial-'+trialUsed+'.png',fullPage:true});await page.close();
 });
 await test('connection page opens the selected subscription and rejects a script URL',async()=>{
  const page=await browser.newPage({viewport:{width:390,height:844}});await page.addInitScript(({token,client})=>{localStorage.setItem('stealthnet_client_token',token);localStorage.setItem('stealthnet_client_profile',JSON.stringify(client));},{token,client});
  let subscriptionUrl='https://sub.example.invalid/selected';
  await apiRoutes(page,{'/api/client/subscription/by-uuid/selected':route=>route.fulfill({json:{subscription:{subscriptionUrl}}}),'/api/client/subscription':route=>route.fulfill({json:{subscription:{subscriptionUrl}}})});
  await page.goto(base+'/cabinet/subscribe?uuid=selected');const link=page.getByRole('link',{name:'Открыть подписку',exact:true});await link.waitFor();assert.equal(await link.getAttribute('href'),subscriptionUrl);assert.equal(await link.getAttribute('target'),'_blank');
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
  if(process.env.QA_SCREENSHOT_DIR)await page.screenshot({path:process.env.QA_SCREENSHOT_DIR+'/subscription-open.png',fullPage:true});
  subscriptionUrl='javascript:alert(1)';await page.reload();await page.locator('#connection-url').waitFor();assert.equal(await page.getByRole('link',{name:'Открыть подписку',exact:true}).count(),0);await page.close();
 });
} finally {await browser.close();await new Promise(r=>server.close(r));}
