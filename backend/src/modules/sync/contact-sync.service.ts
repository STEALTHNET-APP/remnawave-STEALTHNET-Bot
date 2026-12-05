import { randomUUID } from "node:crypto";
import { prisma } from "../../db.js";
import { isRemnaConfigured, remnaGetUser, remnaUpdateUser } from "../remna/remna.client.js";

const PREFIX = "remna_contact_sync:";
let running = false;

export async function queueClientContactSync(clientId: string): Promise<void> {
  const key = PREFIX + clientId;
  const value = new Date().toISOString() + ":" + randomUUID();
  await prisma.systemSetting.upsert({ where: { key }, create: { key, value }, update: { value } });
  void runPendingContactSync().catch(() => console.warn("[remna-contact-sync] Повторная попытка будет выполнена позже"));
}

export async function runPendingContactSync(): Promise<void> {
  if (running || !isRemnaConfigured()) return;
  running = true;
  try {
    const jobs = await prisma.systemSetting.findMany({ where: { key: { startsWith: PREFIX } }, orderBy: { value: "asc" }, take: 5 });
    for (const job of jobs) {
      try {
        await prisma.$transaction(async tx => {
          const locks = await tx.$queryRaw<{ locked: boolean }[]>`SELECT pg_try_advisory_xact_lock(hashtextextended(${job.key}, 0)) AS locked`;
          if (!locks[0]?.locked) return;
          const clientId = job.key.slice(PREFIX.length);
          const client = await tx.client.findUnique({ where: { id: clientId }, select: { id: true, email: true, telegramId: true, remnawaveUuid: true } });
          if (client) {
            const subscriptions = await tx.subscription.findMany({
              where: { OR: [{ ownerId: client.id }, { giftedToClientId: client.id }] },
              select: { remnawaveUuid: true, giftStatus: true, purchasedAsGift: true, giftedToClientId: true },
            });
            const excluded = new Set(subscriptions.filter(s => s.giftedToClientId !== client.id && (s.purchasedAsGift || s.giftStatus)).map(s => s.remnawaveUuid));
            const uuids = new Set([client.remnawaveUuid, ...subscriptions.filter(s => s.giftedToClientId === client.id || !s.giftStatus && !s.purchasedAsGift).map(s => s.remnawaveUuid)]);
            for (const uuid of uuids) {
              if (!uuid || excluded.has(uuid)) continue;
              const current = await remnaGetUser(uuid);
              if (current.error) throw new Error("Remna unavailable");
              const data = current.data as { response?: Record<string, unknown> } | undefined;
              const user = (data?.response ?? data) as Record<string, unknown> | undefined;
              if (!user || typeof user !== "object" || !Array.isArray(user.activeInternalSquads)) throw new Error("Invalid Remna response");
              const telegramId = client.telegramId ? Number(client.telegramId) : null;
              const patch: Record<string, unknown> = { uuid };
              if (telegramId !== null && Number.isSafeInteger(telegramId) && telegramId > 0 && String(user.telegramId) !== client.telegramId) patch.telegramId = telegramId;
              if (client.email && user.email !== client.email) patch.email = client.email;
              if (Object.keys(patch).length === 1) continue;
              const squads = user.activeInternalSquads.map(s => typeof s === "string" ? s : (s as { uuid?: string })?.uuid);
              if (squads.some(s => typeof s !== "string" || !s)) throw new Error("Invalid Remna squads");
              patch.activeInternalSquads = squads;
              const updated = await remnaUpdateUser(patch);
              if (updated.error) throw new Error("Remna update failed");
            }
          }
          await tx.systemSetting.deleteMany({ where: { key: job.key, value: job.value } });
        }, { timeout: 120000, maxWait: 5000 });
      } catch {
        await prisma.systemSetting.updateMany({ where: { key: job.key, value: job.value }, data: { value: new Date().toISOString() + ":" + randomUUID() } });
        console.warn("[remna-contact-sync] Контакты не отправлены, задача оставлена для повторной попытки");
      }
    }
  } finally { running = false; }
}
