# Chat cost and the composer pill

> Part of [dsh-yuki-balance](../README.md). This was the standalone
> `@local/provider-budget` bundle; route paths, record names, and slot ids
> are unchanged, so chats recorded by the old bundle still read.

Adds a status-bar pill under the composer — seated after the context gauge, as
the last item in that row — that answers three questions without opening
another tab:

| Figure | Source | Scope |
| --- | --- | --- |
| **Chat cost** | One durable record per assistant message (and per auxiliary LLM call), summed for this chat and its subagent chats | Recorded; OpenRouter reported actual when available, otherwise list price; DeepSeek peak/off-peak table; Z.AI and Kimi (Moonshot AI) published tables |
| **Key limit remaining** | `GET https://openrouter.ai/api/v1/key` → `limit_remaining` | Exact, OpenRouter only |
| **Account balance** | OpenRouter `GET /api/v1/credits`, DeepSeek `GET /user/balance`, Z.AI `GET /api/biz/account/query-customer-account-report`, Kimi `GET /v1/users/me/balance`; OpenAI API credit grant is not exposed to inference keys | Exact where reported; unavailable for OpenAI API |

The pill shows the current chat tree's cost, then the key's remaining limit and
the account balance as one pair — `$0.412 · $5.31 / $2.32` — the same shape the
Provider usage sidebar readout uses. A provider that publishes no per-key limit
(DeepSeek, Z.AI and Kimi bill straight from the account balance) contributes only the
balance, `$0.412 · $2.32`: no placeholder and no separator. Neither figure
carries a word of its own. Clicking the pill opens the cost breakdown: this chat, every
subagent chat, other LLM calls, total, by model, by peak/off-peak window,
coverage, then one block per API account the chat paid (key limit, balance,
spend) and the current rate.

Open **Cost & budget** to see Kimi Code Pro usage even when another model
handles the chat. The card shows the percentage used and local reset time for
each membership window, including both monthly limits. These are account-wide
figures. Each plan has its own update time. The closed pill stays on the
current route, and API charges remain separate.

## How the numbers are produced

* **Every assistant message gets its own cost record.** The Host listens to
  `session/event` and writes one `plugin:provider-budget/message-cost` record
  into the Session log. The record freezes the route (`provider`/`model`), the
  four token buckets, the call's start and completion time, the list price and
  the peak/off-peak window. A later model switch, price change or peak change
  cannot re-price it.
* **The route is the message's own route.** `assistant/message` carries
  `message.source.{provider,model}`. Older logs that lack it fall back to the
  latest `request/header` / `request/context`.
* **OpenRouter reported cost is preferred.** When the message's replay state
  has an OpenRouter `responseId`, the Host asks
  `GET /api/v1/generation?id=…` for `total_cost` and appends a correction
  record. The list-price calculation is the immediate provisional record and
  the fallback when the generation lookup is late, unavailable or not
  meaningful (for example BYOK/free). `reported` is used when present;
  `conservativeReportedMax` can opt into charging the higher of reported and
  computed.
* **The reported lookup waits for the charge to be indexed.** OpenRouter's
  `/generation` record appears seconds after the response — measured 8–11 s on
  a preset route — so a single immediate lookup, or a four-second retry
  window, leaves the list price in the ledger for almost every message. The
  Host retries the same generation over several minutes (0, 2, 5, 10, 20, 60,
  180 s) and appends the exact charge as soon as it is readable. Attempts are
  timers rather than sleeps in the lookup queue, so a pending charge never
  delays another message. Resuming a chat also asks again for messages whose
  record is still calculated (`backfillReportedCost`), and opening a closed
  chat recovers their charges in memory without rewriting the log.
* **A preset is priced at the endpoint it pins.** A `@preset/...` model is not
  in the catalog; the Host resolves the preset's model and then the first
  endpoint in its `provider.order` (and quantization) through
  `GET /models/{id}/endpoints`, and uses that endpoint's published price. The
  catalog headline is the *cheapest* endpoint, which under-reports a pinned
  route by the price ratio (measured 1.6× on GLM 5.3 fp8). A fallback provider
  is still quoted at the primary endpoint's rate; the reported charge corrects
  it. A `prices` entry still wins when one is configured.
* **DeepSeek uses the published table at completion time.**
  `deepseek-flash` and `deepseek-v4-pro` have peak/off-peak rates; peak is
  01:00–04:00 and 06:00–10:00 UTC Monday–Friday. The Host prices a call by its
  completion time. When start and completion fall in different windows it
  records the peak (higher) figure and marks the record `conservative`.
* **Z.AI direct uses its own published table.** A `zai` route is not priced
  from OpenRouter's catalog: Z.AI's standard API sends no per-request cost and
  its model list carries ids only, so the Host uses Z.AI's USD price table
  (GLM-5.4 and GLM-5.3: 1.40 in / 4.40 out / 0.26 cached per 1M, cache storage
  free). The table is keyed by the direct model id, so `glm-5.3` is never
  confused with an OpenRouter preset of the same model. A model the table does
  not publish stays unpriced rather than borrowing another provider's price.
* **Kimi (Moonshot AI) direct uses its own published table too.** A
  `moonshot`/`moonshotai` route bypasses OpenRouter's catalog and bills from
  Moonshot prepaid credit; the API reports no per-request cost. The table
  carries the published USD rates (K3.1 Pro: 2.00 in / 10.00 out / 0.20 cached;
  K3.1 Pro Highspeed: 4.00 / 20.00 / 0.20; K3: 3.00 / 15.00 / 0.30, per 1M).
  K3 cache writes are priced at the default 5-minute TTL rate, so a request
  that opted into the 1-hour tier is under-priced by that column's factor;
  K2 models bill no cache write. An id the table does not publish stays
  unpriced.
* **OpenAI API (`openai-api`) uses OpenAI's published API list prices, not the
  ChatGPT plan.** GPT-6.3 Astra is $8 input / $40 output / $0.40 cached input /
  $10 30-minute cache write per 1M tokens; GPT-6 Luna is $0.10 / $0.50 / $0.01 /
  $0.125. These are paid API Platform rates, so calls funded by the Pro API
  credit grant are real spend even though no card is charged. The installed DSH
  OpenAI catalog carries the same Luna rates. An unpriced historical record is
  re-quoted in memory from its stored usage and timestamps; a live Session also
  writes the priced replacement record. The account is hidden from the balance
  card and sidebar readout because its credit grant is not API-readable, but
  remains internal for pricing and cost attribution. Models outside the table
  stay unpriced.
* **Subagents are first-class.** A child runs in its own Session and writes its
  own records. The Host resolves the chat tree through `sessionQuery` and sums
  each chat's own records, so a `deepseek-v4-pro` child is priced at pro rates
  while its parent runs on flash. A forked child skips the inherited prefix.
  Each `Subagents` row is labelled with the name the parent reserved for the
  child (`Starry`, `Atlas`, …); the task text is shared by the whole panel, so
  it is not repeated per row. One-shot children and older logs without a name
  fall back to the task label.
* **Every paying provider keeps its own account block.** The summary names the
  billing account behind each route in `byRoute`, and the tree's snapshot
  carries the union in `cost.accounts`. The popup scopes its account section to
  that union plus the current route, so it shows a balance for a model the chat
  switched away from and for a subagent chat on another provider — not only the
  account the session is spending from now. A plan-metered route (ChatGPT) keeps
  its plan block and still lists the money accounts the tree touched.
* **A plan chat still shows the money its helpers spend.** Subscription calls
  have no per-call price, so a plan-metered chat's `Cost` row reads
  `Included in plan` while its `This chat` block keeps the usage counts
  (messages, tokens, coverage, other calls). The `Subagents` section, its
  total, and the tree total appear whenever a child ran on a paid provider, and
  the pill keeps its cost segment in that case too — `$0.5442 · <plan window>`
  rather than hiding real spend behind the plan.
* **A plan reports only the windows it has.** The quota snapshot omits empty
  primary/secondary slots: Pro 100 has one weekly window and no five-hour
  window, so the pill reads `1w 0% used` and the plan dialog names the tier
  `Pro 100` rather than its raw Codex id. A two-window Plus account still shows
  both windows.
* **Auxiliary calls: compaction counts, session-title does not.** Both go
  through `ctx.llm.stream` with a `purpose`, and the Host records one
  `plugin:provider-budget/llm-call` per call. A compaction call is chat work
  and enters the figures. A title call runs on the profile's title route (a
  different provider than the chat may use) and only names the session, so its
  few hundred tokens stay recorded but do not enter the chat's money — that is
  what keeps a rouble chat reading `₽12.30` instead of `₽12.30 + $0.0001`.
  Ordinary agent streams are passed through untouched. Web search/fetch fees
  are separate and not covered.
* **Records are append-only and ignorable.** They are written through
  `appendPluginRecord`, carry `ignorable: true`, never enter the model-visible
  surface, and survive resume, fork and export. A plugin record costs one small
  log event per message; prompt content and credentials are never stored.
* **The Host owns the ledger.** It folds records per Session, estimates only
  where a message has no record yet (old/cold logs), and serves the tree in the
  existing snapshot. The browser only formats that document.
* **A closed chat still knows its route.** The pill's account comes from the
  route the Session spent on. A live Session answers through its request
  context; a finished subagent chat or a chat reopened from history has none,
  so the Host takes the route of its newest message from the ledger
  (`cost.lastRoute`) instead of falling back to the main chat's default. That
  is what keeps an Atlas chat's cost and its Z.AI balance on the same
  provider. A start-balance record likewise never invents a route from the
  default selection: it carries every account's balance, and the browser picks
  the paying one.
* **Balance at the start of the chat is a snapshot, not a cost input.** When a
  Session is created (with cost recording enabled), the Host freezes every
  provider balance it has into a `plugin:provider-budget/start-balance`
  record — one amount per account, not just the paying one. Each provider's
  block in the dialog shows its own figure with its reading time (24-hour
  clock), beside the current balance. It is never subtracted, repriced or used
  in the cost math:
  other chats can spend from the same account in parallel. A provider added
  mid-session, unavailable at capture, or a chat created before this feature
  has no start reading for it, and its block says `Not recorded` — today's
  balance is never passed off as the start figure.

## Route and credentials

The browser half polls
`GET /__dsh_provider_budget/snapshot?session=<id>&routes=[[provider,model],…]`
on the harness origin. `cost` is the current chat tree's ledger — `own.byRoute`
and each descendant's `own.byRoute` carry the `account` a row bills to,
`cost.accounts` is the union across the tree, and each descendant node carries
the child's `name` (when the parent named it) beside its task `label`.
`cost.lastRoute` is the route the chat's newest message ran on, which the Host
uses when the Session is not live. `accounts` and `price`/`prices` are the
existing provider facts. The client refreshes every 5 s and immediately
(debounced) when the `tokenUsage` projection changes.

The Host retries a failed provider refresh on a short backoff (5 s, 10 s, 20 s,
40 s) before returning to the configured cadence. The Host refreshes providers
every 60 s and the OpenRouter catalog every 10 min. Credentials are resolved
through `ctx.credentials` and never leave the Host; the route is loopback-only
by default and reuses the harness `connection` fence. Z.AI's balance comes from
its customer-account report (`GET /api/biz/account/query-customer-account-report`),
which answers HTTP 200 for some failures, so its body's `success` flag is
checked explicitly. Kimi's balance comes from Moonshot's prepaid-credit
endpoint (`GET /v1/users/me/balance` on `api.moonshot.ai`), whose `status` flag
is checked the same way; the snapshot carries the spendable amount, never the
key.

## Configuration

Everything works without configuration for the shipped OpenRouter +
DeepSeek + Z.AI + Kimi setup. Override the row in the profile patch only to
change intervals, add an account, pin a price, or tune recording:

```yaml
- id: dsh-yuki-balance
  name: dsh-yuki-balance
  config:
    refreshMs: 60000            # provider polling interval
    clientRefreshMs: 5000       # browser snapshot poll
    catalogRefreshMs: 600000    # OpenRouter model-price catalog interval
    timeoutMs: 8000             # per HTTP call
    allowNonLoopback: false     # keep false: balances are local-only
    recordCosts: true           # write durable session records
    backfillLive: true          # fill missing records for live/resumed chats
    openRouterReportedCost: true # ask /generation for actual cost
    backfillReportedCost: true  # also ask for old live messages
    conservativeReportedMax: false # charge max(computed, reported) when true
    backfillLimit: 2000         # max messages backfilled per live chat
    # Accounts replace the default table when present.
    accounts:
      openrouter:
        kind: openrouter
        label: OpenRouter
        apiKeyEnv: OPENROUTER_API_KEY
        baseURL: https://openrouter.ai/api/v1
        catalogURL: https://openrouter.ai/api/v1/models
      deepseek:
        kind: deepseek
        label: DeepSeek
        apiKeyEnv: DEEPSEEK_API_KEY
        baseURL: https://api.deepseek.com
        balancePath: /user/balance
      zai:
        kind: zai
        label: Z.AI
        apiKeyEnv: ZAI_API_KEY
        baseURL: https://api.z.ai
        balancePath: /api/biz/account/query-customer-account-report
        currency: USD
      moonshotai:
        kind: moonshot
        label: Kimi
        apiKeyEnv: MOONSHOTAI_API_KEY
        baseURL: https://api.moonshot.ai
        balancePath: /v1/users/me/balance
        currency: USD
      openai-api:
        kind: openai-api
        label: OpenAI API
        apiKeyEnv: OPENAI_API_KEY
        baseURL: https://api.openai.com/v1
        hidden: true
    # Route name -> account id, when inference goes through another route.
    routes:
      openrouter: openrouter
      openrouter-pinned: openrouter
      deepseek-official: deepseek
      zai: zai
      moonshotai: moonshotai
      openai-api: openai-api
    # Per-million prices for a model neither a catalog nor a built-in table can
    # price. Keys may be "provider|model" or a model id; `currency` defaults to
    # USD and is what the money rows print.
    prices:
      deepseek-flash:
        prompt: 0.28
        completion: 0.42
        cacheRead: 0.028
```

The OpenAI API account uses the inference key to attribute calls and price
them, but cannot read the ChatGPT-subscription API credit grant: both the
legacy credit-grants endpoint and the Admin costs endpoint reject that key
type. `hidden: true` keeps it out of the public account/balance snapshot, so
no sidebar line, provider card, or cost-popup balance block is drawn for it.
The chat cost and route breakdown still include its computed spend; the real
grant amount and expiry remain on API Platform billing.

A `prices` entry always wins over the live catalog, the preset endpoint price
and the built-in table. It is meant for a model no catalog can price, not as a
standing correction: a preset route takes its pinned endpoint's published
price, and a stale override would silently under- or over-report until someone
updates it.

## Known limits

* Historical session-title calls have no usage in the log, so they cannot be
  priced retroactively. New purpose-tagged calls are captured.
* Web search/fetch per-request fees are separate from `ctx.llm` and are not
  included.
* Failed agent attempts that emit no usage chunk are not recorded.
* DeepSeek has no per-request reported-cost endpoint; its published table is
  the source. Chinese public holidays are treated as weekdays (peak), i.e. the
  higher figure; a holiday list can be added later.
* Z.AI has no per-request reported-cost endpoint either; the direct price table
  is hand-maintained from Z.AI's published pricing. A model without a published
  price stays `unpriced`, and a price change needs the table updated.
* OpenAI API calls use the published standard short-context rates with the
  default 30-minute cache-write tier. The remaining Pro credit grant is not
  exposed to inference API keys; the account block shows computed chat spend,
  while grant balance and expiry stay on API Platform billing.
* Kimi (Moonshot AI) is the same: no per-request cost, a hand-maintained table
  from the Model Inference Pricing page. K3 cache writes are priced at the 5m
  TTL rate, so a 1h-TTL write is under-priced; the K2 series is being retired
  at the end of December 2026 and will then drop off the table.
* The OpenRouter `/generation` lookup can lag or fail; the record then keeps
  the computed list price and is marked `calculated`.
* If the profile resolver cannot load `@deepseek-ai/dsh-session`, the ledger
  reports `storage: "estimate-only"` and the UI estimates from the log; it does
  not silently pretend the records are durable.
