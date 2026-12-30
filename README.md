# dsh-yuki-balance

Three readouts of the same question — what the AI work on this machine costs,
and what is left to spend it on:

| Surface | Figures | Seat |
| --- | --- | --- |
| **Composer pill** | cost of this chat tree (own assistant messages plus subagent chats and auxiliary calls), the API key's remaining limit, the account balance | composer status bar, last item in the row |
| **Sidebar foot readout** | one line per provider: key limit ` / ` balance | above the Settings row |
| **Provider usage page** | one card per provider — balance, key limit, reported spend, tokens used, sessions, top models — with a machine-wide token total | left-sidebar page behind the foot readout |

Costs are exact where a provider reports them (OpenRouter `/generation`), a
published table otherwise (DeepSeek peak/off-peak, Z.AI, Kimi), and marked
`unpriced` when nothing can price a route. Balances and key limits come from the
providers' own billing endpoints with the credential reference the inference
route already uses. Token totals are folded out of the session logs, which is
the only durable record of what each provider reported.

The paid OpenAI API route (`openai-api`, via `OPENAI_API_KEY`) follows the same
pricing pattern for costs: its GPT-6.3 Astra and GPT-6 Luna calls are priced
from OpenAI's published API list rates and attributed to the OpenAI API
account. That inference key cannot read the ChatGPT-subscription API credit
grant, so the account is hidden from the provider-usage card and sidebar
readout rather than showing a permanently unavailable placeholder. The cost
pill and its breakdown still include the computed spend.

Details: [cost ledger and pill](docs/cost.md) · [usage page](docs/usage.md) ·
[cost-accounting design](docs/cost-accounting.md).

## Layout

| Path | Contents |
| --- | --- |
| `index.js` | Host half: the per-message cost ledger and the polling snapshot behind the pill |
| `host/cost-model.js` | pure pricing and cost arithmetic (no I/O) |
| `host/cost-accounting.js` | the durable session-log cost ledger |
| `host/usage.js` | Host half: billing poller and session-log token ledger behind the page |
| `client.js` | Client half: one module binding both halves (pill, sidebar foot, page) |
| `cordis.patch.yml` | two loader rows: `dsh-yuki-balance` and `dsh-yuki-balance/usage` |
| `test/` | `node --test` suites for the cost model, the dialog's row builders, and the usage card |
| `docs/` | the pages linked above |
| `analysis/`, `scripts/` | read-only helpers that read the Host route or the session logs |

## Install

Add the bundle to a DSH profile — `dsh.profile.bundles` for the row order and
`dependencies` for the code:

```json
{
  "dsh": { "profile": { "bundles": ["…", "dsh-yuki-balance"] } },
  "dependencies": {
    "dsh-yuki-balance": "link:/Users/kona/Projects/dsh/dsh-yuki-balance"
  }
}
```

The Host halves load at profile start, so a bundle that was not loaded before
appears after restarting the app. Nothing else is required: with the shipped
OpenRouter + DeepSeek + Z.AI + Kimi routes it works without configuration. To
change intervals, add an account, pin a price, or remap a route, override one of
the two rows — `dsh-yuki-balance` (cost) or `dsh-yuki-balance-usage` (page) — in
the profile patch; the accepted keys are listed in the docs.

## Identifiers that do not move

This package carries two former standalone bundles, and the names they wrote
into durable places are frozen on purpose:

* Session-log records keep the `plugin:provider-budget/…` namespace, so every
  chat cost already recorded by the old bundle stays readable.
* The Host routes keep their paths, `/__dsh_provider_budget/snapshot` and
  `/__dsh_provider_usage/snapshot`, because the browser halves and the helpers
  in `scripts/` spell them.
* The composer slot id and the sidebar page id keep their old values, so a
  saved layout selection still resolves.

None of these is part of the public API; they are compatibility constants.

## Development

```sh
npm test        # node --test test/
```

The suites stub React and the module loader, so they run without a browser or a
running Host. `node --test` is scoped to `test/` because the helpers in
`scripts/` talk to a live Host.

## License

MIT — see [LICENSE](LICENSE).

## Kimi Code membership

The sidebar and Provider usage page show Kimi Code separately from Kimi API
as soon as the membership credential is configured. The sidebar reports
the short window and the more consumed monthly window, marked “mo”. The
card shows Code and total monthly percentages separately, with remaining
percentages and local reset times. The numbers come from the host quota
plugin. A missing reading shows a dash and a [console link](https://www.kimi.ai/code/console).
Token and session totals are local to this host. Direct Moonshot and
OpenRouter calls keep their own rates, including in mixed sessions and
subagent trees.
