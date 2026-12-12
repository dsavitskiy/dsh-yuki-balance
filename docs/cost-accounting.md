# Truly correct cost accounting in chats

> Historical design note, written 2026-11-08 when this half lived in
> `~/dotfiles/dsh/bundles/provider-budget` (mirrored in `~/Projects/dsh/balance`).
> Those paths are historical; the implementation now lives in this package —
> `host/cost-model.js`, `host/cost-accounting.js`, and `index.js`.

**Status:** implemented on 2026-11-08 in `~/dotfiles/dsh/bundles/provider-budget`
and mirrored to [`../balance/plugin`](../balance/plugin). The host is reloaded and
writing/reading records (`storage: "session-log"`); the client needs a page
refresh. This document remains the design/verification reference.
**Date:** 2026-11-08
**Author:** DSH session
**Installed app:** 0.2.2-rc.1 (patched `app.asar`; provider-budget plugin linked from `~/dotfiles/dsh/bundles/provider-budget`)

---

## 1. The goal

Replace the current estimate with a **per-call cost ledger**:

- one durable cost record per billable model call, written into that chat's session history;
- the record freezes the route (`provider`/`model`), the token buckets, the **list price** and the window that applied **at that call**, so a later model switch, price change or peak/off-peak change cannot re-price history;
- every call records a **computed** cost from the list price (OpenRouter `/models`, DeepSeek published table); for OpenRouter, the provider's reported `total_cost` is **preferred when available**, with the computed figure as the fallback;
- subagents record into their own sessions; each chat displays its own cost, and the main chat displays its subagent tree total;
- the UI states coverage honestly: exact, calculated, estimated, unpriced.

Non-goals for the first cut:

- FX conversion (USD only; DeepSeek documents USD, OpenRouter bills USD);
- historical auxiliary calls that left no usage in the log (notably session-title calls);
- web search/fetch per-request fees (the search path does not use `ctx.llm` and logs no usage);
- failed agent attempts that emit no usage chunk (they can be added later from `assistant/attempt` streams).

---

## 1.1 Terminology (important)

The word “live” was ambiguous in the first draft. This plan separates these
concepts:

| Term | Meaning | Where it comes from |
| --- | --- | --- |
| **List price** (catalog price) | the per-token rate a provider publishes for a model | OpenRouter `GET /api/v1/models` → `pricing`; DeepSeek official has **no pricing in `/models`**, so the published price sheet / local table is used |
| **Computed cost** | `usage × list price`, with the peak/off-peak window that applied at completion | local calculation from the session's usage and the list price |
| **Reported cost** | the provider's actual cost for one completed generation | OpenRouter `GET /api/v1/generation?id=…` → `total_cost`; DeepSeek official has **no per-request cost endpoint** |
| **Recorded / charged cost** | the number frozen into the session record and summed by the UI | `reported` when the provider reports it; otherwise `computed` (an optional conservative mode can take `max(computed, reported)`) |

So: what I called “live cost” in the first draft is **reported cost** here, not
the `/models` list price. The stream itself reports **token usage**, not money; OpenRouter can
optionally include a cost field in the completion usage, but the harness's
pi-ai adapter does not request it, so the reliable route is the post-stream
`/generation` lookup. DeepSeek's `/models` response was checked on 2026-11-08:
it lists ids, context, modalities and effort, but no prices, so the local table
is not an omission to fix on our side.

The core requirement — per-message accounting that survives model and
peak/off-peak changes — does not depend on which source supplies the amount.
For OpenRouter the **reported** actual cost is the best source; the list price
is the fallback. For DeepSeek the list price is the only source, because no
per-request cost endpoint exists. The OpenRouter `/generation` lookup can be
disabled independently, in which case list price is used throughout.

## 2. What exists today

### 2.1 The current number is an estimate by construction

`@local/provider-budget` lives at `~/dotfiles/dsh/bundles/provider-budget`
(a snapshot is in [`../balance/plugin`](../balance/plugin)). It has the right
surface already: a composer pill plus a breakdown dialog. But:

- [`client.js` line 247](../balance/plugin/client.js#L247) sums the session's
  `tokenUsage` projection and every loaded subagent's `tokenUsage`;
- [`client.js` line 589](../balance/plugin/client.js#L589) multiplies those
  totals by the **current** route's price;
- [`index.js` line 558](../balance/plugin/index.js#L558) picks that price with
  `Date.now()`, not with the message's completion time.

Its own handoff names the consequence (decision 7): “A model switch re-prices
history … a session that spanned a model or peak boundary lands between the two
figures.” The next step it names is exactly this plan: price each
`assistant/message` at its own route.

### 2.2 The durable session log already has almost everything

Session format v4 is an append-only JSONL log
(`~/.dsh/sessions/<workspace>/<session>/session.v4.jsonl.zstd`). A committed
`assistant/message` event carries:

```jsonc
{
  "type": "assistant/message",
  "seq": 19,
  "time": 1794128404433,                 // completion time
  "data": {
    "turn": 1,
    "step": 1,
    "message": {
      "role": "assistant",
      "id": "…",
      "source": {
        "kind": "model",
        "provider": "deepseek-official",
        "model": "deepseek-flash",
        "replayState": { "response": { "kind": "deepseek-messages", "version": 1, "model": "deepseek-flash" } }
      }
    },
    "usage": {
      "inputTokens": 1117,
      "outputTokens": 1026,
      "cacheReadTokens": 25088,
      "cacheWriteTokens": 0,
      "totalTokens": 27231
    }
  }
}
```

An OpenRouter call is the same shape, with the generation id preserved:

```jsonc
"source": {
  "kind": "model",
  "provider": "openrouter-pinned",
  "model": "deepseek/deepseek-v4.1-flash-1017:floor",
  "replayState": {
    "response": {
      "kind": "pi-ai",
      "version": 2,
      "api": "openai-completions",
      "provider": "openrouter-pinned",
      "model": "deepseek/deepseek-v4.1-flash-1017:floor",
      "responseModel": "deepseek/deepseek-v4.1-flash-1017",
      "responseId": "gen-1793905655-xGzk488KxVZ5zFk61WlU",
      "stopReason": "stop"
    }
  }
}
```

The log also carries the request route and timing:

- `request/header` — the canonical `{config: {provider, model, reasoningEffort, maxTokens}}`
  plus tools; emitted only when it changes;
- `request/context` — the resolved `{provider, model, contextWindow}`;
- `step/start` — `{turn, step, time}` immediately before the request;
- `session` header — `id`, `parentSession`, `origin: "subagent"`, `delegationDepth`,
  `isSeeded`;
- `subagent/catalog` in the parent — `{childId, label, mode, childCreatedAt}`.

This means a record can be produced **after the stream ends** from facts that
are already durable. There is no need to patch the agent loop or the adapters.

### 2.3 OpenRouter exposes a provider-reported per-generation cost

The generation id in `source.replayState.response.responseId` is enough to ask
OpenRouter what the call actually cost:

```bash
GET https://openrouter.ai/api/v1/generation?id=gen-1793872611-JQ6jdxf0VG4zV4w6qWUO
```

Real response (abridged, no prompt content):

```jsonc
{
  "data": {
    "id": "gen-1793872611-JQ6jdxf0VG4zV4w6qWUO",
    "model": "deepseek/deepseek-v4.1-flash-20261017",
    "provider_name": "Wafer",
    "is_byok": false,
    "streamed": true,
    "cancelled": false,
    "tokens_prompt": 70305,
    "tokens_completion": 2191,
    "native_tokens_prompt": 98727,
    "native_tokens_completion": 2724,
    "native_tokens_cached": 98048,
    "usage": 0.002368282,
    "total_cost": 0.002368282,
    "upstream_inference_cost": 0
  }
}
```

The same call's catalog-price calculation from the session's buckets was about
**\$0.00186** (`input 679`, `cacheRead 98048`, `output 2724` at the catalog's
`-1017` rates). The reported cost is **27% higher**. That is not rounding: OpenRouter
routed to a different upstream provider and its `total_cost` includes the
router's own margin. This is the strongest argument for capturing the reported cost
where the provider exposes it, and for using the reported figure when it is
available rather than estimating from a catalog that can differ by 27%.

The endpoint is documented at
<https://openrouter.ai/docs/api-reference/get-a-generation>; the fields
`total_cost`, `usage`, `native_tokens_*`, `provider_name`, `is_byok` and
`cancelled` are all present in the tested response. The account's normal
inference key works; a management key is not required for this endpoint.

### 2.4 DeepSeek's price is a function of the completion window

The published table (verified against
<https://api-docs.deepseek.com/quick_start/pricing.md> on 2026-11-08):

| model | cache miss in | cache hit in | output |
| --- | --- | --- | --- |
| `deepseek-flash` peak | \$0.30 | \$0.006 | \$1.20 |
| `deepseek-flash` off-peak | \$0.15 | \$0.003 | \$0.60 |
| `deepseek-v4-pro` peak | \$1.32 | \$0.044 | \$3.96 |
| `deepseek-v4-pro` off-peak | \$0.66 | \$0.022 | \$1.98 |

Peak hours are **01:00–04:00 and 06:00–10:00 UTC, Monday–Friday**, excluding
Chinese public holidays; all other hours, weekends and holidays are off-peak.
The existing table in [`../balance/plugin/index.js`](../balance/plugin/index.js#L268)
is exactly this table, and its `isDeepSeekPeak` window is correct. The bug is
only **when** it is applied: at display time instead of at the message's
completion time.

The provider documentation does not spell out start-vs-completion billing.
LiteLLM's off-peak implementation states the rule explicitly: “A request is
priced by its completion time. A request that starts at the standard rate and
finishes inside a window bills entirely at the off-peak rate, and one that
crosses out of the window bills entirely at the standard rate.”
(<https://docs.litellm.ai/docs/proxy/off_peak_pricing.md>)

We should use **completion time** as the basis, and when start and completion
fall in different windows, record the peak window (the higher cost) and mark
the record `windowBasis: "conservative"`. That is both close to the provider's
documented model and consistent with the preference “err on the higher side”.

### 2.5 Session logs have a supported plugin-record extension

`@deepseek-ai/dsh-session` exports `appendPluginRecord(session, type, data)` and
`pluginRecordOf(event)` (see
`dsh/node_modules/@deepseek-ai/dsh-session/lib/types/index.js`, around lines
332–400; the root package exports both). A plugin record:

- must be named `plugin:<lowercase>/<segments>`;
- is committed with `ignorable: true`;
- is skipped by every reader that does not know it, including the model-visible
  surface, token metering and conversation projections;
- is retained by resume, fork and session export;
- is validated for JSON serializability and contiguous `seq`, like any event.

This is the intended downstream mechanism: the source comments say event types
outside `SessionEventMap` are for plugins “by construction”, and the `ignorable`
marker is the compatibility mechanism. The only repo-side rule is that
production code **inside this repository** may call it only under
`packages/experimental/`; a downstream bundle is exactly the intended caller.
Runtime enforcement is the plugin-record grammar, not the source location.

A record is a normal log line:

```jsonc
{
  "type": "plugin:provider-budget/message-cost",
  "seq": 195,
  "time": 1794128505000,
  "ignorable": true,
  "data": { /* see §5 */ }
}
```

**Local API check (done):** against the extracted 0.2.2-rc.1 package, a detached
`Session` accepted `appendPluginRecord(session, "plugin:test/message-cost", {amount: 0.1, currency: "USD"})` and returned an event with `ignorable: true`; `pluginRecordOf()` read it back. The remaining preflight is the profile resolver import path, not the record mechanism.

**Preflight risk:** a linked profile bundle importing a harness package needs
that package named in the bundle's `peerDependencies` so the profile resolver
routes the import to the installation copy (the linked-package branch in
`dsh-app-boot` reads the linked package's peer names). This is a one-line
manifest change plus an optional-peer marker; it is not yet proven live. If it
fails, the fallback is a plugin-owned sidecar ledger (documented in §12), or a
small harness patch. This must be settled before the rest of the work.

### 2.6 Parent/child and fork semantics are explicit

- A subagent session's header has `parentSession`, `origin: "subagent"` and
  `delegationDepth`; the parent's log has `subagent/catalog` with the child id
  and label.
- `ctx.sessionQuery.traceSession(id)` returns the target, known ancestors and a
  recursive descendant tree, live-preferred over persisted copies.
- A forked child has `isSeeded: true` and an exact `inheritedEventCount`. Its
  log contains a copy of the parent's events, including any parent cost records.
  **A child's own cost must ignore events with `seq < inheritedEventCount`**;
  otherwise every fork double-counts its parent's history.
- The child's own model selection and assistant messages are its own; the child
  may switch models mid-chat exactly like the parent.

### 2.7 Billable work also happens outside assistant messages

Session-title and compaction calls go through `ctx.llm.stream` with a
`sessionId` and a `purpose` (`"session-title"`, `"compaction"`). They are real
provider spend but produce no `assistant/message`:

- compaction logs usage in `compaction/summary`, so it is recoverable from the
  event for old calls;
- session-title logs the request in `session/title-llm-request` but **not** the
  usage, so a historical title call cannot be priced from the log.

New auxiliary calls can be captured transparently at the `llm/stream`
waterfall, which the harness already uses for other interceptors
(`dsh-session-title`, `dsh-session-checkpoint-policy`). That gives us title,
compaction and any future purpose-tagged call without changing their producers.
Web search is separate (direct provider endpoint, no `ctx.llm`), so its per-request
fees remain out of scope.

---

## 3. Recommendation

**Extend `@local/provider-budget` rather than add a second pill.** It already
owns the composer surface, the provider accounts, the catalog refresh, the
DeepSeek table and the dialog. The change is:

1. **Message recorder** — a host `session/event` listener writes one
   `plugin:provider-budget/message-cost` record for every committed
   `assistant/message` that has usage. This covers the main chat and every
   subagent chat.
2. **Auxiliary-call observer** — a host `llm/stream` interceptor writes one
   `plugin:provider-budget/llm-call` record for every purpose-tagged call
   (title, compaction, future purposes). It never wraps ordinary agent calls.
3. **Reported-cost resolver** — for OpenRouter, query `/generation?id=…`
   after the stream and use `reported` as the charged cost when it is
   available. If the query is late or unavailable, keep the computed record
   and add a correction later. With `openRouterReportedCost` off, the computed
   list-price record is final and no extra provider call is made. An optional
   `conservativeReportedMax` mode can charge `max(computed, reported)` instead;
   it is not the default because it can overstate a known actual bill.
4. **Host ledger/tree** — fold the records per session, estimate only where no
   record exists, resolve the descendant tree with `ctx.sessionQuery`, and serve
   the tree in the existing `/__dsh_provider_budget/snapshot?session=…` route.
5. **Client** — replace the token-multiply estimate with the ledger’s `cost`
   object; show this chat, subagents, other LLM calls, total, and coverage in
   the dialog. Keep the existing account/balance rows.

Why the host ledger rather than a session projection:

- the host already has to read cold sessions and descendants that the client
  may not have loaded; the existing client-side tree walk skips cold children
  (decision 6 in the provider-budget handoff);
- one aggregation implementation serves the pill, the dialog and any future
  sidebar page;
- a 5 s poll plus a refresh triggered by the existing `tokenUsage` projection
  is enough for a cost display; a cost record is written once per message, not
  per streamed token.

A projection can be added later for instant per-chat updates if the 5 s poll
is not enough.

---

## 4. Architecture

```
                       ┌─────────────────────────────────────────────┐
 assistant/message ───►│ message recorder                            │
 (session/event)       │  route = message.source or request/header   │
                       │  completedAt = event.time                   │
                       │  computed = list-price cost (fallback)     │
                       │  append plugin:…/message-cost               │
                       │  if OpenRouter: resolve reported cost       │
                       │    → correction if reported ≠ computed      │
                       └──────────────────┬──────────────────────────┘
                                          │
 llm/stream (purpose) ─► auxiliary observer│  append plugin:…/llm-call
                                          │
                                          ▼
                       ┌─────────────────────────────────────────────┐
                       │ host cost ledger                            │
                       │  fold records per session (skip inherited)  │
                       │  estimate only messages without a record    │
                       └──────────────────┬──────────────────────────┘
                                          │
              /__dsh_provider_budget/snapshot?session=<id>
                                          │
                                          ▼
                       ┌─────────────────────────────────────────────┐
                       │ client pill + dialog                        │
                       │  this chat · subagents · other calls · total│
                       └─────────────────────────────────────────────┘
```

Two record kinds, one ledger:

- `message-cost` — keyed by `messageId`, one per successful assistant message
  that has usage; idempotent backfill; the primary source for chat messages.
- `llm-call` — keyed by `callId`, one per purpose-tagged auxiliary stream;
  adds title/compaction spend that has no assistant message.

They cannot overlap: the auxiliary observer ignores calls without a `purpose`,
and agent messages are recorded only by the session listener.

---

## 5. Data model

### 5.1 Message record

```jsonc
{
  "v": 1,
  "kind": "message",
  "messageId": "d7f0…",
  "messageSeq": 19,
  "turn": 1,
  "step": 1,
  "provider": "deepseek-official",
  "model": "deepseek-flash",
  "account": "deepseek",
  "usage": {
    "inputTokens": 1117,
    "outputTokens": 1026,
    "cacheReadTokens": 25088,
    "cacheWriteTokens": 0
  },
  "startedAt": 1794128397870,
  "completedAt": 1794128404433,
  "computed": 0.000858,
  "reported": null,
  "charged": 0.000858,
  "currency": "USD",
  "method": "deepseek-pricing",
  "confidence": "calculated",
  "pricing": {
    "source": "deepseek-off-peak",
    "perMillion": { "prompt": 0.15, "completion": 0.6, "cacheRead": 0.003, "cacheWrite": 0.15 /* prompt fallback */ },
    "window": "off-peak",
    "windowBasis": "completion",
    "asOf": "2026-11-08T09:00:04.433Z"
  },
  "revision": 1,
  "recordedAt": 1794128405000,
  "backfill": false
}
```

- `charged` is the number the chat sums. `computed` and `reported` are kept for
  audit and so the dialog can show actual vs list when they differ.
- `confidence`: `exact` (provider-reported actual cost, or a corrected record),
  `calculated` (published table/catalog), `estimated` (fallback or backfill
  without a trustworthy price), `unpriced` (no price; `charged` 0 and counted
  separately).
- `method`: `openrouter-generation`, `deepseek-pricing`, `openrouter-catalog`,
  `config-pricing`, `unpriced`.
- `pricing.windowBasis`: `completion` normally, `conservative` when start and
  completion crossed a DeepSeek window and we took peak.
- `revision` increments on a correction; the ledger keeps the highest revision
  per key.

### 5.2 Auxiliary call record

```jsonc
{
  "v": 1,
  "kind": "call",
  "callId": "0f5c…",
  "sessionId": "session-…",
  "purpose": "compaction",
  "provider": "deepseek-official",
  "model": "deepseek-v4-pro",
  "startedAt": 1794128390000,
  "completedAt": 1794128402000,
  "status": "ok",
  "usage": { "inputTokens": 12000, "outputTokens": 900, "cacheReadTokens": 0, "cacheWriteTokens": 0 },
  "computed": 0.0194,
  "reported": null,
  "charged": 0.0194,
  "currency": "USD",
  "method": "deepseek-pricing",
  "confidence": "calculated",
  "pricing": { /* same shape as above */ },
  "responseId": null,
  "revision": 1,
  "recordedAt": 1794128403000
}
```

`purpose` is the producer's declared purpose (`session-title`, `compaction`, …).
`status` is `ok`, `error` or `aborted`, taken from the terminal finish chunk.
No prompt, tool schema, message content or provider error text is stored.

### 5.3 Why not put cost inside `assistant/message`?

Because that requires changing the harness format and the agent loop, and the
record would still not cover auxiliary calls or later reported corrections. The
plugin record is additive, ignorable, retained by fork/export, and does not
change the model-visible surface or token counts.

---

## 6. Capture pipeline

### 6.1 Message recorder

On `session/event`:

1. Ignore events with `seq < session.inheritedEventCount` for this session's
   own cost. (They are a fork's inherited prefix.)
2. Keep per-session fold state:
   - `latestHeader` from `request/header`;
   - `latestContext` from `request/context`;
   - `stepStarts` keyed `turn:step` from `step/start`;
   - `messageRecords` keyed `messageId`;
   - `knownCallRecords` for the auxiliary side, if needed for the UI.
3. On `assistant/message` with `usage`:
   - key = `message.id` (fall back to `seq:<seq>`);
   - route = `event.data.message.source.{provider,model}`; if absent (older
     logs), `latestHeader.config`; if absent, `latestContext`;
   - `startedAt` = the `step/start` matching `event.data.turn/step`, else the
     event time;
   - `completedAt` = `event.time`;
   - compute `computed` synchronously from cached prices; if the OpenRouter
     catalog is not loaded yet, record `computed: null` with
     `confidence: "unpriced"` and re-price the message when the catalog
     arrives;
   - enqueue the record; if route is OpenRouter, enqueue the generation lookup.
4. On a `plugin:provider-budget/message-cost` event: fold it into the ledger
   (replace an estimate for that key), but do not echo it back into the append
   queue.

**Append queue.** A `session/event` listener runs while the session is
publishing an event; appending synchronously would throw “session append cannot
reenter”. The recorder therefore pushes records into a per-session queue and
flushes on a microtask / zero-delay timer:

```js
queueMicrotask(() => flush(sessionId));
```

`flush` calls `appendPluginRecord(session, 'plugin:provider-budget/message-cost', data)`.
If the session is no longer live, it drops the record; the next activation's
backfill recomputes it. If the append still reports reentrancy, it retries once
on a zero-delay timer. Errors are logged, never thrown into the session.

### 6.2 Reported OpenRouter cost

For a message with an OpenRouter route and
`source.replayState.response.responseId`:

```js
GET {baseURL}/generation?id={responseId}
```

- one query per generation id, cached for the process lifetime;
- 3 attempts with 0 / 1 / 3 s backoff (generation data can lag the stream);
- 404 is retried; 401/403 is terminal (no retry loop);
- timeout is the existing 8 s provider timeout;
- success gives `{ total_cost, usage, native_tokens_*, provider_name, is_byok }`.

If `total_cost` is a finite non-negative number:

- `reported = total_cost`;
- normally `charged = reported` and `confidence = "exact"`;
- if the optional `conservativeReportedMax` mode is on and `computed` is higher
  than `reported`, `charged = computed` and `confidence = "calculated"`; record
  both so the choice is visible;
- append a **correction** record with `revision: previous + 1` only when the
  charged value changed (`reported ≠ computed`, or the conservative mode kept
  the computed figure). The correction repeats the full record (usage, route,
  pricing, timestamps), carries the reported value, the final charged value,
  and `method` naming the source of the charged figure
  (`openrouter-generation` when charged is the reported cost, otherwise the
  computed source) so the ledger can replace the initial entry without
  consulting it.

If the lookup fails or is still pending, the initial record stays. A later
success appends the correction. If the session is gone, the correction is not
written; the initial record remains, marked `calculated` (or `unpriced` if the
catalog was not loaded yet).

No per-request reported-cost endpoint exists for DeepSeek; the table is the
“per-fetched cost” path the user already trusts.

### 6.3 Auxiliary-call observer

```js
ctx.on('llm/stream', (options, next) => {
  if (options.purpose === undefined) return next();   // ordinary agent call: no wrapper
  return observeAuxiliary(options, next());
}, { global: true, prepend: true });
```

`observeAuxiliary` is a transparent async generator:

```js
async function* observeAuxiliary(options, stream) {
  const startedAt = Date.now();
  let usage, finish;
  try {
    for await (const chunk of stream) {
      if (chunk.type === 'usage') usage = chunk.usage;
      if (chunk.type === 'finish') finish = chunk;
      yield chunk;                                   // never alter, delay or swallow
    }
  } finally {
    enqueueCallRecord(options, { usage, finish, startedAt, completedAt: Date.now() });
  }
}
```

- only calls with `sessionId` are recorded; `ctx.sessions.get(sessionId)` must
  be live when the record is appended;
- the record is queued exactly like a message record;
- a missing usage still produces a record with `confidence: "unpriced"`
  rather than silently dropping the call;
- `finish?.replayState?.response?.responseId` is read for OpenRouter reported
  cost; corrections for call records follow the same path as message records;
- `status` is `ok` from the finish chunk, `error` when the stream threw, and
  `aborted` from an aborted finish;
- the wrapper is fail-open: a recorder error is logged and never changes what
  the caller receives.

This covers session titles (no usage in the log), compaction (usage also in
`compaction/summary`, but we take the stream record as the single source and do
not double-count the event), and future purpose-tagged calls.

### 6.4 Backfill for live sessions

On plugin activation and on `session/created` (resume), scan each **live**
session:

- walk `session.snapshotEvents()` once;
- track `request/header`, `request/context`, `step/start`;
- for every `assistant/message` with usage and `seq >= inheritedEventCount`:
  - skip if a `message-cost` record already exists for its `messageId`;
  - otherwise compute and enqueue a record with `backfill: true` (and, for
    OpenRouter, enqueue the reported-cost lookup);
- run the scan after the session announcement completes (zero-delay timer),
  never inside the `session/created` dispatch;
- do not backfill auxiliary calls from history: title has no usage; compaction
  usage is recoverable but is deliberately left to the optional migration to
  avoid a second source of truth.

This makes the current chat and any resumed subagent immediately complete.
Cold sessions that are never opened are not written to; they are displayed
from estimates (§8.3). A one-time migration for cold logs is optional (§10,
phase 6) because it edits history.

### 6.5 Fork handling

For a seeded child, `session.inheritedEventCount` is the exact copied prefix.
Both the recorder and the ledger ignore events below it. Consequences:

- the parent's records copied into the child are retained but do not count
  toward the child's own cost;
- the child's own messages and records start at the inherited cut;
- the parent's tree total counts the parent once, not once per fork.

This must be tested with a fork of a session that already has cost records.

---

## 7. Pricing

### 7.0 Cost-source precedence

The amount charged for a call comes from the best source available, not from a
fixed formula:

1. **Reported actual cost** — OpenRouter `GET /generation?id=…` → `total_cost`
   (when the lookup succeeds and the generation belongs to this account). This
   is the provider's actual charge for that call, including routing and margin.
2. **Computed list-price cost** — DeepSeek published table (the only source);
   OpenRouter `/models` catalog (fallback when `/generation` is unavailable,
   still pending, expired, or the call is BYOK/free where `total_cost` may not
   represent the user's upstream spend).
3. **Unpriced** — no usable source; record zero, count separately.

The list-price calculation is therefore **primary for DeepSeek** and
**fallback/provisional for OpenRouter**. It is still needed for OpenRouter
because the generation lookup is a separate post-stream call that can lag,
fail, or be unavailable for an old generation; writing a provisional record
immediately also means a crash before the lookup leaves a plausible figure.

### 7.1 List-price precedence

1. **Config override** — `config.prices["provider|model"]` (keep the existing
   `model`-only key as an alias), USD per million.
2. **DeepSeek official** — model tier table and the window at completion time.
3. **OpenRouter catalog** — `GET /api/v1/models`, using the catalog's
   `pricing` fields and UTC day/hour `overrides`; existing
   `effectivePricing` logic, but evaluated at the call's completion time.
4. **Unpriced** — no price; record `charged: 0`, `confidence: "unpriced"`.

### 7.2 Formula

The four buckets are disjoint; `inputTokens` is uncached input.

```text
cost = inputTokens        * prompt
     + cacheReadTokens    * cacheRead
     + cacheWriteTokens   * cacheWrite
     + outputTokens       * completion
```

If a provider publishes no cache-write rate, use the prompt rate for cache
writes (conservative). If no cache-read rate, use the prompt rate.

### 7.3 DeepSeek window

```js
function deepSeekWindow(startedAt, completedAt) {
  const start = isDeepSeekPeak(startedAt);
  const end = isDeepSeekPeak(completedAt);
  if (start !== end) return { window: 'peak', basis: 'conservative' }; // err higher
  return { window: end ? 'peak' : 'off-peak', basis: 'completion' };
}
```

Weekends and the published weekday windows are handled by the existing
`isDeepSeekPeak`. Chinese public holidays are not in the table; treating a
holiday as a weekday charges peak, i.e. the higher figure. Add a config
`deepseekHolidays: ["YYYY-MM-DD", …]` for users who want exact holiday pricing.
The built-in table should carry an `asOf` date and be checked against the docs
periodically; a stale table is visible in each record's `pricing.asOf`.

### 7.4 OpenRouter catalog fallback

The catalog's model id may differ from the session id:

- try exact `model`;
- strip a routing suffix (`:floor`, `:nitro`, …) and try the base;
- use `source.replayState.response.responseModel` for the catalog lookup when
  present.

The reported generation cost is authoritative; the catalog calculation exists
so a record has an immediate fallback value while the generation lookup is
pending or unavailable.

### 7.5 Price refresh

- OpenRouter catalog: existing 10 min cache; record `catalogAt`.
- DeepSeek: built-in table with `asOf`; optional weekly fetch/parse of the
  public pricing page, with the built-in table as fallback. Do not make a chat
  turn depend on the docs fetch.
- The record freezes the rates, so a later refresh cannot re-price it.

---

## 8. Host ledger and tree

### 8.1 Ledger state

Per session:

```text
{
  inheritedEventCount,
  lastSeq,
  messages: Map<messageId, { seq, usage, route, startedAt, completedAt, record? }>,
  records: Map<key, CostRecord>,   // latest revision
  calls: Map<callId, CostRecord>,
  summary?: CostSummary             // invalidated on change
}
```

Live sessions are updated from `session/event`; cold sessions are built once
from `ctx.sessionQuery.readSession(id)` (which returns `inheritedEventCount`)
and cached for ~60 s. A session that becomes live replaces its cold ledger.

### 8.2 Summary

```jsonc
{
  "total": 0.0168,
  "currency": "USD",
  "messages": 69,          // assistant messages counted
  "recorded": 64,          // have a record
  "estimated": 5,          // no record, priced from the log
  "unpriced": 0,
  "otherCalls": 3,
  "otherTotal": 0.0012,
  "tokens": { "input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0 },
  "byRoute": [
    { "provider": "deepseek-official", "model": "deepseek-flash",
      "total": 0.0156, "messages": 69, "recorded": 64, "estimated": 5, "unpriced": 0 }
    // …other routes elided
  ],
  "byWindow": [
    { "window": "peak", "total": 0.006, "messages": 12 },
    { "window": "off-peak", "total": 0.0108, "messages": 57 }
  ],
  "byKind": [
    { "kind": "message", "total": 0.0156, "count": 69 },
    { "kind": "compaction", "total": 0.0012, "count": 3 }
  ],
  "lastRecordedAt": 1794128505000,
  "asOfSeq": 198
}
```

`total` is the sum of `charged` over records plus estimates for messages with
no record. `unpriced` messages contribute zero and are surfaced separately so
the UI never implies a complete figure when it is not.

### 8.3 Estimates for cold/old messages

If a message has no record (cold chat, plugin installed after the message, or a
backfill that has not run), the ledger can compute a display-only estimate from
the same route/time/usage it would have used. It is marked `estimated` and
does not become a record. This is what makes old chats show a useful number
without rewriting their logs.

For OpenRouter old messages, the estimate may be low relative to the reported
`total_cost`; the dialog says “estimated” and the user can resume the chat to
backfill it. Exact historical OpenRouter costs require querying each
generation id; that is the optional cold migration, not the default poll path.

### 8.4 Tree

`ctx.sessionQuery.traceSession(sessionId)` gives the target and recursive
descendants (live-preferred, including persisted children). For each node:

- `own` = its summary;
- `label` = latest `subagent/catalog` label from its parent, else its session
  title, else its id;
- `parentId`, `depth`, `origin`.

`total` = target own + every descendant own. When viewing a subagent chat, the
target is that child, so the pill shows that chat and its descendants; the
parent is not included. When viewing the main chat, the total includes every
subagent chat. The dialog always shows the per-chat rows, so both readings are
visible.

If `sessionQuery` is absent, fall back to `ctx.sessions.list()` and
`header.parentSession` for live sessions and set `complete: false`; if a
descendant is missing from the corpus, the total is marked partial rather than
silently short.

### 8.5 Snapshot route

Extend the existing document:

```jsonc
{
  "v": 1,
  "generatedAt": …,
  "accounts": { … },
  "order": […],
  "route": { … },
  "price": { … },
  "prices": { … },
  "refreshMs": 5000,
  "cost": {
    "sessionId": "session-…",
    "currency": "USD",
    "own": { /* summary */ },
    "descendants": {
      "total": 0.0045,
      "sessions": 3,
      "messages": 27,
      "nodes": [
        { "id": "…", "label": "coder", "parentId": "…", "depth": 1, "own": { /* summary */ } }
      ]
    },
    "total": 0.0213, /* own 0.0168 + descendants 0.0045 */
    "estimated": true,
    "unpriced": 0,
    "complete": true,
    "scannedAt": …
  }
}
```

- Keep the route’s loopback/connection fence and “no secrets” rule.
- `refreshMs` for the client can be reduced to 5 s because the host caches
  provider reads; the provider account refresh stays at 60 s.
- `?force=1` continues to force provider re-reads; it should not force a cold
  session rescan, only invalidate the cost cache.

---

## 9. Client UI

### 9.1 Pill

- Show the tree total: `$0.0213` (or `~$0.0213` when any part is estimated).
- Keep the account segments: `· $5.38 limit left · $2.39 balance` on the
  current route.
- If nothing is priced yet: no cost segment rather than `$0.0000`.
- Tooltip/aria: “Session cost \$0.0213; 3 subagent chats; 2 estimated”.
- Refresh on the existing `tokenUsage` projection change (debounced ~300 ms)
  plus the 5 s poll; the host ledger already has an estimate as soon as the
  assistant message lands.

### 9.2 Dialog

Sections, in order:

1. **This chat** — own cost, messages, tokens, recorded/estimated/unpriced.
2. **Subagents (N)** — total and one row per chat: label, own cost, messages,
   model(s), estimated marker; indented by depth.
3. **Other LLM calls** — title/compaction totals by kind.
4. **Total** — sum.
5. **By model** — route breakdown with message counts. When a message has
   both a reported actual cost and a list-price calculation, show both (for
   example, `actual $0.00237 · list $0.00186`) so router margin and provider
   routing are visible rather than hidden by a single number.
6. **By window** — peak/off-peak totals (proves mid-chat changes).
7. **API accounts** — existing key limit/balance rows.
8. **Rate** — current route’s published rate, with the existing peak/off-peak
   label.
9. **Note** — one short paragraph:
   - “Each message is costed when its response completes, at its own route and
     price window. OpenRouter cost is the provider's reported `total_cost`
     when available, otherwise the computed list-price figure; the dialog
     shows both when they differ. DeepSeek uses the published peak/off-peak
     table. `~` means some messages are estimated because no cost record
     exists yet.”

### 9.3 Per-chat semantics

- Main chat: `own` = main messages; `descendants` = every subagent chat;
  `total` = main + all subagents.
- Subagent chat: `own` = that chat's messages; `descendants` = its own
  subagents (if any); the parent is not included.
- The subagent header lineage row keeps its token/duration metrics for now.
  Adding cost there would require patching `dsh-client-ui-subagent`; the
  dialog’s per-chat rows are the plugin-only way to show the same fact and are
  version-safe. This can be a later UI patch if the row is the preferred place.

### 9.4 Strings/styles

Add EN and ZH keys for the new rows and notes; keep the existing
`--dsw-alias-*` tokens with literal fallbacks. Indent subagent rows with a
small left border; use a muted `~` badge for estimated and a warning tone for
unpriced.

---

## 10. Implementation plan

### Phase 0 — preflight (must pass before the rest)

Work in the linked canonical bundle `~/dotfiles/dsh/bundles/provider-budget`;
keep [`../balance/plugin`](../balance/plugin) as the reviewed snapshot (or
refresh it after the change). A host edit needs the loader row toggled; a
client edit needs a page refresh.

1. Add an optional peer to the provider-budget manifest:
   ```json
   "peerDependencies": { "@deepseek-ai/dsh-session": "0.2.2-rc.1" },
   "peerDependenciesMeta": { "@deepseek-ai/dsh-session": { "optional": true } }
   ```
2. From a scratch host bundle, import `{ appendPluginRecord }` and append one
   test record to a throwaway live session; read it back with `sessionQuery`
   and confirm `session.deriveMessages()` does not include it.
3. Confirm the profile resolver routes the import to the installation copy.
   If not, stop and choose the sidecar fallback (§12) or a harness patch.

**Acceptance:** a test record appears in the session log, is ignored by the
surface, and survives a resume.

### Phase 1 — pure pricing and record model

- Extract `isDeepSeekPeak`, `deepSeekPriceAt`, `effectivePricing`,
  `computeCost`, `chooseCharged`, `recordKey`, `validateRecord` into testable
  functions (new `cost-model.js` or the host module).
- Add unit tests for:
  - all DeepSeek window boundaries (00:59, 01:00, 03:59, 04:00, 05:59, 06:00,
    09:59, 10:00 UTC; Friday→Saturday; weekend);
  - the published table for both models and both windows;
  - OpenRouter catalog overrides, including hour vs hour×100 and wrapping
    windows;
  - four-bucket cost, cache fallbacks, zero/unknown usage;
  - reported wins over computed; computed fallback when reported is missing;
    optional conservative max and the “reported lower than computed” case;
  - record validation and revision supersede.

**Acceptance:** tests pass; no runtime behavior changed.

### Phase 2 — message recording

- Add the `session/event` listener, per-session fold state, append queue and
  live backfill for `ctx.sessions.list()` and `session/created`.
- Add the `plugin:provider-budget/message-cost` record.
- Add the OpenRouter generation resolver and correction path.
- Add config flags: `recordCosts` (default true), `backfillLive` (default
  true), `openRouterReportedCost` (default true; set false for pure list-price
  accounting), `conservativeReportedMax` (default false), `backfillLimit`.
- Never record inherited-prefix messages.

**Acceptance:** a new chat with a model switch produces one record per
assistant message, each with its own route; a DeepSeek chat that crosses
10:00 UTC produces peak then off-peak records; a subagent chat produces its own
records; reload/resume does not duplicate; the log accepts the records and the
model surface is unchanged.

### Phase 3 — host ledger and snapshot

- Add the per-session ledger, cold read via `sessionQuery.readSession`, summary
  and tree via `traceSession`.
- Extend `/__dsh_provider_budget/snapshot` with `cost`.
- Add labels from `subagent/catalog` and titles.
- Keep the existing account/price fields unchanged.

**Acceptance:** `curl` returns `cost.own`, `cost.descendants.nodes` and
`cost.total` matching the records; cold children are included; a fork child
does not count inherited records; the route fence still returns 403/401 as
before.

### Phase 4 — client UI

- Replace the token-multiply estimate with `data.cost`.
- Add the dialog sections and coverage badges.
- Keep the pill’s credit segments and current-route account behavior.
- Add the `tokenUsage`-triggered refresh and 5 s poll.
- Remove the now-unused `useSessionTreeUsage`/`treeCost` cost paths (or keep
  them as a fallback only if the snapshot has no `cost`).

**Acceptance:** pill total equals the host total; dialog shows this chat,
subagents, other calls and total; an estimated chat shows `~`; an unpriced
model shows 0 with a visible warning, not a false complete figure; existing
account/balance rows still render.

### Phase 5 — auxiliary calls

- Add the `llm/stream` observer for `options.purpose !== undefined`.
- Record `session-title`, `compaction` and future purpose calls.
- Add the “Other LLM calls” dialog section.
- Do not double-count `compaction/summary` usage.

**Acceptance:** a compaction during a long chat adds a call record and the
total rises by the computed/reported amount; a session title call adds a record;
ordinary agent calls are not wrapped or double-recorded.

### Phase 6 — optional cold-history migration / extras

- A dry-run + explicit “Backfill costs for old chats” action that opens cold
  sessions for write through `sessionPersistence`, computes missing message
  records, appends them in a batch, flushes and closes. This is the only step
  that writes to histories not currently open; it must be opt-in, report
  counts/cost before writing, and skip live sessions.
- Optional: cost in the subagent header row (small client patch), per-message
  cost tooltip, failed-attempt accounting from `assistant/attempt` streams.
- Optional: provider-usage sidebar cost column.

**Acceptance:** dry run reports what would change; a second run is a no-op; a
forked cold child is skipped or only gets own-prefix records.

---

## 11. Verification

### 11.1 Unit / simulation

- DeepSeek boundary matrix (above).
- OpenRouter catalog override matrix.
- reported-precedence and computed-fallback selection; optional conservative max.
- Record fold: initial → correction replaces; duplicate key with same revision
  ignored; malformed record skipped without killing the ledger.
- Fork: parent records copied into child; child own total excludes
  `seq < inheritedEventCount`; parent tree total counts once.
- Model switch: `deepseek-flash` then `deepseek-v4-pro` in one chat; totals use
  each record’s route.
- Peak switch: synthetic step/assistant events on both sides of 10:00 UTC;
  records carry different windows; a request that starts peak and ends
  off-peak records `windowBasis: "conservative"`.
- Auxiliary: a purpose-tagged stream with usage produces one call record; an
  agent stream produces none.
- Snapshot: cold tree, missing child, `complete: false`, labels.

### 11.2 Live

- DeepSeek: new chat messages in the current window (2026-11-08 is a Sunday,
  so off-peak); inspect the generated records with `jq`; compare `charged` to a
  manual table calculation. The weekday peak/off-peak matrix is covered by the
  unit tests, not by waiting for a boundary.
- OpenRouter: one small request, capture `responseId`, query the generation
  endpoint, verify the correction and `charged = reported`.
- Subagent: spawn a child on a different model; verify its session log has its
  own records and the main snapshot’s `descendants` includes it.
- UI: open the pill/dialog; verify `~`/unpriced markers; verify account rows.
- Durability: resume the session; records survive; no duplicates; the model
  surface and token counts are unchanged.

### 11.3 Non-goals checked

- No prompt/tool schema/credential appears in a record or snapshot.
- No model-visible message is added.
- No token count changes.
- No account refresh rate regression.

---

## 12. Risks and fallbacks

| Risk | Mitigation |
| --- | --- |
| Local bundle cannot import `appendPluginRecord` | Phase 0 proves it; optional peer; fallback sidecar `~/.dsh/storages/provider-budget/cost-ledger.v1.jsonl` keyed by session/message, with a visible “not in session history” note; last resort small harness patch. |
| App update changes session APIs | Plugin lives outside `app.asar`; fail closed (no records) rather than crash; keep a version check and a clear status. |
| OpenRouter generation API lag/404 | 3 retries; computed record first; correction later; cache. |
| DeepSeek start-vs-completion billing is not documented | Use completion; when windows differ take peak and mark `conservative`; config to switch. |
| Chinese holidays | Default peak (higher); optional holiday list; visible `pricing.asOf`. |
| Price changes | Record freezes rates; table `asOf`; catalog refresh; reported cost exact for OpenRouter. |
| Log growth | One small record per message/call; zstd compresses; no streams/prompts stored. |
| Duplicate/estimate overlap | Key by messageId/callId; records supersede estimates; backfill idempotent; fork prefix excluded. |
| Reentrant append | Queue + microtask/zero-delay retry; never append inside the event publication. |
| Auxiliary wrapper breaks a stream | Wrapper is a pass-through `yield`; errors only logged; only purpose-tagged calls are wrapped. |
| Cold scan cost | Cache cold ledgers 60 s; cap backfill; snapshot computes tree only for the requested session. |
| Currency | USD only; no FX; config can add a currency field later. |

**Open questions for the user**

1. **Primary pill number:** tree total (main + subagents) with a per-chat
   dialog, or own cost only? Recommendation: tree total, because that is what
   the main chat actually spends.
2. **Cold history:** automatic record writes only for live/resumed chats and
   estimates for cold ones (recommended), or a one-time opt-in migration that
   edits every old log?
3. **Boundary policy:** completion time normally, peak when start/end disagree
   (recommended “err higher”), or strictly completion time?
4. **Auxiliary calls:** include title/compaction in the chat total (recommended)
   or keep the pill to chat messages only?
5. **Scope:** extend the installed provider-budget (recommended) or build a
   separate cost-accounting bundle and keep provider-budget unchanged?
6. **Reported-cost layer:** use the OpenRouter `/generation` actual cost when
   available and fall back to computed list price (recommended), enable the
   optional `max(computed, reported)` conservative mode, or use list-price
   computation only and make no extra provider call?

---

## 13. Evidence appendix

### 13.1 Session event shapes

Current chat `assistant/message` sample (prompt content omitted):

```jsonc
{
  "type": "assistant/message",
  "seq": 19,
  "time": 1794128404433,
  "data": {
    "turn": 1,
    "step": 1,
    "message": {
      "role": "assistant",
      "id": "9baea4f0-e249-4315-816d-b3…",
      "source": {
        "kind": "model",
        "provider": "deepseek-official",
        "model": "deepseek-flash",
        "replayState": { "response": { "kind": "deepseek-messages", "version": 1, "model": "deepseek-flash" } }
      }
    },
    "usage": { "inputTokens": 1117, "outputTokens": 1026, "cacheReadTokens": 25088, "cacheWriteTokens": 0, "totalTokens": 27231 }
  }
}
```

`step/start` just before it:

```jsonc
{ "type": "step/start", "seq": 8, "time": 1794128397870, "data": { "turn": 1, "step": 1 } }
```

Child session header:

```jsonc
{
  "type": "session",
  "version": 4,
  "id": "session-…",
  "parentSession": "session-…",
  "isSeeded": false,
  "origin": "subagent",
  "delegationDepth": 1,
  "agentPreset": "ori-coder"
}
```

Parent catalog event:

```jsonc
{
  "type": "subagent/catalog",
  "seq": 197,
  "time": 1794084057490,
  "data": {
    "version": 0,
    "childId": "2c3ffe2f-1888-4771-b09e-344887a94e3d",
    "childCreatedAt": 1794084057408,
    "mode": "continuable",
    "label": "ORI-2611 scrub-meta step 1"
  }
}
```

### 13.2 OpenRouter reported cost comparison

Session call: `provider: openrouter-pinned`, `model:
deepseek/deepseek-v4.1-flash-1017`, usage
`{ input: 679, output: 2724, cacheRead: 98048 }`,
`responseId: gen-1793872611-JQ6jdxf0VG4zV4w6qWUO`.

- Catalog calc (`-1017` rates): ≈ \$0.00186.
- Generation API `total_cost`: **\$0.002368282** (provider `Wafer`, not BYOK).
- Using the reported figure gives the actual cost; it is 27% above the catalog
  calculation.

### 13.3 DeepSeek source

- Pricing table and peak windows:
  <https://api-docs.deepseek.com/quick_start/pricing.md>
- Completion-time precedent:
  <https://docs.litellm.ai/docs/proxy/off_peak_pricing.md>
- Current table in the plugin:
  [`../balance/plugin/index.js`](../balance/plugin/index.js#L268)
- Current display-time window bug:
  [`../balance/plugin/index.js` line 558](../balance/plugin/index.js#L558)

### 13.4 Harness code references

| Concern | Location |
| --- | --- |
| `appendPluginRecord` / `pluginRecordOf` | `dsh/node_modules/@deepseek-ai/dsh-session/lib/types/index.js` lines 332–400; root export in `lib/index.js` line 2070 |
| `assistant/message` append | `dsh/node_modules/@deepseek-ai/dsh-agent-loop/lib/index.js` lines 941–954 |
| `llm/stream` waterfall | `dsh/node_modules/@deepseek-ai/dsh-llm/lib/types/index.js` line 960 |
| Existing interceptor pattern | `dsh/node_modules/@deepseek-ai/dsh-session-checkpoint-policy/lib/index.js` line 61; `dsh-session-title/lib/types/index.js` line 208 |
| OpenRouter generation id | `dsh/node_modules/@deepseek-ai/dsh-llm-pi-ai/lib/index.js` lines 60–75 |
| DeepSeek usage mapping | `dsh/node_modules/@deepseek-ai/dsh-llm-deepseek/lib/index.js` lines 1830–1845, 2019 |
| Subagent trace | `dsh/node_modules/@deepseek-ai/dsh-session-query/lib/index.js` lines 903–1009 |
| Projection/checkpoint API (optional later) | `dsh/node_modules/@deepseek-ai/dsh-session-projection/lib/types/index.js` |
| Provider-budget host | [`../balance/plugin/index.js`](../balance/plugin/index.js) |
| Provider-budget client | [`../balance/plugin/client.js`](../balance/plugin/client.js) |
| Provider-budget canonical | `~/dotfiles/dsh/bundles/provider-budget` |

### 13.5 Current plugin limitations being replaced

- [`../balance/plugin/client.js` line 247](../balance/plugin/client.js#L247) —
  client sums tokens, not costs.
- [`../balance/plugin/client.js` line 589](../balance/plugin/client.js#L589) —
  prices a whole tree at the current route.
- [`../balance/plugin/index.js` line 558](../balance/plugin/index.js#L558) —
  chooses the price with `Date.now()`, so history is re-priced.
- Provider-budget handoff decision 7 and “plausible next step” — both name this
  exact change.

---

## 14. Implementation verification (2026-11-08)

What was actually exercised after the implementation:

- **Durable records work.** The live host imports `appendPluginRecord` and
  writes `plugin:provider-budget/message-cost` records; the snapshot reports
  `storage: "session-log"`.
- **Parity and idempotence.** The current Session had 225 assistant messages and
  225 unique cost records at the last check; a host reload/backfill added no
  duplicates.
- **Model switch.** The same Session's records split cleanly between
  `deepseek-v4-pro` (14 messages, off-peak rates) and `deepseek-flash`
  (211 messages, off-peak rates); the summary's `byRoute` totals sum to `own`.
- **Subagent tree.** A child Session `be03d8c8-…` was created after activation;
  its own record is \$0.000725. The parent snapshot's `descendants` includes it
  with the catalog label; the child snapshot shows only its own cost.
- **Surface safety.** A replay of the Session log through `Session.create` /
  `deriveMessages()` produced a valid message surface; the plugin records are
  log-only. Text matches for the record name came from assistant reasoning/tool
  output quoting it, not from record events entering the surface.
- **Peak/off-peak math.** `node --test test/cost-model.test.mjs` passes 7/7,
  including all weekday boundaries, both DeepSeek models, window crossings,
  OpenRouter overrides and reported-cost precedence. The live chat is on a
  Sunday, so all live records are off-peak.
- **Client.** The new `client.js` loads as a module and renders the pill and
  dialog against a real snapshot in a stubbed React harness; the page itself
  needs a refresh to load the new browser half.
- **Not live-tested here:** the OpenRouter `/generation` correction end-to-end
  (the subagent model policy restricted the child to the parent's DeepSeek
  route; the endpoint itself was verified manually) and a new auxiliary
  title/compaction call (the existing title call predates activation).
