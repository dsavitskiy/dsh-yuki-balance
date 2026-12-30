/**
 * Durable per-call cost accounting for dsh-yuki-balance.
 *
 * The host folds session events into one ledger per Session, writes one
 * ignorable plugin record per successful assistant message (and per
 * purpose-tagged auxiliary LLM call), and serves the per-chat tree used by the
 * pill. Records are appended through the session record API (0.3.0 exports it
 * from `@deepseek-ai/dsh-session-store`, earlier releases from
 * `@deepseek-ai/dsh-session`); when that import is unavailable the ledger still
 * estimates from the log and reports `storage: "estimate-only"` instead of
 * pretending the records are durable.
 *
 * @module dsh-yuki-balance/cost-accounting
 */

import { randomUUID } from 'node:crypto';
import {
  DEEPSEEK_TIERS,
  catalogCandidates,
  chooseCharged,
  computeCost,
  deepSeekPriceAt,
  deepSeekWindow,
  isDeepSeekPeak,
  money,
  normalizeUsage,
  numberOrNull,
} from './cost-model.js';

/**
 * Durable record names, following the session plugin-record grammar.
 *
 * Frozen on-disk identifiers: every chat already written uses this namespace,
 * so they keep the standalone plugin's name regardless of this package's.
 */
export const MESSAGE_RECORD = 'plugin:provider-budget/message-cost';
export const CALL_RECORD = 'plugin:provider-budget/llm-call';
export const START_BALANCE_RECORD = 'plugin:provider-budget/start-balance';

/**
 * Retry delays for OpenRouter's generation lookup, in milliseconds.
 *
 * `/generation` is not readable the instant the response finishes: the charge
 * is indexed a few seconds later (measured ~8-11 s on a preset route). A
 * three-attempt, four-second window therefore left almost every message on
 * the list price, and a pinned route under-reported by the pinned/cheapest
 * price ratio. Attempts are timers, not sleeps inside the lookup queue, so a
 * pending charge never delays a later message's first lookup.
 */
const REPORTED_RETRY_MS = [0, 2_000, 5_000, 10_000, 20_000, 60_000, 180_000];
/** How long a cold-Session snapshot keeps retrying an unindexed charge. */
const COLD_LOOKUP_BACKOFF_MS = 60_000;
/** Lookups a single snapshot may start for a cold Session, to bound a large log. */
const COLD_LOOKUP_PER_SNAPSHOT = 16;
/** A record older than this is history; do not chase its charge again. */
const RECONCILE_WINDOW_MS = 24 * 60 * 60 * 1000;
const COLD_CACHE_MS = 60_000;
const MAX_BACKFILL = 2_000;

/** A peak instant used only to fetch the published peak rate. */
function peakInstant() {
  return Date.UTC(2026, 0, 5, 2, 0, 0);
}

/** A short, non-secret description of a failed call. */
function describe(error) {
  if (error instanceof Error) {
    const message = error.message.length > 240 ? `${error.message.slice(0, 240)}…` : error.message;
    return { code: error.code ?? 'request-failed', message };
  }
  return { code: 'request-failed', message: String(error) };
}

/**
 * Whether one auxiliary LLM call is bookkeeping rather than chat work.
 *
 * A session-title call runs on whatever route the profile pins for titles
 * (DeepSeek in the shipped setup), not on the chat's own model. Folding its
 * few hundred tokens into the chat's money makes every rouble chat print
 * `₽12.30 + $0.0001` for a name nobody asked to price. The record is still
 * written and stays in the log for audit; only the money figures skip it.
 * @param purpose - the `purpose` an auxiliary stream was tagged with.
 */
export function isMetadataCall(purpose) {
  return purpose === 'session-title';
}

/** Whether a value is a losslessly useful cost record. */
function normalizeRecord(raw) {
  if (raw === null || typeof raw !== 'object' || raw.v !== 1) return null;
  if (raw.kind !== 'message' && raw.kind !== 'call') return null;
  const key = raw.kind === 'message' ? raw.messageId : raw.callId;
  if (typeof key !== 'string' || key === '') return null;
  const charged = numberOrNull(raw.charged);
  if (charged === null || charged < 0) return null;
  const revision = Number.isSafeInteger(raw.revision) && raw.revision > 0 ? raw.revision : 1;
  const usage = normalizeUsage(raw.usage);
  // A record written before direct Z.AI or Kimi pricing existed carries that
  // provider's published price but the old default method label. The price
  // source is durable proof of how it was priced, so correct only the label on
  // read.
  const pricingSource =
    raw.pricing !== null && typeof raw.pricing === 'object' && typeof raw.pricing.source === 'string'
      ? raw.pricing.source
      : null;
  const method = typeof raw.method === 'string' ? raw.method : 'unpriced';
  const normalizedMethod =
    method === 'openrouter-catalog' && pricingSource === 'zai-published'
      ? 'zai-pricing'
      : method === 'openrouter-catalog' && pricingSource === 'moonshot-published'
        ? 'moonshot-pricing'
        : method;
  return {
    ...raw,
    key,
    charged,
    revision,
    usage,
    computed: numberOrNull(raw.computed),
    reported: numberOrNull(raw.reported),
    currency: typeof raw.currency === 'string' ? raw.currency : 'USD',
    confidence: typeof raw.confidence === 'string' ? raw.confidence : 'unpriced',
    method: normalizedMethod,
    provider: typeof raw.provider === 'string' ? raw.provider : null,
    model: typeof raw.model === 'string' ? raw.model : null,
  };
}

/**
 * Normalize a durable start-of-chat balance snapshot. The snapshot is
 * reference data only: it is never read by the cost math.
 * @param raw - untrusted record payload.
 * @returns the normalized record, or null when it carries no balance.
 */
export function normalizeStartBalance(raw) {
  if (raw === null || typeof raw !== 'object' || raw.v !== 1 || raw.kind !== 'start-balance') return null;
  const balances = {};
  const source = raw.balances !== null && typeof raw.balances === 'object' ? raw.balances : {};
  for (const [id, value] of Object.entries(source)) {
    if (value === null || typeof value !== 'object') continue;
    const amount = numberOrNull(value.amount);
    if (amount === null) continue;
    balances[id] = {
      amount,
      currency: typeof value.currency === 'string' ? value.currency : 'USD',
      asOf: numberOrNull(value.asOf),
    };
  }
  if (Object.keys(balances).length === 0) return null;
  const route = raw.route;
  return {
    v: 1,
    kind: 'start-balance',
    sessionId: typeof raw.sessionId === 'string' ? raw.sessionId : null,
    startedAt: numberOrNull(raw.startedAt),
    capturedAt: numberOrNull(raw.capturedAt),
    account: typeof raw.account === 'string' ? raw.account : null,
    route:
      route !== null && typeof route === 'object' && typeof route.provider === 'string' && typeof route.model === 'string'
        ? { provider: route.provider, model: route.model }
        : null,
    balances,
    recordedAt: numberOrNull(raw.recordedAt),
  };
}

/** A fresh per-Session ledger state. */
function createState(id, inheritedEventCount, header) {
  return {
    id,
    session: null,
    header: header ?? null,
    inheritedEventCount: Number.isSafeInteger(inheritedEventCount) ? inheritedEventCount : 0,
    lastSeq: -1,
    latestHeader: null,
    latestContext: null,
    stepStarts: new Map(),
    messages: new Map(),
    records: new Map(),
    calls: new Map(),
    catalogLabels: new Map(),
    catalogNames: new Map(),
    pending: new Map(),
    estimateOnly: false,
    isCold: false,
    loadedAt: Date.now(),
    backfilled: false,
    lastRecordedAt: 0,
    startBalance: null,
    startBalanceCaptured: false,
    startBalanceAttempts: 0,
  };
}

/** Fold one event into a ledger state. */
function foldEvent(state, event, ownOnly = true) {
  if (event.seq < state.inheritedEventCount && ownOnly) return;
  switch (event.type) {
    case 'request/header': {
      const config = event.data?.header?.config;
      if (config !== null && typeof config === 'object' && typeof config.provider === 'string' && typeof config.model === 'string') {
        state.latestHeader = { provider: config.provider, model: config.model };
      }
      break;
    }
    case 'request/context': {
      const data = event.data;
      if (data !== null && typeof data === 'object' && typeof data.provider === 'string' && typeof data.model === 'string') {
        state.latestContext = { provider: data.provider, model: data.model };
      }
      break;
    }
    case 'step/start':
      if (event.data !== null && typeof event.data === 'object') {
        state.stepStarts.set(`${event.data.turn}:${event.data.step}`, event.time);
      }
      break;
    case 'subagent/catalog':
      if (typeof event.data?.childId === 'string') {
        state.catalogLabels.set(event.data.childId, typeof event.data.label === 'string' ? event.data.label : event.data.childId);
        if (typeof event.data.name === 'string' && event.data.name !== '') state.catalogNames.set(event.data.childId, event.data.name);
      }
      break;
    case 'assistant/message':
      addMessage(state, event);
      break;
    case MESSAGE_RECORD:
    case CALL_RECORD: {
      if (event.ignorable !== true) break;
      const record = normalizeRecord(event.data);
      if (record !== null) applyRecord(state, record, event);
      break;
    }
    case START_BALANCE_RECORD: {
      if (event.ignorable !== true) break;
      const record = normalizeStartBalance(event.data);
      if (record !== null) {
        state.startBalance = record;
        state.startBalanceCaptured = true;
      }
      break;
    }
    default:
      break;
  }
}

/** Fold all events from a complete or incremental snapshot. */
function foldEvents(state, events) {
  for (const event of events) foldEvent(state, event);
  state.lastSeq = events.length === 0 ? state.lastSeq : events.at(-1).seq;
}

/** Attach a record to its message entry, or keep it for a later entry. */
function applyRecord(state, record, event) {
  if (event !== undefined && event.seq < state.inheritedEventCount) return;
  const previous = state.records.get(record.key);
  if (previous !== undefined && previous.revision >= record.revision) return;
  state.records.set(record.key, record);
  if (record.kind === 'message') {
    const message = state.messages.get(record.key);
    if (message !== undefined) message.record = record;
  } else {
    state.calls.set(record.key, record);
  }
  state.lastRecordedAt = Math.max(state.lastRecordedAt, numberOrNull(record.recordedAt) ?? 0);
}

/** Add one assistant message to the ledger and remember its estimate. */
function addMessage(state, event) {
  const usage = normalizeUsage(event.data?.usage);
  if (usage === null) return null;
  const message = event.data?.message;
  const source = message?.source;
  const route =
    source !== null && typeof source === 'object' && typeof source.provider === 'string' && typeof source.model === 'string'
      ? { provider: source.provider, model: source.model }
      : state.latestHeader ?? state.latestContext;
  const key = typeof message?.id === 'string' && message.id !== '' ? message.id : `seq:${event.seq}`;
  const turn = event.data?.turn;
  const step = event.data?.step;
  const startedAt = state.stepStarts.get(`${turn}:${step}`) ?? event.time;
  const entry = {
    key,
    seq: event.seq,
    messageId: typeof message?.id === 'string' ? message.id : null,
    turn: Number.isSafeInteger(turn) ? turn : null,
    step: Number.isSafeInteger(step) ? step : null,
    usage,
    provider: route?.provider ?? null,
    model: route?.model ?? null,
    startedAt,
    completedAt: event.time,
    responseId:
      typeof source?.replayState?.response?.responseId === 'string'
        ? source.replayState.response.responseId
        : null,
    estimate: null,
    record: state.records.get(key) ?? null,
  };
  state.messages.set(key, entry);
  return entry;
}

/**
 * Create the host cost runtime.
 * @param ctx - plugin context.
 * @param config - normalized dsh-yuki-balance config.
 * @param runtime - the account/catalog runtime from index.js.
 * @param helpers - `{ getJson, resolveApiKey }` from index.js.
 */
export function createCostRuntime(ctx, config, runtime, helpers) {
  const states = new Map();
  const appendQueue = new Map();
  const flushScheduled = new Set();
  const reportedCache = new Map();
  const reportedInflight = new Map();
  const reportedChains = new Set();
  const coldLookups = new Map();
  const liveQueue = [];
  let liveActive = 0;
  let importWarned = false;
  let disposed = false;

  const recordCosts = config.recordCosts !== false;
  const backfillLive = config.backfillLive !== false;
  const reportedEnabled = config.openRouterReportedCost !== false;
  const conservativeMax = config.conservativeReportedMax === true;
  const backfillReported = config.backfillReportedCost !== false;
  const backfillLimit = Number.isSafeInteger(config.backfillLimit) && config.backfillLimit > 0 ? config.backfillLimit : MAX_BACKFILL;

  let sessionApiPromise;

  /**
   * Load the session-record API lazily; a failed import is reported once.
   * 0.3.0 moved appendPluginRecord from dsh-session to dsh-session-store; the
   * older package stays as the fallback for releases before that split.
   */
  async function loadSessionRecordApi() {
    let lastError;
    for (const specifier of ['@deepseek-ai/dsh-session-store', '@deepseek-ai/dsh-session']) {
      try {
        const api = await import(specifier);
        if (typeof api.appendPluginRecord === 'function') return api;
        lastError = new Error(`${specifier} does not export appendPluginRecord`);
      } catch (error) {
        lastError = error;
      }
    }
    throw lastError ?? new Error('session record API unavailable');
  }

  function sessionApi() {
    if (sessionApiPromise === undefined) {
      sessionApiPromise = loadSessionRecordApi().catch((error) => {
        if (!importWarned) {
          importWarned = true;
          ctx.logger?.warn?.(`dsh-yuki-balance: session record API unavailable: ${describe(error).message}`);
        }
        return null;
      });
    }
    return sessionApiPromise;
  }

  /** Resolve a live Session by id without throwing. */
  function liveSession(id) {
    const sessions = ctx.get('sessions');
    return typeof sessions?.get === 'function' ? sessions.get(id) : undefined;
  }

  /** Build a live ledger from a Session's complete in-memory log. */
  function buildLive(session) {
    const state = createState(session.id, session.inheritedEventCount, session.header);
    state.session = session;
    foldEvents(state, session.snapshotEvents());
    states.set(session.id, state);
    return state;
  }

  /** Ensure a live state exists and is caught up to its current log. */
  function stateForLive(session) {
    let state = states.get(session.id);
    if (state === undefined || state.isCold) {
      state = buildLive(session);
      return state;
    }
    if (state.lastSeq < session.seq - 1) {
      // A gap (e.g. an event missed during plugin activation) rebuilds rather
      // than folding a suffix as if it were whole.
      return buildLive(session);
    }
    return state;
  }

  /** Read a cold Session through session-query and cache the ledger briefly. */
  async function ensureState(id) {
    const live = liveSession(id);
    if (live !== undefined) return stateForLive(live);
    const cached = states.get(id);
    if (cached !== undefined && cached.isCold && Date.now() - cached.loadedAt < COLD_CACHE_MS) {
      // Touch on access: a chat the browser keeps polling keeps its reconciled
      // state; a cache expiry must not rewind the figure to list price.
      cached.loadedAt = Date.now();
      return cached;
    }
    const query = ctx.get('sessionQuery');
    if (typeof query?.readSession !== 'function') return null;
    try {
      const loaded = await query.readSession(id);
      const state = createState(id, loaded.inheritedEventCount, loaded.session);
      state.isCold = true;
      foldEvents(state, loaded.events);
      // Re-apply the charges already fetched in this process, so a rebuilt
      // state starts at the corrected figure instead of the list price.
      applyCachedReported(state);
      states.set(id, state);
      return state;
    } catch {
      return null;
    }
  }

  /** The last known balance of every account that has one, for a start snapshot. */
  function balancesNow() {
    const accounts = runtime?.state?.accounts ?? {};
    const balances = {};
    for (const [id, account] of Object.entries(accounts)) {
      if (account === null || typeof account !== 'object' || account.ok !== true || account.pending === true) continue;
      const amount = numberOrNull(account.balance?.amount);
      if (amount === null) continue;
      balances[id] = {
        amount,
        currency: typeof account.currency === 'string' ? account.currency : 'USD',
        asOf: numberOrNull(account.updatedAt) ?? numberOrNull(account.checkedAt),
      };
    }
    return balances;
  }

  /** The route a Session is about to spend on, when it is already known. */
  /**
   * The route a Session is about to spend on, when it is already known.
   *
   * There is deliberately no fallback to the default model selection: a
   * subagent Session is created before its first request, when its own
   * context is empty and the only selection in reach is its parent's. Freezing
   * that would put the child's start balance on the parent's provider. The
   * record still carries every account's balance, and the browser picks the
   * paying one from the route the chat actually ran on.
   */
  function routeAtStart(session) {
    let context;
    try {
      context = typeof session?.requestContext === 'function' ? session.requestContext() : undefined;
    } catch {
      context = undefined;
    }
    if (context !== null && context !== undefined && typeof context.provider === 'string' && typeof context.model === 'string') {
      return { provider: context.provider, model: context.model };
    }
    return null;
  }

  /** Append one start-balance record; a transient refusal is retried, never thrown. */
  async function appendStartBalance(session, record, attempt = 0) {
    const api = await sessionApi();
    if (api === null || typeof api.appendPluginRecord !== 'function' || disposed) return;
    try {
      api.appendPluginRecord(session, START_BALANCE_RECORD, record);
    } catch (error) {
      const transient = /reenter|publishing|before session\/created/i.test(String(error?.message));
      if (transient && attempt < 5) {
        setTimeout(() => void appendStartBalance(session, record, attempt + 1), 100 * 2 ** attempt);
        return;
      }
      ctx.logger?.warn?.(`dsh-yuki-balance: start balance record failed: ${describe(error).message}`);
    }
  }

  /**
   * Freeze the provider balances known when a chat starts. This is reference
   * data for the dialog only; `summarize()` never reads it.
   */
  function captureStartBalance(session, attempts = 0) {
    if (!recordCosts || disposed) return;
    const state = states.get(session.id);
    if (state === undefined || state.isCold || state.startBalanceCaptured) return;
    const startedAt = numberOrNull(session.header?.createdAt);
    // A resumed old chat has no start snapshot; inventing one now would be a lie.
    if (startedAt === null || Date.now() - startedAt > 120_000) return;
    const balances = balancesNow();
    // Wait for every configured provider to answer once, so a cold start does
    // not freeze a one-provider snapshot and report the rest as "Not recorded".
    // A provider that settles unavailable is simply absent from `balances`.
    const pending = Object.values(runtime?.state?.accounts ?? {}).some((account) => account?.pending === true);
    if (pending && attempts < 10) {
      state.startBalanceAttempts = attempts + 1;
      setTimeout(() => {
        if (!disposed) captureStartBalance(session, attempts + 1);
      }, Math.min(1_000 * (attempts + 1), 5_000));
      return;
    }
    if (Object.keys(balances).length === 0) {
      if (attempts >= 10) return;
      state.startBalanceAttempts = attempts + 1;
      setTimeout(() => {
        if (!disposed) captureStartBalance(session, attempts + 1);
      }, Math.min(1_000 * (attempts + 1), 5_000));
      return;
    }
    const route = routeAtStart(session);
    const account = route === null ? null : runtime.accountForProvider(route.provider);
    const record = {
      v: 1,
      kind: 'start-balance',
      sessionId: session.id,
      startedAt,
      capturedAt: Date.now(),
      account: account ?? null,
      route,
      balances,
      recordedAt: Date.now(),
    };
    state.startBalance = normalizeStartBalance(record) ?? record;
    state.startBalanceCaptured = true;
    void appendStartBalance(session, record);
  }

  /** A configured per-million price for one route, or null. */
  function configPrice(route) {
    const override = config.prices[`${route.provider}|${route.model}`] ?? config.prices[route.model];
    if (override === null || typeof override !== 'object') return null;
    const perMillion = {
      prompt: numberOrNull(override.prompt),
      completion: numberOrNull(override.completion),
      cacheRead: numberOrNull(override.cacheRead),
      cacheWrite: numberOrNull(override.cacheWrite),
    };
    if (perMillion.prompt === null && perMillion.completion === null) return null;
    return {
      perMillion,
      perToken: Object.fromEntries(
        Object.entries(perMillion).map(([key, value]) => [key, value === null ? null : value / 1e6]),
      ),
      currency: typeof override.currency === 'string' ? override.currency : 'USD',
      source: 'config',
      updatedAt: null,
      window: null,
      windowBasis: 'completion',
    };
  }

  /** Quote the list price for one route at one completion time. */
  function quoteFor(route, startedAt, completedAt) {
    if (route === null || route === undefined || typeof route.provider !== 'string' || typeof route.model !== 'string') return null;
    if (route.provider === 'kimi-plan') return null;
    const configured = configPrice(route);
    if (configured !== null) return configured;
    const accountId = runtime.accountForProvider(route.provider);
    const kind = accountId === null || accountId === undefined ? null : config.accounts[accountId]?.kind;
    if (kind === 'deepseek' && DEEPSEEK_TIERS[route.model] !== undefined) {
      const window = deepSeekWindow(startedAt, completedAt);
      const at = window.window === 'peak' && !isDeepSeekPeak(completedAt) ? peakInstant() : completedAt;
      const price = deepSeekPriceAt(route.model, at);
      if (price === null) return null;
      return { ...price, window: window.window, windowBasis: window.basis, account: accountId ?? null };
    }
    // A host runtime without the pricing hook must not take the host down:
    // an unpriced entry is recorded as unpriced, never thrown.
    const price = typeof runtime.priceForRoute === 'function' ? runtime.priceForRoute(route, accountId, completedAt) : null;
    if (price === null) return null;
    return {
      ...price,
      window: price.source === 'deepseek-peak' ? 'peak' : price.source === 'deepseek-off-peak' ? 'off-peak' : null,
      windowBasis: 'completion',
      account: accountId ?? null,
    };
  }

  /** The pricing method a quote used, in the record's vocabulary. */
  function methodFor(source) {
    if (source === 'config') return 'config-pricing';
    if (typeof source === 'string' && source.startsWith('deepseek')) return 'deepseek-pricing';
    if (source === 'zai-published') return 'zai-pricing';
    if (source === 'moonshot-published') return 'moonshot-pricing';
    if (source === 'openai-api-published') return 'openai-api-pricing';
    if (source === 'openrouter-preset-endpoint') return 'openrouter-endpoint';
    return 'openrouter-catalog';
  }

  /** The list-price estimate for one ledger message. */
  function estimateFor(entry) {
    if (entry.provider === null || entry.model === null) return null;
    const price = quoteFor({ provider: entry.provider, model: entry.model }, entry.startedAt, entry.completedAt);
    if (price === null) return null;
    const computed = computeCost(entry.usage, price.perMillion);
    if (computed === null) return null;
    const chosen = chooseCharged({ computed, reported: null });
    return {
      charged: money(chosen.charged),
      computed: money(computed),
      confidence: chosen.confidence,
      method: methodFor(price.source),
      currency: price.currency ?? 'USD',
      pricing: {
        source: price.source,
        currency: price.currency ?? 'USD',
        perMillion: price.perMillion,
        window: price.window ?? null,
        windowBasis: price.windowBasis ?? 'completion',
        asOf: new Date(entry.completedAt).toISOString(),
      },
    };
  }

  /** Build a message record from one ledger entry. */
  function messageRecord(entry, backfill, previous = null) {
    const estimate = entry.estimate ?? estimateFor(entry);
    const price = quoteFor({ provider: entry.provider, model: entry.model }, entry.startedAt, entry.completedAt);
    const computed = estimate === null ? null : estimate.computed;
    const chosen = chooseCharged({ computed, reported: null });
    return {
      v: 1,
      kind: 'message',
      messageId: entry.messageId ?? entry.key,
      messageSeq: entry.seq,
      turn: entry.turn,
      step: entry.step,
      provider: entry.provider,
      model: entry.model,
      account: price?.account ?? null,
      usage: entry.usage,
      startedAt: entry.startedAt,
      completedAt: entry.completedAt,
      responseId: entry.responseId ?? null,
      computed,
      reported: null,
      charged: money(chosen.charged),
      currency: price?.currency ?? 'USD',
      method:
        estimate === null
          ? 'unpriced'
          : estimate.method,
      confidence: chosen.confidence,
      pricing: estimate?.pricing ?? null,
      revision: previous === null ? 1 : (numberOrNull(previous.revision) ?? 1) + 1,
      recordedAt: Date.now(),
      backfill: backfill === true,
    };
  }

  /** Build a correction record for a reported OpenRouter cost. */
  function correctionRecord(entry, previous, reported) {
    const price = quoteFor({ provider: entry.provider, model: entry.model }, entry.startedAt, entry.completedAt);
    const computed = price === null ? null : computeCost(entry.usage, price.perMillion);
    const chosen = chooseCharged({ computed, reported, conservativeMax });
    const method = chosen.method === 'reported' ? 'openrouter-generation' : methodFor(price?.source ?? null);
    return {
      v: 1,
      kind: 'message',
      messageId: entry.messageId ?? entry.key,
      messageSeq: entry.seq,
      turn: entry.turn,
      step: entry.step,
      provider: entry.provider,
      model: entry.model,
      account: price?.account ?? null,
      usage: entry.usage,
      startedAt: entry.startedAt,
      completedAt: entry.completedAt,
      responseId: entry.responseId ?? null,
      computed: computed === null ? null : money(computed),
      reported: money(reported),
      charged: money(chosen.charged),
      currency: price?.currency ?? 'USD',
      method,
      confidence: chosen.confidence,
      pricing:
        price === null
          ? null
          : {
              source: price.source,
              currency: price.currency ?? 'USD',
              perMillion: price.perMillion,
              window: price.window ?? null,
              windowBasis: price.windowBasis ?? 'completion',
              asOf: new Date(entry.completedAt).toISOString(),
            },
      revision: (previous?.revision ?? 1) + 1,
      recordedAt: Date.now(),
      backfill: previous?.backfill === true,
    };
  }

  /** Build an auxiliary-call record. */
  function callRecord(options, captured, sessionId) {
    const route = { provider: options.provider, model: options.model };
    const price = quoteFor(route, captured.startedAt, captured.completedAt);
    const usage = normalizeUsage(captured.usage);
    const computed = price !== null && usage !== null ? computeCost(usage, price.perMillion) : null;
    const chosen = chooseCharged({ computed, reported: null });
    const finishKind = captured.finish?.reason?.kind;
    return {
      v: 1,
      kind: 'call',
      callId: randomUUID(),
      sessionId,
      purpose: options.purpose,
      provider: options.provider,
      model: options.model,
      account: price?.account ?? null,
      startedAt: captured.startedAt,
      completedAt: captured.completedAt,
      status: finishKind === 'error' ? 'error' : finishKind === 'aborted' ? 'aborted' : captured.error === true ? 'error' : 'ok',
      usage,
      computed,
      reported: null,
      charged: money(chosen.charged),
      currency: price?.currency ?? 'USD',
      method: price === null ? 'unpriced' : methodFor(price.source),
      confidence: chosen.confidence,
      pricing:
        price === null
          ? null
          : {
              source: price.source,
              currency: price.currency ?? 'USD',
              perMillion: price.perMillion,
              window: price.window ?? null,
              windowBasis: price.windowBasis ?? 'completion',
              asOf: new Date(captured.completedAt).toISOString(),
            },
      responseId: typeof captured.finish?.replayState?.response?.responseId === 'string' ? captured.finish.replayState.response.responseId : null,
      revision: 1,
      recordedAt: Date.now(),
    };
  }

  /** Queue a record for durable append. */
  function enqueueRecord(sessionId, record) {
    if (!recordCosts || disposed) return;
    const state = states.get(sessionId);
    if (state === undefined || state.isCold) return;
    const key = record.kind === 'message' ? record.messageId : record.callId;
    const previous = state.records.get(key);
    if (previous !== undefined && previous.revision >= record.revision) return;
    const pending = state.pending.get(key);
    if (pending !== undefined && pending.revision >= record.revision) return;
    state.pending.set(key, record);
    if (flushScheduled.has(sessionId)) return;
    flushScheduled.add(sessionId);
    queueMicrotask(() => {
      flushScheduled.delete(sessionId);
      void flush(sessionId);
    });
  }

  /** Append queued records to the session log, one microtask at a time. */
  async function flush(sessionId) {
    const state = states.get(sessionId);
    if (state === undefined || state.isCold || state.pending.size === 0) return;
    const session = state.session ?? liveSession(sessionId);
    if (session === undefined) {
      state.pending.clear();
      return;
    }
    const api = await sessionApi();
    if (api === null || typeof api.appendPluginRecord !== 'function') {
      state.estimateOnly = true;
      state.pending.clear();
      return;
    }
    const records = [...state.pending.values()].sort((left, right) => left.revision - right.revision);
    for (const record of records) {
      const type = record.kind === 'call' ? CALL_RECORD : MESSAGE_RECORD;
      try {
        api.appendPluginRecord(session, type, record);
      } catch (error) {
        if (/reenter|publishing/i.test(String(error?.message))) {
          // The session is publishing another event; retry once after this turn.
          state.pending.set(record.kind === 'message' ? record.messageId : record.callId, record);
          setTimeout(() => void flush(sessionId), 0);
          return;
        }
        ctx.logger?.warn?.(`dsh-yuki-balance: cost record append failed: ${describe(error).message}`);
      }
      state.pending.delete(record.kind === 'message' ? record.messageId : record.callId);
    }
  }

  /** Limited concurrency for generation lookups. */
  function scheduleLive(task) {
    return new Promise((resolve) => {
      liveQueue.push({ task, resolve });
      pumpLive();
    });
  }

  function pumpLive() {
    while (liveActive < 3 && liveQueue.length > 0) {
      const job = liveQueue.shift();
      liveActive += 1;
      Promise.resolve()
        .then(job.task)
        .then(job.resolve, () => job.resolve(null))
        .finally(() => {
          liveActive -= 1;
          pumpLive();
        });
    }
  }

  /**
   * Ask OpenRouter for one generation's reported cost. One request only: the
   * retry schedule lives in `scheduleReported`, because the wait is measured
   * in seconds and must not hold a lookup-queue slot.
   */
  async function resolveReported(route, responseId) {
    if (!reportedEnabled || route === null || typeof responseId !== 'string' || responseId === '') return null;
    const accountId = runtime.accountForProvider(route.provider);
    const account = accountId === null || accountId === undefined ? null : config.accounts[accountId];
    if (account === null || account.kind !== 'openrouter') return null;
    const key = `${accountId}|${responseId}`;
    if (reportedCache.has(key)) return reportedCache.get(key);
    if (reportedInflight.has(key)) return reportedInflight.get(key);
    const task = (async () => {
      const resolved = await helpers.resolveApiKey(ctx, account);
      if (resolved.value === undefined) return null;
      const base = String(account.baseURL ?? 'https://openrouter.ai/api/v1').replace(/\/+$/u, '');
      const url = `${base}/generation?id=${encodeURIComponent(responseId)}`;
      try {
        const body = await helpers.getJson(url, { authorization: `Bearer ${resolved.value}` }, { timeoutMs: config.timeoutMs, signal: undefined });
        const reported = numberOrNull(body?.data?.total_cost);
        if (reported === null) return null;
        return { reported, data: body.data };
      } catch {
        return null;
      }
    })();
    reportedInflight.set(key, task);
    try {
      const result = await task;
      // Only a found charge is durable. A 404 means "not indexed yet" and must
      // be retried; caching it would freeze the list price for good.
      if (result !== null) reportedCache.set(key, result);
      return result;
    } finally {
      reportedInflight.delete(key);
    }
  }

  /** Append one correction for a live message once its charge is known. */
  async function applyReported(state, entry, responseId) {
    const result = await resolveReported({ provider: entry.provider, model: entry.model }, responseId);
    if (result === null || result.reported === null || disposed) return;
    const current = states.get(state.id);
    if (current === undefined || current.isCold) return;
    if (liveSession(state.id) === undefined) return;
    const previous = current.records.get(entry.key);
    const correction = correctionRecord(entry, previous, result.reported);
    if (previous !== undefined && previous.revision >= correction.revision) return;
    if (previous !== undefined && previous.charged === correction.charged && previous.reported === correction.reported) return;
    enqueueRecord(state.id, correction);
  }

  /**
   * Whether a message's route bills to an OpenRouter account. Only that
   * provider has a per-generation charge to ask for; a DeepSeek message has no
   * response id, and a plan-metered route (ChatGPT) has no per-call price, so
   * neither should start a reported-cost chain or keep a chat marked as
   * reconciling.
   * @param route - the message's provider/model.
   */
  function openRouterRoute(route) {
    if (route === null || route === undefined || typeof route.provider !== 'string') return false;
    try {
      const accountId = runtime?.accountForProvider?.(route.provider);
      const kind = accountId === null || accountId === undefined ? undefined : config.accounts[accountId]?.kind;
      return kind === 'openrouter';
    } catch {
      return false;
    }
  }

  /**
   * Schedule the reported-cost corrections for one message. It keeps asking
   * over a few minutes: the charge is indexed seconds after the response, and
   * a slow or briefly unavailable generation index must not leave a
   * confidently wrong list price in the ledger.
   */
  function scheduleReported(state, entry, allowBackfill) {
    if (!reportedEnabled || entry.responseId === null) return;
    if (!openRouterRoute(entry)) return;
    if (allowBackfill === true && backfillReported === false) return;
    const sessionId = state.id;
    const responseId = entry.responseId;
    const chain = `${sessionId}|${entry.key}|${responseId}`;
    if (reportedChains.has(chain)) return;
    reportedChains.add(chain);
    for (const delay of REPORTED_RETRY_MS) {
      const timer = setTimeout(() => {
        if (disposed) return;
        const current = states.get(sessionId);
        if (current === undefined || current.isCold) return;
        if (liveSession(sessionId) === undefined) return;
        const record = current.records.get(entry.key);
        if (record !== undefined && record !== null && record.reported !== null && record.reported !== undefined) return;
        void scheduleLive(() => applyReported(current, entry, responseId));
      }, delay);
      // A queued retry must not keep the Host process alive after teardown.
      if (typeof timer?.unref === 'function') timer.unref();
    }
  }

  /**
   * Schedule the reported-cost correction for one auxiliary LLM call. The
   * call record exists only because a titled/compaction stream also bills, so
   * it deserves the same retry window as an assistant message; a single
   * immediate lookup would leave it on the list price.
   */
  function scheduleCallReported(sessionId, record) {
    if (!reportedEnabled || typeof record?.responseId !== 'string' || record.responseId === '') return;
    const responseId = record.responseId;
    const chain = `${sessionId}|${record.callId}|${responseId}`;
    if (reportedChains.has(chain)) return;
    reportedChains.add(chain);
    for (const delay of REPORTED_RETRY_MS) {
      const timer = setTimeout(() => {
        if (disposed) return;
        const current = states.get(sessionId);
        if (current === undefined || current.isCold) return;
        if (liveSession(sessionId) === undefined) return;
        const previous = current.records.get(record.callId);
        if (previous !== undefined && previous !== null && previous.reported !== null && previous.reported !== undefined) return;
        void scheduleLive(async () => {
          const result = await resolveReported({ provider: record.provider, model: record.model }, responseId);
          if (result === null || result.reported === null || disposed) return;
          const state = states.get(sessionId);
          if (state === undefined || state.isCold) return;
          if (liveSession(sessionId) === undefined) return;
          const seen = state.records.get(record.callId);
          if (seen !== undefined && seen.reported !== null && seen.reported !== undefined) return;
          const chosen = chooseCharged({ computed: record.computed, reported: result.reported, conservativeMax });
          const correction = {
            ...record,
            reported: money(result.reported),
            charged: money(chosen.charged),
            confidence: chosen.confidence,
            method:
              conservativeMax && record.computed !== null && record.computed > result.reported
                ? methodFor(record.pricing?.source ?? null)
                : 'openrouter-generation',
            revision: (seen?.revision ?? 1) + 1,
            recordedAt: Date.now(),
          };
          enqueueRecord(sessionId, correction);
        });
      }, delay);
      if (typeof timer?.unref === 'function') timer.unref();
    }
  }

  /** Record one assistant message after it lands. */
  function recordMessage(state, entry, backfill, previous = null) {    if (previous !== null && previous.pricing != null) return;
    if (previous === null && entry.record !== null) return;
    const record = messageRecord(entry, backfill, previous);
    // A legacy unpriced record is replaced only when the price is known now;
    // rewriting it unchanged would grow the log for nothing.
    if (previous !== null && record.pricing == null) return;
    enqueueRecord(state.id, record);
    scheduleReported(state, entry, backfill);
  }

  /** Backfill a live Session's existing assistant messages. */
  function backfillSession(session) {
    if (!recordCosts || disposed) return;
    const state = stateForLive(session);
    if (state.backfilled) return;
    state.backfilled = true;
    let count = 0;
    for (const entry of state.messages.values()) {
      if (count >= backfillLimit) break;
      if (entry.seq < state.inheritedEventCount) continue;
      if (state.pending.has(entry.key)) continue;
      const existing = entry.record ?? state.records.get(entry.key) ?? null;
      if (existing === null) {
        recordMessage(state, entry, true);
      } else if (config.repriceUnpriced !== false && existing.pricing == null) {
        recordMessage(state, entry, true, existing);
      } else {
        // A resumed chat can hold a list-price record whose charge was never
        // indexed while it ran. Ask again for the messages that are still
        // calculated; the exact figure replaces the estimate, in place.
        if (
          backfillReported &&
          existing.reported === null &&
          existing.confidence !== 'exact' &&
          entry.responseId !== null &&
          Date.now() - (numberOrNull(existing.completedAt) ?? 0) <= RECONCILE_WINDOW_MS
        ) {
          scheduleReported(state, entry, true);
        }
        continue;
      }
      count += 1;
    }
  }

  /** Register one live event. */
  function onSessionEvent(session, event) {
    if (disposed) return;
    let state = states.get(session.id);
    if (state === undefined || state.isCold) {
      state = buildLive(session);
    } else if (event.seq === state.lastSeq + 1) {
      foldEvent(state, event);
      state.lastSeq = event.seq;
    } else if (event.seq > state.lastSeq) {
      state = buildLive(session);
    } else {
      return;
    }
    if (event.type === 'assistant/message' && event.seq >= state.inheritedEventCount) {
      const entry = state.messages.get(
        typeof event.data?.message?.id === 'string' && event.data.message.id !== '' ? event.data.message.id : `seq:${event.seq}`,
      );
      if (entry !== undefined && entry.record === null) recordMessage(state, entry, false);
    }
  }

  /**
   * The billing account a route spends from, as the runtime resolves it. This
   * is what lets a summary name the providers a chat actually used rather
   * than only the one it is on now.
   * @param provider - inference route/provider name from a message record.
   */
  function billingAccount(provider) {
    if (typeof provider !== 'string' || provider === '') return null;
    try {
      const id = typeof runtime?.accountForProvider === 'function' ? runtime.accountForProvider(provider) : null;
      return typeof id === 'string' && id !== '' ? id : null;
    } catch {
      return null;
    }
  }

  /**
   * Price an unpriced historical record in memory when the current tables can
   * quote its route. A live Session still writes the priced replacement record;
   * a cold Session shows the derived figure without rewriting the user's log.
   */
  function effectiveRecord(record) {
    if (
      record === null ||
      record === undefined ||
      config.repriceUnpriced === false ||
      record.confidence !== 'unpriced' ||
      typeof record.provider !== 'string' ||
      typeof record.model !== 'string' ||
      !Number.isFinite(record.completedAt)
    ) {
      return record;
    }
    const price = quoteFor(
      { provider: record.provider, model: record.model },
      Number.isFinite(record.startedAt) ? record.startedAt : record.completedAt,
      record.completedAt,
    );
    if (price === null) return record;
    const computed = computeCost(record.usage, price.perMillion);
    if (computed === null) return record;
    const chosen = chooseCharged({ computed, reported: null });
    return {
      ...record,
      charged: money(chosen.charged),
      computed: money(computed),
      confidence: chosen.confidence,
      method: methodFor(price.source),
      currency: price.currency ?? record.currency,
      pricing: {
        source: price.source,
        currency: price.currency ?? 'USD',
        perMillion: price.perMillion,
        window: price.window ?? null,
        windowBasis: price.windowBasis ?? 'completion',
        asOf: new Date(record.completedAt).toISOString(),
      },
      account: billingAccount(record.provider) ?? record.account ?? null,
      repriced: true,
    };
  }

  /** Summarize one ledger. */
  function summarize(state) {
    const summary = {
      total: 0,
      currency: 'USD',
      // Money per currency. `total` above stays the plain sum of every charge,
      // which is only meaningful while one currency is in play; every figure
      // the browser prints comes from these rows.
      totals: [],
      messages: 0,
      recorded: 0,
      estimated: 0,
      unpriced: 0,
      otherCalls: 0,
      otherTotal: 0,
      otherTotals: [],
      tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      byRoute: [],
      byWindow: [],
      byKind: [],
      accounts: [],
      lastRoute: null,
      lastRecordedAt: state.lastRecordedAt || null,
      asOfSeq: state.lastSeq,
    };
    const routes = new Map();
    const windows = new Map();
    const kinds = new Map();
    const accountIds = new Set();
    const byCurrency = new Map();
    const byCallCurrency = new Map();
    const code = (currency) => (typeof currency === 'string' && currency !== '' ? currency : 'USD');
    const addMoney = (bucket, amount, currency) => {
      const key = code(currency);
      bucket.set(key, (bucket.get(key) ?? 0) + amount);
    };
    const addRoute = (route, total, messages, recorded, estimated, unpriced, currency) => {
      if (route === null || route.provider === null) route = { provider: 'unknown', model: 'unknown' };
      const unit = code(currency);
      const key = `${route.provider}|${route.model}|${unit}`;
      const row =
        routes.get(key) ??
        {
          provider: route.provider,
          model: route.model,
          account: billingAccount(route.provider),
          currency: unit,
          total: 0,
          messages: 0,
          recorded: 0,
          estimated: 0,
          unpriced: 0,
        };
      if (row.account !== null) accountIds.add(row.account);
      row.total += total;
      row.messages += messages;
      row.recorded += recorded;
      row.estimated += estimated;
      row.unpriced += unpriced;
      routes.set(key, row);
    };
    const addWindow = (window, total, messages, currency) => {
      if (typeof window !== 'string' || window === '') return;
      const unit = code(currency);
      const key = `${window}|${unit}`;
      const row = windows.get(key) ?? { window, currency: unit, total: 0, messages: 0 };
      row.total += total;
      row.messages += messages;
      windows.set(key, row);
    };
    const addKind = (kind, total, count, currency) => {
      const unit = code(currency);
      const key = `${kind}|${unit}`;
      const row = kinds.get(key) ?? { kind, currency: unit, total: 0, count: 0 };
      row.total += total;
      row.count += count;
      kinds.set(key, row);
    };
    const seen = new Set();
    let lastRoute = null;
    for (const entry of state.messages.values()) {
      if (entry.seq < state.inheritedEventCount) continue;
      seen.add(entry.key);
      const stored = entry.record ?? state.records.get(entry.key);
      const record = effectiveRecord(stored);
      const usage = record?.usage ?? entry.usage;
      if (usage !== null) {
        summary.tokens.input += usage.inputTokens;
        summary.tokens.output += usage.outputTokens;
        summary.tokens.cacheRead += usage.cacheReadTokens;
        summary.tokens.cacheWrite += usage.cacheWriteTokens;
      }
      summary.messages += 1;
      const route = { provider: record?.provider ?? entry.provider, model: record?.model ?? entry.model };
      if (typeof route.provider === 'string' && typeof route.model === 'string') lastRoute = route;
      if (record !== undefined && record !== null) {
        summary.recorded += 1;
        summary.total += record.charged;
        addMoney(byCurrency, record.charged, record.currency);
        if (record.confidence === 'estimated') summary.estimated += 1;
        if (record.confidence === 'unpriced') summary.unpriced += 1;
        addRoute(
          route,
          record.charged,
          1,
          1,
          record.confidence === 'estimated' ? 1 : 0,
          record.confidence === 'unpriced' ? 1 : 0,
          record.currency,
        );
        addWindow(record.pricing?.window ?? null, record.charged, 1, record.currency);
        addKind('message', record.charged, 1, record.currency);
      } else if (entry.estimate !== null) {
        summary.estimated += 1;
        summary.total += entry.estimate.charged;
        addMoney(byCurrency, entry.estimate.charged, entry.estimate.currency);
        addRoute(route, entry.estimate.charged, 1, 0, 1, 0, entry.estimate.currency);
        addWindow(entry.estimate.pricing?.window ?? null, entry.estimate.charged, 1, entry.estimate.currency);
        addKind('message', entry.estimate.charged, 1, entry.estimate.currency);
      } else {
        summary.unpriced += 1;
        addRoute(route, 0, 1, 0, 0, 1, null);
        addKind('message', 0, 1, null);
      }
    }
    // A record whose message event was inherited away or otherwise missing
    // still counts; this keeps a cold/forked log from silently dropping cost.
    for (const stored of state.records.values()) {
      const record = effectiveRecord(stored);
      if (record.kind !== 'message' || seen.has(record.key)) continue;
      if (record.messageSeq !== undefined && record.messageSeq < state.inheritedEventCount) continue;
      summary.recorded += 1;
      summary.messages += 1;
      summary.total += record.charged;
      addMoney(byCurrency, record.charged, record.currency);
      const route = { provider: record.provider ?? null, model: record.model ?? null };
      addRoute(route, record.charged, 1, 1, 0, record.confidence === 'unpriced' ? 1 : 0, record.currency);
      addWindow(record.pricing?.window ?? null, record.charged, 1, record.currency);
      addKind('message', record.charged, 1, record.currency);
    }
    for (const stored of state.calls.values()) {
      const record = effectiveRecord(stored);
      // A title call is metadata: its record stays, its money does not enter
      // the chat's totals, and it cannot add a second currency to them.
      if (isMetadataCall(record.purpose)) continue;
      summary.otherCalls += 1;
      summary.otherTotal += record.charged;
      summary.total += record.charged;
      addMoney(byCurrency, record.charged, record.currency);
      addMoney(byCallCurrency, record.charged, record.currency);
      if (typeof record.account === 'string' && record.account !== '') accountIds.add(record.account);
      addKind(record.purpose ?? 'other', record.charged, 1, record.currency);
    }
    const currencyRows = (bucket) =>
      [...bucket.entries()]
        .map(([currency, total]) => ({ currency, total: money(total) }))
        .sort((left, right) => left.currency.localeCompare(right.currency));
    summary.byRoute = [...routes.values()].sort((left, right) => right.total - left.total);
    summary.byWindow = [...windows.values()].sort((left, right) => right.total - left.total);
    summary.byKind = [...kinds.values()].sort((left, right) => right.total - left.total);
    summary.accounts = [...accountIds].sort();
    // The route the newest message actually ran on. A closed subagent chat has
    // no live request context, so the browser needs this to pick the money
    // account the chat's cost is billed to.
    summary.lastRoute = lastRoute;
    for (const row of [...summary.byRoute, ...summary.byWindow, ...summary.byKind]) row.total = money(row.total);
    summary.total = money(summary.total);
    summary.otherTotal = money(summary.otherTotal);
    summary.totals = currencyRows(byCurrency);
    summary.otherTotals = currencyRows(byCallCurrency);
    // One currency keeps the old single-figure contract; a mixed tree leaves
    // `currency` at the neutral default and lets `totals` speak.
    if (summary.totals.length === 1) summary.currency = summary.totals[0].currency;
    return summary;
  }

  /**
   * Apply the exact charges already fetched in this process to a freshly
   * built cold state. Without this, the 60-second cold cache would rebuild
   * from the log and the figure would rewind to list price, then climb again
   * on the next reconciliation pass.
   * @param state - a just-folded cold ledger state.
   */
  function applyCachedReported(state) {
    if (!reportedEnabled) return;
    for (const entry of state.messages.values()) {
      if (entry.responseId === null) continue;
      if (!openRouterRoute(entry)) continue;
      const accountId = runtime.accountForProvider(entry.provider);
      if (accountId === null || accountId === undefined) continue;
      const cached = reportedCache.get(`${accountId}|${entry.responseId}`);
      if (cached === null || cached === undefined || cached.reported === null) continue;
      const record = entry.record ?? state.records.get(entry.key);
      if (record === null || record === undefined) continue;
      if (record.reported !== null && record.reported !== undefined) continue;
      const correction = normalizeRecord(correctionRecord(entry, record, cached.reported));
      if (correction === null) continue;
      state.records.set(entry.key, correction);
      if (entry.record !== null && entry.record !== undefined) entry.record = correction;
    }
  }

  /**
   * Recover exact charges for a closed Session, in memory.
   *
   * A chat that is no longer live keeps the records its run wrote. When a
   * record was frozen on the list price because the charge was not indexed
   * yet, the exact figure is fetched here and applied to the cached state; the
   * Session log itself is never rewritten. The next poll renders the corrected
   * total, so opening an old chat repairs its figure without re-running it.
   * @param state - a cold ledger state.
   */
  function reconcileCold(state) {
    if (!reportedEnabled || state === null || state.isCold !== true) return;
    const now = Date.now();
    let started = 0;
    for (const entry of state.messages.values()) {
      if (started >= COLD_LOOKUP_PER_SNAPSHOT) break;
      if (entry.responseId === null) continue;
      if (!openRouterRoute(entry)) continue;
      const record = entry.record ?? state.records.get(entry.key);
      if (record === undefined || record === null) continue;
      if (record.reported !== null && record.reported !== undefined) continue;
      if (record.confidence === 'exact') continue;
      const completedAt = numberOrNull(record.completedAt) ?? numberOrNull(entry.completedAt);
      if (completedAt === null || now - completedAt > RECONCILE_WINDOW_MS) continue;
      const attemptKey = `${state.id}|${entry.key}`;
      const last = coldLookups.get(attemptKey);
      if (last !== undefined && now - last < COLD_LOOKUP_BACKOFF_MS) continue;
      coldLookups.set(attemptKey, now);
      started += 1;
      void scheduleLive(async () => {
        const result = await resolveReported({ provider: entry.provider, model: entry.model }, entry.responseId);
        if (result === null || result.reported === null || disposed) return;
        const current = states.get(state.id);
        if (current === undefined) return;
        const previous = current.records.get(entry.key) ?? record;
        if (previous.reported !== null && previous.reported !== undefined) return;
        // Normalize before storing: a hand-built correction without its record
        // key would be counted a second time by summarize's orphan pass.
        const correction = normalizeRecord(correctionRecord(entry, previous, result.reported));
        if (correction === null) return;
        current.records.set(entry.key, correction);
        if (entry.record !== null && entry.record !== undefined) entry.record = correction;
      });
    }
  }

  /**
   * Whether a chat still holds a list-price record whose exact charge may be
   * recoverable. Used to mark a closing figure with `~` while the cold-chat
   * reconciliation is still working through the log.
   * @param state - a ledger state.
   */
  function unreconciled(state) {
    if (!reportedEnabled) return false;
    const now = Date.now();
    for (const entry of state.messages.values()) {
      if (entry.responseId === null) continue;
      if (!openRouterRoute(entry)) continue;
      const record = entry.record ?? state.records.get(entry.key);
      if (record === null || record === undefined) continue;
      if (record.reported !== null && record.reported !== undefined) continue;
      const completedAt = numberOrNull(record.completedAt);
      if (completedAt !== null && now - completedAt <= RECONCILE_WINDOW_MS) return true;
    }
    return false;
  }

  /** Flatten a traceSession descendant tree. */
  async function collectDescendants(nodes, parentId, depth, out, statesSeen) {    for (const node of nodes) {
      const id = node?.session?.header?.id;
      if (typeof id !== 'string') continue;
      const state = await ensureState(id);
      if (state === null) continue;
      statesSeen.set(id, state);
      const parentState = parentId === null ? null : statesSeen.get(parentId) ?? (await ensureState(parentId));
      const label = parentState?.catalogLabels?.get(id) ?? id;
      out.push({
        id,
        label,
        // The durable child name the parent reserved ("atlas", "whale", ...);
        // absent for one-shot children and older logs.
        name: parentState?.catalogNames?.get(id) ?? null,
        parentId,
        depth,
        origin: node?.session?.header?.origin ?? null,
        own: summarize(state),
      });
      await collectDescendants(node?.descendants ?? [], id, depth + 1, out, statesSeen);
    }
  }

  /** Build the per-chat cost document. */
  async function snapshot(sessionId) {
    if (typeof sessionId !== 'string' || sessionId === '') return null;
    const targetState = await ensureState(sessionId);
    if (targetState === null) return null;
    // A session opened after activation becomes live here first; backfill it
    // now so its legacy unpriced records are replaced with priced ones.
    const live = liveSession(sessionId);
    if (live !== undefined && targetState.isCold !== true && backfillLive && targetState.backfilled !== true) {
      backfillSession(live);
    }
    const own = summarize(targetState);
    const nodes = [];
    const treeAccounts = new Set(own.accounts);
    let complete = true;
    let descendantTotal = 0;
    let descendantMessages = 0;
    const query = ctx.get('sessionQuery');
    const canTrace = typeof query?.traceSession === 'function';
    let traceFailed = false;
    if (canTrace) {
      try {
        const trace = await query.traceSession(sessionId);
        const seen = new Map([[sessionId, targetState]]);
        await collectDescendants(trace.descendants ?? [], sessionId, 1, nodes, seen);
      } catch {
        traceFailed = true;
        complete = false;
      }
    } else {
      complete = false;
    }
    if (nodes.length === 0 && (!canTrace || traceFailed)) {
      // A live-only fallback when session-query is unavailable: walk the live
      // store's headers so a running child is still visible.
      const sessions = ctx.get('sessions');
      if (typeof sessions?.list === 'function') {
        const all = sessions.list();
        const children = new Map();
        for (const session of all) {
          const parent = session.header?.parentSession;
          if (typeof parent !== 'string') continue;
          const list = children.get(parent) ?? [];
          list.push(session);
          children.set(parent, list);
        }
        const walk = async (parentId, depth, out) => {
          for (const session of children.get(parentId) ?? []) {
            const state = stateForLive(session);
            out.push({ id: session.id, label: targetState.catalogLabels.get(session.id) ?? session.id, name: targetState.catalogNames.get(session.id) ?? null, parentId, depth, origin: session.header?.origin ?? null, own: summarize(state) });
            await walk(session.id, depth + 1, out);
          }
        };
        await walk(sessionId, 1, nodes);
      }
    }
    let reconciling = false;
    // Money per currency for the whole tree: a child on a rouble route and a
    // parent on a dollar one must each keep their own sum, never a mixed one.
    const descendantCosts = new Map();
    const addCosts = (target, rows) => {
      for (const row of Array.isArray(rows) ? rows : []) {
        if (row === null || typeof row !== 'object') continue;
        const currency = typeof row.currency === 'string' && row.currency !== '' ? row.currency : 'USD';
        const amount = numberOrNull(row.total);
        if (amount === null) continue;
        target.set(currency, (target.get(currency) ?? 0) + amount);
      }
    };
    const costRows = (bucket) =>
      [...bucket.entries()]
        .map(([currency, total]) => ({ currency, total: money(total) }))
        .sort((left, right) => left.currency.localeCompare(right.currency));
    for (const node of nodes) {
      for (const id of node.own.accounts) treeAccounts.add(id);
      addCosts(descendantCosts, node.own.totals);
      descendantTotal += node.own.total;
      descendantMessages += node.own.messages;
      // A child chat is usually closed while its parent is open; recover the
      // charges its records were frozen without, so the parent's tree total
      // matches the bill instead of only the child's own chat doing so.
      const childState = await ensureState(node.id);
      if (childState !== null) {
        reconcileCold(childState);
        reconciling = reconciling || unreconciled(childState);
      }
    }
    reconcileCold(targetState);
    reconciling = reconciling || unreconciled(targetState);
    const api = await sessionApi();
    return {
      sessionId,
      currency: 'USD',
      startBalance: targetState.startBalance,
      own,
      // The route this chat's newest message ran on. The browser resolves a
      // closed chat's paying account from it when there is no live context.
      lastRoute: own.lastRoute ?? null,
      // Every billing account this chat tree has spent from: the current
      // model, an earlier model in the same chat, and each subagent chat's
      // own route. The browser needs this to show one balance per provider.
      accounts: [...treeAccounts].sort(),
      costs: costRows(
        (() => {
          const tree = new Map();
          addCosts(tree, own.totals);
          for (const [currency, total] of descendantCosts) tree.set(currency, (tree.get(currency) ?? 0) + total);
          return tree;
        })(),
      ),
      descendants: {
        total: money(descendantTotal),
        costs: costRows(descendantCosts),
        sessions: nodes.length,
        messages: descendantMessages,
        nodes,
      },
      total: money(own.total + descendantTotal),
      estimated: own.estimated > 0 || nodes.some((node) => node.own.estimated > 0),
      unpriced: own.unpriced + nodes.reduce((sum, node) => sum + node.own.unpriced, 0),
      complete,
      // A closed chat's exact charges are being recovered in the background;
      // keep the figure marked as provisional until they are all in.
      reconciling,
      storage: api === null || !recordCosts ? 'estimate-only' : 'session-log',
      scannedAt: Date.now(),
    };
  }

  const onCreated = (session) => {
    setTimeout(() => {
      if (disposed) return;
      stateForLive(session);
      if (backfillLive) backfillSession(session);
      captureStartBalance(session);
    }, 0);
  };
  const onEvent = (session, event) => onSessionEvent(session, event);
  const onStream = (options, next) => {
    if (options?.purpose === undefined) return next();
    return observeAuxiliary(options, next());
  };

  /** Transparent observer around a purpose-tagged LLM stream. */
  function observeAuxiliary(options, stream) {
    return (async function* () {
      const startedAt = Date.now();
      let usage;
      let finish;
      let failed = false;
      try {
        for await (const chunk of stream) {
          if (chunk?.type === 'usage') usage = chunk.usage;
          if (chunk?.type === 'finish') finish = chunk;
          yield chunk;
        }
      } catch (error) {
        failed = true;
        throw error;
      } finally {
        const sessionId = typeof options?.sessionId === 'string' ? options.sessionId : null;
        if (sessionId !== null && !disposed) {
          const session = liveSession(sessionId);
          if (session !== undefined) {
            const state = stateForLive(session);
            const record = callRecord(options, {
              usage,
              finish,
              startedAt,
              completedAt: Date.now(),
              error: failed,
            }, sessionId);
            enqueueRecord(sessionId, record);
            scheduleCallReported(sessionId, record);
          }
        }
      }
    })();
  }

  if (recordCosts) {
    ctx.on('session/created', onCreated);
    ctx.on('session/event', onEvent);
    ctx.on('llm/stream', onStream, { global: true, prepend: true });
    // Warm the API and the live sessions already present at activation.
    void sessionApi();
    const sessions = ctx.get('sessions');
    if (typeof sessions?.list === 'function') {
      for (const session of sessions.list()) {
        setTimeout(() => {
          if (disposed) return;
          stateForLive(session);
          if (backfillLive) backfillSession(session);
          // A Session created moments before the plugin loaded still has a
          // truthful start; an older one does not, and must show no snapshot.
          const createdAt = numberOrNull(session.header?.createdAt);
          if (createdAt !== null && Date.now() - createdAt <= 120_000) captureStartBalance(session);
        }, 0);
      }
    }
  }

  return {
    snapshot,
    dispose() {
      disposed = true;
      states.clear();
      appendQueue.clear();
      flushScheduled.clear();
      reportedCache.clear();
      reportedInflight.clear();
      reportedChains.clear();
      coldLookups.clear();
      liveQueue.length = 0;
    },
  };
}
