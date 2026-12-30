/**
 * dsh-yuki-balance — Host half.
 *
 * Polls the billing endpoints of the configured LLM providers and serves one
 * read-only JSON snapshot to the browser half. Provider facts (key limit,
 * account balance) come from the billing endpoints; per-call costs come from
 * the host ledger in `host/cost-accounting.js`, which records each assistant message
 * and purpose-tagged auxiliary LLM call into the Session log.
 *
 * Secrets never leave this process: the snapshot carries money figures and a
 * model price, never a credential. The route answers loopback peers only by
 * default, because the transport binds a local port and any non-loopback bind
 * would otherwise publish account balances to the network.
 *
 * @module dsh-yuki-balance
 */

import {
  catalogCandidates,
  moonshotPriceAt,
  openAiApiPriceAt,
  perMillionFromPricing,
  selectPresetEndpoint,
  zaiPriceAt,
} from './host/cost-model.js';
import { createCostRuntime } from './host/cost-accounting.js';

/** Cordis plugin name, used by the loader row. */
export const name = 'dsh-yuki-balance';

/** The Web carrier is the plugin's only hard dependency; every domain service is optional. */
export const inject = ['webServer'];

/**
 * Route the browser half polls. Distinctive so it cannot collide with a
 * shell route, and frozen at the standalone plugin's path: the browser half
 * and the helpers in `scripts/` spell it.
 */
const DEFAULT_PATH = '/__dsh_provider_budget/snapshot';

/**
 * Provider accounts polled by default. The profile needs no configuration for
 * the credential references its inference routes use; a user with other routes
 * replaces this table through the row's `config.accounts`.
 */
const DEFAULT_ACCOUNTS = {
  openrouter: {
    kind: 'openrouter',
    label: 'OpenRouter',
    apiKeyEnv: 'OPENROUTER_API_KEY',
    baseURL: 'https://openrouter.ai/api/v1',
    catalogURL: 'https://openrouter.ai/api/v1/models',
    presetsURL: 'https://openrouter.ai/api/v1/presets',
  },
  deepseek: {
    kind: 'deepseek',
    label: 'DeepSeek',
    apiKeyEnv: 'DEEPSEEK_API_KEY',
    baseURL: 'https://api.deepseek.com',
    balancePath: '/user/balance',
  },
  'openai-api': {
    kind: 'openai-api',
    label: 'OpenAI API',
    apiKeyEnv: 'OPENAI_API_KEY',
    baseURL: 'https://api.openai.com/v1',
    // Pricing and cost attribution only. Its credit-grant balance is not
    // readable through an inference key, so omit it from the public balance
    // card and sidebar data instead of drawing a permanent placeholder.
    hidden: true,
  },
  zai: {
    kind: 'zai',
    label: 'Z.AI',
    apiKeyEnv: 'ZAI_API_KEY',
    baseURL: 'https://api.z.ai',
    // Z.AI reports a spendable balance, not a per-key cap.
    balancePath: '/api/biz/account/query-customer-account-report',
    currency: 'USD',
  },
  moonshotai: {
    kind: 'moonshot',
    label: 'Kimi',
    apiKeyEnv: 'MOONSHOTAI_API_KEY',
    baseURL: 'https://api.moonshot.ai',
    // Moonshot prepays inference credit and publishes no per-key cap; the
    // balance endpoint answers available, voucher and cash amounts.
    balancePath: '/v1/users/me/balance',
    currency: 'USD',
  },
};

/**
 * Provider route → account. A route is an llm adapter registration name, and
 * two routes of one provider share one credential, so both OpenRouter routes
 * of the shipped profile point at the same account.
 */
const DEFAULT_ROUTES = {
  openrouter: 'openrouter',
  'openrouter-pinned': 'openrouter',
  deepseek: 'deepseek',
  'deepseek-official': 'deepseek',
  'openai-api': 'openai-api',
  zai: 'zai',
  moonshotai: 'moonshotai',
};

/** Defaults for the row config; every field may be overridden in cordis.patch.yml. */
function normalizeConfig(raw) {
  const source = raw !== null && typeof raw === 'object' ? raw : {};
  const accountSource =
    source.accounts !== null && typeof source.accounts === 'object' ? source.accounts : DEFAULT_ACCOUNTS;
  const accounts = {};
  for (const [id, value] of Object.entries(accountSource)) {
    if (value === null || typeof value !== 'object') continue;
    accounts[id] = { ...(DEFAULT_ACCOUNTS[id] ?? {}), ...value, id };
  }
  const routes = {};
  for (const [route, account] of Object.entries({
    ...DEFAULT_ROUTES,
    ...(source.routes !== null && typeof source.routes === 'object' ? source.routes : {}),
  })) {
    if (typeof account === 'string' && account.length > 0) routes[route] = account;
  }
  return {
    path: typeof source.path === 'string' && source.path.startsWith('/') ? source.path : DEFAULT_PATH,
    refreshMs: positiveInt(source.refreshMs, 60_000),
    clientRefreshMs: positiveInt(source.clientRefreshMs, 5_000),
    catalogRefreshMs: positiveInt(source.catalogRefreshMs, 600_000),
    timeoutMs: positiveInt(source.timeoutMs, 8_000),
    allowNonLoopback: source.allowNonLoopback === true,
    accounts,
    routes,
    prices: source.prices !== null && typeof source.prices === 'object' ? source.prices : {},
    recordCosts: source.recordCosts !== false,
    backfillLive: source.backfillLive !== false,
    openRouterReportedCost: source.openRouterReportedCost !== false,
    conservativeReportedMax: source.conservativeReportedMax === true,
    backfillReportedCost: source.backfillReportedCost !== false,
    backfillLimit: positiveInt(source.backfillLimit, 2000),
    repriceUnpriced: source.repriceUnpriced !== false,
  };
}

/** Clamp an integer config field to a positive value. */
function positiveInt(value, fallback) {
  return Number.isSafeInteger(value) && value > 0 ? value : fallback;
}

/** A number from a provider payload: finite numbers and numeric strings only. */
function numberOrNull(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

/** Round a money delta to micro-dollars so float noise does not surface as 8.199999. */
function money(value) {
  return value === null ? null : Math.round(value * 1e6) / 1e6;
}

/** Strip trailing slashes so endpoint joins stay predictable. */
function trimSlash(value) {
  return String(value).replace(/\/+$/u, '');
}

/** Whether a socket address is the local loopback (IPv4, IPv6, or its mapped form). */
function isLoopbackAddress(address) {
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1';
}

/** A short, non-secret description of a failed provider call. */
function describeError(error) {
  if (error instanceof Error) {
    const message = error.message.length > 240 ? `${error.message.slice(0, 240)}…` : error.message;
    return { code: error.code ?? 'request-failed', message };
  }
  return { code: 'request-failed', message: String(error) };
}

/** Whether an error is a management-key rejection rather than a transport failure. */
function isForbidden(error) {
  return error !== null && typeof error === 'object' && error.status === 403;
}

/**
 * GET one JSON document with a bounded timeout and caller cancellation.
 * Never logs or returns credentials: only the parsed body or a described error.
 */
async function getJson(url, headers, options) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('timeout')), options.timeoutMs);
  const detach = () => controller.abort(options.signal?.reason);
  options.signal?.addEventListener('abort', detach, { once: true });
  try {
    const response = await fetch(url, {
      method: 'GET',
      headers: { accept: 'application/json', ...headers },
      signal: controller.signal,
      redirect: 'follow',
    });
    const text = await response.text();
    let body = null;
    try {
      body = text === '' ? null : JSON.parse(text);
    } catch {
      body = null;
    }
    if (!response.ok) {
      const detail =
        body?.error?.message ?? body?.message ?? (text === '' ? `HTTP ${response.status}` : text.slice(0, 160));
      const error = new Error(`${response.status}: ${detail}`);
      error.status = response.status;
      error.code = response.status === 401 || response.status === 403 ? 'not-authorized' : 'provider-error';
      throw error;
    }
    return body;
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener('abort', detach);
  }
}

/**
 * Resolve one account's credential through the harness credential seam, with
 * the process environment as the documented ambient fallback.
 * @param ctx - plugin context.
 * @param account - normalized account entry.
 * @returns the secret, or undefined when unconfigured. Never logged.
 */
async function resolveApiKey(ctx, account) {
  const reference = account.apiKeyEnv;
  if (typeof reference !== 'string' || reference === '') {
    return { reason: 'this account names no apiKeyEnv' };
  }
  let reason = 'the credentials service is not mounted';
  const credentials = ctx.get('credentials');
  if (credentials !== undefined) {
    try {
      const hit = await credentials.resolve(reference);
      if (hit !== undefined && typeof hit.value === 'string' && hit.value !== '') return { value: hit.value };
      reason = 'the credential reference resolved to no value';
      const describe = typeof credentials.describe === 'function' ? await credentials.describe(reference) : undefined;
      if (describe !== undefined && describe !== null) {
        reason += describe.configured === true ? ` (configured, source ${String(describe.source)})` : ' (unconfigured)';
      }
    } catch (error) {
      reason = `credentials.resolve failed: ${error instanceof Error ? error.message : String(error)}`;
    }
  }
  const ambient = process.env[reference];
  if (typeof ambient === 'string' && ambient !== '') return { value: ambient };
  return { reason };
}

/** Name of the UTC weekday used by OpenRouter's time-of-day price windows. */
const WEEKDAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];

/**
 * One window bound in hours. The catalog publishes these as hours (`4`) and
 * as hundredths of an hour (`400`) in different entries; both normalize here.
 * An `end` of 0 means midnight and is handled by the wrapping comparison.
 */
function utcHour(value, fallback) {
  const raw = numberOrNull(value);
  if (raw === null) return fallback;
  return raw > 24 ? raw / 100 : raw;
}

/**
 * Pick the price that applies right now. OpenRouter publishes per-token USD
 * prices with optional UTC day/hour overrides, so a catalog entry can be
 * cheaper at the time the tokens were actually spent.
 * @param pricing - raw catalog `pricing` object.
 * @param now - epoch milliseconds used to select the window.
 * @returns per-token prices, or null when the entry carries no token prices.
 */
function effectivePricing(pricing, now) {
  if (pricing === null || typeof pricing !== 'object') return null;
  const base = {
    prompt: numberOrNull(pricing.prompt),
    completion: numberOrNull(pricing.completion),
    cacheRead: numberOrNull(pricing.input_cache_read),
    cacheWrite: numberOrNull(pricing.input_cache_write),
  };
  const at = new Date(now);
  const day = WEEKDAYS[at.getUTCDay()];
  const hour = at.getUTCHours();
  const overrides = Array.isArray(pricing.overrides) ? pricing.overrides : [];
  for (const override of overrides) {
    if (override === null || typeof override !== 'object') continue;
    const days = Array.isArray(override.utc_days) ? override.utc_days : null;
    if (days !== null && !days.includes(day)) continue;
    const start = utcHour(override.utc_start, 0);
    const end = utcHour(override.utc_end, 24);
    const inWindow = end > start ? hour >= start && hour < end : hour >= start || hour < end;
    if (!inWindow) continue;
    return {
      prompt: numberOrNull(override.prompt) ?? base.prompt,
      completion: numberOrNull(override.completion) ?? base.completion,
      cacheRead: numberOrNull(override.input_cache_read) ?? base.cacheRead,
      cacheWrite: numberOrNull(override.input_cache_write) ?? base.cacheWrite,
    };
  }
  return base.prompt === null && base.completion === null ? null : base;
}

/**
 * DeepSeek model ids billed at each published tier. The legacy Flash names are
 * still accepted by the official API and are billed at the Flash price.
 */
const DEEPSEEK_TIERS = {
  'deepseek-flash': 'flash',
  'deepseek-v4-flash': 'flash',
  'deepseek-v4-flash-vision-exp': 'flash',
  'deepseek-v4-pro': 'pro',
  'deepseek-pro': 'pro',
};

/** Published DeepSeek prices, USD per 1M tokens (cache-miss input, cache-hit input, output). */
const DEEPSEEK_PRICES = {
  flash: {
    peak: { prompt: 0.3, completion: 1.2, cacheRead: 0.006 },
    offPeak: { prompt: 0.15, completion: 0.6, cacheRead: 0.003 },
  },
  pro: {
    peak: { prompt: 1.32, completion: 3.96, cacheRead: 0.044 },
    offPeak: { prompt: 0.66, completion: 1.98, cacheRead: 0.022 },
  },
};

/**
 * DeepSeek's peak window: 01:00-04:00 and 06:00-10:00 UTC, Monday-Friday.
 * Chinese public holidays are off-peak but are not published as data, so a
 * holiday is priced as a weekday.
 * @param now - epoch milliseconds.
 * @returns true while the peak rate applies.
 */
function isDeepSeekPeak(now) {
  const at = new Date(now);
  const day = at.getUTCDay();
  if (day === 0 || day === 6) return false;
  const hour = at.getUTCHours();
  return (hour >= 1 && hour < 4) || (hour >= 6 && hour < 10);
}

/**
 * Parse the browser's route list: a JSON array of `[provider, model]` pairs.
 * Only used to look up prices, so every entry is validated and the count is
 * capped instead of trusted.
 * @param raw - the `routes` query parameter, or null.
 * @returns validated pairs.
 */
function parseRoutes(raw) {
  if (typeof raw !== 'string' || raw === '') return [];
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const routes = [];
  for (const entry of parsed.slice(0, 32)) {
    if (!Array.isArray(entry) || entry.length !== 2) continue;
    const [provider, model] = entry;
    if (typeof provider !== 'string' || typeof model !== 'string') continue;
    if (provider === '' || model === '' || provider.length > 200 || model.length > 300) continue;
    routes.push([provider, model]);
  }
  return routes;
}

/** Build the snapshot's price shape from a per-million row in its currency. */
function priceFromMillion(perMillion, source, updatedAt, currency = 'USD') {
  const perToken = {};
  for (const [key, value] of Object.entries(perMillion)) {
    perToken[key] = value === null || value === undefined ? null : value / 1e6;
  }
  return { perToken, perMillion, currency, source, updatedAt };
}

/** Read OpenRouter's per-key limits, spend, and (when permitted) account credits. */
async function readOpenRouterAccount(ctx, account, config, signal) {
  const resolved = await resolveApiKey(ctx, account);
  if (resolved.value === undefined) {
    return { ok: false, error: { code: 'no-credential', message: `${account.apiKeyEnv}: ${resolved.reason}` } };
  }
  const apiKey = resolved.value;
  const base = trimSlash(account.baseURL);
  const headers = { authorization: `Bearer ${apiKey}` };
  const keyBody = await getJson(`${base}/key`, headers, { timeoutMs: config.timeoutMs, signal });
  const data = keyBody?.data !== null && typeof keyBody?.data === 'object' ? keyBody.data : {};
  let balance = null;
  let note = null;
  try {
    const creditsBody = await getJson(`${base}/credits`, headers, { timeoutMs: config.timeoutMs, signal });
    const totalCredits = numberOrNull(creditsBody?.data?.total_credits);
    const totalUsage = numberOrNull(creditsBody?.data?.total_usage);
    if (totalCredits !== null && totalUsage !== null) {
      balance = {
        amount: money(totalCredits - totalUsage),
        purchased: totalCredits,
        used: totalUsage,
      };
    }
  } catch (error) {
    // `/credits` needs a management key; an inference key answers 403 and the
    // key limit below still describes what the next request can spend.
    note = isForbidden(error)
      ? { code: 'management-key-required', message: 'Account credits need an OpenRouter management key' }
      : describeError(error);
  }
  const budget = data.effective_budget;
  return {
    ok: true,
    currency: 'USD',
    key: {
      // The provider's `label` is a masked key fragment; it is credential
      // material, so the snapshot carries limits only.
      limit: numberOrNull(data.limit),
      remaining: numberOrNull(data.limit_remaining),
      reset: typeof data.limit_reset === 'string' ? data.limit_reset : null,
      unlimited: numberOrNull(data.limit) === null,
    },
    balance,
    usage: {
      allTime: numberOrNull(data.usage),
      daily: numberOrNull(data.usage_daily),
      weekly: numberOrNull(data.usage_weekly),
      monthly: numberOrNull(data.usage_monthly),
    },
    budget:
      budget !== null && typeof budget === 'object'
        ? {
            scope: typeof budget.scope === 'string' ? budget.scope : null,
            limit: numberOrNull(budget.limit_usd),
            remaining: numberOrNull(budget.remaining_usd),
            spend: numberOrNull(budget.spend_usd),
            resetsAt: typeof budget.resets_at === 'string' ? budget.resets_at : null,
          }
        : null,
    freeTier: data.is_free_tier === true,
    note,
  };
}

/** Read a DeepSeek API key's balance (the console reports no per-key limit). */
async function readDeepSeekAccount(ctx, account, config, signal) {
  const resolved = await resolveApiKey(ctx, account);
  if (resolved.value === undefined) {
    return { ok: false, error: { code: 'no-credential', message: `${account.apiKeyEnv}: ${resolved.reason}` } };
  }
  const apiKey = resolved.value;
  let origin;
  try {
    origin = new URL(account.baseURL).origin;
  } catch {
    origin = 'https://api.deepseek.com';
  }
  const path = typeof account.balancePath === 'string' ? account.balancePath : '/user/balance';
  const body = await getJson(`${origin}${path}`, { authorization: `Bearer ${apiKey}` }, {
    timeoutMs: config.timeoutMs,
    signal,
  });
  const infos = Array.isArray(body?.balance_infos) ? body.balance_infos : [];
  const chosen = infos.find((entry) => entry?.currency === 'USD') ?? infos[0] ?? null;
  const total = numberOrNull(chosen?.total_balance);
  return {
    ok: true,
    currency: typeof chosen?.currency === 'string' ? chosen.currency : 'USD',
    key: null,
    balance:
      total === null
        ? null
        : {
            amount: money(total),
            granted: numberOrNull(chosen?.granted_balance),
            toppedUp: numberOrNull(chosen?.topped_up_balance),
            available: body?.is_available === true,
          },
    usage: null,
    budget: null,
    freeTier: false,
    note: null,
  };
}

/**
 * Read a Z.AI pay-as-you-go key's balance and reported spend. Z.AI's console
 * publishes no per-key limit; the customer-account report carries the
 * available balance and the all-time spend. Its API answers HTTP 200 for some
 * failures, so the body's `success` flag is the error signal.
 */
async function readZaiAccount(ctx, account, config, signal) {
  const resolved = await resolveApiKey(ctx, account);
  if (resolved.value === undefined) {
    return { ok: false, error: { code: 'no-credential', message: `${account.apiKeyEnv}: ${resolved.reason}` } };
  }
  const apiKey = resolved.value;
  let origin;
  try {
    origin = new URL(account.baseURL ?? 'https://api.z.ai').origin;
  } catch {
    origin = 'https://api.z.ai';
  }
  const path =
    typeof account.balancePath === 'string' ? account.balancePath : '/api/biz/account/query-customer-account-report';
  const body = await getJson(`${origin}${path}`, { authorization: `Bearer ${apiKey}` }, {
    timeoutMs: config.timeoutMs,
    signal,
  });
  if (body !== null && typeof body === 'object' && body.success === false) {
    const error = new Error(`z.ai: ${String(body.msg ?? body.code ?? 'account report failed')}`);
    error.code = 'provider-error';
    throw error;
  }
  const data = body?.data !== null && typeof body?.data === 'object' ? body.data : {};
  const available = numberOrNull(data.availableBalance) ?? numberOrNull(data.balance);
  const totalSpend = numberOrNull(data.totalSpendAmount);
  const today = numberOrNull(data.todaySpendAmount);
  return {
    ok: true,
    currency: typeof account.currency === 'string' ? account.currency : 'USD',
    key: null,
    balance:
      available === null
        ? null
        : {
            amount: money(available),
            toppedUp: numberOrNull(data.rechargeAmount),
            granted: numberOrNull(data.giveAmount),
            available: available > 0,
          },
    usage:
      totalSpend === null
        ? null
        : {
            allTime: money(totalSpend),
            daily: today === null ? null : money(today),
            weekly: null,
            monthly: null,
          },
    budget: null,
    freeTier: false,
    note: null,
  };
}

/**
 * Read a Kimi (Moonshot AI) platform key's prepaid balance. Moonshot bills
 * inference from prepaid credit and publishes no per-key cap; the balance
 * endpoint reports the spendable amount beside the voucher and cash
 * components it is made of. Its API answers HTTP 200 for some failures, so
 * the body's `status` flag is checked as well as the status line.
 */
async function readMoonshotAccount(ctx, account, config, signal) {
  const resolved = await resolveApiKey(ctx, account);
  if (resolved.value === undefined) {
    return { ok: false, error: { code: 'no-credential', message: `${account.apiKeyEnv}: ${resolved.reason}` } };
  }
  const apiKey = resolved.value;
  let origin;
  try {
    origin = new URL(account.baseURL ?? 'https://api.moonshot.ai').origin;
  } catch {
    origin = 'https://api.moonshot.ai';
  }
  const path = typeof account.balancePath === 'string' ? account.balancePath : '/v1/users/me/balance';
  const body = await getJson(`${origin}${path}`, { authorization: `Bearer ${apiKey}` }, {
    timeoutMs: config.timeoutMs,
    signal,
  });
  if (body !== null && typeof body === 'object' && body.status === false) {
    const error = new Error(`moonshot: ${String(body.error ?? body.message ?? 'balance request failed')}`);
    error.code = 'provider-error';
    throw error;
  }
  const data = body?.data !== null && typeof body?.data === 'object' ? body.data : {};
  const available = numberOrNull(data.available_balance);
  return {
    ok: true,
    currency: typeof account.currency === 'string' ? account.currency : 'USD',
    key: null,
    balance:
      available === null
        ? null
        : {
            amount: money(available),
            toppedUp: numberOrNull(data.cash_balance),
            granted: numberOrNull(data.voucher_balance),
            available: available > 0,
          },
    usage: null,
    budget: null,
    freeTier: false,
    note: null,
  };
}

/**
 * The paid OpenAI API route. Its inference key can use the ChatGPT-subscription
 * API credit grant but cannot read grant balances: the legacy credit-grants
 * endpoint and the Admin costs endpoint reject this key type. Keep the balance
 * explicitly unavailable instead of inventing one from local usage. Token
 * totals still come from the session ledger, and the cost ledger prices the
 * route from OpenAI's published API list rates.
 */
async function readOpenAiApiAccount(ctx, account) {
  const resolved = await resolveApiKey(ctx, account);
  if (resolved.value === undefined) {
    return { ok: false, error: { code: 'no-credential', message: `${account.apiKeyEnv}: ${resolved.reason}` } };
  }
  return {
    ok: true,
    currency: 'USD',
    key: undefined,
    balance: null,
    usage: null,
    budget: null,
    freeTier: false,
    note: {
      code: 'balance-unavailable',
      message: 'OpenAI API does not expose credit-grant balance to this key; check API Platform billing.',
    },
  };
}

/** Dispatch one account to its provider reader. */
async function readAccount(ctx, account, config, signal) {
  if (account.kind === 'openrouter') return readOpenRouterAccount(ctx, account, config, signal);
  if (account.kind === 'deepseek') return readDeepSeekAccount(ctx, account, config, signal);
  if (account.kind === 'openai-api') return readOpenAiApiAccount(ctx, account);
  if (account.kind === 'zai') return readZaiAccount(ctx, account, config, signal);
  if (account.kind === 'moonshot') return readMoonshotAccount(ctx, account, config, signal);
  return { ok: false, error: { code: 'unsupported-kind', message: `Unknown account kind "${String(account.kind)}"` } };
}

/**
 * The live snapshot owner: per-account cached readings, the OpenRouter model
 * catalog used for pricing, and a single-flight refresh.
 */
function createRuntime(ctx, config) {
  const ids = Object.keys(config.accounts);
  const accounts = {};
  for (const id of ids) accounts[id] = { id, label: config.accounts[id].label ?? id, kind: config.accounts[id].kind, ok: false, pending: true };
  const state = {
    accounts,
    order: ids,
    catalog: null,
    catalogAt: 0,
    presets: new Map(),
    presetsAt: 0,
    presetMisses: new Map(),
    lastRefresh: 0,
    inflight: null,
    controller: new AbortController(),
    warned: new Set(),
  };

  /** Publish one account reading, keeping the last good figures on failure. */
  function settle(id, reading) {
    const previous = state.accounts[id] ?? { id };
    const at = Date.now();
    if (reading.ok === true) {
      state.accounts[id] = { ...previous, ...reading, id, ok: true, pending: false, checkedAt: at, updatedAt: at, error: null };
      if (state.warned.delete(id)) ctx.logger?.info?.(`dsh-yuki-balance: ${id} recovered`);
      return;
    }
    state.accounts[id] = {
      ...previous,
      id,
      label: previous.label ?? id,
      kind: previous.kind,
      ok: false,
      pending: false,
      checkedAt: at,
      error: reading.error ?? { code: 'unknown', message: 'provider call failed' },
    };
    if (!state.warned.has(id)) {
      state.warned.add(id);
      ctx.logger?.warn?.(`dsh-yuki-balance: ${id} unavailable: ${state.accounts[id].error.message}`);
    }
  }

  /** Refill the OpenRouter catalog used to price the session's model. */
  async function refreshCatalog(signal) {
    const account = Object.values(config.accounts).find((entry) => entry.kind === 'openrouter');
    if (account === undefined) return;
    const url = account.catalogURL ?? 'https://openrouter.ai/api/v1/models';
    try {
      const body = await getJson(url, {}, { timeoutMs: config.timeoutMs, signal });
      const entries = Array.isArray(body?.data) ? body.data : [];
      const catalog = new Map();
      for (const entry of entries) {
        if (entry !== null && typeof entry === 'object' && typeof entry.id === 'string') {
          catalog.set(entry.id, entry.pricing ?? null);
        }
      }
      state.catalog = catalog;
      state.catalogAt = Date.now();
    } catch (error) {
      if (!state.warned.has('catalog')) {
        state.warned.add('catalog');
        ctx.logger?.warn?.(`dsh-yuki-balance: model catalog unavailable: ${describeError(error).message}`);
      }
    }
  }

  /** Base URL of the preset API for one OpenRouter account. */
  function presetsURL(account) {
    const base = account.presetsURL ?? `${account.baseURL ?? 'https://openrouter.ai/api/v1'}/presets`;
    return String(base).replace(/\/+$/, '');
  }

  /**
   * The endpoint a preset pins first, with its published per-million price.
   *
   * A preset names a model and the providers it may route to; the model's
   * catalog entry quotes the *cheapest* endpoint, not the pinned one. The
   * `/models/{id}/endpoints` list carries each provider's own price, so the
   * endpoint the preset asks for first can be priced exactly without a
   * hand-maintained table that goes stale when the endpoint's price changes.
   * A fallback provider is still underpriced by this quote; the per-message
   * reported charge corrects it once OpenRouter indexes the generation.
   */
  async function resolvePresetEndpoint(account, apiKey, presetConfig, signal) {
    const model = presetConfig?.model;
    if (typeof model !== 'string' || model === '') return null;
    const base = trimSlash(account.baseURL ?? 'https://openrouter.ai/api/v1');
    try {
      const body = await getJson(
        `${base}/models/${model}/endpoints`,
        { authorization: `Bearer ${apiKey}` },
        { timeoutMs: config.timeoutMs, signal },
      );
      const endpoints = Array.isArray(body?.data?.endpoints) ? body.data.endpoints : [];
      return selectPresetEndpoint(presetConfig?.provider, endpoints);
    } catch (error) {
      if (!state.warned.has(`endpoint:${model}`)) {
        state.warned.add(`endpoint:${model}`);
        ctx.logger?.warn?.(`dsh-yuki-balance: preset endpoint price unavailable for ${model}: ${describeError(error).message}`);
      }
    }
    return null;
  }

  /**
   * Resolve one `@preset/<slug>` to the public model the preset pins.
   * A preset is not in the model catalog: `GET /presets/{slug}` names the
   * model it routes to, and that id is what carries a price.
   */
  async function resolvePreset(slug, signal, options = {}) {
    const cached = state.presets.get(slug);
    if (cached !== undefined && options.force !== true && Date.now() - cached.at < config.catalogRefreshMs) {
      return cached.model;
    }
    // A slug that does not resolve (deleted, wrong workspace) must not be
    // re-requested by every poll; retry it on the next preset refresh instead.
    const missedAt = state.presetMisses.get(slug);
    if (options.force !== true && missedAt !== undefined && Date.now() - missedAt < config.catalogRefreshMs) {
      return null;
    }
    const account = Object.values(config.accounts).find((entry) => entry.kind === 'openrouter');
    if (account === undefined) return null;
    const key = await resolveApiKey(ctx, account);
    if (key.value === undefined) return null;
    try {
      const body = await getJson(
        `${presetsURL(account)}/${encodeURIComponent(slug)}`,
        { authorization: `Bearer ${key.value}` },
        { timeoutMs: config.timeoutMs, signal },
      );
      const presetConfig = body?.data?.designated_version?.config;
      const model = presetConfig?.model;
      if (typeof model !== 'string' || model === '') return null;
      const previous = state.presets.get(slug);
      // A refresh that cannot re-read the endpoint price keeps the last known
      // one; dropping it would fall back to the catalog's cheapest headline.
      const endpoint = (await resolvePresetEndpoint(account, key.value, presetConfig, signal)) ?? previous?.endpoint ?? null;
      state.presets.set(slug, { model, endpoint, at: Date.now() });
      state.presetMisses.delete(slug);
      if (state.warned.delete(`preset:${slug}`)) {
        ctx.logger?.info?.(`dsh-yuki-balance: preset ${slug} resolved to ${model}`);
      }
      return model;
    } catch (error) {
      state.presetMisses.set(slug, Date.now());
      if (!state.warned.has(`preset:${slug}`)) {
        state.warned.add(`preset:${slug}`);
        ctx.logger?.warn?.(`dsh-yuki-balance: preset ${slug} unresolved: ${describeError(error).message}`);
      }
      return null;
    }
  }

  /** Refill the preset table on the catalog's cadence. */
  async function refreshPresets(signal) {
    const account = Object.values(config.accounts).find((entry) => entry.kind === 'openrouter');
    if (account === undefined) return;
    const key = await resolveApiKey(ctx, account);
    if (key.value === undefined) return;
    try {
      const body = await getJson(
        `${presetsURL(account)}?limit=100`,
        { authorization: `Bearer ${key.value}` },
        { timeoutMs: config.timeoutMs, signal },
      );
      state.presetsAt = Date.now();
      const presets = Array.isArray(body?.data) ? body.data : [];
      const active = presets
        .filter(
          (preset) =>
            preset !== null &&
            typeof preset === 'object' &&
            preset.status === 'active' &&
            typeof preset.slug === 'string',
        )
        .slice(0, 40);
      await Promise.all(active.map((preset) => resolvePreset(preset.slug, signal, { force: true })));
    } catch (error) {
      if (!state.warned.has('presets')) {
        state.warned.add('presets');
        ctx.logger?.warn?.(`dsh-yuki-balance: preset list unavailable: ${describeError(error).message}`);
      }
    }
  }

  /** Refresh every account (single flight) and the catalog when it is due. */
  async function refresh() {
    if (state.inflight !== null) return state.inflight;
    const signal = state.controller.signal;
    state.lastRefresh = Date.now();
    state.inflight = (async () => {
      const jobs = Object.entries(config.accounts).map(async ([id, account]) => {
        try {
          settle(id, await readAccount(ctx, account, config, signal));
        } catch (error) {
          settle(id, { ok: false, error: describeError(error) });
        }
      });
      const catalogDue = state.catalog === null || Date.now() - state.catalogAt >= config.catalogRefreshMs;
      const presetsDue = state.presetsAt === 0 || Date.now() - state.presetsAt >= config.catalogRefreshMs;
      await Promise.all([
        ...jobs,
        ...(catalogDue ? [refreshCatalog(signal)] : []),
        ...(presetsDue ? [refreshPresets(signal)] : []),
      ]);
    })();
    try {
      await state.inflight;
    } finally {
      state.inflight = null;
    }
    return undefined;
  }

  /**
   * Price one route: a configured override wins, then the provider's own
   * published table, then the live OpenRouter catalog.
   * @param route - resolved provider/model route.
   * @param accountId - account the route bills to, or null.
   * @returns the price, or null when nothing can price the model.
   */
  function priceForRoute(route, accountId, at = Date.now()) {
    if (route.provider === 'kimi-plan') return null;
    const override = config.prices[`${route.provider}|${route.model}`] ?? config.prices[route.model];
    if (override !== null && typeof override === 'object') {
      return priceFromMillion(
        {
          prompt: numberOrNull(override.prompt),
          completion: numberOrNull(override.completion),
          cacheRead: numberOrNull(override.cacheRead),
          cacheWrite: numberOrNull(override.cacheWrite),
        },
        'config',
        state.catalogAt || null,
        typeof override.currency === 'string' ? override.currency : 'USD',
      );
    }
    const kind = accountId === null || accountId === undefined ? undefined : config.accounts[accountId]?.kind;
    if (kind === 'deepseek') {
      const tier = DEEPSEEK_TIERS[route.model];
      if (tier !== undefined) {
        const peak = isDeepSeekPeak(at);
        return priceFromMillion(
          DEEPSEEK_PRICES[tier][peak ? 'peak' : 'offPeak'],
          peak ? 'deepseek-peak' : 'deepseek-off-peak',
          at,
        );
      }
    }
    // A direct Z.AI route has its own published USD table, not OpenRouter's
    // endpoint/catalog price for the same model.
    if (kind === 'zai') return zaiPriceAt(route.model, at);
    // Likewise a direct Kimi (Moonshot AI) route: Moonshot publishes a USD
    // table and its API reports no per-request cost.
    if (kind === 'moonshot') return moonshotPriceAt(route.model, at);
    // The paid OpenAI API route uses OpenAI's own API list prices, not the
    // ChatGPT subscription's included-plan accounting or OpenRouter's catalog.
    if (kind === 'openai-api') return openAiApiPriceAt(route.model, at);
    let pricedModel = route.model;
    if (pricedModel.startsWith('@preset/')) {
      const pinned = state.presets.get(pricedModel.slice('@preset/'.length));
      if (pinned === undefined) return null;
      // The endpoint the preset pins first has its own published price; the
      // catalog entry is the cheapest endpoint's, which is what a pinned
      // (usually pricier) route must not be priced at.
      if (pinned.endpoint !== null && pinned.endpoint !== undefined && pinned.endpoint.perMillion !== null) {
        return priceFromMillion(pinned.endpoint.perMillion, 'openrouter-preset-endpoint', pinned.at);
      }
      pricedModel = pinned.model;
    }
    let raw;
    for (const candidate of catalogCandidates(pricedModel)) {
      raw = state.catalog?.get(candidate);
      if (raw !== undefined) break;
    }
    if (raw === undefined || raw === null) return null;
    const perToken = effectivePricing(raw, at);
    if (perToken === null) return null;
    const perMillion = Object.fromEntries(
      Object.entries(perToken).map(([key, value]) => [key, value === null ? null : value * 1e6]),
    );
    return { perToken, perMillion, currency: 'USD', source: 'openrouter-catalog', updatedAt: state.catalogAt };
  }

  /**
   * Resolve the route a session spends on. A live Session knows it; a closed
   * or not-yet-live one (a finished subagent chat, a chat reopened from
   * history) has no request context, so its own ledger — the route of its
   * newest message — is the only truthful answer. Falling back to the default
   * selection there attaches the main chat's balance to a subagent's cost.
   * @param sessionId - Session whose route is being resolved.
   * @param ledger - the Session's cost document, when it already has one.
   */
  function resolveRoute(sessionId, ledger) {
    if (typeof sessionId === 'string' && sessionId !== '') {
      const sessions = ctx.get('sessions');
      const session = sessions?.get(sessionId);
      const context = typeof session?.requestContext === 'function' ? session.requestContext() : undefined;
      if (context !== undefined && context !== null && context.provider && context.model) {
        return { provider: context.provider, model: context.model, source: 'session' };
      }
    }
    const recorded = ledger !== null && typeof ledger === 'object' ? ledger.lastRoute : null;
    if (recorded !== null && recorded !== undefined && typeof recorded.provider === 'string' && typeof recorded.model === 'string') {
      return { provider: recorded.provider, model: recorded.model, source: 'ledger' };
    }
    const selection = ctx.get('agentDefaultModel')?.currentSelection?.();
    if (selection !== undefined && selection !== null && selection.provider && selection.model) {
      return { provider: selection.provider, model: selection.model, source: 'default' };
    }
    return null;
  }

  /** Map a route name to a polled account. */
  function accountForProvider(provider) {
    if (provider === 'kimi-plan') return null;
    const direct = config.routes[provider];
    if (typeof direct === 'string' && config.accounts[direct] !== undefined) return direct;
    const kinds = Object.entries(config.accounts).map(([id, account]) => [id, account.kind]);
    for (const [id, kind] of kinds) {
      if (typeof kind === 'string' && (provider === kind || provider.startsWith(`${kind}`))) return id;
    }
    return null;
  }

  /**
   * Build the document the browser polls.
   * @param sessionId - Session whose route and accounts are described.
   * @param routes - extra routes (subagents) the browser needs quoted.
   */
  async function snapshot(sessionId, routes, costRuntime) {
    // The ledger is read first: a closed Session's route comes from it, and
    // the price the browser is served must be the route the chat ran on.
    const cost =
      costRuntime === undefined
        ? undefined
        : await costRuntime.snapshot(sessionId).catch((error) => ({ error: describeError(error) }));
    const route = resolveRoute(sessionId, cost);
    const resolved = route === null ? null : { ...route, account: accountForProvider(route.provider) };
    const wanted = [...(resolved === null ? [] : [resolved.model]), ...routes.map((entry) => entry[1])];
    const slugs = new Set();
    for (const model of wanted) {
      if (typeof model === 'string' && model.startsWith('@preset/')) slugs.add(model.slice('@preset/'.length));
    }
    // A preset's price comes from the model it pins, so resolve first: the
    // poll that introduces a preset route is also the one that prices it.
    await Promise.all([...slugs].map((slug) => resolvePreset(slug, state.controller.signal)));
    const prices = {};
    for (const [provider, model] of routes) {
      const price = priceForRoute({ provider, model }, accountForProvider(provider));
      if (price !== null) prices[provider + '|' + model] = price;
    }
    const visibleOrder = state.order.filter((id) => config.accounts[id]?.hidden !== true);
    const visibleAccounts = {};
    for (const id of visibleOrder) visibleAccounts[id] = state.accounts[id];
    return {
      v: 1,
      generatedAt: Date.now(),
      accounts: visibleAccounts,
      order: visibleOrder,
      route: resolved,
      price: resolved === null ? null : priceForRoute(resolved, resolved.account),
      ...(Object.keys(prices).length === 0 ? {} : { prices }),
      refreshMs: config.clientRefreshMs,
      ...(cost === undefined ? {} : { cost }),
    };
  }

  return { state, refresh, snapshot, accountForProvider, priceForRoute };
}

/**
 * Mount the polling runtime, the read-only route, and the unload cleanup.
 * @param ctx - Host plugin context (needs `webServer`).
 * @param rawConfig - the loader row's config, unvalidated by design.
 */
export function apply(ctx, rawConfig) {
  const config = normalizeConfig(rawConfig);
  const runtime = createRuntime(ctx, config);
  const { state } = runtime;
  const costRuntime = createCostRuntime(ctx, config, runtime, { getJson, resolveApiKey });
  ctx.effect(() => () => costRuntime.dispose(), 'dsh-yuki-balance: cost accounting lifetime');

  ctx.effect(() => () => state.controller.abort(new Error('dsh-yuki-balance unloaded')), 'dsh-yuki-balance: fetch lifetime');
  // A cold start can race the credential store: the very first provider call
  // may land before the `credentials` service can answer. Retry a failure on
  // a short backoff (5s, 10s, 20s, 40s) instead of staying blind for a whole
  // refresh interval, then settle on the configured cadence.
  ctx.effect(
    () => {
      let disposed = false;
      let timer = null;
      let failures = 0;
      const run = async () => {
        timer = null;
        try {
          await runtime.refresh();
        } catch {
          /* settle() already recorded each account's own failure */
        }
        if (disposed) return;
        const failed = Object.values(state.accounts).some((account) => account.ok === false);
        failures = failed ? failures + 1 : 0;
        const delay =
          failures === 0
            ? config.refreshMs
            : Math.min(config.refreshMs, 5_000 * 2 ** Math.min(failures - 1, 4));
        timer = setTimeout(run, delay);
      };
      timer = setTimeout(run, 0);
      return () => {
        disposed = true;
        if (timer !== null) clearTimeout(timer);
        timer = null;
      };
    },
    'dsh-yuki-balance: refresh loop',
  );

  const handler = async (request, response) => {
    const loopback = isLoopbackAddress(request.socket.remoteAddress);
    // Reuse the harness fence the way its own browser routes do: the
    // Host/Origin check plus browser authentication. A 403 (foreign Host or
    // Origin) is final; a 401 still serves a loopback caller, so a transport
    // whose page cannot present the login cookie keeps the pill working
    // without widening access to the network.
    const connection = ctx.get('connection');
    if (connection !== undefined && typeof connection.requestRejection === 'function') {
      let rejection;
      try {
        rejection = connection.requestRejection(request);
      } catch {
        rejection = undefined;
      }
      if (rejection === 403 || (rejection === 401 && !loopback)) {
        response.statusCode = rejection;
        response.end();
        return;
      }
    }
    if (!config.allowNonLoopback && !loopback) {
      response.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' });
      response.end('dsh-yuki-balance: loopback access only');
      return;
    }
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      response.writeHead(405, { allow: 'GET, HEAD', 'content-type': 'text/plain; charset=utf-8' });
      response.end('method not allowed');
      return;
    }
    let sessionId = null;
    let routes = [];
    try {
      const url = new URL(request.url ?? '/', 'http://localhost');
      sessionId = url.searchParams.get('session');
      routes = parseRoutes(url.searchParams.get('routes'));
    } catch {
      sessionId = null;
      routes = [];
    }
    let body;
    try {
      body = await runtime.snapshot(sessionId, routes, costRuntime);
    } catch (error) {
      response.writeHead(500, { 'content-type': 'application/json; charset=utf-8' });
      response.end(JSON.stringify({ v: 1, error: describeError(error) }));
      return;
    }
    const payload = JSON.stringify(body);
    response.writeHead(200, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
    });
    if (request.method === 'HEAD') response.end();
    else response.end(payload);
    // Warm the cache for the next poll without delaying this response, but
    // never faster than the configured refresh interval.
    if (Date.now() - state.lastRefresh >= config.refreshMs) void runtime.refresh();
  };

  ctx.effect(
    () => ctx.webServer.register({ kind: 'exact', path: config.path, handler }),
    'dsh-yuki-balance: snapshot route',
  );
}
