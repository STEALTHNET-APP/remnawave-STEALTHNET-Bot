import { Composer, type Context } from "grammy";
import { awaitingEmailLink, clearUserState } from "./state-store.js";

type EmailLinkApi = {
  getPublicConfig(): Promise<{ smtpConfigured?: boolean; skipEmailVerification?: boolean } | null>;
  getMe(token: string): Promise<{ email?: string | null }>;
  linkEmail(token: string, email: string, verify: boolean): Promise<{ message: string }>;
};

export function createEmailLinkHandlers(api: EmailLinkApi, getToken: (id: number, username?: string) => Promise<string | null>) {
  const composer = new Composer<Context>();
  const cancel = { inline_keyboard: [[{ text: "Отмена", callback_data: "profile:email-cancel" }]] };
  async function submit(ctx: Context, email: string) {
    const user = ctx.from;
    if (!user || ctx.chat?.type !== "private") return;
    try {
      const token = await getToken(user.id, user.username);
      if (!token) { await ctx.reply("Сначала запустите бота: /start"); return; }
      const client = await api.getMe(token);
      if (client.email) {
        awaitingEmailLink.delete(user.id);
        await ctx.reply(`Почта уже привязана: ${client.email}`);
        return;
      }
      if (!email) {
        clearUserState(user.id);
        awaitingEmailLink.add(user.id);
        await ctx.reply("Введите почту для этого аккаунта. Подписки и баланс сохранятся.", { reply_markup: cancel });
        return;
      }
      if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        await ctx.reply("Проверьте адрес почты. Например: name@example.com", { reply_markup: cancel });
        return;
      }
      const config = await api.getPublicConfig();
      if (!config) throw new Error("Не удалось загрузить настройки. Попробуйте позже.");
      const verify = config.smtpConfigured === true && config.skipEmailVerification !== true;
      const result = await api.linkEmail(token, email.trim(), verify);
      awaitingEmailLink.delete(user.id);
      await ctx.reply(result.message + (verify ? "\nПерейдите по ссылке из письма, чтобы подтвердить привязку." : "\nДля входа по почте задайте пароль в профиле кабинета. Вход через Telegram продолжит работать."));
    } catch (error) {
      await ctx.reply(error instanceof Error ? error.message : "Не удалось привязать почту. Попробуйте позже.", { reply_markup: cancel });
    }
  }
  composer.command("email", ctx => submit(ctx, ctx.match.trim()));
  composer.callbackQuery("profile:link-email", async ctx => {
    await ctx.answerCallbackQuery();
    await submit(ctx, "");
  });
  composer.callbackQuery("profile:email-cancel", async ctx => {
    await ctx.answerCallbackQuery();
    awaitingEmailLink.delete(ctx.from.id);
    await ctx.reply("Привязка отменена. /start — вернуться в меню.");
  });
  composer.on("message:text", async (ctx, next) => {
    if (!ctx.from || ctx.chat.type !== "private" || !awaitingEmailLink.has(ctx.from.id)) return next();
    if (ctx.message.text.startsWith("/")) { awaitingEmailLink.delete(ctx.from.id); return next(); }
    await submit(ctx, ctx.message.text.trim());
  });
  return composer;
}
