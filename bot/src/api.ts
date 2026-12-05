import { internalBotCredential, type RuntimeConfig } from "./webhook-runtime.js";
/**
 * STEALTHNET 3.0 - API клиент бота (вызовы бэкенда).
 */

const API_URL = (process.env.API_URL || "").replace(/\/$/, "");
if (!API_URL) {
  console.warn("API_URL not set in .env - bot API calls will fail");
}

let cachedConfig: any = null;
let configCacheTime = 0;

let cachedTariffs: any = null;
let tariffsCacheTime = 0;

const CACHE_TTL = 60 * 1000; // Кэш на 60 секунд

const REQUEST_TIMEOUT_MS = 15_000;
const RETRY_ATTEMPTS = 3;
const RETRY_BASE_DELAY_MS = 300;
const RETRYABLE_STATUSES = new Set([502, 503, 504]);
const RETRYABLE_CODES = new Set([
  "ECONNRESET",
  "ETIMEDOUT",
  "ECONNREFUSED",
  "EAI_AGAIN",
  "ENETUNREACH",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_SOCKET",
]);

type RequestOptions = RequestInit & { timeoutMs?: number; retries?: number };

function getHeaders(token?: string, extra?: HeadersInit): HeadersInit {
  const h: Record<string, string> = { "Content-Type": "application/json", ...(extra as Record<string, string> | undefined) };
  if (token) h["Authorization"] = `Bearer ${token}`;
  const botToken = process.env.BOT_TOKEN || "";
  if (botToken) h["X-Telegram-Bot-Token"] = botToken;
  return h;
}

function retryableNetworkError(error: unknown): boolean {
  const candidate = error as { code?: unknown; cause?: { code?: unknown }; name?: unknown } | null;
  const code = typeof candidate?.code === "string" ? candidate.code : typeof candidate?.cause?.code === "string" ? candidate.cause.code : "";
  if (RETRYABLE_CODES.has(code)) return true;
  return candidate?.name === "TimeoutError" || candidate?.name === "AbortError";
}

function retryDelay(attempt: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, RETRY_BASE_DELAY_MS * 2 ** attempt));
}

export async function requestWithRetry(url: string, init: RequestOptions = {}): Promise<Response> {
  const readOnly = ["GET", "HEAD", "OPTIONS"].includes((init.method ?? "GET").toUpperCase());
  const attempts = readOnly ? Math.max(1, init.retries ?? RETRY_ATTEMPTS) : 1;
  const timeoutMs = init.timeoutMs ?? REQUEST_TIMEOUT_MS;
  let lastError: unknown;
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      const response = await fetch(url, { ...init, signal: init.signal ?? AbortSignal.timeout(timeoutMs) });
      if (RETRYABLE_STATUSES.has(response.status) && attempt < attempts - 1) {
        await response.body?.cancel().catch(() => {});
        await retryDelay(attempt);
        continue;
      }
      return response;
    } catch (error) {
      lastError = error;
      if (!init.signal?.aborted && attempt < attempts - 1 && retryableNetworkError(error)) {
        await retryDelay(attempt);
        continue;
      }
      throw error;
    }
  }
  throw lastError ?? new Error("Request failed");
}

async function fetchJson<T>(
  path: string,
  opts?: { method?: string; body?: unknown; token?: string; headers?: HeadersInit; timeoutMs?: number; retries?: number },
): Promise<T> {
  const res = await requestWithRetry(`${API_URL}${path}`, {
    method: opts?.method ?? "GET",
    headers: getHeaders(opts?.token, opts?.headers),
    ...(opts?.body !== undefined && { body: JSON.stringify(opts.body) }),
    ...(opts?.timeoutMs !== undefined && { timeoutMs: opts.timeoutMs }),
    ...(opts?.retries !== undefined && { retries: opts.retries }),
  });
  const data = (await res.json().catch(() => ({}))) as T | { message?: string; code?: string };
  if (!res.ok) {
    const msg = typeof (data as { message?: string }).message === "string" ? (data as { message: string }).message : `HTTP ${res.status}`;
    const err = new Error(msg) as Error & { code?: string; status?: number };
    const code = (data as { code?: string }).code;
    if (typeof code === "string") err.code = code;
    err.status = res.status;
    throw err;
  }
  return data as T;
}

/** Привязка Telegram к аккаунту по коду (вызывается ботом при /link КОД) */
export async function linkTelegramFromBot(code: string, telegramId: number, telegramUsername?: string): Promise<{ message: string }> {
  return fetchJson("/api/public/link-telegram-from-bot", {
    method: "POST",
    body: { code: code.trim(), telegramId, telegramUsername: telegramUsername ?? "" },
  });
}

/** Подтверждение deep-link авторизации (бот -> API) */
export async function confirmTelegramAuth(token: string, telegramId: number, telegramUsername?: string): Promise<{ ok: boolean }> {
  return fetchJson("/api/client/auth/telegram-login-confirm", {
    method: "POST",
    body: { token: token.trim(), telegramId, telegramUsername: telegramUsername ?? "" },
  });
}

/** Активный конкурс (для меню и ежедневной рассылки) */
export async function getActiveContest(): Promise<{
  active: boolean;
  contest: null | {
    id: string;
    name: string;
    startAt: string;
    endAt: string;
    dailyMessage: string | null;
    prize1Type: string;
    prize1Value: string;
    prize2Type: string;
    prize2Value: string;
    prize3Type: string;
    prize3Value: string;
    conditionsJson: string | null;
    drawType: string;
  };
}> {
  return fetchJson("/api/public/contests/active");
}

/** Публичный конфиг (тарифы, кнопки, способы оплаты, trial и т.д.) */
export async function getPublicConfig(force = false): Promise<{
  smtpConfigured?: boolean;
  skipEmailVerification?: boolean;
  maintenanceEnabled?: boolean;
  maintenanceMessage?: string;
  serviceName?: string | null;
  logo?: string | null;
  logoBot?: string | null;
  botAdminTelegramIds?: string[] | null;
  publicAppUrl?: string | null;
  defaultCurrency?: string;
  trialEnabled?: boolean;
  multiSubscriptionsEnabled?: boolean;
  warnBeforeAdditionalSubscription?: boolean;
  rouletteEnabled?: boolean;
  trialDays?: number;
  plategaMethods?: { id: number; label: string }[];
  paymentProviders?: { id: string; label: string; sortOrder: number }[];
  yoomoneyEnabled?: boolean;
  yookassaEnabled?: boolean;
  telegramStarsEnabled?: boolean;
  telegramStarsRubPerStar?: number;
  cryptopayEnabled?: boolean;
  heleketEnabled?: boolean;
  rivarapayEnabled?: boolean;
  cispayEnabled?: boolean;
  rollypayEnabled?: boolean;
  cloudpaymentsBotDirect?: boolean;
  botCommands?: { command: string; description: string; visible: boolean }[];
  cloudpaymentsEnabled?: boolean;
  cloudpaymentsTrialDays?: number;
  cloudpaymentsTrialAmount?: number;
  cloudpaymentsTrialTariffId?: string | null;
  paritypayEnabled?: boolean;
  lavaEnabled?: boolean;
  lavatopEnabled?: boolean;
  botWelcomeEnabled?: boolean;
  botWelcomeText?: string | null;
  botWelcomeImage?: string | null;
  botWelcomeShowOnce?: boolean;
  botButtons?: { id: string; visible: boolean; label: string; order: number; style?: string; iconCustomEmojiId?: string; onePerRow?: boolean; emojiKey?: string; url?: string }[] | null;
  liteMode?: boolean;
  botGroupCabinet?: boolean;
  botGroupCabinetItems?: string[] | null;
  botMenuMode?: "classic" | "web";
  botButtonsPerRow?: 1 | 2;
  resolvedBotMenuTexts?: Record<string, string>;
  menuTextCustomEmojiIds?: Record<string, string>;
  botEmojis?: Record<string, { unicode?: string; tgEmojiId?: string }>;
  botBackLabel?: string | null;
  botMenuTexts?: Record<string, string> | null;
  botMenuLineVisibility?: Record<string, boolean> | null;
  botInnerButtonStyles?: Record<string, string> | null;
  botTariffsText?: string | null;
  botTariffsFields?: Record<string, boolean> | null;
  botPaymentText?: string | null;
  activeLanguages?: string[];
  activeCurrencies?: string[];
  defaultReferralPercent?: number;
  referralPercentLevel2?: number;
  referralPercentLevel3?: number;
  supportLink?: string | null;
  referralInstructionsUrl?: string | null;
  agreementLink?: string | null;
  offerLink?: string | null;
  agreementTitle?: string | null;
  offerTitle?: string | null;
  instructionsLink?: string | null;
  refundLink?: string | null;
  refundTitle?: string | null;
  supportHoursFrom?: string | null;
  supportHoursTo?: string | null;
  tgProxyText?: string | null;
  tgProxyUrlPrimary?: string | null;
  tgProxyUrlBackup?: string | null;
  tgProxyServers?: { flag: string; name: string; url: string }[];
  reissueWarningText?: string | null;
  installSecondDeviceText?: string | null;
  helpIntroText?: string | null;
  giftIntroText?: string | null;
  botDevicesText?: string | null;
  botInstructionFallbackText?: string | null;
  botExtraOptionsText?: string | null;
  botGiftUrlNote?: string | null;
  botBalanceText?: string | null;
  botTopupText?: string | null;
  botReferralIntroText?: string | null;
  botReferralFooterText?: string | null;
  botReferralShareText?: string | null;
  botTrialText?: string | null;
  botTrialUsedText?: string | null;
  botGiftBuyText?: string | null;
  botPromocodeText?: string | null;
  botTariffsShowExtraDevicesButton?: boolean;
  botTariffsShowBalanceButton?: boolean;
  botHtmlBubblesTest?: boolean;
  botShowTariffCategories?: boolean;
  withdrawalsEnabled?: boolean;
  withdrawalMinAmount?: number;
  withdrawalMethods?: Array<"sbp" | "card" | "usdt">;
  videoInstructionsEnabled?: boolean;
  videoInstructions?: { id: string; title: string; telegramFileId: string; sortOrder: number }[];
  ticketsEnabled?: boolean;
  forceSubscribeEnabled?: boolean;
  forceSubscribeChannelId?: string | null;
  forceSubscribeMessage?: string | null;
  sellOptionsEnabled?: boolean;
  sellOptions?: Array<
    | { kind: "traffic"; id: string; name: string; trafficGb: number; price: number; currency: string }
    | { kind: "devices"; id: string; name: string; deviceCount: number; price: number; currency: string }
    | { kind: "servers"; id: string; name: string; squadUuid: string; trafficGb?: number; price: number; currency: string }
  >;
  useRemnaSubscriptionPage?: boolean;
  proxyEnabled?: boolean;
  proxyUrl?: string | null;
  proxyTelegram?: boolean;
  proxyPayments?: boolean;
  botAutoDeleteUnknownMessages?: boolean;
  botInfoBlock?: string | null;
  giftSubscriptionsEnabled?: boolean;
  defaultLanguage?: string;
  translations?: Record<string, Record<string, unknown>>;
} | null> {
  const now = Date.now();
  if (!force && cachedConfig && now - configCacheTime < CACHE_TTL) {
    return cachedConfig;
  }

  const cfg = await fetchJson<{
    paymentProviders?: { id: string; label: string; sortOrder: number }[];
    telegramStarsEnabled?: boolean;
    rivarapayEnabled?: boolean;
    cispayEnabled?: boolean;
  } | null>("/api/public/config");

  try {
    const { setProviderLabels, setPaymentProviders, setStarsPaymentsEnabled, setCispayEnabled, setRivarapayEnabled } = await import("./keyboard.js");
    setProviderLabels(cfg?.paymentProviders ?? null);
    setPaymentProviders(cfg?.paymentProviders ?? null);
    setRivarapayEnabled(cfg?.rivarapayEnabled === true);
    setCispayEnabled(cfg?.cispayEnabled === true);
    setStarsPaymentsEnabled(cfg?.telegramStarsEnabled === true);
  } catch {}

  cachedConfig = cfg;
  configCacheTime = now;
  return cfg as any;
}

/** Регистрация / вход по Telegram */
export async function registerByTelegram(body: {
  telegramId: string;
  telegramUsername?: string;
  preferredLang?: string;
  preferredCurrency?: string;
  referralCode?: string;
  utm_source?: string;
  utm_medium?: string;
  utm_campaign?: string;
  utm_content?: string;
  utm_term?: string;
}): Promise<{ token: string; client: { id: string; telegramUsername?: string | null; preferredLang?: string; preferredCurrency: string; balance: number; trialUsed?: boolean; referralCode?: string | null; onboardingCompleted?: boolean }; isNewClient?: boolean; subscriptionCheckPending?: boolean }> {
  return fetchJson("/api/client/auth/register", { method: "POST", body });
}

export async function verifyTelegramSubscriptions(telegramId: number, telegramUsername?: string): Promise<void> {
  const auth = await registerByTelegram({ telegramId: String(telegramId), telegramUsername });
  if (auth.subscriptionCheckPending) throw new Error("Не удалось проверить существующие подписки. Попробуйте позже — покупка не создана. Баланс и другие разделы доступны.");
}

/** запустить event-driven welcome (after_registration) */
export async function fireOnRegistration(token: string): Promise<{ ok: boolean; rulesProcessed: number; sent: number }> {
  return fetchJson("/api/client/auth/fire-on-registration", { method: "POST", token });
}

/** Вход по коду 2FA (после register/login, когда бэкенд вернул requires2FA) */
export async function client2FALogin(
  tempToken: string,
  code: string
): Promise<{ token: string; client: { id: string; balance: number; preferredCurrency: string; trialUsed?: boolean; telegramUsername?: string | null } }> {
  return fetchJson("/api/client/auth/2fa-login", {
    method: "POST",
    body: { tempToken, code },
  });
}

/** Текущий пользователь */
export async function getMe(token: string): Promise<{
  id: string;
  telegramUsername?: string | null;
  preferredLang: string;
  preferredCurrency: string;
  balance: number;
  referralCode?: string | null;
  referralPercent?: number | null;
  trialUsed?: boolean;
  autoRenewEnabled?: boolean;
  currentTariffId?: string | null;
  currentTariff?: { id: string; name: string; categoryId: string | null } | null;
  yookassaPaymentMethodTitle?: string | null;
  personalDiscountPercent?: number | null;
  email?: string | null;
}> {
  return fetchJson("/api/client/auth/me", { token });
}

/** Подписка Remna (для ссылки VPN, статус, трафик) + отображаемое имя тарифа с сайта */
export async function getSubscription(token: string): Promise<{ subscription: unknown; tariffDisplayName?: string | null; message?: string }> {
  return fetchJson("/api/client/subscription", { token });
}

/** Подписка по конкретному UUID (для secondary/gift подписок) */
export async function getSubscriptionByUuid(
  token: string,
  uuid: string
): Promise<{ subscription: unknown; tariffDisplayName?: string | null; message?: string }> {
  return fetchJson("/api/client/subscription/by-uuid/" + encodeURIComponent(uuid), { token });
}

/** доступные клиенту триалы */
export async function getAvailableTrials(token: string): Promise<{
  items: { id: string; name: string; price?: number; tariffId: string; tariffName: string | null; durationDays: number; description: string | null; sortOrder: number }[];
  hasAnyEnabled: boolean;
}> {
  return fetchJson("/api/client/trials/available", { token });
}

/** включить/выключить автосписание для подписки. */
export async function toggleSubAutoRenew(
  token: string,
  type: "root" | "secondary",
  id: string,
  enabled: boolean,
): Promise<{ ok: boolean; enabled: boolean; type: string; message?: string; code?: string }> {
  return fetchJson(`/api/client/subscription/${type}/${encodeURIComponent(id)}/auto-renew`, {
    method: "POST",
    body: { enabled },
    token,
  });
}

/** создание заявки на вывод реф. баланса (СБП, карта или USDT TRC20). */
export async function createWithdrawal(
  token: string,
  body: { amount: number; method?: "sbp" | "card" | "usdt"; details?: string; walletTrc20?: string; bankName?: string; recipientName?: string },
): Promise<{ message: string; id: string; amount: number; method: string; details: string; bankName?: string | null; recipientName?: string | null; walletTrc20: string | null; status: string }> {
  return fetchJson("/api/client/withdrawals", { method: "POST", body, token });
}

/** расширенная статистика реферальной программы. */
export async function getReferralStats(token: string): Promise<{
  referralRewardMode?: "percent" | "balance" | "days";
  referralRewardAmount?: number;
  referralRewardDays?: number;
  referralRewardCurrency?: string;
  referralDaysEarned?: number;
  referralDaysPending?: number;

  referralCode: string | null;
  referralPercent: number;
  referralPercentLevel2: number;
  referralPercentLevel3: number;
  referralCount: number;
  l1Clicks: number;
  l1Purchased: number;
  l1Earned: number;
  l2InvitesCount: number;
  l2Earned: number;
  totalEarned: number;
  totalWithdrawn: number;
  totalSpent: number;
  availableBalance: number;
}> {
  return fetchJson("/api/client/referral-stats", { token });
}

/** активация конкретного триала по ID. */
export async function activateTrialById(
  token: string,
  trialId: string,
  expectedPrice?: number,
): Promise<{
  message: string;
  subscriptionId: string;
  trialId: string;
  durationDays: number;
  tariffId: string;
  tariffHasLocations: boolean;
  subscriptionUrl?: string | null;
}> {
  return fetchJson(`/api/client/trials/${encodeURIComponent(trialId)}/activate`, { token, method: "POST" });
}

/** Перевыпуск subscription URL. */
export async function reissueSubscription(
  token: string,
  type: "root" | "secondary",
  id: string,
): Promise<{ ok: boolean; subscriptionUrl: string | null; message?: string }> {
  return fetchJson(`/api/client/subscription/${type}/${encodeURIComponent(id)}/reissue`, { token, method: "POST" });
}

/** Список устройств (HWID) пользователя в Remna */
export async function getClientDevices(token: string): Promise<{ total: number; devices: { hwid: string; platform?: string; deviceModel?: string; createdAt?: string }[] }> {
  return fetchJson("/api/client/devices", { token });
}

/** все устройства всех подписок клиента */
export async function getAllDevices(token: string): Promise<{
  total: number;
  items: {
    hwid: string;
    platform?: string;
    deviceModel?: string;
    appName?: string;
    createdAt?: string;
    subscriptionType: "root" | "secondary";
    subscriptionId: string;
    subscriptionIndex: number;
    tariffName: string | null;
  }[];
}> {
  return fetchJson("/api/client/devices/all", { token });
}

/** Registered HWIDs for exactly one owned subscription. Failed reads throw. */
export async function getSubscriptionDevices(token: string, subscriptionId: string): Promise<{
  total: number;
  devices: { hwid: string; platform?: string; deviceModel?: string; appName?: string; createdAt?: string }[];
}> {
  return fetchJson(`/api/client/devices/by-subscription/${encodeURIComponent(subscriptionId)}`, { token });
}

/** Удалить устройство по HWID */
export async function postClientDeviceDelete(
  token: string,
  hwid: string,
  subscription?: { type: "root" | "secondary"; id: string },
): Promise<{ ok: boolean; message?: string }> {
  const body: Record<string, unknown> = { hwid };
  if (subscription) {
    body.subscriptionType = subscription.type;
    body.subscriptionId = subscription.id;
  }
  return fetchJson("/api/client/devices/delete", { method: "POST", body, token });
}

/** Публичный список тарифов прокси по категориям */
export async function getPublicProxyTariffs(): Promise<{
  items: { id: string; name: string; tariffs: { id: string; name: string; proxyCount: number; durationDays: number; price: number; currency: string }[] }[];
}> {
  return fetchJson("/api/public/proxy-tariffs");
}

/** Активные прокси-слоты клиента */
export async function getProxySlots(token: string): Promise<{
  slots: { id: string; login: string; password: string; host: string; socksPort: number; httpPort: number; expiresAt: string }[];
}> {
  return fetchJson("/api/client/proxy-slots", { token });
}

/** Публичный список тарифов Sing-box по категориям */
export async function getPublicSingboxTariffs(): Promise<{
  items: { id: string; name: string; tariffs: { id: string; name: string; slotCount: number; durationDays: number; price: number; currency: string }[] }[];
}> {
  return fetchJson("/api/public/singbox-tariffs");
}

/** Активные Sing-box слоты клиента */
export async function getSingboxSlots(token: string): Promise<{
  slots: { id: string; subscriptionLink: string; expiresAt: string; protocol: string }[];
}> {
  return fetchJson("/api/client/singbox-slots", { token });
}

/** Публичный список тарифов по категориям с кэшированием */
export async function getPublicTariffs(): Promise<{
  remnaAvailable?: boolean;
  items: {
    id: string;
    name: string;
    emojiKey: string | null;
    emoji: string;
    singleSubscriptionMode?: boolean;
    tariffs: {
      id: string;
      name: string;
      description?: string | null;
      durationDays: number;
      trafficLimitBytes?: number | null;
      trafficResetMode?: string;
      deviceLimit?: number | null;
      includedDevices?: number;
      maxExtraDevices?: number;
      pricePerExtraDevice?: number;
      deviceDiscountTiers?: { minExtraDevices: number; discountPercent: number }[];
      locations?: string | null;
      price: number;
      currency: string;
      priceOptions: { id: string; durationDays: number; price: number; sortOrder: number }[];
    }[];
  }[];
}> {
  const now = Date.now();
  if (cachedTariffs && now - tariffsCacheTime < CACHE_TTL) {
    return cachedTariffs;
  }

  const res = await fetchJson<{
    items: {
      id: string;
      name: string;
      emojiKey: string | null;
      emoji: string;
      singleSubscriptionMode?: boolean;
      tariffs: {
        id: string;
        name: string;
        description?: string | null;
        durationDays: number;
        trafficLimitBytes?: number | null;
        trafficResetMode?: string;
        deviceLimit?: number | null;
        includedDevices?: number;
        maxExtraDevices?: number;
        pricePerExtraDevice?: number;
        deviceDiscountTiers?: { minExtraDevices: number; discountPercent: number }[];
        locations?: string | null;
        price: number;
        currency: string;
        priceOptions: { id: string; durationDays: number; price: number; sortOrder: number }[];
      }[];
    }[];
  }>("/api/public/tariffs");

  cachedTariffs = res;
  tariffsCacheTime = now;
  return res;
}

/** Создать платёж Platega */
export async function createPlategaPayment(
  token: string,
  body: {
    amount?: number;
    currency?: string;
    paymentMethod: number;
    description?: string;
    tariffId?: string;
    tariffPriceOptionId?: string;
    deviceCount?: number;
    proxyTariffId?: string;
    singboxTariffId?: string;
    promoCode?: string;
    extraOption?: { kind: "traffic" | "devices" | "servers"; productId: string; targetSubscriptionId?: string };
    asAdditional?: boolean;
    asGift?: boolean;
    extendsSecondarySubId?: string;
    removeExtrasOnActivate?: boolean;
    replaceTrialSubId?: string;
  }
): Promise<{ paymentUrl: string; orderId: string; paymentId: string }> {
  return fetchJson("/api/client/payments/platega", { method: "POST", body, token });
}

/** Создать платёж ЮMoney */
export async function createYoomoneyPayment(
  token: string,
  body: { amount?: number; paymentType: "PC" | "AC"; tariffId?: string; tariffPriceOptionId?: string; deviceCount?: number; proxyTariffId?: string; singboxTariffId?: string; promoCode?: string; extraOption?: { kind: "traffic" | "devices" | "servers"; productId: string; targetSubscriptionId?: string }; asAdditional?: boolean; extendsSecondarySubId?: string; asGift?: boolean; removeExtrasOnActivate?: boolean; replaceTrialSubId?: string }
): Promise<{ paymentId: string; paymentUrl: string }> {
  return fetchJson("/api/client/yoomoney/create-form-payment", { method: "POST", body, token });
}

/** Создать платёж ЮKassa */
export async function createYookassaPayment(
  token: string,
  body: { amount?: number; currency?: string; tariffId?: string; tariffPriceOptionId?: string; deviceCount?: number; proxyTariffId?: string; singboxTariffId?: string; promoCode?: string; extraOption?: { kind: "traffic" | "devices" | "servers"; productId: string; targetSubscriptionId?: string }; asAdditional?: boolean; extendsSecondarySubId?: string; asGift?: boolean; removeExtrasOnActivate?: boolean; replaceTrialSubId?: string; receiptEmail?: string }
): Promise<{ paymentId: string; confirmationUrl: string }> {
  return fetchJson("/api/client/yookassa/create-payment", { method: "POST", body, token });
}

/** Crypto Pay (Crypto Bot) */
export async function createCryptopayPayment(
  token: string,
  body: { amount?: number; currency?: string; tariffId?: string; tariffPriceOptionId?: string; deviceCount?: number; proxyTariffId?: string; singboxTariffId?: string; promoCode?: string; extraOption?: { kind: "traffic" | "devices" | "servers"; productId: string; targetSubscriptionId?: string }; asAdditional?: boolean; extendsSecondarySubId?: string; asGift?: boolean; removeExtrasOnActivate?: boolean; replaceTrialSubId?: string }
): Promise<{ paymentId: string; payUrl: string }> {
  const res = await fetchJson<{ paymentId: string; payUrl: string }>("/api/client/cryptopay/create-payment", { method: "POST", body, token });
  return { paymentId: res.paymentId, payUrl: res.payUrl };
}

/** Heleket */
export async function createHeleketPayment(
  token: string,
  body: { amount?: number; currency?: string; tariffId?: string; tariffPriceOptionId?: string; deviceCount?: number; proxyTariffId?: string; singboxTariffId?: string; promoCode?: string; extraOption?: { kind: "traffic" | "devices" | "servers"; productId: string }; asAdditional?: boolean; extendsSecondarySubId?: string; asGift?: boolean; removeExtrasOnActivate?: boolean; replaceTrialSubId?: string }
): Promise<{ paymentId: string; payUrl: string }> {
  return fetchJson("/api/client/heleket/create-payment", { method: "POST", body, token });
}

/** RollyPay */
export async function createRollypayPayment(
  token: string,
  body: { amount?: number; currency?: string; tariffId?: string; tariffPriceOptionId?: string; deviceCount?: number; proxyTariffId?: string; singboxTariffId?: string; promoCode?: string; extraOption?: { kind: "traffic" | "devices" | "servers"; productId: string }; asAdditional?: boolean; extendsSecondarySubId?: string; asGift?: boolean; removeExtrasOnActivate?: boolean; replaceTrialSubId?: string }
): Promise<{ paymentId: string; payUrl: string }> {
  return fetchJson("/api/client/rollypay/create-payment", { method: "POST", body, token });
}
export async function createRivarapayPayment(
  token: string,
  body: { amount?: number; currency?: string; tariffId?: string; tariffPriceOptionId?: string; deviceCount?: number; proxyTariffId?: string; singboxTariffId?: string; promoCode?: string; extraOption?: { kind: "traffic" | "devices" | "servers"; productId: string; targetSubscriptionId?: string }; asAdditional?: boolean; extendsSecondarySubId?: string; asGift?: boolean; removeExtrasOnActivate?: boolean; replaceTrialSubId?: string }
): Promise<{ paymentId: string; payUrl: string }> {
  return fetchJson("/api/client/rivarapay/create-payment", { method: "POST", body, token });
}
export async function createCispayPayment(
  token: string,
  body: { amount?: number; currency?: string; tariffId?: string; tariffPriceOptionId?: string; deviceCount?: number; proxyTariffId?: string; singboxTariffId?: string; promoCode?: string; extraOption?: { kind: "traffic" | "devices" | "servers"; productId: string }; asAdditional?: boolean; extendsSecondarySubId?: string; asGift?: boolean; removeExtrasOnActivate?: boolean; replaceTrialSubId?: string }
): Promise<{ paymentId: string; payUrl: string }> {
  return fetchJson("/api/client/cispay/create-payment", { method: "POST", body, token });
}
export async function createParitypayPayment(
  token: string,
  body: { amount?: number; currency?: string; tariffId?: string; tariffPriceOptionId?: string; deviceCount?: number; proxyTariffId?: string; singboxTariffId?: string; promoCode?: string; extraOption?: { kind: "traffic" | "devices" | "servers"; productId: string }; asAdditional?: boolean; extendsSecondarySubId?: string; asGift?: boolean; removeExtrasOnActivate?: boolean; replaceTrialSubId?: string }
): Promise<{ paymentId: string; payUrl: string }> {
  return fetchJson("/api/client/paritypay/create-payment", { method: "POST", body, token });
}
export async function createCloudpaymentsPayment(
  token: string,
  body: { paidTrial?: boolean; amount?: number; currency?: string; tariffId?: string; tariffPriceOptionId?: string; deviceCount?: number; proxyTariffId?: string; singboxTariffId?: string; promoCode?: string; extraOption?: { kind: "traffic" | "devices" | "servers"; productId: string }; asAdditional?: boolean; extendsSecondarySubId?: string; asGift?: boolean; removeExtrasOnActivate?: boolean; replaceTrialSubId?: string }
): Promise<{ paymentId: string; payUrl: string }> {
  return fetchJson("/api/client/cloudpayments/create-payment", { method: "POST", body, token });
}

/** LAVA Business */
export async function createLavaPayment(
  token: string,
  body: { amount?: number; currency?: string; tariffId?: string; tariffPriceOptionId?: string; deviceCount?: number; proxyTariffId?: string; singboxTariffId?: string; promoCode?: string; extraOption?: { kind: "traffic" | "devices" | "servers"; productId: string }; asAdditional?: boolean; extendsSecondarySubId?: string; asGift?: boolean; removeExtrasOnActivate?: boolean; replaceTrialSubId?: string }
): Promise<{ paymentId: string; payUrl: string }> {
  return fetchJson("/api/client/lava/create-payment", { method: "POST", body, token });
}

/** Помечает что онбординг завершён */
export async function completeOnboarding(token: string): Promise<{ message: string }> {
  return fetchJson("/api/client/complete-onboarding", { method: "POST", token });
}

/** Lava.top */
export async function createLavatopPayment(
  token: string,
  body: { amount?: number; currency?: string; tariffId?: string; tariffPriceOptionId?: string; deviceCount?: number; proxyTariffId?: string; singboxTariffId?: string; promoCode?: string; email?: string; offerId?: string; extraOption?: { kind: "traffic" | "devices" | "servers"; productId: string }; asAdditional?: boolean; extendsSecondarySubId?: string; asGift?: boolean; removeExtrasOnActivate?: boolean; replaceTrialSubId?: string }
): Promise<{ paymentId: string; payUrl: string }> {
  return fetchJson("/api/client/lavatop/create-payment", { method: "POST", body, token });
}

/** Обновить профиль */
export async function updateProfile(
  token: string,
  body: { preferredLang?: string; preferredCurrency?: string }
): Promise<unknown> {
  return fetchJson("/api/client/profile", { method: "PATCH", body, token });
}

/** Включить/выключить автопродление */
export async function toggleAutoRenew(
  token: string,
  enabled: boolean
): Promise<{ message: string }> {
  return fetchJson("/api/client/auto-renew", { method: "PATCH", body: { enabled }, token });
}

/** Активировать триал */
export async function activateTrial(token: string): Promise<{ message: string }> {
  return fetchJson("/api/client/trial", { method: "POST", body: {}, token });
}

/** Превью конвертации */
export async function tariffConversionPreview(
  token: string,
  params: { tariffId: string; priceOptionId?: string }
): Promise<{
  willConvert: boolean;
  mode?: "extend" | "convert" | "replace";
  othersToRemove?: number;
  subscription?: { id: string; index: number; tariffName: string | null; expireAt: string | null; isTrial: boolean };
  remainingDays?: number;
  convertedDays?: number;
  purchasedDays?: number;
  totalDays?: number;
  extras?: {
    extraDevices: number;
    extraDevicesMonthlyPrice: number;
    newIncludedDevices: number;
    keep: { totalDevices: number; convertedDays: number; totalDays: number; extraCost?: number };
    drop: { totalDevices: number; convertedDays: number; totalDays: number; extraCost?: number };
  };
}> {
  const q = new URLSearchParams({ tariffId: params.tariffId });
  if (params.priceOptionId) q.set("priceOptionId", params.priceOptionId);
  return fetchJson(`/api/client/tariff-conversion-preview?${q.toString()}`, { token });
}

/** Оплата тарифа балансом */
export async function payByBalance(
  token: string,
  opts: { tariffId?: string; tariffPriceOptionId?: string; deviceCount?: number; proxyTariffId?: string; singboxTariffId?: string; promoCode?: string; extendsSecondarySubId?: string; asAdditional?: boolean; removeExtrasOnActivate?: boolean; replaceTrialSubId?: string }
): Promise<{ message: string; paymentId?: string; newBalance?: number }> {
  return fetchJson("/api/client/payments/balance", { method: "POST", body: opts, token });
}

/** Оплата опции с баланса */
export async function payOptionByBalance(
  token: string,
  args: { kind: "traffic" | "devices" | "servers"; productId: string; targetSubscriptionId?: string }
): Promise<{ message: string; paymentId: string; newBalance: number }> {
  const { kind, productId, targetSubscriptionId } = args;
  return fetchJson("/api/client/payments/balance/option", {
    method: "POST",
    body: { extraOption: { kind, productId }, targetSubscriptionId },
    token,
  });
}

/** Активировать промо-ссылку */
export async function activatePromo(token: string, code: string): Promise<{ message: string }> {
  return fetchJson("/api/client/promo/activate", { method: "POST", body: { code }, token });
}

/** Проверить промокод */
export async function checkPromoCode(token: string, code: string): Promise<{ type: string; discountPercent?: number | null; discountFixed?: number | null; durationDays?: number | null; name: string }> {
  return fetchJson("/api/client/promo-code/check", { method: "POST", body: { code }, token });
}

/** Активировать промокод FREE_DAYS */
export async function activatePromoCode(token: string, code: string): Promise<{ message: string }> {
  return fetchJson("/api/client/promo-code/activate", { method: "POST", body: { code }, token });
}

// - Bot Admin API -

const BOT_ADMIN_BASE = "/api/bot-admin";

export type BotAdminStats = {
  users: { total: number; withRemna: number; newLast7Days: number; newLast30Days: number };
  sales: {
    totalAmount: number;
    totalCount: number;
    last7DaysAmount: number;
    last7DaysCount: number;
    last30DaysAmount: number;
    last30DaysCount: number;
  };
};

export type BotAdminNotificationSettings = {
  notifyBalanceTopup: boolean;
  notifyTariffPayment: boolean;
  notifyNewClient: boolean;
  notifyNewTicket: boolean;
};

export async function getBotAdminStats(telegramId: number): Promise<BotAdminStats> {
  const botToken = process.env.BOT_TOKEN || "";
  const res = await requestWithRetry(`${API_URL}${BOT_ADMIN_BASE}/stats?telegramId=${telegramId}`, {
    headers: { "X-Telegram-Bot-Token": botToken },
  });
  const data = (await res.json().catch(() => ({}))) as BotAdminStats | { message?: string };
  if (!res.ok) {
    const msg = typeof (data as { message?: string }).message === "string" ? (data as { message: string }).message : `HTTP ${res.status}`;
    throw new Error(msg);
  }
  return data as BotAdminStats;
}

export async function getBotAdminNotificationSettings(telegramId: number): Promise<BotAdminNotificationSettings> {
  const botToken = process.env.BOT_TOKEN || "";
  const res = await requestWithRetry(`${API_URL}${BOT_ADMIN_BASE}/notification-settings?telegramId=${telegramId}`, {
    headers: { "X-Telegram-Bot-Token": botToken },
  });
  const data = (await res.json().catch(() => ({}))) as BotAdminNotificationSettings | { message?: string };
  if (!res.ok) {
    const msg = typeof (data as { message?: string }).message === "string" ? (data as { message: string }).message : `HTTP ${res.status}`;
    throw new Error(msg);
  }
  return data as BotAdminNotificationSettings;
}

export async function patchBotAdminNotificationSettings(
  telegramId: number,
  settings: Partial<BotAdminNotificationSettings>
): Promise<BotAdminNotificationSettings> {
  const botToken = process.env.BOT_TOKEN || "";
  const res = await requestWithRetry(`${API_URL}${BOT_ADMIN_BASE}/notification-settings`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json", "X-Telegram-Bot-Token": botToken },
    body: JSON.stringify({ telegramId, ...settings }),
  });
  const data = (await res.json().catch(() => ({}))) as BotAdminNotificationSettings | { message?: string };
  if (!res.ok) {
    const msg = typeof (data as { message?: string }).message === "string" ? (data as { message: string }).message : `HTTP ${res.status}`;
    throw new Error(msg);
  }
  return data as BotAdminNotificationSettings;
}

export type BotAdminClientItem = {
  id: string;
  email: string | null;
  telegramId: string | null;
  telegramUsername: string | null;
  balance: number;
  isBlocked: boolean;
  createdAt: string;
};

export async function getBotAdminClients(
  telegramId: number,
  page: number,
  search?: string
): Promise<{ items: BotAdminClientItem[]; total: number; page: number; limit: number }> {
  const params = new URLSearchParams({ telegramId: String(telegramId), page: String(page), limit: "8" });
  if (search?.trim()) params.set("search", search.trim());
  const botToken = process.env.BOT_TOKEN || "";
  const res = await requestWithRetry(`${API_URL}${BOT_ADMIN_BASE}/clients?${params}`, {
    headers: { "X-Telegram-Bot-Token": botToken },
  });
  const data = (await res.json().catch(() => ({}))) as { items: BotAdminClientItem[]; total: number; page: number; limit: number } | { message?: string };
  if (!res.ok) {
    const msg = typeof (data as { message?: string }).message === "string" ? (data as { message: string }).message : `HTTP ${res.status}`;
    throw new Error(msg);
  }
  return data as { items: BotAdminClientItem[]; total: number; page: number; limit: number };
}

export type BotAdminClient = BotAdminClientItem & {
  preferredLang: string | null;
  preferredCurrency: string | null;
  referralCode: string | null;
  remnawaveUuid: string | null;
  trialUsed: boolean | null;
  blockReason: string | null;
  _count: { referrals: number };
};

export async function getBotAdminClient(telegramId: number, clientId: string): Promise<BotAdminClient> {
  const botToken = process.env.BOT_TOKEN || "";
  const res = await requestWithRetry(`${API_URL}${BOT_ADMIN_BASE}/clients/${encodeURIComponent(clientId)}?telegramId=${telegramId}`, {
    headers: { "X-Telegram-Bot-Token": botToken },
  });
  const data = (await res.json().catch(() => ({}))) as BotAdminClient | { message?: string };
  if (!res.ok) {
    const msg = typeof (data as { message?: string }).message === "string" ? (data as { message: string }).message : `HTTP ${res.status}`;
    throw new Error(msg);
  }
  return data as BotAdminClient;
}

export async function patchBotAdminClientBlock(
  telegramId: number,
  clientId: string,
  isBlocked: boolean,
  blockReason?: string
): Promise<{ ok: boolean; isBlocked: boolean }> {
  const botToken = process.env.BOT_TOKEN || "";
  const res = await requestWithRetry(`${API_URL}${BOT_ADMIN_BASE}/clients/${encodeURIComponent(clientId)}/block`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json", "X-Telegram-Bot-Token": botToken },
    body: JSON.stringify({ telegramId, isBlocked, blockReason }),
  });
  const data = (await res.json().catch(() => ({}))) as { ok: boolean; isBlocked: boolean } | { message?: string };
  if (!res.ok) {
    const msg = typeof (data as { message?: string }).message === "string" ? (data as { message: string }).message : `HTTP ${res.status}`;
    throw new Error(msg);
  }
  return data as { ok: boolean; isBlocked: boolean };
}

export type BotAdminPaymentItem = {
  id: string;
  amount: number;
  currency: string;
  provider: string;
  status: string;
  tariffName: string | null;
  clientEmail: string | null;
  clientTelegramId: string | null;
  clientTelegramUsername: string | null;
  paidAt: string | null;
  createdAt: string;
};

export async function getBotAdminPayments(
  telegramId: number,
  status: "PENDING" | "PAID",
  page: number
): Promise<{ items: BotAdminPaymentItem[]; total: number; page: number; limit: number }> {
  const botToken = process.env.BOT_TOKEN || "";
  const res = await requestWithRetry(
    `${API_URL}${BOT_ADMIN_BASE}/payments?telegramId=${telegramId}&status=${status}&page=${page}&limit=8`,
    { headers: { "X-Telegram-Bot-Token": botToken } }
  );
  const data = (await res.json().catch(() => ({}))) as {
    items: BotAdminPaymentItem[];
    total: number;
    page: number;
    limit: number;
  } | { message?: string };
  if (!res.ok) {
    const msg = typeof (data as { message?: string }).message === "string" ? (data as { message: string }).message : `HTTP ${res.status}`;
    throw new Error(msg);
  }
  return data as { items: BotAdminPaymentItem[]; total: number; page: number; limit: number };
}

export async function patchBotAdminPaymentMarkPaid(telegramId: number, paymentId: string): Promise<unknown> {
  const botToken = process.env.BOT_TOKEN || "";
  const res = await requestWithRetry(`${API_URL}${BOT_ADMIN_BASE}/payments/${encodeURIComponent(paymentId)}/mark-paid`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json", "X-Telegram-Bot-Token": botToken },
    body: JSON.stringify({ telegramId }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const msg = typeof (data as { message?: string }).message === "string" ? (data as { message: string }).message : `HTTP ${res.status}`;
    throw new Error(msg);
  }
  return data;
}

export async function getBotAdminBroadcastCount(telegramId: number): Promise<{ withTelegram: number; withEmail: number }> {
  const botToken = process.env.BOT_TOKEN || "";
  const res = await requestWithRetry(`${API_URL}${BOT_ADMIN_BASE}/broadcast/count?telegramId=${telegramId}`, {
    headers: { "X-Telegram-Bot-Token": botToken },
  });
  const data = (await res.json().catch(() => ({}))) as { withTelegram: number; withEmail: number } | { message?: string };
  if (!res.ok) {
    const msg = typeof (data as { message?: string }).message === "string" ? (data as { message: string }).message : `HTTP ${res.status}`;
    throw new Error(msg);
  }
  return data as { withTelegram: number; withEmail: number };
}

export async function postBotAdminBroadcast(
  telegramId: number,
  message: string,
  channel: "telegram" | "email" | "both",
  photoFileId?: string,
  buttonText?: string,
  buttonUrl?: string
): Promise<{ ok: boolean; sentTelegram: number; sentEmail: number; failedTelegram: number; failedEmail: number; errors: string[] }> {
  const botToken = process.env.BOT_TOKEN || "";
  const res = await requestWithRetry(`${API_URL}${BOT_ADMIN_BASE}/broadcast`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Telegram-Bot-Token": botToken },
    body: JSON.stringify({ telegramId, message, channel, photoFileId: photoFileId ?? undefined, buttonText: buttonText ?? undefined, buttonUrl: buttonUrl ?? undefined }),
  });
  const data = (await res.json().catch(() => ({}))) as {
    ok: boolean;
    sentTelegram: number;
    sentEmail: number;
    failedTelegram: number;
    failedEmail: number;
    errors: string[];
  } | { message?: string };
  if (!res.ok) {
    const msg = typeof (data as { message?: string }).message === "string" ? (data as { message: string }).message : `HTTP ${res.status}`;
    throw new Error(msg);
  }
  return data as { ok: boolean; sentTelegram: number; sentEmail: number; failedTelegram: number; failedEmail: number; errors: string[] };
}

export async function patchBotAdminClientBalance(telegramId: number, clientId: string, amount: number): Promise<{ ok: boolean; newBalance: number }> {
  const botToken = process.env.BOT_TOKEN || "";
  const res = await requestWithRetry(`${API_URL}${BOT_ADMIN_BASE}/clients/${encodeURIComponent(clientId)}/balance`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json", "X-Telegram-Bot-Token": botToken },
    body: JSON.stringify({ telegramId, amount }),
  });
  const data = (await res.json().catch(() => ({}))) as { ok: boolean; newBalance: number } | { message?: string };
  if (!res.ok) {
    const msg = typeof (data as { message?: string }).message === "string" ? (data as { message: string }).message : `HTTP ${res.status}`;
    throw new Error(msg);
  }
  return data as { ok: boolean; newBalance: number };
}

export async function postBotAdminClientRemnaRevoke(telegramId: number, clientId: string): Promise<unknown> {
  const botToken = process.env.BOT_TOKEN || "";
  const res = await requestWithRetry(`${API_URL}${BOT_ADMIN_BASE}/clients/${encodeURIComponent(clientId)}/remna/revoke-subscription`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Telegram-Bot-Token": botToken },
    body: JSON.stringify({ telegramId }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(typeof (data as { message?: string }).message === "string" ? (data as { message: string }).message : `HTTP ${res.status}`);
  return data;
}

export async function postBotAdminClientRemnaDisable(telegramId: number, clientId: string): Promise<unknown> {
  const botToken = process.env.BOT_TOKEN || "";
  const res = await requestWithRetry(`${API_URL}${BOT_ADMIN_BASE}/clients/${encodeURIComponent(clientId)}/remna/disable`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Telegram-Bot-Token": botToken },
    body: JSON.stringify({ telegramId }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(typeof (data as { message?: string }).message === "string" ? (data as { message: string }).message : `HTTP ${res.status}`);
  return data;
}

export async function postBotAdminClientRemnaEnable(telegramId: number, clientId: string): Promise<unknown> {
  const botToken = process.env.BOT_TOKEN || "";
  const res = await requestWithRetry(`${API_URL}${BOT_ADMIN_BASE}/clients/${encodeURIComponent(clientId)}/remna/enable`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Telegram-Bot-Token": botToken },
    body: JSON.stringify({ telegramId }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(typeof (data as { message?: string }).message === "string" ? (data as { message: string }).message : `HTTP ${res.status}`);
  return data;
}

export async function postBotAdminClientRemnaResetTraffic(telegramId: number, clientId: string): Promise<unknown> {
  const botToken = process.env.BOT_TOKEN || "";
  const res = await requestWithRetry(`${API_URL}${BOT_ADMIN_BASE}/clients/${encodeURIComponent(clientId)}/remna/reset-traffic`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Telegram-Bot-Token": botToken },
    body: JSON.stringify({ telegramId }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(typeof (data as { message?: string }).message === "string" ? (data as { message: string }).message : `HTTP ${res.status}`);
  return data;
}

export type BotAdminSquadItem = { uuid: string; name: string };

export async function getBotAdminRemnaSquadsInternal(telegramId: number): Promise<{ items: BotAdminSquadItem[] }> {
  const botToken = process.env.BOT_TOKEN || "";
  const res = await requestWithRetry(`${API_URL}${BOT_ADMIN_BASE}/remna/squads/internal?telegramId=${telegramId}`, {
    headers: { "X-Telegram-Bot-Token": botToken },
  });
  const data = (await res.json().catch(() => ({}))) as { items: BotAdminSquadItem[] } | { message?: string };
  if (!res.ok) {
    const msg = typeof (data as { message?: string }).message === "string" ? (data as { message: string }).message : `HTTP ${res.status}`;
    throw new Error(msg);
  }
  return data as { items: BotAdminSquadItem[] };
}

export async function getBotAdminClientRemna(telegramId: number, clientId: string): Promise<{ remnaUuid: string; activeInternalSquads: string[] }> {
  const botToken = process.env.BOT_TOKEN || "";
  const res = await requestWithRetry(
    `${API_URL}${BOT_ADMIN_BASE}/clients/${encodeURIComponent(clientId)}/remna?telegramId=${telegramId}`,
    { headers: { "X-Telegram-Bot-Token": botToken } }
  );
  const data = (await res.json().catch(() => ({}))) as { remnaUuid: string; activeInternalSquads: string[] } | { message?: string };
  if (!res.ok) {
    const msg = typeof (data as { message?: string }).message === "string" ? (data as { message: string }).message : `HTTP ${res.status}`;
    throw new Error(msg);
  }
  return data as { remnaUuid: string; activeInternalSquads: string[] };
}

export async function postBotAdminClientRemnaSquadAdd(telegramId: number, clientId: string, squadUuid: string): Promise<{ ok: boolean; activeInternalSquads: string[] }> {
  const botToken = process.env.BOT_TOKEN || "";
  const res = await requestWithRetry(`${API_URL}${BOT_ADMIN_BASE}/clients/${encodeURIComponent(clientId)}/remna/squads/add`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Telegram-Bot-Token": botToken },
    body: JSON.stringify({ telegramId, squadUuid }),
  });
  const data = (await res.json().catch(() => ({}))) as { ok: boolean; activeInternalSquads: string[] } | { message?: string };
  if (!res.ok) {
    const msg = typeof (data as { message?: string }).message === "string" ? (data as { message: string }).message : `HTTP ${res.status}`;
    throw new Error(msg);
  }
  return data as { ok: boolean; activeInternalSquads: string[] };
}

export async function postBotAdminClientRemnaSquadRemove(telegramId: number, clientId: string, squadUuid: string): Promise<{ ok: boolean; activeInternalSquads: string[] }> {
  const botToken = process.env.BOT_TOKEN || "";
  const res = await requestWithRetry(`${API_URL}${BOT_ADMIN_BASE}/clients/${encodeURIComponent(clientId)}/remna/squads/remove`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Telegram-Bot-Token": botToken },
    body: JSON.stringify({ telegramId, squadUuid }),
  });
  const data = (await res.json().catch(() => ({}))) as { ok: boolean; activeInternalSquads: string[] } | { message?: string };
  if (!res.ok) {
    const msg = typeof (data as { message?: string }).message === "string" ? (data as { message: string }).message : `HTTP ${res.status}`;
    throw new Error(msg);
  }
  return data as { ok: boolean; activeInternalSquads: string[] };
}

// - Gift / Secondary Subscriptions API -

/** Купить дополнительную подписку (оплата балансом) */
export async function buyGiftSubscription(
  token: string,
  body: { tariffId: string; tariffPriceOptionId?: string; extraDevices?: number }
): Promise<{ message: string; subscriptionId: string; subscriptionIndex: number }> {
  return fetchJson("/api/client/gift/buy", { method: "POST", body, token });
}

/** Список дополнительных подписок клиента */
export async function getGiftSubscriptions(
  token: string
): Promise<{ subscriptions: { id: string; remnawaveUuid: string | null; subscriptionIndex: number | null; giftStatus: string | null; ownerId: string }[] }> {
  return fetchJson("/api/client/gift/subscriptions", { token });
}

/** Создать подарочный код */
export async function createGiftCode(
  token: string,
  body: { subscriptionId: string; giftMessage?: string }
): Promise<{
  message: string;
  code: string;
  expiresAt: string;
  tariffName: string | null;
  durationDays: number | null;
  trafficLimitBytes: number | null;
}> {
  return fetchJson("/api/client/gift/create-code", { method: "POST", body, token });
}

/** Активировать подарочный код */
export async function redeemGiftCode(
  token: string,
  code: string
): Promise<{
  message: string;
  subscriptionId: string;
  subscriptionIndex: number;
  giftMessage: string | null;
  creatorTelegramId: string | null;
  tariffName: string | null;
  durationDays: number | null;
  trafficLimitBytes: number | null;
  subscriptionUrl: string | null;
  tariffPrice: number | null;
  tariffCurrency: string | null;
}> {
  return fetchJson("/api/client/gift/redeem", { method: "POST", body: { code }, token });
}

/** Отменить подарочный код */
export async function cancelGiftCode(
  token: string,
  codeOrId: string
): Promise<{ message: string }> {
  return fetchJson("/api/client/gift/cancel/" + encodeURIComponent(codeOrId), { method: "DELETE", token });
}

/** получить активный подарочный код для подписки */
export async function getActiveGiftCodeForSubscription(
  token: string,
  secondarySubId: string,
): Promise<{ code: string; expiresAt: string; tariffName: string | null; subscriptionId: string }> {
  return fetchJson("/api/client/gift/active-code/" + encodeURIComponent(secondarySubId), { token });
}

/** Список подарочных кодов клиента */
export async function getGiftCodes(
  token: string
): Promise<{ codes: { id: string; code: string; status: string; expiresAt: string; createdAt: string; redeemedAt: string | null; subscriptionId: string; giftMessage: string | null }[] }> {
  return fetchJson("/api/client/gift/codes", { token });
}

/** Активировать подписку на себя */
export async function activateGiftForSelf(
  token: string,
  subscriptionId: string
): Promise<{ message: string; subscriptionId: string }> {
  return fetchJson("/api/client/gift/activate-self", { method: "POST", body: { subscriptionId }, token });
}

/** Удалить дополнительную подписку */
export async function deleteGiftSubscription(
  token: string,
  subscriptionId: string
): Promise<{ message: string }> {
  return fetchJson("/api/client/gift/subscription/" + encodeURIComponent(subscriptionId), { method: "DELETE", token });
}

/** URL подписки для вторичного аккаунта */
export async function getGiftSubscriptionUrl(
  token: string,
  subscriptionId: string
): Promise<{ uuid: string }> {
  return fetchJson("/api/client/gift/subscription-url/" + encodeURIComponent(subscriptionId), { token });
}

// - My subscriptions (root + secondary) -

export type SubscriptionListItem = {
  type: "root" | "secondary";
  id: string;
  subscriptionIndex: number | null;
  subscription: unknown;
  tariffDisplayName: string;
  remnawaveUuid: string | null;
  tariffId: string | null;
  trialId: string | null;
  autoRenewEnabled?: boolean;
  tariffMenuEmoji?: string | null;
  extraDevices?: number;
  extraDevicesMonthlyPrice?: number;
  convertTariffIds?: string[];
  trialName?: string | null;
  trialConvertEnabled?: boolean;
  trialConvertAllTariffs?: boolean;
  isBanned?: boolean;
  banReason?: string | null;
  bannedUntil?: string | null;
  isOfflineSnapshot?: boolean;
};

/** Убрать ВСЕ доп. устройства с подписки */
export async function removeExtraDevices(
  token: string,
  subType: "root" | "secondary",
  subId: string,
): Promise<{ ok: boolean; extraDevicesRemoved: number; hwidKicked: number; newDeviceLimit: number }> {
  return fetchJson(`/api/client/subscription/${subType}/${subId}/remove-extra-devices`, {
    method: "POST",
    token,
  });
}

export async function getAllSubscriptions(
  token: string
): Promise<{ items: SubscriptionListItem[]; remnaAvailable?: boolean }> {
  return fetchJson("/api/client/subscription/all", { token });
}

/** pre-check кулдауна продления */
export async function checkSubscriptionCooldown(
  token: string,
  subscriptionId: string,
): Promise<{ blocked: false } | { blocked: true; daysLeft: number; message: string; tariffName: string; cooldownDays: number; nextAvailableAt: string }> {
  return fetchJson(`/api/client/subscription/${encodeURIComponent(subscriptionId)}/cooldown`, { token });
}

/** batch-проверка для списка подписок */
export async function checkSubscriptionsCooldownBatch(
  token: string,
  ids: string[],
): Promise<{ items: Array<{ subscriptionId: string; blocked: boolean; daysLeft?: number; message?: string; tariffName?: string; cooldownDays?: number }> }> {
  return fetchJson("/api/client/subscriptions/cooldown-check", { token, method: "POST", body: { ids } });
}

export type BotTermsDocument = { kind: string; url: string; title?: string | null };

export type BotTermsStatus = {
  required: boolean;
  accepted: boolean;
  documents: BotTermsDocument[];
  version: string;
  completed: boolean;
  pendingStart: string | null;
};

export function getBotTerms(telegramId: number, pendingStart?: string): Promise<BotTermsStatus> {
  return fetchJson("/api/bot/terms/status", { method: "POST", body: { telegramId: String(telegramId), pendingStart } });
}

export async function acceptBotTerms(telegramId: number, version: string): Promise<BotTermsStatus> {
  const response = await requestWithRetry(`${API_URL}/api/bot/terms/accept`, {
    method: "POST", headers: getHeaders(), body: JSON.stringify({ telegramId: String(telegramId), version }),
  });
  if (response.status === 409) return getBotTerms(telegramId);
  if (!response.ok) throw new Error("Не удалось сохранить согласие");
  return response.json() as Promise<BotTermsStatus>;
}

export function createStarsPayment(token: string, body: Parameters<typeof createCryptopayPayment>[1]): Promise<{ paymentId: string; payUrl: string; starsAmount: number }> {
  return fetchJson("/api/client/telegram-stars/create-payment", { method: "POST", token, body });
}
export type StarsReceipt = { paymentId: string; telegramId: string; currency: string; totalAmount: number; chargeId?: string; checkoutId?: string };
export async function starsCheckout(body: StarsReceipt): Promise<{ ok: boolean }> {
  const response = await requestWithRetry(`${API_URL}/api/bot/stars/checkout`, { method: "POST", headers: getHeaders(), body: JSON.stringify(body) });
  if (!response.ok) throw new Error("Платёж не подтверждён");
  return response.json();
}
export function starsPaid(body: StarsReceipt): Promise<{ ok: boolean; delivery: string }> {
  return fetchJson("/api/bot/stars/paid", { method: "POST", body });
}

export function starsRefunded(body: StarsReceipt): Promise<{ ok: boolean }> {
  return fetchJson("/api/bot/stars/refunded", { method: "POST", body });
}

export async function getBotRuntimeConfig(): Promise<RuntimeConfig> {
  const response = await requestWithRetry(`${API_URL}/api/bot/runtime`, {
    headers: { "X-Bot-Internal-Auth": internalBotCredential((process.env.BOT_TOKEN || "").trim()) },
  });
  if (!response.ok) throw new Error("Bot runtime configuration unavailable");
  return response.json() as Promise<RuntimeConfig>;
}

export interface BotBootstrapData {
  cloudTrialAvailable: boolean;
  client: {
    id: string;
    email?: string | null;
    telegramId?: string | null;
    telegramUsername?: string | null;
    preferredLang: string;
    preferredCurrency: string;
    balance: number;
    referralCode?: string | null;
    referralPercent?: number | null;
    trialUsed?: boolean;
    autoRenewEnabled?: boolean;
    currentTariffId?: string | null;
    currentTariff?: { id: string; name: string; categoryId: string | null } | null;
    yookassaPaymentMethodTitle?: string | null;
    personalDiscountPercent?: number | null;
    onboardingCompleted?: boolean;
  };
  subscription: {
    subscription: unknown;
    tariffDisplayName?: string | null;
    isTrial?: boolean;
    trialName?: string | null;
    trialConvertEnabled?: boolean;
    isBanned?: boolean;
    banReason?: string | null;
    message?: string;
  };
  allSubscriptions: {
    items: SubscriptionListItem[];
  };
  availableTrials: {
    items: { id: string; name: string; price?: number; tariffId: string; tariffName: string | null; durationDays: number; description: string | null; sortOrder: number }[];
    hasAnyEnabled: boolean;
  };
}

/** Единый запрос для главного меню и старта: me + subscription + allSubscriptions + trials */
export async function getBotBootstrap(token: string): Promise<BotBootstrapData> {
  return fetchJson("/api/client/bot-bootstrap", { token });
}

export type CloudCheckoutQuote = { product: string; amount: number; currency: string; recurring: boolean; requiredRecurring: boolean; terms: string; receiptRequired: boolean; revision: string };
export const cloudCheckoutQuote = (token: string, id: string) => fetchJson<CloudCheckoutQuote>(`/api/client/cloudpayments/checkout/${encodeURIComponent(id)}`, { token });
export const cloudHostedCheckout = (token: string, id: string, body: { revision: string; recurring: boolean; email?: string }) => fetchJson<{ payUrl: string }>(`/api/client/cloudpayments/checkout/${encodeURIComponent(id)}/hosted`, { method: "POST", token, body });
export type CloudAgreement = { id: string; state: string; amount: number; currency: string; periodDays: number; nextChargeAt: string | null; trialEndsAt: string | null };
export const cloudSubscriptions = (token: string) => fetchJson<{ subscriptions: CloudAgreement[] }>("/api/client/cloudpayments/subscriptions", { token });
export const cloudCancel = (token: string, id: string) => fetchJson<{ ok: boolean }>(`/api/client/cloudpayments/subscriptions/${encodeURIComponent(id)}/cancel`, { method: "POST", token });

export async function linkEmail(token: string, email: string, verify: boolean): Promise<{ message: string }> {
  return fetchJson(verify ? "/api/client/link-email-request" : "/api/client/link-email-direct", {
    token, method: "POST", body: JSON.stringify({ email }), retries: 0,
  });
}
