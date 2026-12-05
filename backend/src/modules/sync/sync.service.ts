import { adminDetachedUuids } from "../client/telegram-subscriptions.service.js";
/**
 * Синхронизация клиентов панели с Remna (из Remna и в Remna).
 */

import { prisma } from "../../db.js";
import { Prisma } from "@prisma/client";
import {
  isRemnaConfigured,
  remnaGetUsers,
  remnaGetUser,
  remnaUpdateUser,
  remnaCreateUser,
  remnaGetUserByTelegramId,
  remnaGetUserByEmail,
  remnaGetUserByUsername,
  extractRemnaUuid,
  remnaUsernameFromClient,
  isRemnaNotFoundError,
} from "../remna/remna.client.js";
import { getSystemConfig } from "../client/client.service.js";
import { upsertSubscriptionByRemnaUuid } from "../subscription/subscription.helpers.js";
import { getPrimaryBot } from "../bot/bot.service.js";

const PAGE_SIZE = 100;

type RemnaUser = {
  uuid?: string;
  telegramId?: number | null;
  email?: string | null;
  username?: string;
};

function extractRemnaUsers(data: unknown): RemnaUser[] {
  if (Array.isArray(data)) return data as RemnaUser[];
  if (data && typeof data === "object") {
    const obj = data as Record<string, unknown>;
    if (obj.response && typeof obj.response === "object") {
      const resp = (obj.response as Record<string, unknown>).users;
      if (Array.isArray(resp)) return resp as RemnaUser[];
    }
    if (Array.isArray(obj.items)) return obj.items as RemnaUser[];
    if (Array.isArray(obj.data)) return obj.data as RemnaUser[];
    if (Array.isArray(obj.users)) return obj.users as RemnaUser[];
  }
  return [];
}

/** Синхронизация из Remna: загружаем пользователей Remna и создаём/обновляем клиентов в нашей БД. */
export async function syncFromRemna(): Promise<{
  ok: boolean;
  created: number;
  updated: number;
  skipped: number;
  errors: string[];
}> {
  const result = { created: 0, updated: 0, skipped: 0, errors: [] as string[] };

  if (!isRemnaConfigured()) {
    result.errors.push("Remna API не настроен (REMNA_API_URL, REMNA_ADMIN_TOKEN)");
    return { ok: false, ...result };
  }

  // Берём настройки панели (язык/валюта по умолчанию),
  // чтобы новые клиенты из Remna создавались с теми же значениями.
  const config = await getSystemConfig();
  const detached = await adminDetachedUuids();
  const defaultLang = config.defaultLanguage ?? "ru";
  const defaultCurrency = (config.defaultCurrency ?? "usd").toLowerCase();
  // Sync from Remna создаёт «безбот'овых» клиентов (источник истины — Remna,
  // не TG-сессия). Привязываем к primary боту для консистентности.
  const primaryBot = await getPrimaryBot();
  if (!primaryBot) {
    result.errors.push("Primary bot не настроен — синхронизация невозможна");
    return { ok: false, ...result };
  }

  let page = 1;
  let hasMore = true;

  while (hasMore) {
    const start = (page - 1) * PAGE_SIZE;
    const res = await remnaGetUsers({ start, size: PAGE_SIZE });
    if (res.error) {
      result.errors.push(`Remna: ${res.error}`);
      break;
    }

    const users = extractRemnaUsers(res.data);
    if (users.length === 0) hasMore = false;
    else {
      const pageUsers = users.map((u) => {
        // Remnawave 3.x: у пользователя больше нет uuid — идентификатор это числовой id.
        const rawId = (u as unknown as { uuid?: unknown; id?: unknown }).uuid ?? (u as unknown as { id?: unknown }).id;
        return {
          uuid: rawId == null ? null : String(rawId),
          telegramId: u.telegramId != null ? String(u.telegramId) : null,
          email: u.email && String(u.email).trim() ? String(u.email).trim() : null,
          username: u.username && String(u.username).trim() ? String(u.username).trim() : null,
        };
      });

      const uuids = [...new Set(pageUsers.map((u) => u.uuid).filter((v): v is string => !!v))];
      const telegramIds = [...new Set(pageUsers.map((u) => u.telegramId).filter((v): v is string => !!v))];
      const emails = [...new Set(pageUsers.map((u) => u.email).filter((v): v is string => !!v))];

      const [subscriptions, clientsByUuid, clientsByTg, clientsByEmail] = await Promise.all([
        uuids.length ? prisma.subscription.findMany({ where: { remnawaveUuid: { in: uuids } }, include: { owner: true } }) : [],
        uuids.length ? prisma.client.findMany({ where: { remnawaveUuid: { in: uuids } } }) : [],
        telegramIds.length ? prisma.client.findMany({ where: { telegramId: { in: telegramIds } } }) : [],
        emails.length ? prisma.client.findMany({ where: { email: { in: emails } } }) : [],
      ]);

      type SyncClient = (typeof clientsByUuid)[number];
      const clientById = new Map<string, SyncClient>();
      const subscriptionByUuid = new Map<string, { subscriptionIndex: number; owner: SyncClient }>();
      for (const subscription of subscriptions) {
        if (subscription.remnawaveUuid && !subscriptionByUuid.has(subscription.remnawaveUuid)) {
          subscriptionByUuid.set(subscription.remnawaveUuid, subscription);
        }
      }
      const clientByUuid = new Map(clientsByUuid.map((c) => [c.remnawaveUuid as string, c]));
      const clientByTg = new Map(clientsByTg.map((c) => [c.telegramId as string, c]));
      const clientByEmail = new Map(clientsByEmail.map((c) => [c.email as string, c]));
      for (const client of [...clientsByUuid, ...clientsByTg, ...clientsByEmail, ...subscriptions.map(s => s.owner)]) {
        clientById.set(client.id, client);
      }
      function rememberClient(client: SyncClient) {
        const previous = clientById.get(client.id);
        for (const [index, oldKey, nextKey] of [
          [clientByUuid, previous?.remnawaveUuid, client.remnawaveUuid],
          [clientByTg, previous?.telegramId, client.telegramId],
          [clientByEmail, previous?.email, client.email],
        ] as const) {
          if (oldKey && oldKey !== nextKey && index.get(oldKey)?.id === client.id) index.delete(oldKey);
          if (nextKey) index.set(nextKey, client);
        }
        clientById.set(client.id, client);
      }


      for (const { uuid, telegramId, email, username } of pageUsers) {
        if (!uuid) {
          result.skipped++;
          continue;
        }

        try {
          const linkedSubscription = subscriptionByUuid.get(uuid) ?? null;
          const existingByUuid = clientByUuid.get(uuid) ?? null;
          if (!linkedSubscription && !existingByUuid && detached.has(uuid)) { result.skipped++; continue; }
          const existingByTg = telegramId ? clientByTg.get(telegramId) ?? null : null;
          const existingByEmail = email ? clientByEmail.get(email) ?? null : null;

          const candidate = linkedSubscription?.owner || existingByUuid || existingByTg || existingByEmail;
          const existing = candidate ? clientById.get(candidate.id) ?? candidate : null;

          let clientTargetId: string;
          if (existing) {
            const data: { remnawaveUuid?: string; telegramId?: string; email?: string | null; telegramUsername?: string; trialUsed?: boolean } = {
              ...(!existing.remnawaveUuid && (!linkedSubscription || linkedSubscription.subscriptionIndex === 0) ? { remnawaveUuid: uuid } : {}),
              trialUsed: true,
            };
            if (telegramId && !existing.telegramId) {
              const otherWithTg = clientByTg.get(telegramId);
              if (!otherWithTg || otherWithTg.id === existing.id) data.telegramId = telegramId;
            }
            if (email != null && email !== "" && !existing.email) {
              const otherWithEmail = clientByEmail.get(email);
              if (!otherWithEmail || otherWithEmail.id === existing.id) data.email = email;
            }
            if (username && !existing.telegramUsername) data.telegramUsername = username;
            const updated = await prisma.client.update({
              where: { id: existing.id },
              data,
            });
            rememberClient(updated);
            clientTargetId = existing.id;
            result.updated++;
          } else {
            const freshMatch = await prisma.client.findFirst({
              where: {
                OR: [
                  ...(telegramId ? [{ telegramId }] : []),
                  ...(email ? [{ email }] : []),
                ],
              },
              select: { id: true, remnawaveUuid: true, email: true, telegramId: true, telegramUsername: true },
            });
            if (freshMatch) {
              const updated = await prisma.client.update({
                where: { id: freshMatch.id },
                data: {
                  ...(freshMatch.remnawaveUuid ? {} : { remnawaveUuid: uuid }),
                  ...(telegramId && !freshMatch.telegramId ? { telegramId } : {}),
                  ...(email && !freshMatch.email ? { email } : {}),
                  ...(username && !freshMatch.telegramUsername ? { telegramUsername: username } : {}),
                  trialUsed: true,
                },
              });
              rememberClient(updated);
              clientTargetId = updated.id;
              result.updated++;
            } else {
              const refCode = "REF-" + Date.now().toString(36).toUpperCase() + Math.random().toString(36).slice(2, 5).toUpperCase();
              try {
                const created = await prisma.client.create({
                  data: {
                    remnawaveUuid: uuid,
                    email: email ?? null,
                    telegramId,
                    telegramUsername: username ?? null,
                    referralCode: refCode,
                    preferredLang: defaultLang,
                    preferredCurrency: defaultCurrency,
                    autoRenewEnabled: config.defaultAutoRenewEnabled ?? false,
                    trialUsed: true,
                  },
                });
                rememberClient(created);
                clientTargetId = created.id;
                result.created++;
              } catch (error) {
                if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== "P2002") throw error;
                const retry = await prisma.client.findFirst({
                  where: { OR: [...(telegramId ? [{ telegramId }] : []), ...(email ? [{ email }] : [])] },
                  select: { id: true, remnawaveUuid: true, email: true, telegramId: true, telegramUsername: true },
                });
                if (!retry) throw error;
                const updated = await prisma.client.update({
                  where: { id: retry.id },
                  data: {
                    ...(retry.remnawaveUuid ? {} : { remnawaveUuid: uuid }),
                    ...(telegramId && !retry.telegramId ? { telegramId } : {}),
                    ...(email && !retry.email ? { email } : {}),
                    ...(username && !retry.telegramUsername ? { telegramUsername: username } : {}),
                    trialUsed: true,
                  },
                });
                rememberClient(updated);
                clientTargetId = updated.id;
                result.updated++;
              }
            }
          }
          const linked = await upsertSubscriptionByRemnaUuid(clientTargetId, { remnawaveUuid: uuid });
          subscriptionByUuid.set(uuid, { subscriptionIndex: linked.subscriptionIndex, owner: clientById.get(clientTargetId)! });
        } catch (e) {
          result.errors.push(`${uuid}: ${e instanceof Error ? e.message : String(e)}`);
        }
      }
      if (users.length < PAGE_SIZE) hasMore = false;
      else page++;
    }
  }

  return { ok: result.errors.length === 0, ...result };
}

/** Извлечь telegramId, email и activeInternalSquads из ответа Remna (getUser) — чтобы не затирать при PATCH. */
function extractRemnaUserFields(data: unknown): {
  telegramId?: number;
  email?: string | null;
  activeInternalSquads: string[];
} {
  if (!data || typeof data !== "object") return { activeInternalSquads: [] };
  const o = data as Record<string, unknown>;
  const resp = (o.response ?? o) as Record<string, unknown> | undefined;
  const telegramId = resp?.telegramId;
  const email = resp?.email;
  const ais = resp?.activeInternalSquads;
  const squads: string[] = [];
  if (Array.isArray(ais)) {
    for (const x of ais) {
      if (typeof x === "string" && x.trim()) squads.push(x.trim());
      else if (x && typeof x === "object" && typeof (x as { uuid?: string }).uuid === "string")
        squads.push((x as { uuid: string }).uuid);
    }
  }
  return {
    ...(typeof telegramId === "number" && { telegramId }),
    ...(email !== undefined && { email: email != null ? String(email) : null }),
    activeInternalSquads: squads,
  };
}

/** Повторить запрос к Remna один раз при сетевой ошибке («fetch failed» и подобные). */
async function remnaGetUserWithRetry(uuid: string): Promise<Awaited<ReturnType<typeof remnaGetUser>>> {
  const first = await remnaGetUser(uuid);
  if (!first.error || first.status !== 500) return first;
  // Сетевая/транзитная ошибка — даём Remna секунду и пробуем ещё раз перед тем как сбить синхру.
  await new Promise((r) => setTimeout(r, 1000));
  return remnaGetUser(uuid);
}

/** Синхронизация в Remna: отправляем telegramId и email наших клиентов.
 *  Текущие activeInternalSquads из GET подставляем в PATCH явно, чтобы Remna не обнулял сквады при «частичном» PATCH
 *  (иначе один запуск синхронизации мог бы сбросить сквады всем пользователям).
 *  Если пользователь в Remna не найден (404) — отвязываем клиента (remnawaveUuid = null) и считаем как unlinked. */
export async function syncToRemna(): Promise<{
  ok: boolean;
  updated: number;
  unlinked: number;
  errors: string[];
}> {
  const result = { updated: 0, unlinked: 0, errors: [] as string[] };

  if (!isRemnaConfigured()) {
    result.errors.push("Remna API не настроен");
    return { ok: false, ...result };
  }

  const clients = await prisma.client.findMany({
    where: { remnawaveUuid: { not: null } },
    select: { id: true, remnawaveUuid: true, telegramId: true, email: true },
  });

  for (const c of clients) {
    const uuid = c.remnawaveUuid;
    if (!uuid) continue;
    try {
      const getRes = await remnaGetUserWithRetry(uuid);
      if (getRes.error) {
        if (isRemnaNotFoundError(getRes.status, getRes.error)) {
          await prisma.client.update({ where: { id: c.id }, data: { remnawaveUuid: null } });
          result.unlinked++;
        } else {
          result.errors.push(`${uuid}: ${getRes.error}`);
        }
        continue;
      }
      const currentRemna = extractRemnaUserFields(getRes.data);
      const body: Record<string, unknown> = { uuid };
      body.telegramId = c.telegramId != null ? parseInt(c.telegramId, 10) : (currentRemna.telegramId ?? undefined);
      body.email = c.email != null ? c.email : (currentRemna.email ?? undefined);
      if (currentRemna.activeInternalSquads.length > 0)
        body.activeInternalSquads = currentRemna.activeInternalSquads;
      const res = await remnaUpdateUser(body);
      if (res.error) {
        if (isRemnaNotFoundError(res.status, res.error)) {
          await prisma.client.update({ where: { id: c.id }, data: { remnawaveUuid: null } });
          result.unlinked++;
        } else {
          result.errors.push(`${uuid}: ${res.error}`);
        }
      } else {
        result.updated++;
      }
    } catch (e) {
      result.errors.push(`${uuid}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  return { ok: result.errors.length === 0, ...result };
}

/** Создать в Remna пользователей для клиентов панели, у которых ещё нет remnawaveUuid. */
export async function createRemnaUsersForClientsWithoutUuid(): Promise<{
  ok: boolean;
  created: number;
  linked: number;
  errors: string[];
}> {
  const result = { created: 0, linked: 0, errors: [] as string[] };

  if (!isRemnaConfigured()) {
    result.errors.push("Remna API не настроен");
    return { ok: false, ...result };
  }

  const clients = await prisma.client.findMany({
    where: { remnawaveUuid: null },
    select: { id: true, email: true, telegramId: true, telegramUsername: true },
  });

  for (const c of clients) {
    try {
      let uuid: string | null = null;
      if (c.telegramId?.trim()) {
        const res = await remnaGetUserByTelegramId(c.telegramId.trim());
        uuid = extractRemnaUuid(res.data);
      }
      if (!uuid && c.email?.trim()) {
        const res = await remnaGetUserByEmail(c.email.trim());
        uuid = extractRemnaUuid(res.data);
      }
      const displayUsername = remnaUsernameFromClient({
        telegramUsername: c.telegramUsername,
        telegramId: c.telegramId,
        email: c.email,
        clientIdFallback: c.id,
      });
      if (!uuid) {
        const byUsernameRes = await remnaGetUserByUsername(displayUsername);
        uuid = extractRemnaUuid(byUsernameRes.data);
      }
      if (!uuid) {
        const createRes = await remnaCreateUser({
          username: displayUsername,
          trafficLimitBytes: 0,
          trafficLimitStrategy: "NO_RESET",
          expireAt: new Date(Date.now() - 1000).toISOString(),
          ...(c.telegramId && { telegramId: parseInt(c.telegramId, 10) }),
          ...(c.email && { email: c.email }),
        });
        uuid = extractRemnaUuid(createRes.data);
        if (uuid) result.created++;
      } else {
        result.linked++;
      }
      if (uuid) {
        // НЕ ставим trialUsed=true при синхронизации!
        // Синк только линкует Remna-юзера — это не значит что клиент брал триал.
        // Раньше тут стоял trialUsed: true → все синканные/мигрированные получали флаг,
        // и авто-рассылка «Пользовался триалом, но не оплатил» спамила тех кто триал не брал.
        await prisma.client.update({
          where: { id: c.id },
          data: { remnawaveUuid: uuid },
        });
      } else {
        result.errors.push(`Client ${c.id}: не удалось получить или создать UUID в Remna`);
      }
    } catch (e) {
      result.errors.push(`Client ${c.id}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  return { ok: result.errors.length === 0, ...result };
}

/**
 * Зеркалирование состояния подписок из Remnawave в НАШУ базу (T-remna-mirror).
 *
 * Зачем: раньше даты/трафик/статус жили только в Remna — при её недоступности
 * панель не могла показать даже дату окончания, а отчёты требовали похода в API.
 * Теперь Subscription хранит снимок: expireAt, shortUuid, статус, трафик,
 * даты сброса трафика и отзыва подписки + отметку времени синхронизации.
 *
 * Идентификатор берём из Subscription.remnawaveUuid (в Remnawave 3.x это
 * строковое представление числового id). Если пользователя в Remna нет —
 * помечаем подписку как EXPIRED-снимок и НЕ трогаем привязку: решение об
 * отвязке принимает syncToRemna, чтобы не расходиться в логике.
 */
export async function syncSubscriptionsMirror(): Promise<{
  ok: boolean;
  updated: number;
  missing: number;
  errors: string[];
}> {
  const result = { updated: 0, missing: 0, errors: [] as string[] };
  if (!isRemnaConfigured()) {
    result.errors.push("Remna API не настроен");
    return { ok: false, ...result };
  }

  const subs = await prisma.subscription.findMany({
    where: { remnawaveUuid: { not: null } },
    select: { id: true, remnawaveUuid: true },
  });

  for (const sub of subs) {
    const uid = sub.remnawaveUuid;
    if (!uid) continue;
    try {
      const res = await remnaGetUserWithRetry(uid);
      if (res.error) {
        if (isRemnaNotFoundError(res.status, res.error)) {
          result.missing++;
          await prisma.subscription.update({
            where: { id: sub.id },
            data: { remnaStatus: "MISSING", remnaSyncedAt: new Date() },
          });
        } else {
          result.errors.push(`${uid}: ${res.error}`);
        }
        continue;
      }

      const raw = res.data as { response?: Record<string, unknown> } | undefined;
      const u = (raw?.response ?? {}) as Record<string, unknown>;
      const num = (v: unknown): number | null =>
        typeof v === "number" && Number.isFinite(v) ? v : null;
      const date = (v: unknown): Date | null => {
        if (typeof v !== "string" || !v) return null;
        const d = new Date(v);
        return Number.isNaN(d.getTime()) ? null : d;
      };
      const usedRaw = (u.userTraffic as Record<string, unknown> | undefined)?.usedTrafficBytes ?? u.usedTrafficBytes;

      await prisma.subscription.update({
        where: { id: sub.id },
        data: {
          expireAt: date(u.expireAt) ?? undefined,
          shortUuid: typeof u.shortUuid === "string" ? u.shortUuid : undefined,
          remnaStatus: typeof u.status === "string" ? u.status : undefined,
          trafficUsedBytes: num(usedRaw) ?? undefined,
          trafficLimitBytes: num(u.trafficLimitBytes) ?? undefined,
          lastTrafficResetAt: date(u.lastTrafficResetAt) ?? undefined,
          subRevokedAt: date(u.subRevokedAt) ?? undefined,
          remnaSyncedAt: new Date(),
        },
      });
      result.updated++;
    } catch (e) {
      result.errors.push(`${uid}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  return { ok: result.errors.length === 0, ...result };
}
