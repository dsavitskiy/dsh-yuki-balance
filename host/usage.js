/**
 * dsh-yuki-balance-usage — Host half.
 *
 * Two facts, two sources:
 *
 * - **Balance and key limit** come from each provider's own billing API, read
 *   with the same credential reference the inference route uses.
 * - **Total token usage** is folded out of this machine's session logs: every
 *   committed `assistant/message` carries the `usage` the provider reported,
 *   attributed to the provider route that produced it. A background warm-up
 *   reads the stored corpus once, then `session/event` keeps it current, so a
 *   running turn shows up without a rescan.
 *
 * The browser half polls one read-only JSON document. Secrets never leave this
 * process: the snapshot carries money figures and token counts, never a
 * credential or a key fragment.
 *
 * @module dsh-yuki-balance-usage
 */

/** Cordis plugin name, used by the loader row. */
export const name = 'dsh-yuki-balance-usage';

/** The Web carrier is the plugin's only hard dependency; domain services are optional. */
export const inject = ['webServer'];

/**
 * Route the browser half polls. Distinctive so it cannot collide with a
 * shell route, and frozen at the standalone plugin's path: the browser half
 * and the helpers in `scripts/` spell it.
 */
const DEFAULT_PATH = '/__dsh_provider_usage/snapshot';

/**
 * Provider accounts polled by default. Every credential reference is one the
 * shipped profile's inference routes already use; a user with other routes
 * replaces this table through the row's `config.accounts`.
 */
const DEFAULT_ACCOUNTS = {
  openrouter: {
    kind: 'openrouter',
    label: 'OpenRouter',
    apiKeyEnv: 'OPENROUTER_API_KEY',
    baseURL: 'https://openrouter.ai/api/v1',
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
  },
  zai: {
    kind: 'zai',
    label: 'Z.AI',
    apiKeyEnv: 'ZAI_API_KEY',
    baseURL: 'https://api.z.ai',
    // Z.AI's console has no per-key limit endpoint. This is the same
    // customer-account report its billing page reads; `availableBalance` is
    // what the next request can spend.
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
 * Provider route → account. A route is an llm adapter registration name; two
 * routes of one provider share one credential, so both OpenRouter routes of the
 * shipped profile point at the same account.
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
    rescanMs: positiveInt(source.rescanMs, 300_000),
    timeoutMs: positiveInt(source.timeoutMs, 8_000),
    allowNonLoopback: source.allowNonLoopback === true,
    accounts,
    routes,
  };
}

/** Clamp an integer config field to a positive value. */
function positiveInt(value, fallback) {
  return Number.isSafeInteger(value) && value > 0 ? value : fallback;
}

/** A number from a provider payload or a session event: finite numbers and numeric strings only. */
function numberOrNull(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

/** Round a money figure to micro-units so float noise does not surface as 8.199999. */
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

/** A short, non-secret description of a failed call. */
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
 * @returns the secret, or a reason when unconfigured. Never logged.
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
      balance = { amount: money(totalCredits - totalUsage), purchased: totalCredits, used: totalUsage };
    }
  } catch (error) {
    // `/credits` needs a management key; an inference key answers 403 and the
    // key limit below still describes what the next request can spend.
    note = isForbidden(error)
      ? { code: 'management-key-required', message: 'Account credits need an OpenRouter management key' }
      : describeError(error);
  }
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
    note: null,
  };
}

/**
 * Read a Z.AI pay-as-you-go key's balance. Z.AI's console reports no per-key
 * cap; the customer-account report carries the available balance and the
 * all-time spend. Its API answers HTTP 200 for some failures, so the body's
 * `success` flag is the error signal, not the status line.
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
    note: null,
  };
}

/**
 * The paid OpenAI API route. Its inference key can use the ChatGPT-subscription
 * API credit grant but cannot read grant balances: the legacy credit-grants
 * endpoint and the Admin costs endpoint reject this key type. Keep the balance
 * explicitly unavailable instead of inventing one from local usage. Token
 * totals still come from the session ledger.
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
 * The token ledger: one fold per Session over its committed `assistant/message`
 * events, attributed to the provider route in each message's source.
 *
 * The fold is watermark-driven (`entry.lastSeq`), so the warm-up scan and the
 * live `session/event` feed compose: an event counted by one is skipped by the
 * other, whether it arrived before, during, or after the scan.
 */
function createLedger(ctx, config) {
  /** SessionId -> { lastSeq, routes: Map<routeKey, row>, messages, unreadable } */
  const perSession = new Map();
  let controller = new AbortController();
  let inflight = null;
  let updatedAt = 0;
  const scan = {
    status: 'idle',
    scanned: 0,
    total: 0,
    failed: 0,
    startedAt: null,
    finishedAt: null,
    error: null,
  };

  /** The session's ledger cell, created before any await so live events land in it. */
  function entryFor(id) {
    let entry = perSession.get(id);
    if (entry === undefined) {
      entry = { lastSeq: -1, routes: new Map(), messages: 0, unreadable: false, scanned: false, pending: [] };
      perSession.set(id, entry);
    }
    return entry;
  }

  /**
   * Fold a run of events into one Session's cell. Pure and synchronous: the
   * caller may hand a whole stored log or a single live event.
   */
  function foldEvents(entry, events) {
    for (const event of events) {
      if (event === null || typeof event !== 'object') continue;
      const seq = numberOrNull(event.seq);
      if (seq !== null) {
        if (seq <= entry.lastSeq) continue;
        entry.lastSeq = seq;
      }
      if (event.type !== 'assistant/message') continue;
      const data = event.data !== null && typeof event.data === 'object' ? event.data : null;
      const usage = data?.usage;
      if (usage === null || usage === undefined || typeof usage !== 'object') continue;
      const source = data?.message !== null && typeof data?.message === 'object' ? data.message.source : null;
      const provider =
        source !== null && typeof source?.provider === 'string' && source.provider !== '' ? source.provider : 'unknown';
      const model = source !== null && typeof source?.model === 'string' ? source.model : '';
      const key = `${provider}\u0000${model}`;
      let row = entry.routes.get(key);
      if (row === undefined) {
        row = { provider, model, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, messages: 0 };
        entry.routes.set(key, row);
      }
      // `inputTokens` is UNCACHED input: the provider reports the cache buckets
      // beside it, and `totalTokens` is their sum (verified against this
      // machine's logs), so the four buckets are simply added.
      row.input += numberOrNull(usage.inputTokens) ?? 0;
      row.output += numberOrNull(usage.outputTokens) ?? 0;
      row.cacheRead += numberOrNull(usage.cacheReadTokens) ?? 0;
      row.cacheWrite += numberOrNull(usage.cacheWriteTokens) ?? 0;
      row.messages += 1;
      entry.messages += 1;
    }
  }

  /** Read one stored session's raw events, with the replay-validating reader as fallback. */
  async function readStoredEvents(id, signal) {
    const persistence = ctx.get('sessionPersistence');
    if (persistence !== undefined && typeof persistence.open === 'function') {
      const handle = await persistence.open(id, 'read', { signal });
      try {
        const result = await handle.read(undefined, undefined, { signal });
        return Array.isArray(result?.events) ? result.events : [];
      } finally {
        try {
          await handle.close();
        } catch {
          /* a read handle closes on its own; a failed close must not lose the fold */
        }
      }
    }
    const query = ctx.get('sessionQuery');
    if (query !== undefined && typeof query.readSession === 'function') {
      const log = await query.readSession(id);
      return Array.isArray(log?.events) ? log.events : [];
    }
    return null;
  }

  /** Every logical Session this process can see, live sessions included. */
  async function listSessionIds(signal) {
    const ids = [];
    const seen = new Set();
    const add = (value) => {
      const id = typeof value === 'string' ? value : String(value ?? '');
      if (id === '' || seen.has(id)) return;
      seen.add(id);
      ids.push(id);
    };
    const query = ctx.get('sessionQuery');
    if (query !== undefined && typeof query.listSessions === 'function') {
      const records = await query.listSessions(signal);
      for (const record of records) add(record?.header?.id);
    } else {
      const persistence = ctx.get('sessionPersistence');
      if (persistence !== undefined && typeof persistence.list === 'function') {
        const snapshots = await persistence.list({ signal });
        for (const snapshot of snapshots) add(snapshot?.header?.id);
      }
    }
    // A live Session whose durable prefix does not exist yet is still readable
    // in memory, and it is exactly the one a user is producing tokens with.
    const sessions = ctx.get('sessions');
    if (sessions !== undefined && typeof sessions.list === 'function') {
      for (const session of sessions.list()) add(session?.id);
    }
    return ids;
  }

  /**
   * Fold one Session: from memory when it is live, otherwise from durable
   * storage, then flush whatever live events were buffered while the entry was
   * still unscanned. A resumed Session's first live event can carry a seq well
   * past a history this process has never folded, so a live event for an
   * unscanned entry is never counted immediately: the stored log is folded
   * first, and the seq watermark then skips the duplicates.
   */
  async function foldSession(id, signal) {
    const entry = entryFor(id);
    try {
      const sessions = ctx.get('sessions');
      const live = sessions !== undefined && typeof sessions.get === 'function' ? sessions.get(id) : undefined;
      if (live !== undefined && live !== null && typeof live.snapshotEvents === 'function') {
        foldEvents(entry, live.snapshotEvents());
      } else {
        const events = await readStoredEvents(id, signal);
        if (events === null) {
          entry.unreadable = true;
        } else {
          foldEvents(entry, events);
        }
      }
    } catch {
      // One unreadable log (an older format generation, a torn tail) must not
      // empty the total: skip it and retry on the next rescan.
      entry.unreadable = true;
      scan.failed += 1;
    }
    const pending = entry.pending;
    entry.pending = [];
    entry.scanned = true;
    if (pending.length > 0) foldEvents(entry, pending);
  }

  async function runScan() {
    scan.status = 'scanning';
    scan.startedAt = Date.now();
    scan.finishedAt = null;
    scan.scanned = 0;
    scan.failed = 0;
    scan.error = null;
    const signal = controller.signal;
    let ids;
    try {
      ids = await listSessionIds(signal);
    } catch (error) {
      scan.status = 'error';
      scan.error = describeError(error);
      scan.finishedAt = Date.now();
      return;
    }
    scan.total = ids.length;
    for (const id of ids) {
      if (signal.aborted) break;
      await foldSession(id, signal);
      scan.scanned += 1;
    }
    scan.status = signal.aborted ? 'idle' : 'ready';
    scan.finishedAt = Date.now();
    updatedAt = scan.finishedAt;
  }

  /** Start (or join) the warm-up scan. Never rejects: failures land in `scan.error`. */
  function startScan() {
    if (inflight !== null) return inflight;
    inflight = runScan().finally(() => {
      inflight = null;
    });
    return inflight;
  }

  /**
   * A live committed event. An entry whose history has not been folded yet
   * seeds from the live Session's own log first (synchronously, so no event can
   * slip in between) and only then counts the event; a Session this process
   * cannot read yet buffers instead of counting a suffix as if it were whole.
   */
  function ingest(session, event) {
    const id = typeof session?.id === 'string' ? session.id : String(session?.id ?? '');
    if (id === '') return;
    const entry = entryFor(id);
    if (entry.scanned !== true && entry.pending.length === 0) {
      const sessions = ctx.get('sessions');
      const live = sessions !== undefined && typeof sessions.get === 'function' ? sessions.get(id) : undefined;
      if (live !== undefined && live !== null && typeof live.snapshotEvents === 'function') {
        // The live Session carries its whole lifecycle, restored prefix included.
        foldEvents(entry, live.snapshotEvents());
        entry.scanned = true;
      }
    }
    if (entry.scanned === true) {
      foldEvents(entry, [event]);
    } else {
      entry.pending.push(event);
      if (entry.pending.length > 20_000) {
        // A Session whose stored log never became readable must not absorb
        // events forever: take what is buffered and move on.
        const pending = entry.pending;
        entry.pending = [];
        entry.scanned = true;
        foldEvents(entry, pending);
      }
    }
    updatedAt = Date.now();
  }

  /** Which account a provider route bills to: configured first, then kind prefix. */
  function accountForProvider(provider) {
    const direct = config.routes[provider];
    if (typeof direct === 'string' && config.accounts[direct] !== undefined) return direct;
    for (const [id, account] of Object.entries(config.accounts)) {
      if (typeof account.kind === 'string' && (provider === account.kind || provider.startsWith(account.kind))) return id;
    }
    return 'other';
  }

  const EMPTY = () => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, messages: 0, sessions: 0 });

  /** Sum the per-Session cells into per-account and whole-machine figures. */
  function snapshot() {
    const totals = EMPTY();
    const accounts = {};
    const routes = new Map();
    for (const entry of perSession.values()) {
      if (entry.messages === 0) continue;
      const counted = new Set();
      for (const row of entry.routes.values()) {
        const accountId = accountForProvider(row.provider);
        const account = (accounts[accountId] ??= EMPTY());
        const routeKey = `${row.provider}\u0000${row.model}`;
        const route = routes.get(routeKey) ?? {
          provider: row.provider,
          model: row.model,
          account: accountId,
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          total: 0,
          messages: 0,
        };
        const total = row.input + row.output + row.cacheRead + row.cacheWrite;
        for (const target of [totals, account, route]) {
          target.input += row.input;
          target.output += row.output;
          target.cacheRead += row.cacheRead;
          target.cacheWrite += row.cacheWrite;
          target.total += total;
          target.messages += row.messages;
        }
        routes.set(routeKey, route);
        if (!counted.has(accountId)) {
          counted.add(accountId);
          account.sessions += 1;
        }
      }
      if (counted.size > 0) totals.sessions += 1;
    }
    const byAccount = {};
    for (const [id, account] of Object.entries(accounts)) {
      byAccount[id] = {
        ...account,
        routes: [...routes.values()]
          .filter((route) => route.account === id)
          .sort((left, right) => right.total - left.total)
          .slice(0, 12),
      };
    }
    return {
      status: scan.status,
      scanned: scan.scanned,
      total: scan.total,
      failed: scan.failed,
      startedAt: scan.startedAt,
      finishedAt: scan.finishedAt,
      updatedAt: updatedAt === 0 ? null : updatedAt,
      error: scan.error,
      totals,
      accounts: byAccount,
      topRoutes: [...routes.values()].sort((left, right) => right.total - left.total).slice(0, 12),
    };
  }

  return {
    startScan,
    ingest,
    snapshot,
    abort() {
      controller.abort(new Error('dsh-yuki-balance-usage unloaded'));
      controller = new AbortController();
    },
  };
}

/**
 * The provider readings: cached per account, refreshed on a cadence, keeping
 * the last good figures when a call fails.
 */
function createProviders(ctx, config) {
  const ids = Object.keys(config.accounts);
  const accounts = {};
  for (const id of ids) {
    accounts[id] = { id, label: config.accounts[id].label ?? id, kind: config.accounts[id].kind, ok: false, pending: true };
  }
  const state = {
    accounts,
    order: ids,
    lastRefresh: 0,
    inflight: null,
    controller: new AbortController(),
    warned: new Set(),
  };

  /** Publish one reading, keeping the last good figures on failure. */
  function settle(id, reading) {
    const previous = state.accounts[id] ?? { id };
    const at = Date.now();
    if (reading.ok === true) {
      state.accounts[id] = { ...previous, ...reading, id, ok: true, pending: false, checkedAt: at, updatedAt: at, error: null };
      if (state.warned.delete(id)) ctx.logger?.info?.(`dsh-yuki-balance-usage: ${id} recovered`);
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
      ctx.logger?.warn?.(`dsh-yuki-balance-usage: ${id} unavailable: ${state.accounts[id].error.message}`);
    }
  }

  /** Refresh every account (single flight). */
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
      await Promise.all(jobs);
    })();
    try {
      await state.inflight;
    } finally {
      state.inflight = null;
    }
    return undefined;
  }

  function snapshot() {
    return { accounts: state.accounts, order: state.order };
  }

  return { state, refresh, snapshot, abort: () => state.controller.abort(new Error('dsh-yuki-balance-usage unloaded')) };
}

/**
 * Mount the provider poller, the token ledger, the read-only route, and the
 * unload cleanup.
 * @param ctx - Host plugin context (needs `webServer`).
 * @param rawConfig - the loader row's config, unvalidated by design.
 */
export function apply(ctx, rawConfig) {
  const config = normalizeConfig(rawConfig);
  const providers = createProviders(ctx, config);
  const ledger = createLedger(ctx, config);

  ctx.effect(() => () => providers.abort(), 'dsh-yuki-balance-usage: fetch lifetime');
  ctx.effect(() => () => ledger.abort(), 'dsh-yuki-balance-usage: scan lifetime');

  // A cold start can race the credential store: the very first provider call
  // may land before `credentials` can answer. Retry a failure on a short
  // backoff (5s, 10s, 20s, 40s) instead of staying blind for a whole interval.
  ctx.effect(
    () => {
      let disposed = false;
      let timer = null;
      let failures = 0;
      const run = async () => {
        timer = null;
        try {
          await providers.refresh();
        } catch {
          /* settle() records each account's own failure */
        }
        if (disposed) return;
        const failed = Object.values(providers.state.accounts).some((account) => account.ok === false);
        failures = failed ? failures + 1 : 0;
        const delay = failures === 0 ? config.refreshMs : Math.min(config.refreshMs, 5_000 * 2 ** Math.min(failures - 1, 4));
        timer = setTimeout(run, delay);
      };
      timer = setTimeout(run, 0);
      return () => {
        disposed = true;
        if (timer !== null) clearTimeout(timer);
        timer = null;
      };
    },
    'dsh-yuki-balance-usage: refresh loop',
  );

  // Warm the ledger once, then rescan on a slow cadence for Sessions that were
  // written outside this process (another Harness instance, a restored log).
  void ledger.startScan();
  ctx.effect(
    () => {
      const timer = setInterval(() => {
        void ledger.startScan();
      }, config.rescanMs);
      return () => clearInterval(timer);
    },
    'dsh-yuki-balance-usage: rescan loop',
  );

  // Live turns: every committed event passes here, and the ledger's watermark
  // keeps it and the scan from counting the same message twice.
  ctx.on('session/event', (session, event) => {
    try {
      ledger.ingest(session, event);
    } catch {
      /* one malformed event must not disturb the session feed */
    }
  });

  const handler = async (request, response) => {
    const loopback = isLoopbackAddress(request.socket.remoteAddress);
    // Reuse the harness fence the way its own browser routes do: the
    // Host/Origin check plus browser authentication. A 403 (foreign Host or
    // Origin) is final; a 401 still serves a loopback caller, so a transport
    // whose page cannot present the login cookie keeps the page working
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
      response.end('dsh-yuki-balance-usage: loopback access only');
      return;
    }
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      response.writeHead(405, { allow: 'GET, HEAD', 'content-type': 'text/plain; charset=utf-8' });
      response.end('method not allowed');
      return;
    }
    // The Refresh control asks for a fresh read instead of the cached one; a
    // plain poll keeps the cheap path and lets the cadence do the work.
    let force = false;
    try {
      force = new URL(request.url ?? '/', 'http://localhost').searchParams.get('force') === '1';
    } catch {
      force = false;
    }
    if (force) {
      try {
        await providers.refresh();
      } catch {
        /* settle() recorded the failure; the page keeps the last good figures */
      }
    }
    let body;
    try {
      const providerPart = providers.snapshot();
      body = {
        v: 1,
        generatedAt: Date.now(),
        refreshMs: config.refreshMs,
        accounts: providerPart.accounts,
        order: providerPart.order,
        tokens: ledger.snapshot(),
      };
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
    // Warm the cache for the next poll without delaying this response, and
    // never faster than the configured interval.
    if (Date.now() - providers.state.lastRefresh >= config.refreshMs) void providers.refresh();
  };

  ctx.effect(
    () => ctx.webServer.register({ kind: 'exact', path: config.path, handler }),
    'dsh-yuki-balance-usage: snapshot route',
  );
}
