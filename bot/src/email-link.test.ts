import assert from "node:assert/strict";
import { test } from "node:test";
import { Bot } from "grammy";
import { createEmailLinkHandlers } from "./email-link.js";
import { clearUserState } from "./state-store.js";

function harness(config = { smtpConfigured: true, skipEmailVerification: false }, email: string | null = null) {
  const messages: string[] = [], requests: unknown[] = [];
  const bot = new Bot("123:fixture", { botInfo: { id: 123, is_bot: true, first_name: "Fixture", username: "fixture_bot", can_join_groups: false, can_read_all_group_messages: false, supports_inline_queries: false, can_connect_to_business: false, has_main_web_app: false, has_topics_enabled: false, allows_users_to_create_topics: false } });
  bot.api.config.use(async (_prev, method, payload) => {
    if (method === "sendMessage") messages.push((payload as { text: string }).text);
    return { ok: true, result: true } as any;
  });
  bot.use(createEmailLinkHandlers({ getPublicConfig: async () => config, getMe: async () => ({ email }), linkEmail: async (...args) => { requests.push(args); return { message: "Готово" }; } }, async () => "existing-client-token"));
  const send = async (text: string, type = "private") => bot.handleUpdate({ update_id: 1, message: { message_id: 1, date: 1, chat: { id: 55, type } as any, from: { id: 55, is_bot: false, first_name: "Tester" }, text, ...(text.startsWith("/") ? { entities: [{ type: "bot_command", offset: 0, length: text.split(" ")[0]!.length }] } : {}) } });
  clearUserState(55);
  return { send, messages, requests };
}

test("email flow links the signed-in bot account only after email verification when configured", async () => {
  const h = harness();
  await h.send("/email");
  await h.send("invalid");
  assert.equal(h.requests.length, 0);
  await h.send("User@Example.com");
  assert.deepEqual(h.requests, [["existing-client-token", "User@Example.com", true]]);
  assert.match(h.messages.at(-1)!, /ссылке из письма/);
  await h.send("another@example.com");
  assert.equal(h.requests.length, 1);
});
test("direct link follows the admin verification setting; existing email is not replaced", async () => {
  const h = harness({ smtpConfigured: true, skipEmailVerification: true });
  await h.send("/email user@example.com");
  assert.deepEqual(h.requests, [["existing-client-token", "user@example.com", false]]);
  const linked = harness(undefined, "old@example.com");
  await linked.send("/email replacement@example.com");
  assert.equal(linked.requests.length, 0);
  assert.match(linked.messages[0]!, /old@example.com/);
});
test("email capture ends on another command and ignores groups", async () => {
  const h = harness();
  await h.send("/email"); await h.send("/start"); await h.send("user@example.com");
  await h.send("/email user@example.com", "group");
  assert.equal(h.requests.length, 0);
});
