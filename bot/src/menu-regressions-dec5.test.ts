import assert from "node:assert/strict";
import { test } from "node:test";
import { buildMainMenuText } from "./handlers/shared.js";
import { topupPaymentMethodButtons, setCispayEnabled, setRivarapayEnabled } from "./keyboard.js";

test("active paid access is green, trial is yellow and expired access stays red", () => {
  for (const [isTrial, status, emoji] of [[false,"ACTIVE","🟢"],[true,"ACTIVE","🟡"],[false,"EXPIRED","🔴"],[true,"EXPIRED","🔴"]] as const) {
    const result = buildMainMenuText({ serviceName:"Test", telegramId:1, balance:0, currency:"RUB", isTrial, subscription:{user:{status}}, menuLineVisibility:{subscriptionPrefix:true} });
    assert.match(result.text,new RegExp(emoji + (status === "ACTIVE" ? " Активна" : " Истекла")));
  }
  const custom = buildMainMenuText({serviceName:"Test",telegramId:1,balance:0,currency:"RUB",subscription:{user:{status:"ACTIVE"}},botEmojis:{STATUS_ACTIVE:{unicode:"✅"}},menuLineVisibility:{subscriptionPrefix:true}});
  assert.match(custom.text,/✅ Активна/);
});
test("topup providers share the same button color", () => {
  setCispayEnabled(true); setRivarapayEnabled(true);
  const buttons = topupPaymentMethodButtons("100",[{id:2,label:"СБП / Platega"}],null,undefined,undefined,{currency:"RUB",yoomoneyEnabled:true,yookassaEnabled:true,cryptopayEnabled:true,heleketEnabled:true,rollypayEnabled:true,paritypayEnabled:true,cloudpaymentsEnabled:true,lavaEnabled:true}).inline_keyboard.flat();
  const payment = buttons.filter(b=>"callback_data" in b && b.callback_data.startsWith("topup"));
  assert.ok(payment.length >= 9);
  assert.ok(payment.every(b=>b.style === "primary"));
  setCispayEnabled(false); setRivarapayEnabled(false);
});
