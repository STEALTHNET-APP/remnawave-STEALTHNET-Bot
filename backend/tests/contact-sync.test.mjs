import assert from 'node:assert/strict';
import { beforeEach, mock, test } from 'node:test';
let jobs, clients, subscriptions, remote, patches, configured, unavailable, locked, duringPatch;
const setting = {
  upsert: async ({where,create,update}) => { jobs.set(where.key, jobs.has(where.key)?update.value:create.value); },
  findMany: async () => [...jobs].map(([key,value])=>({key,value})),
  deleteMany: async ({where}) => {if(jobs.get(where.key)===where.value) jobs.delete(where.key);},
  updateMany: async ({where,data}) => {if(jobs.get(where.key)===where.value) jobs.set(where.key,data.value);},
};
const db={systemSetting:setting, client:{findUnique:async({where})=>clients.get(where.id)||null},subscription:{findMany:async()=>subscriptions},$queryRaw:async()=>[{locked:true}]};
db.$transaction=async fn=>{if(locked)return fn({...db,$queryRaw:async()=>[{locked:false}]});locked=true;try{return await fn(db)}finally{locked=false}};
mock.module('../dist/db.js',{namedExports:{prisma:db}});
mock.module('../dist/modules/remna/remna.client.js',{namedExports:{isRemnaConfigured:()=>configured,remnaGetUser:async uuid=>unavailable?{error:'timeout',status:504}:{data:{response:remote.get(uuid)},status:200},remnaUpdateUser:async patch=>{patches.push(patch);if(duringPatch)await duringPatch();Object.assign(remote.get(patch.uuid),patch);return {status:200,data:{}}}}});
const {queueClientContactSync,runPendingContactSync}=await import('../dist/modules/sync/contact-sync.service.js');
beforeEach(()=>{jobs=new Map();clients=new Map([['client',{id:'client',email:'User@example.com',telegramId:'123',remnawaveUuid:'root'}]]);subscriptions=[{remnawaveUuid:'root',giftStatus:null,purchasedAsGift:false,giftedToClientId:null},{remnawaveUuid:'second',giftStatus:null,purchasedAsGift:false,giftedToClientId:null},{remnawaveUuid:'gift',giftStatus:'GIFTED',purchasedAsGift:true,giftedToClientId:'someone-else'}];remote=new Map(['root','second','gift'].map(uuid=>[uuid,{email:null,telegramId:null,activeInternalSquads:[{uuid:'keep-squad'}],expireAt:'2030-01-01',trafficLimitBytes:999}]));patches=[];configured=false;unavailable=false;locked=false;duringPatch=null;});
test('link queues a durable retry and synchronizes all owned profiles without touching gifted access or limits',async()=>{
 await queueClientContactSync('client');assert.equal(jobs.size,1);configured=true;await runPendingContactSync();
 assert.equal(jobs.size,0);assert.deepEqual(patches.map(p=>p.uuid),['root','second']);
 for(const p of patches){assert.equal(p.email,'User@example.com');assert.equal(p.telegramId,123);assert.deepEqual(p.activeInternalSquads,['keep-squad']);assert.deepEqual(Object.keys(p).sort(),['activeInternalSquads','email','telegramId','uuid']);}
 assert.equal(remote.get('root').expireAt,'2030-01-01');assert.equal(remote.get('gift').email,null);
 await runPendingContactSync();assert.equal(patches.length,2);
});
test('outage keeps contact work pending and never removes subscription mappings',async()=>{
 await queueClientContactSync('client');configured=true;unavailable=true;await runPendingContactSync();assert.equal(jobs.size,1);assert.equal(patches.length,0);assert.equal(clients.get('client').remnawaveUuid,'root');
 unavailable=false;await runPendingContactSync();assert.equal(jobs.size,0);
});
test('an empty local contact does not erase the existing remote one',async()=>{
 clients.get('client').telegramId=null;remote.get('root').telegramId=456;
 await queueClientContactSync('client');configured=true;await runPendingContactSync();assert.equal(remote.get('root').telegramId,456);assert.ok(patches.every(p=>!('telegramId' in p)));
});
test('a newer contact change is not consumed by an older sync attempt',async()=>{
 await queueClientContactSync('client');configured=true;let changed=false;duringPatch=async()=>{if(!changed){changed=true;clients.get('client').email='new@example.com';await queueClientContactSync('client')}};
 await runPendingContactSync();assert.equal(jobs.size,1);duringPatch=null;await runPendingContactSync();assert.equal(jobs.size,0);assert.equal(remote.get('root').email,'new@example.com');
});
test('another worker holding the client lock leaves the queued change alone',async()=>{
 await queueClientContactSync('client');configured=true;locked=true;await runPendingContactSync();assert.equal(jobs.size,1);assert.equal(patches.length,0);
});
test('invalid remote squad response cannot clear squads',async()=>{
 remote.get('root').activeInternalSquads=[{name:'bad'}];await queueClientContactSync('client');configured=true;await runPendingContactSync();assert.equal(jobs.size,1);assert.equal(patches.length,0);
});
