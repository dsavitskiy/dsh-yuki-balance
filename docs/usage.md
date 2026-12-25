# Provider balances and token usage

> Part of [dsh-yuki-balance](../README.md). This was the standalone
> `@local/provider-usage` bundle; its Host half now ships as
> `dsh-yuki-balance/usage` with the route unchanged.

A left-sidebar entry that opens a page with three figures per AI provider:

| Figure | Source | Scope |
| --- | --- | --- |
| **Balance** | OpenRouter `GET /api/v1/credits`, DeepSeek `GET /user/balance`, Z.AI `GET /api/biz/account/query-customer-account-report`, Kimi `GET /v1/users/me/balance`; OpenAI API grants are not readable with an inference key | Exact where reported; unavailable for OpenAI API |
| **Key limit** | OpenRouter `GET /api/v1/key` → `limit` / `limit_remaining` | Exact, per API key |
| **Total token usage** | Every committed `assistant/message` in this machine's session logs, attributed to its provider route | This machine, all sessions |

The page opens from the readout at the sidebar foot (below). It shows one total —
input, output, cache reads, cache writes — then one card per provider with its
balance, key limit, spend the provider reports, tokens used, session count, and
the top models that produced them.

The sidebar foot carries a compact readout directly above the Settings row: one
line per provider in the same order as the cards. DeepSeek API, ChatGPT,
OpenAI API, Kimi, Z.AI and OpenRouter come first, followed by custom accounts. ChatGPT shows
`--` until a quota window is available. The four columns are name, key
limit, slash, balance. When the provider publishes a remaining key limit its
line reads `$15.30  /  $567.33`; with no per-key limit (DeepSeek) the key and
slash cells stay empty and only the balance shows. Because the columns are
shared by every row, all slashes sit in one column, and both money columns are
right-aligned with the fraction in a fixed-width box, so their decimal points
line up — including the `--.--` fallback. It is the
`sidebar.footer.action` seat (the same flex row as any other footer action).
Clicking it opens the page, and clicking the same readout again returns to the
session that was in the main panel — it toggles rather than piling the page on
top. **This readout is the plugin's only entry point** — there is deliberately
no row in the global panel list; in the 56px rail the readout collapses to a
36px wallet glyph.

Plan-metered providers (ChatGPT) use the same four columns from the quota
snapshot. A two-window plan (Plus: a five-hour window and a weekly one) fills
the key-limit cell with the earlier window and the balance cell with the last,
separated by `/`. A one-window plan (Pro 100: weekly only) has no five-hour
figure: its lone window occupies the rightmost cell with nothing in the key or
slash cells, so its right edge still lines up with every money balance. The
quota plugin reports only the windows the plan actually exposes and maps the
Codex plan id to its display name (`prolite` → `Pro 100`) for the plan dialog
and card.

## How the numbers are produced

* **Balances and key limits** are read with the same credential reference the
  inference route uses (`OPENROUTER_API_KEY`, `DEEPSEEK_API_KEY`, `OPENAI_API_KEY`, `ZAI_API_KEY`),
  resolved through `ctx.credentials` per refresh. The snapshot never contains a
  credential, a key fragment, or a request header. Z.AI reports a spendable
  balance and all-time spend, not a per-key cap; a coding-plan key has no
  dollar balance, so it contributes no money figure.
* **Token totals come from the session log**, the only source of truth: each
  committed `assistant/message` carries the `usage` the provider reported, and
  the message's `source.provider`/`source.model` say which route produced it.
  The Host folds this machine's stored corpus once at startup (in the
  background; the page shows progress), then keeps it current from the live
  `session/event` feed. A watermark per Session means the scan and the live
  feed never count the same message twice.
* **No estimates.** The page does not price tokens or convert currencies: it
  shows what the provider reported and what it charges in its own currency.

## Route and credentials

The browser polls `GET /__dsh_provider_usage/snapshot` on the harness origin
every 30 s; the page's Refresh control adds `?force=1`, which makes the Host
re-read the providers before answering. The route answers loopback peers and
reuses the harness's `connection` fence the way its own browser routes do
(foreign `Host`/`Origin` → 403, unauthenticated remote caller → 401), so a
foreign page cannot read account balances from the local port.

## Configuration

Works without configuration for the shipped OpenRouter + DeepSeek + Z.AI +
Kimi setup. Override the row in the profile patch only to change intervals, add
an account, or remap a route:

```yaml
- id: dsh-yuki-balance-usage
  name: dsh-yuki-balance/usage
  config:
    refreshMs: 60000        # provider polling interval
    rescanMs: 300000        # session-log rescan interval
    timeoutMs: 8000         # per HTTP call
    allowNonLoopback: false # keep false: balances are local-only
    accounts:               # replaces the default table when present
      openrouter:
        kind: openrouter
        label: OpenRouter
        apiKeyEnv: OPENROUTER_API_KEY
        baseURL: https://openrouter.ai/api/v1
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
    routes:                 # llm route name -> account id
      openrouter-pinned: openrouter
      deepseek-official: deepseek
      zai: zai
      moonshotai: moonshotai
      openai-api: openai-api
```

A route the table does not name is matched by account kind prefix
(`openrouter*` → `openrouter`, `deepseek*` → `deepseek`, `zai*` → `zai`,
`moonshot*` → `moonshotai`); a route that matches nothing is counted under
`Unattributed` and its tokens still appear in the total.

## Known limits

* DeepSeek's API reports a balance but no per-key spend cap, so that card says
  `No per-key cap — billed from the balance` and keeps showing the balance.
* Z.AI's pay-as-you-go key reports the same: a spendable balance and all-time
  spend, with no per-key cap. A Z.AI coding-plan key is metered by plan quota
  instead and has no dollar balance for this page to show.
* Kimi (Moonshot AI) bills prepaid credit: the card shows the available
  balance and no per-key cap. A Kimi Code plan key has usage windows instead of
  a dollar balance and is not this page's source. Moonshot reports spend per
  request only, so this page shows tokens for the route and no dollar spend.
* OpenAI API (`openai-api`) has no readable balance through the inference key:
  the legacy `/v1/dashboard/billing/credit_grants` and the Admin
  `/v1/organization/costs` endpoints both return 403 for it. The card and
  sidebar line still appear, count this machine's tokens for GPT-6.3 Astra and
  GPT-6 Luna, and the line shows `--.--` with a tooltip explaining the
  limitation. The cost pill separately prices their local usage at OpenAI's
  published API list rates. Neither is presented as the remaining Pro credit
  grant; that figure and its expiry are on the API Platform billing page.
* OpenRouter's `/credits` endpoint requires a management key. With an ordinary
  inference key the key limit still renders and the card says account credits
  are unavailable.
* ChatGPT Pro 100 has no five-hour window; Codex reports only its weekly
  (`1w`) window. The quota snapshot omits absent windows rather than drawing
  placeholder rows, so a plan change reshapes the readout automatically.
* A session log written by an incompatible older format generation is skipped
  and reported as a count, never guessed at; the total stays honest.
* Cache reads dominate long agent sessions (the context is re-sent every step),
  which is why the cache bucket is shown separately instead of being folded
  into one number.
