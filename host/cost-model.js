/**
 * Pure pricing and cost math for dsh-yuki-balance.
 *
 * Everything here is independent of the Harness services and the DOM so it can
 * be unit-tested directly. The host folds session usage through these helpers;
 * the browser only formats the resulting money.
 *
 * @module dsh-yuki-balance/cost-model
 */

/** Name of the UTC weekday used by OpenRouter's time-of-day price windows. */
export const WEEKDAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];

/** A finite number, a numeric string, or null. */
export function numberOrNull(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

/** Round a money value to micro-dollars so float noise never surfaces. */
export function money(value) {
  return value === null || value === undefined || !Number.isFinite(value) ? null : Math.round(value * 1e6) / 1e6;
}

/** One window bound in hours; the catalog publishes `4` and `400` for the same bound. */
export function utcHour(value, fallback) {
  const raw = numberOrNull(value);
  if (raw === null) return fallback;
  return raw > 24 ? raw / 100 : raw;
}

/**
 * Pick the price that applies at one instant. OpenRouter publishes per-token
 * USD prices with optional UTC day/hour overrides.
 * @param pricing - raw catalog `pricing` object.
 * @param now - epoch milliseconds used to select the window.
 * @returns per-token prices, or null when the entry carries no token prices.
 */
export function effectivePricing(pricing, now) {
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

/** DeepSeek model ids billed at each published tier. */
export const DEEPSEEK_TIERS = {
  'deepseek-flash': 'flash',
  'deepseek-v4-flash': 'flash',
  'deepseek-v4-flash-vision-exp': 'flash',
  'deepseek-v4-pro': 'pro',
  'deepseek-pro': 'pro',
};

/** Published DeepSeek prices, USD per 1M tokens (cache-miss input, cache-hit input, output). */
export const DEEPSEEK_PRICES = {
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
 * Chinese public holidays are not published as data; a holiday is priced as a
 * weekday (the higher, peak figure).
 * @param now - epoch milliseconds.
 * @returns true while the peak rate applies.
 */
export function isDeepSeekPeak(now) {
  const at = new Date(now);
  const day = at.getUTCDay();
  if (day === 0 || day === 6) return false;
  const hour = at.getUTCHours();
  return (hour >= 1 && hour < 4) || (hour >= 6 && hour < 10);
}

/** Build the snapshot's price shape from a per-million row in its currency. */
export function priceFromMillion(perMillion, source, updatedAt, currency = 'USD') {
  const perToken = {};
  for (const [key, value] of Object.entries(perMillion)) {
    perToken[key] = value === null || value === undefined ? null : value / 1e6;
  }
  return { perToken, perMillion, currency, source, updatedAt };
}

/**
 * Price one DeepSeek call at an instant.
 * @param model - requested DeepSeek model id.
 * @param at - epoch milliseconds of the call's completion.
 * @returns price shape, or null for an unknown model.
 */
export function deepSeekPriceAt(model, at) {
  const tier = DEEPSEEK_TIERS[model];
  if (tier === undefined) return null;
  const peak = isDeepSeekPeak(at);
  const rates = DEEPSEEK_PRICES[tier][peak ? 'peak' : 'offPeak'];
  return {
    ...priceFromMillion(
      {
        prompt: rates.prompt,
        completion: rates.completion,
        cacheRead: rates.cacheRead,
        // DeepSeek publishes no separate cache-write rate; prompt is the
        // conservative fallback used by the existing dialog.
        cacheWrite: rates.cacheWrite ?? rates.prompt,
      },
      peak ? 'deepseek-peak' : 'deepseek-off-peak',
      at,
    ),
    window: peak ? 'peak' : 'off-peak',
  };
}

/**
 * Direct Z.AI published prices, USD per 1M tokens.
 *
 * Z.AI's API exposes no per-request cost and its model list carries ids only,
 * so the direct route is priced from this table (docs.z.ai, "Pricing", read
 * 2026-12-10). Cached-input storage is listed as limited-time free, hence the
 * zero cache-write rate. GLM-5.4 publishes the same rates as GLM-5.3.
 */
export const ZAI_PRICES = {
  'glm-5.4': { prompt: 1.4, completion: 4.4, cacheRead: 0.26, cacheWrite: 0 },
  'glm-5.3': { prompt: 1.4, completion: 4.4, cacheRead: 0.26, cacheWrite: 0 },
  'glm-5.3-flash': { prompt: 0.15, completion: 0.5, cacheRead: 0.03, cacheWrite: 0 },
  'glm-5.3-flashx': { prompt: 0.37, completion: 1.25, cacheRead: 0.075, cacheWrite: 0 },
  'glm-5.3-flashx-legal': { prompt: 0.37, completion: 1.25, cacheRead: 0.075, cacheWrite: 0 },
  'glm-5.2': { prompt: 1.4, completion: 4.4, cacheRead: 0.26, cacheWrite: 0 },
  'glm-5.1': { prompt: 1.4, completion: 4.4, cacheRead: 0.26, cacheWrite: 0 },
  'glm-5': { prompt: 1, completion: 3.2, cacheRead: 0.2, cacheWrite: 0 },
  'glm-5-turbo': { prompt: 1.2, completion: 4, cacheRead: 0.24, cacheWrite: 0 },
  'glm-4.7': { prompt: 0.6, completion: 2.2, cacheRead: 0.11, cacheWrite: 0 },
  'glm-4.6': { prompt: 0.6, completion: 2.2, cacheRead: 0.11, cacheWrite: 0 },
  'glm-4.5': { prompt: 0.6, completion: 2.2, cacheRead: 0.11, cacheWrite: 0 },
  'glm-4.5-air': { prompt: 0.2, completion: 1.1, cacheRead: 0.03, cacheWrite: 0 },
};

/**
 * Price one direct Z.AI call.
 * @param model - Z.AI model id (for example `glm-5.3`).
 * @param at - epoch milliseconds used as the price timestamp.
 * @returns price shape in USD, or null for an unpublished model.
 */
export function zaiPriceAt(model, at = null) {
  const row = ZAI_PRICES[model];
  if (row === undefined) return null;
  return priceFromMillion(row, 'zai-published', at);
}

/**
 * Direct Kimi (Moonshot AI) published prices, USD per 1M tokens.
 *
 * The Moonshot API reports no per-request cost, and its model list carries ids
 * without prices, so the direct `moonshotai` route is priced from this table
 * (platform.kimi.ai, "Model Inference Pricing", read 2026-11-27):
 *
 * | model                        | input | output | cached input | cache write |
 * | ---------------------------- | ----- | ------ | ------------ | ----------- |
 * | kimi-k3.1-pro                | 2.00  | 10.00  | 0.20         | 2.00        |
 * | kimi-k3.1-pro-highspeed      | 4.00  | 20.00  | 0.20         | 4.00        |
 * | kimi-k3                      | 3.00  | 15.00  | 0.30         | 3.00        |
 * | kimi-k2.7-code               | 0.95  | 4.00   | 0.19         | 0           |
 * | kimi-k2.7-code-highspeed     | 1.90  | 8.00   | 0.38         | 0           |
 * | kimi-k2.6                    | 0.95  | 4.00   | 0.16         | 0           |
 *
 * K3 cache writes are billed per TTL tier (5m at the rate above, 1h at twice
 * it); a request that opted into the 1-hour tier is under-priced by that
 * factor. K2 series models bill no separate cache write at all. An id outside
 * this table stays unpriced rather than guessed.
 */
export const MOONSHOT_PRICES = {
  'kimi-k3.1-pro': { prompt: 2, completion: 10, cacheRead: 0.2, cacheWrite: 2 },
  'kimi-k3.1-pro-highspeed': { prompt: 4, completion: 20, cacheRead: 0.2, cacheWrite: 4 },
  'kimi-k3': { prompt: 3, completion: 15, cacheRead: 0.3, cacheWrite: 3 },
  'kimi-k2.7-code': { prompt: 0.95, completion: 4, cacheRead: 0.19, cacheWrite: 0 },
  'kimi-k2.7-code-highspeed': { prompt: 1.9, completion: 8, cacheRead: 0.38, cacheWrite: 0 },
  'kimi-k2.6': { prompt: 0.95, completion: 4, cacheRead: 0.16, cacheWrite: 0 },
};

/**
 * Price one direct Kimi (Moonshot AI) call.
 * @param model - Moonshot model id (for example `kimi-k2.6`).
 * @param at - epoch milliseconds used as the price timestamp.
 * @returns price shape in USD, or null for an unpublished model.
 */
export function moonshotPriceAt(model, at = null) {
  const row = MOONSHOT_PRICES[model];
  if (row === undefined) return null;
  return priceFromMillion(row, 'moonshot-published', at);
}

/**
 * OpenAI API list prices for the models exposed by the private `openai-api`
 * route, USD per 1M tokens. These are paid API Platform rates, independent of
 * the ChatGPT-plan subscription already represented by `openai-siwc`.
 *
 * Sources read on 2026-12-25:
 * - GPT-6.3 Astra: input $8, output $40, cached input $0.40, 30-minute cache
 *   write $10 (the standard short-context rates).
 * - GPT-6 Luna: input $0.10, output $0.50, cached input $0.01, 30-minute cache
 *   write $0.125; these match the installed DSH OpenAI catalog used by the
 *   route itself.
 *
 * A model outside this table stays unpriced rather than borrowing a plan or
 * neighbouring model's rate.
 */
export const OPENAI_API_PRICES = {
  'gpt-6.3-astra': { prompt: 8, completion: 40, cacheRead: 0.4, cacheWrite: 10 },
  'gpt-6-luna': { prompt: 0.1, completion: 0.5, cacheRead: 0.01, cacheWrite: 0.125 },
};

/**
 * Price one call made through the paid OpenAI API route.
 * @param model - OpenAI API model id.
 * @param at - epoch milliseconds used as the price timestamp.
 * @returns price shape in USD, or null for an unpublished model.
 */
export function openAiApiPriceAt(model, at = null) {
  const row = OPENAI_API_PRICES[model];
  if (row === undefined) return null;
  return priceFromMillion(row, 'openai-api-published', at);
}


/**
 * Pick the DeepSeek window for one request. The provider documentation does
 * not spell out start-vs-completion billing; LiteLLM's implementation prices
 * by completion time. When the two windows differ we take peak (the higher
 * figure) and mark the record conservative.
 * @param startedAt - epoch ms of the request start.
 * @param completedAt - epoch ms of the assistant message.
 * @returns `{ window, basis }`.
 */
export function deepSeekWindow(startedAt, completedAt) {
  const start = isDeepSeekPeak(startedAt);
  const end = isDeepSeekPeak(completedAt);
  if (start !== end) return { window: 'peak', basis: 'conservative' };
  return { window: end ? 'peak' : 'off-peak', basis: 'completion' };
}

/** Normalize provider usage into the four disjoint billing buckets. */
export function normalizeUsage(usage) {
  if (usage === null || typeof usage !== 'object') return null;
  const inputTokens = numberOrNull(usage.inputTokens);
  const outputTokens = numberOrNull(usage.outputTokens);
  const cacheReadTokens = numberOrNull(usage.cacheReadTokens) ?? 0;
  const cacheWriteTokens = numberOrNull(usage.cacheWriteTokens) ?? 0;
  if (inputTokens === null && outputTokens === null && cacheReadTokens === 0 && cacheWriteTokens === 0) return null;
  return {
    inputTokens: Math.max(0, inputTokens ?? 0),
    outputTokens: Math.max(0, outputTokens ?? 0),
    cacheReadTokens: Math.max(0, cacheReadTokens),
    cacheWriteTokens: Math.max(0, cacheWriteTokens),
  };
}

/**
 * Compute one call's list-price cost from its four usage buckets.
 * @param usage - provider usage as stored on the message/stream.
 * @param perMillion - USD per 1M tokens.
 * @returns USD, or null when no rate can price the call.
 */
export function computeCost(usage, perMillion) {
  const normalized = normalizeUsage(usage);
  if (normalized === null || perMillion === null || typeof perMillion !== 'object') return null;
  const prompt = numberOrNull(perMillion.prompt);
  const completion = numberOrNull(perMillion.completion);
  if (prompt === null && completion === null) return null;
  const cacheRead = numberOrNull(perMillion.cacheRead) ?? prompt ?? 0;
  const cacheWrite = numberOrNull(perMillion.cacheWrite) ?? prompt ?? 0;
  const cost =
    (normalized.inputTokens * (prompt ?? 0) +
      normalized.cacheReadTokens * cacheRead +
      normalized.cacheWriteTokens * cacheWrite +
      normalized.outputTokens * (completion ?? 0)) /
    1e6;
  return Number.isFinite(cost) ? cost : null;
}

/**
 * Choose the amount frozen into the record.
 *
 * Reported actual cost wins when the provider supplies it. Computed list price
 * is the fallback. `conservativeMax` is an opt-in that keeps the higher figure
 * even when a lower actual was reported.
 * @param input - computed, reported and the conservative flag.
 * @returns `{ charged, confidence, method }`.
 */
export function chooseCharged(input) {
  const computed = numberOrNull(input?.computed);
  const reported = numberOrNull(input?.reported);
  if (reported !== null && reported >= 0) {
    if (input?.conservativeMax === true && computed !== null && computed > reported) {
      return { charged: computed, confidence: 'calculated', method: 'conservative-max' };
    }
    return { charged: reported, confidence: 'exact', method: 'reported' };
  }
  if (computed !== null) return { charged: computed, confidence: 'calculated', method: 'list-price' };
  return { charged: 0, confidence: 'unpriced', method: 'unpriced' };
}

/**
 * Candidate model ids for a catalog lookup. OpenRouter routes append a
 * routing suffix (`:floor`, `:nitro`, ...) that is not part of the catalog id.
 * @param model - session model id.
 * @returns exact id first, then the suffix-stripped id.
 */
export function catalogCandidates(model) {
  if (typeof model !== 'string' || model === '') return [];
  const candidates = [model];
  const colon = model.indexOf(':');
  if (colon > 0) candidates.push(model.slice(0, colon));
  return [...new Set(candidates)];
}

/**
 * Convert a catalog `pricing` object (per-token USD, numbers or numeric
 * strings) into a per-million USD row, the shape the plugin prices with.
 * @param pricing - OpenRouter endpoint `pricing`.
 * @returns per-million USD, or null when the entry carries no token prices.
 */
export function perMillionFromPricing(pricing) {
  if (pricing === null || typeof pricing !== 'object') return null;
  const prompt = numberOrNull(pricing.prompt);
  const completion = numberOrNull(pricing.completion);
  if (prompt === null && completion === null) return null;
  const toMillion = (value) => (value === null ? null : value * 1e6);
  return {
    prompt: toMillion(prompt),
    completion: toMillion(completion),
    cacheRead: toMillion(numberOrNull(pricing.input_cache_read)),
    cacheWrite: toMillion(numberOrNull(pricing.input_cache_write)),
  };
}

/**
 * Pick the endpoint an OpenRouter preset pins first.
 *
 * A preset's `config.provider.order` is the routing preference; `only` is the
 * allowed set when no order is given. The model catalog quotes the cheapest
 * endpoint's price, so the pinned endpoint's own `pricing` from the endpoints
 * list is what a preset's cost must start from.
 * @param providerConfig - the preset's `designated_version.config.provider`.
 * @param endpoints - `data.endpoints` from `/models/{id}/endpoints`.
 * @returns `{ provider, perMillion }`, or null when nothing matches.
 */
export function selectPresetEndpoint(providerConfig, endpoints) {
  if (!Array.isArray(endpoints)) return null;
  const preferred = Array.isArray(providerConfig?.order)
    ? providerConfig.order
    : Array.isArray(providerConfig?.only)
      ? providerConfig.only
      : [];
  const names = preferred.filter((name) => typeof name === 'string' && name !== '');
  if (names.length === 0) return null;
  const quantizations = Array.isArray(providerConfig?.quantizations) ? providerConfig.quantizations : null;
  // Preset names and catalog names do not always agree on punctuation:
  // "z-ai" routes to the "Z.AI" endpoint. Compare letters and digits only.
  const providerKey = (value) => String(value).toLowerCase().replace(/[^a-z0-9]/gu, '');
  for (const name of names) {
    const wanted = providerKey(name);
    const candidates = endpoints.filter(
      (endpoint) =>
        endpoint !== null &&
        typeof endpoint === 'object' &&
        typeof endpoint.provider_name === 'string' &&
        providerKey(endpoint.provider_name) === wanted,
    );
    const chosen =
      candidates.find((endpoint) => quantizations === null || quantizations.includes(endpoint.quantization)) ??
      candidates[0];
    if (chosen === undefined) continue;
    const perMillion = perMillionFromPricing(chosen.pricing);
    if (perMillion === null) continue;
    return { provider: chosen.provider_name, perMillion };
  }
  return null;
}
