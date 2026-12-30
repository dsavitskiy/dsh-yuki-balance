/**
 * dsh-yuki-balance — Client half.
 *
 * One client module carries both halves of the package:
 *   - the chat-cost pill under the composer (Host half ./index.js)
 *   - the provider usage page and its sidebar-foot readout (Host half ./host/usage.js)
 * Each factory keeps its own dictionary namespace and slot ids; this module
 * only unions their `inject` lists and applies both.
 */
window.__ModuleLoader__.load({
  id: 'dsh-yuki-balance',
  factory(require) {
    /**
     * Display label for a plan-metered provider. The quota plugin maps current
     * Codex ids such as `prolite` to their ChatGPT names (Pro 100); a provider
     * without that mapping keeps showing its raw plan type.
     */
    function planTierLabel(provider) {
      if (provider === null || typeof provider !== 'object') return undefined;
      if (typeof provider.planLabel === 'string' && provider.planLabel.length > 0) return provider.planLabel;
      if (typeof provider.planType === 'string' && provider.planType.length > 0) return provider.planType;
      return undefined;
    }

    const kimiPlanLabel = 'Kimi Code · Pro';
    // Keep small membership readings visible instead of rounding them to 0%.
    function kimiPercent(value) {
      if (value > 0 && value < 0.01) return '<0.01';
      if (value > 99.99 && value < 100) return '>99.99';
      return String(Number(value.toFixed(2)));
    }

    function kimiQuota(quota) {
      const plan = quota?.providers?.['kimi-plan'];
      if (!plan?.ok || !Array.isArray(plan.windows)) return undefined;
      const windows = plan.windows.filter(w =>
        Number.isFinite(w?.usedPercent) && Number.isFinite(w.remainingPercent) && Date.parse(w.resetsAt) > Date.now());
      return windows.length ? { ...plan, windows } : undefined;
    }

    function compactKimiWindows(windows) {
      const monthly = windows.filter(w => w.id.startsWith('limit_month_'));
      const short = windows.filter(w => !w.id.startsWith('limit_month_'));
      // The more consumed monthly window is the tighter one. Show both on the card.
      if (monthly.length) {
        const tight = monthly.reduce((a, b) => a.usedPercent >= b.usedPercent ? a : b);
        short.push({ ...tight, label: 'mo' });
      }
      return short;
    }
    const kimiConsole = 'https://www.kimi.ai/code/console';

    /** Chat cost, key limit, and account balance under the composer. */
    function makeCostClient(require) {
      const React = require('react');
      const { createPortal } = require('react-dom');
      const h = React.createElement;

      /** Dictionary namespace owned by this plugin. */
      const NS = 'provider-budget';
      /** Route the Host half serves; both halves spell it here. */
      const SNAPSHOT_PATH = '/__dsh_provider_budget/snapshot';
      /** Plan-window snapshot from the quota plugin; absent is not an error. */
      const QUOTA_PATH = '/__dsh_quota/snapshot';
      /** Browser poll cadence; the Host serves its own cached reading. */
      const POLL_MS = 5_000;
      /** Viewport margin kept by the anchored panel (matches the host menu margin). */
      const PANEL_MARGIN = 12;
      /** Distance between the trigger and the panel's bottom edge. */
      const PANEL_GAP = 8;

      const en = {
        'pill.cost': 'Chat cost {amount}',
        'pill.limit': '{amount} left on the key',
        'pill.credits': '{limit} left on the key, balance {balance}',
        'pill.balance': 'balance {amount}',
        'pill.unavailable': 'unavailable',
        'pill.quota': '{label} {percent}% used',
        'pill.quotaReset': '{label} {percent}% used, resets {time}',
        'dialog.plan': 'Plan',
        'dialog.windowLabel': '{label} window',
        'dialog.windowValue': '{used}% used · resets {time}',
        'dialog.resetCredits': 'Reset credits',
        'dialog.billing': 'Billing',
        'dialog.billingElsewhere': 'See Provider usage',
        'dialog.billingElsewhereNote': 'Balances, costs, and per-model prices live in Provider usage.',
        'dialog.updatedLabel': 'Updated',
        'dialog.title': 'Cost & budget',
        'dialog.session': 'This session',
        'dialog.provider': 'Provider',
        'dialog.model': 'Model',
        'dialog.tokens': 'Tokens',
        'dialog.tokensValue': '{input} in · {output} out',
        'dialog.cacheRead': 'Cache read',
        'dialog.cost': 'Cost',
        'dialog.costInPlan': 'Included in plan',
        'dialog.balanceAtStart': 'Balance at start',
        'dialog.balanceAtStartValue': '{amount} · {time}',
        'dialog.balanceAtStartMissing': 'Not recorded',
        'dialog.balanceAtStartNote': 'Balance at start is a reference snapshot; other chats can spend from the same account.',
        'dialog.thisChat': 'This chat',
        'dialog.messages': 'Messages',
        'dialog.messagesValue': '{count} messages',
        'dialog.coverage': 'Coverage',
        'dialog.coverageValue': '{recorded} recorded · {estimated} estimated · {unpriced} unpriced',
        'dialog.otherCalls': 'Other LLM calls',
        'dialog.otherCallsValue': '{count} calls · {cost}',
        'dialog.total': 'Total',
        'dialog.scrollToBottom': 'Scroll to bottom',
        'dialog.byModel': 'By model',
        'dialog.byWindow': 'By window',
        'dialog.subagentsValue': '{count} chats · {cost}',
        'dialog.subagentRow': '{cost} · {count} messages',
        'dialog.actualVsList': 'actual {actual} · list {list}',
        'dialog.storageEstimate': 'Cost records are unavailable for this chat; figures are estimated from the log.',
        'dialog.costNote':
          'Each message is costed when its response completes, at its own route and price window. OpenRouter uses the reported total_cost when available, otherwise list price; DeepSeek uses the published peak/off-peak table; Z.AI and OpenAI API use their published direct-price tables. ~ marks estimated figures.',
        'dialog.peakShort': 'Peak',
        'dialog.offPeakShort': 'Off-peak',
        'dialog.subagents': 'Subagents',
        'dialog.subagentValue': '{count} · {cost}',
        'dialog.rate': 'Rate per 1M',
        'dialog.rateValue': '{prompt} in · {completion} out',
        'dialog.noPrice': 'No price for this model',
        'dialog.accounts': 'API accounts',
        'dialog.status': 'Status',
        'dialog.keyLimit': 'Key limit',
        'dialog.keyLimitValue': '{limit} · {remaining} left',
        'dialog.keyUnlimited': 'No key limit',
        'dialog.keyNone': 'No per-key cap',
        'dialog.window': 'Rate window',
        'dialog.peak': 'Peak (01–04, 06–10 UTC, Mon–Fri)',
        'dialog.offPeak': 'Off-peak',
        'dialog.balance': 'Balance',
        'dialog.spend': 'Spend',
        'dialog.spendValue': '{total} all time · {today} today',
        'dialog.spendValueTotal': '{total} all time',
        'dialog.current': 'current route',
        'dialog.updated': 'Updated {age} ago',
        'dialog.never': 'No data yet',
        'dialog.error': 'Could not refresh: {message}',
        'dialog.estimateNote':
          'Cost is estimated from this session’s and its subagents’ token usage at the current list price; key limits and balances come from the provider.',
        'dialog.unavailable': 'unavailable',
        'dialog.creditsHint': 'Account credits need an OpenRouter management key.',
        'age.seconds': '{count}s',
        'age.minutes': '{count}m',
        'age.hours': '{count}h',
        'age.days': '{count}d',
      };

      const zh = {
        'pill.cost': '聊天费用 {amount}',
        'pill.limit': '密钥剩余 {amount}',
        'pill.credits': '密钥剩余 {limit}，余额 {balance}',
        'pill.balance': '余额 {amount}',
        'pill.unavailable': '不可用',
        'pill.quota': '{label} 已用 {percent}%',
        'pill.quotaReset': '{label} 已用 {percent}%，{time} 重置',
        'dialog.plan': '方案',
        'dialog.windowLabel': '{label} 窗口',
        'dialog.windowValue': '已用 {used}% · {time} 重置',
        'dialog.resetCredits': '重置次数',
        'dialog.billing': '计费',
        'dialog.billingElsewhere': '见 Provider usage',
        'dialog.billingElsewhereNote': '余额、费用与各模型价格见 Provider usage。',
        'dialog.updatedLabel': '已更新',
        'dialog.title': '费用与预算',
        'dialog.session': '本会话',
        'dialog.provider': '提供商',
        'dialog.model': '模型',
        'dialog.tokens': 'Token',
        'dialog.tokensValue': '输入 {input} · 输出 {output}',
        'dialog.cacheRead': '缓存读取',
        'dialog.cost': '费用',
        'dialog.costInPlan': '已包含在方案中',
        'dialog.balanceAtStart': '开始时余额',
        'dialog.balanceAtStartValue': '{amount} · {time}',
        'dialog.balanceAtStartMissing': '未记录',
        'dialog.balanceAtStartNote': '开始时的余额仅供参考；其他聊天可能同时使用同一账户。',
        'dialog.thisChat': '本聊天',
        'dialog.messages': '消息',
        'dialog.messagesValue': '{count} 条消息',
        'dialog.coverage': '覆盖',
        'dialog.coverageValue': '已记录 {recorded} · 估算 {estimated} · 未定价 {unpriced}',
        'dialog.otherCalls': '其他 LLM 调用',
        'dialog.otherCallsValue': '{count} 次 · {cost}',
        'dialog.total': '总计',
        'dialog.scrollToBottom': '滚动到底部',
        'dialog.byModel': '按模型',
        'dialog.byWindow': '按时段',
        'dialog.subagentsValue': '{count} 个聊天 · {cost}',
        'dialog.subagentRow': '{cost} · {count} 条消息',
        'dialog.actualVsList': '实际 {actual} · 标价 {list}',
        'dialog.storageEstimate': '本聊天没有可用的费用记录，数字来自日志估算。',
        'dialog.costNote':
          '每条消息在响应完成时按其模型和价格时段计价。OpenRouter 优先使用返回的 total_cost，否则使用标价；DeepSeek 使用公布的峰谷价目表；Z.AI 和 OpenAI API 使用其公布的直连价格表。~ 表示估算值。',
        'dialog.peakShort': '高峰',
        'dialog.offPeakShort': '低谷',
        'dialog.subagents': '子代理',
        'dialog.subagentValue': '{count} 个 · {cost}',
        'dialog.rate': '每百万 token 价格',
        'dialog.rateValue': '输入 {prompt} · 输出 {completion}',
        'dialog.noPrice': '该模型暂无价格',
        'dialog.accounts': 'API 账户',
        'dialog.status': '状态',
        'dialog.keyLimit': '密钥额度',
        'dialog.keyLimitValue': '{limit} · 剩余 {remaining}',
        'dialog.keyUnlimited': '无密钥额度限制',
        'dialog.keyNone': '无密钥限额',
        'dialog.window': '计价时段',
        'dialog.peak': '高峰（UTC 01–04、06–10，周一至周五）',
        'dialog.offPeak': '低谷',
        'dialog.balance': '余额',
        'dialog.spend': '支出',
        'dialog.spendValue': '累计 {total} · 今日 {today}',
        'dialog.spendValueTotal': '累计 {total}',
        'dialog.current': '当前路由',
        'dialog.updated': '{age}前更新',
        'dialog.never': '暂无数据',
        'dialog.error': '刷新失败：{message}',
        'dialog.estimateNote': '费用按本会话及子代理的 token 用量与当前标价估算；密钥额度与余额来自提供商。',
        'dialog.unavailable': '不可用',
        'dialog.creditsHint': '账户余额需要 OpenRouter 管理密钥。',
        'age.seconds': '{count} 秒',
        'age.minutes': '{count} 分钟',
        'age.hours': '{count} 小时',
        'age.days': '{count} 天',
      };

      /**
       * Pill and dialog styles copied from the composer's own stat pills and
       * stat dialog, renamed under this plugin's prefix. Every token carries a
       * literal fallback so a renamed token degrades instead of blanking out.
       *
       * The dock renders its slot entries first and its own context gauge last;
       * the slot outlet is `display:contents`, so an entry is a real flex item of
       * the dock and `order:1` seats this pill after that gauge without touching
       * the owner's DOM. Entries keep DOM order, so tab order still reaches the
       * gauge after this pill.
       */
      const CSS = `
  .dshpb-anchor{order:1;min-width:0;font-size:calc(var(--dsh-content-font-size-secondary,13px) - 1px);line-height:calc(20px + var(--dsh-content-font-delta-secondary,0px));display:inline-flex}
  .dshpb-pill{box-sizing:border-box;border-radius:var(--dsw-radius-sm,6px);max-width:100%;color:var(--dsw-alias-label-tertiary,var(--dsw-alias-label-secondary,currentColor));font:inherit;font-variant-numeric:tabular-nums;line-height:inherit;white-space:nowrap;background:0 0;border:none;align-items:center;gap:6px;padding:1px 8px;display:inline-flex;cursor:pointer}
  .dshpb-pill svg{flex:none;width:14px;height:14px}
  .dshpb-pill:hover,.dshpb-pill[aria-expanded="true"]{background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.14));color:var(--dsw-alias-label-secondary,currentColor)}
  .dshpb-pill:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-brand-primary,#4d6bfe));outline-offset:2px}
  .dshpb-label{text-overflow:ellipsis;min-width:0;overflow:hidden}
  .dshpb-sep{color:var(--dsw-alias-label-secondary,currentColor);opacity:1;margin:0 6px}
  .dshpb-creditPair{align-items:baseline;gap:5px;display:inline-flex;font-variant-numeric:tabular-nums}
  .dshpb-slash{opacity:.7}
  .dshpb-panel{position:fixed;z-index:1100;box-sizing:border-box;border-radius:var(--dsw-radius-lg,12px);background:var(--dsw-specific-menu,var(--dsw-alias-bg-overlay,Canvas));width:max-content;min-width:min(320px,100vw - 24px);max-width:min(560px,100vw - 24px);max-height:calc(100vh - 24px);max-height:min(70vh,560px,calc(100vh - 24px));display:flex;flex-direction:column;backdrop-filter:var(--dsw-menu-backdrop-filter,none);--dsw-elevation-stroke-color:var(--dsw-alias-border-l1,rgba(128,128,128,.25));box-shadow:var(--dsw-elevation-prominent,0 10px 30px rgba(0,0,0,.22));color:var(--dsw-alias-label-secondary,CanvasText);cursor:default;border:0;padding:16px;font-size:12px;line-height:18px}
  .dshpb-title{color:var(--dsw-alias-label-primary,CanvasText);display:flex;justify-content:space-between;gap:16px;margin-bottom:8px;font-weight:500;flex:none}
  .dshpb-titleLabel{align-items:center;gap:6px;min-width:0;display:inline-flex}
  .dshpb-titleLabel svg{flex:none;width:14px;height:14px}
  .dshpb-titleValue{font-variant-numeric:tabular-nums}
  .dshpb-rule{border-top:.5px solid var(--dsw-alias-border-l2,var(--dsw-alias-border-l1,rgba(128,128,128,.3)));margin-bottom:10px;flex:none}
  .dshpb-scroll{position:relative;flex:1 1 auto;min-height:0;display:flex}
  .dshpb-scroll::after{content:'';position:absolute;left:0;right:0;bottom:0;height:36px;background:linear-gradient(to bottom,transparent,var(--dsw-specific-menu,var(--dsw-alias-bg-overlay,Canvas)));opacity:0;transition:opacity .12s ease;pointer-events:none;z-index:0}
  .dshpb-scroll[data-scroll-down="true"]::after{opacity:1}
  .dshpb-down{position:absolute;left:50%;bottom:8px;transform:translateX(-50%);z-index:1;box-sizing:border-box;width:26px;height:26px;border:1px solid var(--dsw-alias-border-l1,rgba(128,128,128,.35));border-radius:50%;background:var(--dsw-specific-menu,var(--dsw-alias-bg-overlay,Canvas));color:var(--dsw-alias-label-secondary,CanvasText);box-shadow:0 2px 8px rgba(0,0,0,.18);display:inline-flex;align-items:center;justify-content:center;padding:0;cursor:pointer}
  .dshpb-down:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.14));color:var(--dsw-alias-label-primary,CanvasText)}
  .dshpb-down:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-brand-primary,#4d6bfe));outline-offset:2px}
  .dshpb-down svg{width:14px;height:14px}
  .dshpb-details{color:var(--dsw-alias-label-tertiary,var(--dsw-alias-label-secondary,currentColor));grid-template-columns:fit-content(40%) minmax(0,1fr);gap:6px 16px;margin:0;display:grid;flex:1 1 auto;min-height:0;overflow-y:auto;overscroll-behavior:contain;scrollbar-width:none;-ms-overflow-style:none}
  .dshpb-details::-webkit-scrollbar{width:0;height:0;display:none}
  .dshpb-details:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-brand-primary,#4d6bfe));outline-offset:2px}
  .dshpb-details dt,.dshpb-details dd{min-width:0;margin:0}
  .dshpb-details dt{overflow-wrap:anywhere}
  .dshpb-details dd{color:var(--dsw-alias-label-secondary,CanvasText);font-variant-numeric:tabular-nums;text-align:right;overflow-wrap:break-word}
  .dshpb-heading{grid-column:1 / -1;color:var(--dsw-alias-label-primary,CanvasText);font-weight:500;margin-top:2px}
  .dshpb-heading:not(:first-child){border-top:.5px solid var(--dsw-alias-border-l1,rgba(128,128,128,.25));padding-top:8px;margin-top:6px}
  .dshpb-note{color:var(--dsw-alias-label-tertiary,var(--dsw-alias-label-secondary,currentColor));margin-top:10px;font-size:11px;line-height:16px;flex:none}
  .dshpb-warn{color:var(--dsw-alias-state-warn-primary,var(--dsw-alias-label-secondary,currentColor))}
  dt.dshpb-sub{padding-left:14px}
  `;

      /** Install the stylesheet once, and remove it when the plugin unloads. */
      function installStyles() {
        const tagId = 'dsh-yuki-balance/cost.module.css';
        if (document.querySelector('style[data-plugin-css=' + JSON.stringify(tagId) + ']') !== null) return () => {};
        const tag = document.createElement('style');
        tag.dataset.plugin = 'dsh-yuki-balance';
        tag.dataset.pluginCss = tagId;
        tag.textContent = CSS;
        document.head.appendChild(tag);
        return () => {
          tag.remove();
        };
      }

      /** A finite number, or null. */
      function num(value) {
        return typeof value === 'number' && Number.isFinite(value) ? value : null;
      }

      /** Money for display; more decimals for the sub-cent figures a session costs. */
      function formatMoney(value, currency, precision) {
        if (typeof value !== 'number' || !Number.isFinite(value)) return '—';
        const kind = currency || 'USD';
        const digits = precision ?? (Math.abs(value) < 0.01 ? 4 : Math.abs(value) < 1 ? 3 : 2);
        try {
          return new Intl.NumberFormat(undefined, {
            style: 'currency',
            currency: kind,
            currencyDisplay: 'narrowSymbol',
            minimumFractionDigits: Math.min(digits, 2),
            maximumFractionDigits: digits,
          }).format(value);
        } catch {
          const symbol = kind === 'CNY' ? '¥' : kind === 'EUR' ? '€' : '$';
          return symbol + value.toFixed(digits);
        }
      }

      /**
       * Money in one or several currencies, in the same slot a single dollar
       * figure uses: `$0.412` while the tree spent dollars, `$0.031 + ₽12.30`
       * when a rouble-route child sits under a dollar-route parent.
       */
      function formatCosts(rows, fallbackTotal, precision) {
        const parts = [];
        for (const row of Array.isArray(rows) ? rows : []) {
          if (row === null || typeof row !== 'object') continue;
          const total = num(row.total);
          if (total === null) continue;
          const currency = typeof row.currency === 'string' && row.currency !== '' ? row.currency : 'USD';
          parts.push(formatMoney(total, currency, currency === 'RUB' ? 2 : precision));
        }
        if (parts.length > 0) return parts.join(' + ');
        const total = num(fallbackTotal);
        return total === null ? null : formatMoney(total, 'USD', precision);
      }

      /** Compact token counts: 812, 4.2k, 13M. */
      function formatCount(value) {
        const count = num(value);
        if (count === null) return '—';
        if (count < 1000) return String(Math.round(count));
        if (count < 1e6) return (count / 1e3).toFixed(count < 1e4 ? 1 : 0) + 'k';
        return (count / 1e6).toFixed(count < 1e7 ? 2 : 1) + 'M';
      }

      /** Age of one reading in the harness's compact style. */
      function formatAge(ms, t) {
        const seconds = Math.max(0, Math.round(ms / 1000));
        if (seconds < 60) return t('age.seconds', { count: seconds });
        const minutes = Math.round(seconds / 60);
        if (minutes < 60) return t('age.minutes', { count: minutes });
        const hours = Math.round(minutes / 60);
        if (hours < 48) return t('age.hours', { count: hours });
        return t('age.days', { count: Math.round(hours / 24) });
      }

      /** Clock time of a snapshot, with the date when it is not today. */
      function formatWhen(ms) {
        const value = num(ms);
        if (value === null) return '—';
        const at = new Date(value);
        const now = new Date();
        try {
          return at.toDateString() === now.toDateString()
            ? at.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
            : at.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
        } catch {
          return at.toISOString().slice(11, 16);
        }
      }

      /**
       * Estimate a session's spend from its durable token buckets and the
       * provider's per-token prices. Cache reads and writes fall back to the
       * prompt price when the provider publishes no separate rate.
       */
      function estimateCost(usage, price) {
        if (usage === null || usage === undefined || price === null || price === undefined) return null;
        const prompt = num(price.prompt);
        const completion = num(price.completion);
        if (prompt === null && completion === null) return null;
        const cacheRead = num(price.cacheRead) ?? prompt ?? 0;
        const cacheWrite = num(price.cacheWrite) ?? prompt ?? 0;
        const input = num(usage.uncachedInputTokens) ?? 0;
        const output = num(usage.outputTokens) ?? 0;
        const read = num(usage.cacheReadTokens) ?? 0;
        const write = num(usage.cacheWriteTokens) ?? 0;
        return input * (prompt ?? 0) + read * cacheRead + write * cacheWrite + output * (completion ?? 0);
      }

      /** Zeroed four-bucket token usage. */
      function emptyUsage() {
        return { uncachedInputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
      }

      /** Add one durable token-usage value into a bucket total. */
      function addUsage(total, usage) {
        if (usage === null || usage === undefined) return total;
        total.uncachedInputTokens += num(usage.uncachedInputTokens) ?? 0;
        total.outputTokens += num(usage.outputTokens) ?? 0;
        total.cacheReadTokens += num(usage.cacheReadTokens) ?? 0;
        total.cacheWriteTokens += num(usage.cacheWriteTokens) ?? 0;
        return total;
      }

      /** Total tokens across the four disjoint billing buckets. */
      function totalTokens(usage) {
        return (
          usage.uncachedInputTokens + usage.outputTokens + usage.cacheReadTokens + usage.cacheWriteTokens
        );
      }

      /**
       * Usage for this session plus every descendant reachable through the
       * subagent catalogs. A subagent runs in its own child Session, so its
       * tokens live in that Session's projection, not in this one's.
       * @returns the summed buckets and how many descendant Sessions contributed.
       */
      function useSessionTreeUsage(useSessions, sessionId, parentRoute) {
        const projections = useSessions((state) => state.projectionsBySession);
        const summaries = useSessions((state) => state.byId);
        return React.useMemo(() => {
          const usage = emptyUsage();
          const nodes = [];
          let sessions = 0;
          const routes = new Map([[sessionId, parentRoute === undefined ? null : parentRoute]]);
          const seen = new Set([sessionId]);
          const queue = [sessionId];
          while (queue.length > 0) {
            const parent = queue.shift();
            const inherited = routes.get(parent) ?? null;
            const entries = projections?.[parent]?.values?.subagentCatalog;
            if (!Array.isArray(entries)) continue;
            for (const entry of entries) {
              const id = entry?.id;
              if (typeof id !== 'string' || seen.has(id)) continue;
              seen.add(id);
              queue.push(id);
              // The child's own durable selection is the model it actually ran
              // on; a child that has not issued a request yet inherits.
              const selection = projections?.[id]?.values?.modelSelection?.lastUsed;
              const route =
                selection !== null &&
                typeof selection === 'object' &&
                typeof selection.provider === 'string' &&
                typeof selection.model === 'string'
                  ? { provider: selection.provider, model: selection.model }
                  : inherited;
              routes.set(id, route);
              const childUsage = summaries?.[id]?.projectionValues?.tokenUsage;
              nodes.push({ id, route, usage: childUsage ?? null });
              if (childUsage === undefined) continue;
              sessions += 1;
              addUsage(usage, childUsage);
            }
          }
          return { usage, sessions, nodes };
        }, [projections, summaries, sessionId, parentRoute]);
      }

      /**
       * The pill's credit figures, shaped like the sidebar-foot readout: the
       * key's remaining limit and the account balance read as one pair,
       * `$5.31 / $2.32`, with no word of their own. A provider that publishes no
       * per-key cap contributes nothing on the left — no placeholder, no
       * separator — so `null`, `unlimited`, and an account that has not answered
       * yet all leave the segment out.
       */
      function creditSegments(account, t) {
        if (account === null || account === undefined) return [];
        const currency = account.currency || 'USD';
        const key = account.key;
        const remaining = key === null || key === undefined ? null : num(key.remaining);
        const limitAmount = remaining === null ? null : formatMoney(remaining, currency);
        const balance = account.balance === null || account.balance === undefined ? null : num(account.balance.amount);
        const balanceAmount = balance === null ? null : formatMoney(balance, currency);
        const segments = [];
        if (limitAmount !== null && balanceAmount !== null) {
          segments.push({
            key: 'credits',
            text: limitAmount + ' / ' + balanceAmount,
            aria: t('pill.credits', { limit: limitAmount, balance: balanceAmount }),
            node: h(
              'span',
              { className: 'dshpb-creditPair' },
              h('span', { key: 'limit' }, limitAmount),
              h('span', { key: 'slash', className: 'dshpb-slash', 'aria-hidden': true }, '/'),
              h('span', { key: 'balance' }, balanceAmount),
            ),
          });
        } else if (limitAmount !== null) {
          segments.push({ key: 'limit', text: limitAmount, aria: t('pill.limit', { amount: limitAmount }) });
        } else if (balanceAmount !== null) {
          segments.push({ key: 'balance', text: balanceAmount, aria: t('pill.balance', { amount: balanceAmount }) });
        }
        if (segments.length === 0 && account.ok === false && account.pending !== true) {
          // Say the reading failed instead of quietly dropping the figures.
          segments.push({ key: 'status', text: t('pill.unavailable'), aria: t('pill.unavailable') });
        }
        return segments;
      }

      /**
       * Plan-window segments for providers that meter time rather than tokens.
       * The quota plugin reports the windows the signed-in plan actually has
       * (Pro 100 has a weekly one only; Plus also has the five-hour window).
       * A provider that is missing, stale, or erroring contributes nothing
       * rather than a misleading zero.
       */
      function quotaProviderFor(quota, route) {
        const providers =
          quota !== null && typeof quota === 'object' && quota.providers !== null && typeof quota.providers === 'object'
            ? Object.values(quota.providers)
            : [];
        const routeId = route !== null && route !== undefined && typeof route.provider === 'string' ? route.provider : null;
        if (routeId === null) return undefined;
        if (routeId === 'kimi-plan') return kimiQuota(quota);
        // A provider's windows belong to the routes it names; another route
        // selected means that provider's budget is not what this is about.
        return providers.find(
          (entry) =>
            entry !== null &&
            typeof entry === 'object' &&
            entry.ok === true &&
            Array.isArray(entry.routes) &&
            entry.routes.includes(routeId),
        );
      }

      function quotaSegments(quota, route, t) {
        const provider = quotaProviderFor(quota, route);
        if (provider === undefined || !Array.isArray(provider.windows)) return [];
        const segments = [];
        const kimi = route?.provider === 'kimi-plan';
        for (const window of kimi ? compactKimiWindows(provider.windows) : provider.windows) {
          if (window === null || typeof window !== 'object' || typeof window.remainingPercent !== 'number') continue;
          const percent = kimi ? kimiPercent(window.usedPercent) : Math.round(window.usedPercent);
          const label = typeof window.label === 'string' ? window.label : window.id;
          const reset = typeof window.resetsAt === 'string' ? Date.parse(window.resetsAt) : null;
          segments.push({
            key: 'quota-' + (window.id ?? label),
            text: label + ' ' + percent + '% used',
            aria:
              reset !== null && Number.isFinite(reset)
                ? t('pill.quotaReset', { label, percent, time: formatWhen(reset) })
                : t('pill.quota', { label, percent }),
          });
        }
        return segments;
      }

      /** Small circle-dollar glyph shared by the pill and its dialog title. */
      function Icon() {
        return h(
          'svg',
          { viewBox: '0 0 16 16', width: 14, height: 14, 'aria-hidden': true, focusable: 'false' },
          h('circle', { cx: 8, cy: 8, r: 6.3, fill: 'none', stroke: 'currentColor', strokeWidth: 1.3 }),
          h('path', {
            d: 'M8 4.7v6.6M9.85 6.15c-.48-.5-1.14-.78-1.85-.78-1.05 0-1.8.47-1.8 1.2 0 .83.66 1.12 1.8 1.32 1.14.2 1.8.5 1.8 1.32 0 .73-.75 1.2-1.8 1.2-.75 0-1.44-.28-1.94-.84',
            fill: 'none',
            stroke: 'currentColor',
            strokeWidth: 1.2,
            strokeLinecap: 'round',
          }),
        );
      }

      /** Down chevron for the popup's scroll-to-bottom control. */
      function ChevronDown() {
        return h(
          'svg',
          { viewBox: '0 0 16 16', width: 14, height: 14, 'aria-hidden': true, focusable: 'false' },
          h('path', {
            d: 'M4 6l4 4 4-4',
            fill: 'none',
            stroke: 'currentColor',
            strokeWidth: 1.6,
            strokeLinecap: 'round',
            strokeLinejoin: 'round',
          }),
        );
      }

      /**
       * One shared snapshot store: a single poller serves every mounted pill, and
       * the active session id is what makes the Host price the right route.
       */
      function createBudgetStore() {
        let state = { data: null, error: null, loading: false, sessionId: null, routes: null };
        const listeners = new Set();
        let inflight = null;
        const emit = () => {
          for (const listener of Array.from(listeners)) listener();
        };
        const set = (patch) => {
          state = { ...state, ...patch };
          emit();
        };
        const refresh = () => {
          if (inflight !== null) return inflight;
          const sessionId = state.sessionId;
          const routes = state.routes;
          const url =
            SNAPSHOT_PATH +
            (sessionId === null ? '' : '?session=' + encodeURIComponent(sessionId)) +
            (sessionId === null || routes === null ? '' : '&routes=' + encodeURIComponent(routes));
          set({ loading: true });
          inflight = (async () => {
            try {
              const response = await fetch(url, {
                headers: { accept: 'application/json' },
                cache: 'no-store',
                credentials: 'same-origin',
              });
              if (!response.ok) throw new Error('HTTP ' + response.status);
              const body = await response.json();
              if (body === null || typeof body !== 'object' || body.v !== 1) throw new Error('unexpected snapshot');
              // Plan windows are another provider's concern: a missing quota
              // route contributes no segment and never fails this poll.
              let quota = null;
              try {
                const quotaResponse = await fetch(QUOTA_PATH, {
                  headers: { accept: 'application/json' },
                  cache: 'no-store',
                  credentials: 'same-origin',
                });
                if (quotaResponse.ok) quota = await quotaResponse.json();
              } catch {
                quota = null;
              }
              set({ data: { ...body, quota }, error: null, loading: false });
            } catch (error) {
              set({
                error: { message: error instanceof Error ? error.message : String(error) },
                loading: false,
              });
            } finally {
              inflight = null;
            }
          })();
          return inflight;
        };
        return {
          subscribe(listener) {
            listeners.add(listener);
            return () => {
              listeners.delete(listener);
            };
          },
          getSnapshot() {
            return state;
          },
          /**
           * Point the poller at one Session and the routes it needs priced.
           * A changed route list refetches, because the host quotes prices per
           * route instead of a single session-wide price.
           */
          focus(sessionId, routes) {
            const nextSession = typeof sessionId === 'string' && sessionId !== '' ? sessionId : null;
            const nextRoutes = typeof routes === 'string' && routes !== '' ? routes : null;
            if (state.sessionId === nextSession && state.routes === nextRoutes) return;
            set({ sessionId: nextSession, routes: nextRoutes });
            void refresh();
          },
          refresh,
        };
      }

      /**
       * Anchor a portaled panel above its trigger and keep it on screen. The
       * first pass measures the panel while it is hidden, then the same pass
       * result is reused for the visible paint.
       */
      function useAnchoredPlacement(open, anchorRef, panelRef) {
        const [pos, setPos] = React.useState(null);
        React.useLayoutEffect(() => {
          if (!open) {
            setPos(null);
            return undefined;
          }
          const place = () => {
            const anchor = anchorRef.current;
            const panel = panelRef.current;
            if (anchor === null || panel === null) return;
            const rect = anchor.getBoundingClientRect();
            const width = panel.offsetWidth;
            const height = panel.offsetHeight;
            const maxLeft = Math.max(PANEL_MARGIN, window.innerWidth - width - PANEL_MARGIN);
            const left = Math.round(Math.min(Math.max(PANEL_MARGIN, rect.left + rect.width / 2 - width / 2), maxLeft));
            const top = Math.round(Math.max(PANEL_MARGIN, rect.top - height - PANEL_GAP));
            setPos({ left, top });
          };
          place();
          // The ledger fills in after the panel opens, and the scroll area can
          // change the panel's height; re-anchor so it never leaves the viewport.
          const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(() => place()) : null;
          const target = panelRef.current;
          if (target !== null) observer?.observe(target);
          window.addEventListener('resize', place);
          window.addEventListener('scroll', place, true);
          return () => {
            observer?.disconnect();
            window.removeEventListener('resize', place);
            window.removeEventListener('scroll', place, true);
          };
        }, [open, anchorRef, panelRef]);
        return pos;
      }

      /** Open state, dismissal, and the measured seat for one trigger-anchored panel. */
      function useStatDialog() {
        const [open, setOpen] = React.useState(false);
        const rootRef = React.useRef(null);
        const panelRef = React.useRef(null);
        const pos = useAnchoredPlacement(open, rootRef, panelRef);
        React.useEffect(() => {
          if (!open) return undefined;
          const onKeyDown = (event) => {
            if (event.key === 'Escape') setOpen(false);
          };
          const onPointer = (event) => {
            const target = event.target;
            if (!(target instanceof Node)) return;
            if (rootRef.current !== null && rootRef.current.contains(target)) return;
            if (panelRef.current !== null && panelRef.current.contains(target)) return;
            setOpen(false);
          };
          document.addEventListener('keydown', onKeyDown);
          document.addEventListener('pointerdown', onPointer, true);
          return () => {
            document.removeEventListener('keydown', onKeyDown);
            document.removeEventListener('pointerdown', onPointer, true);
          };
        }, [open]);
        return { open, setOpen, rootRef, panelRef, pos };
      }

      /** Render dialog entries as definition-list children, headings included. */
      function renderRows(entries) {
        const children = [];
        for (const entry of entries) {
          if (entry === null || entry === undefined) continue;
          if (entry.heading !== undefined) {
            children.push(h('dt', { key: entry.key, className: 'dshpb-heading' }, entry.heading));
            continue;
          }
          const classes = [];
          if (entry.warn === true) classes.push('dshpb-warn');
          if (typeof entry.className === 'string' && entry.className !== '') classes.push(entry.className);
          const className = classes.length === 0 ? undefined : classes.join(' ');
          children.push(h('dt', { key: entry.key + '-label', className }, entry.label));
          children.push(h('dd', { key: entry.key + '-value', className }, entry.value));
        }
        return children;
      }

      /**
       * Narrow the snapshot's account table to the providers this chat tree has
       * actually billed. The host reports them on the ledger (`accounts`), so a
       * session that switched models or spawned a subagent on another provider
       * keeps every paying account in the popup instead of only the current one.
       * An empty or unknown set leaves the host's document untouched.
       */
      function scopeAccounts(data, accountIds) {
        if (data === null || data === undefined || data.accounts === null || data.accounts === undefined) return data;
        const all = data.accounts;
        const wanted = [];
        for (const id of accountIds) {
          if (typeof id !== 'string' || id === '' || wanted.includes(id) || all[id] === undefined) continue;
          wanted.push(id);
        }
        if (wanted.length === 0) return data;
        const order = [];
        if (Array.isArray(data.order)) {
          for (const id of data.order) if (wanted.includes(id)) order.push(id);
        }
        for (const id of wanted) if (!order.includes(id)) order.push(id);
        const accounts = {};
        for (const id of order) accounts[id] = all[id];
        return { ...data, accounts, order };
      }

      /**
       * The account block of the dialog: key limit, current balance, the balance
       * captured when the chat started, and spend — one block per provider. A
       * provider that was added mid-session or was unavailable at capture has no
       * start reading and says so; it is never back-filled from today's figure.
       */
      function accountRows(data, t, startBalance) {
        const entries = [];
        const startBalances =
          startBalance !== null && startBalance !== undefined && startBalance.balances !== null && typeof startBalance.balances === 'object'
            ? startBalance.balances
            : {};
        const startCapturedAt = startBalance !== null && startBalance !== undefined ? num(startBalance.capturedAt) : null;
        const accounts = data.accounts !== null && typeof data.accounts === 'object' ? data.accounts : {};
        const order = Array.isArray(data.order) ? data.order : Object.keys(accounts);
        for (const id of order) {
          const account = accounts[id];
          if (account === null || account === undefined) continue;
          const currency = account.currency || 'USD';
          const current = data.route !== null && data.route !== undefined && data.route.account === id;
          entries.push({
            key: id + '-heading',
            heading: current ? `${account.label || id} · ${t('dialog.current')}` : account.label || id,
          });
          if (account.ok === false) {
            const message = account.error === null || account.error === undefined ? t('dialog.unavailable') : account.error.message;
            entries.push({ key: id + '-error', label: t('dialog.status'), value: message, warn: true });
            if (account.updatedAt === undefined) continue;
          }
          const key = account.key;
          if (key === null) {
            entries.push({ key: id + '-limit', label: t('dialog.keyLimit'), value: t('dialog.keyNone') });
          }
          if (key !== null && key !== undefined) {
            const limit = num(key.limit);
            const remaining = num(key.remaining);
            entries.push({
              key: id + '-limit',
              label: t('dialog.keyLimit'),
              value:
                limit === null
                  ? t('dialog.keyUnlimited')
                  : t('dialog.keyLimitValue', {
                      limit: formatMoney(limit, currency),
                      remaining: formatMoney(remaining ?? 0, currency),
                    }),
            });
          }
          if (account.balance !== null && account.balance !== undefined) {
            entries.push({
              key: id + '-balance',
              label: t('dialog.balance'),
              value: formatMoney(num(account.balance.amount), currency),
            });
          }
          const start = startBalances[id];
          const startAmount = start === null || start === undefined ? null : num(start.amount);
          const startAt = start === null || start === undefined ? null : (num(start.asOf) ?? startCapturedAt);
          entries.push({
            key: id + '-start-balance',
            label: t('dialog.balanceAtStart'),
            value:
              startAmount !== null
                ? t('dialog.balanceAtStartValue', {
                    amount: formatMoney(startAmount, start.currency || currency),
                    time: formatWhen(startAt),
                  })
                : t('dialog.balanceAtStartMissing'),
          });
          if (account.usage !== null && account.usage !== undefined) {
            const total = num(account.usage.allTime);
            const today = num(account.usage.daily);
            if (total !== null) {
              entries.push({
                key: id + '-spend',
                label: t('dialog.spend'),
                value:
                  today === null
                    ? t('dialog.spendValueTotal', { total: formatMoney(total, currency) })
                    : t('dialog.spendValue', {
                        total: formatMoney(total, currency),
                        today: formatMoney(today, currency),
                      }),
              });
            }
          }
          if (account.note !== null && account.note !== undefined && account.note.code === 'management-key-required') {
            entries.push({ key: id + '-hint', label: t('dialog.creditsHint'), value: '', warn: true });
          }
        }
        return entries;
      }

      /** Stable, sorted JSON of every route this pill needs the host to price. */
      function routesForPricing(route, nodes) {
        const unique = new Map();
        const add = (candidate) => {
          if (candidate === null || candidate === undefined) return;
          const provider = candidate.provider;
          const model = candidate.model;
          if (typeof provider !== 'string' || typeof model !== 'string' || provider === '' || model === '') return;
          unique.set(provider + ' ' + model, [provider, model]);
        };
        add(route);
        for (const node of nodes) add(node.route);
        const pairs = Array.from(unique.values());
        pairs.sort((left, right) => (left[0] + ' ' + left[1] < right[0] + ' ' + right[1] ? -1 : 1));
        return pairs.length === 0 ? '' : JSON.stringify(pairs);
      }

      /** One route's quote from the host; the session's own price is the fallback. */
      function priceFor(data, route) {
        // A subscription child never inherits the paying parent's estimate.
        if (route?.provider === 'kimi-plan') return null;
        if (data === null || data === undefined) return null;
        const provider = route === null || route === undefined ? null : route.provider;
        const model = route === null || route === undefined ? null : route.model;
        const prices = data.prices;
        if (prices !== null && typeof prices === 'object' && typeof provider === 'string' && typeof model === 'string') {
          const hit = prices[provider + '|' + model];
          if (hit !== undefined && hit !== null) return hit;
        }
        return data.price === undefined ? null : data.price;
      }

      /**
       * Price a session and its descendants, each at its own route's rate.
       * @returns the summed cost and the token split between priced and unpriced nodes.
       */
      function treeCost(data, selfUsage, selfRoute, nodes) {
        let cost = 0;
        let priced = 0;
        let unpriced = 0;
        const charge = (usage, route) => {
          if (usage === null || usage === undefined) return;
          const price = priceFor(data, route);
          const amount = estimateCost(usage, price === null || price === undefined ? null : price.perToken);
          if (amount === null) {
            unpriced += totalTokens(usage);
            return;
          }
          cost += amount;
          priced += totalTokens(usage);
        };
        charge(selfUsage, selfRoute);
        for (const node of nodes) charge(node.usage, node.route);
        return { cost, priced, unpriced };
      }

      /**
       * One subagent row's label: the child name the parent reserved ("starry",
       * "atlas", ...). The task text it was given is the same for a whole panel,
       * so repeating it per row only crowds the number beside it; one-shot
       * children and older logs have no name, and fall back to the task label.
       */
      function subagentLabel(node) {
        const rawName = typeof node?.name === 'string' && node.name !== '' ? node.name : null;
        if (rawName === null) return typeof node?.label === 'string' && node.label !== '' ? node.label : String(node?.id ?? '');
        return rawName.charAt(0).toUpperCase() + rawName.slice(1);
      }

      /**
       * The breakdown rows behind the pill: this chat, its subagent chats, the
       * tree total, and the per-model and per-window splits.
       *
       * A plan-metered chat (ChatGPT) has no per-call price of its own, so its
       * cost row reads "Included in plan" while the usage counts still show.
       * Subagents keep their own money section: a child on a paid provider is
       * real spend even when the parent is on a subscription.
       */
      function onlyKimiPlan(summary) {
        return summary?.byRoute?.length > 0 && summary.byRoute.every(row => row?.provider === 'kimi-plan') &&
          !(num(summary.total) > 0);
      }

      function costRows(input, t) {
        const { own, ledger, planMetered, costTotal } = input;
        const entries = [];
        const ownPriced = own !== null && own !== undefined && (num(own.total) ?? 0) > 0;
        // A plan chat's own calls carry no per-call price, so its block reports
        // the subscription instead of a misleading $0.0000; the usage counts
        // (messages, tokens, coverage) are still worth showing.
        const planCovered = planMetered === true && !ownPriced;
        const showOwnSplit = planMetered !== true || ownPriced;
        if (own !== null && own !== undefined) {
          const recorded = num(own.recorded) ?? 0;
          const estimatedCount = num(own.estimated) ?? 0;
          const unpriced = num(own.unpriced) ?? 0;
          const tokens = own.tokens !== null && typeof own.tokens === 'object' ? own.tokens : {};
          entries.push({ key: 'cost-this-heading', heading: t('dialog.thisChat') });
          entries.push({
            key: 'cost-this',
            label: t('dialog.cost'),
            value: onlyKimiPlan(own) ? kimiPlanLabel : planCovered ? t('dialog.costInPlan') : formatCosts(own.totals, num(own.total), 4) ?? '—',
            warn: planCovered === false && unpriced > 0,
          });
          entries.push({
            key: 'cost-messages',
            label: t('dialog.messages'),
            value: t('dialog.messagesValue', { count: num(own.messages) ?? 0 }),
          });
          entries.push({
            key: 'cost-tokens',
            label: t('dialog.tokens'),
            value: t('dialog.tokensValue', {
              input: formatCount((num(tokens.input) ?? 0) + (num(tokens.cacheRead) ?? 0) + (num(tokens.cacheWrite) ?? 0)),
              output: formatCount(num(tokens.output) ?? 0),
            }),
          });
          entries.push({
            key: 'cost-coverage',
            label: t('dialog.coverage'),
            value: t('dialog.coverageValue', { recorded, estimated: estimatedCount, unpriced }),
            warn: planCovered === false && unpriced > 0,
          });
          if ((num(own.otherCalls) ?? 0) > 0) {
            entries.push({
              key: 'cost-other',
              label: t('dialog.otherCalls'),
              value: t('dialog.otherCallsValue', {
                count: num(own.otherCalls) ?? 0,
                cost: formatCosts(own.otherTotals, num(own.otherTotal), 4) ?? '—',
              }),
            });
          }
        }

        if (ledger !== null && ledger !== undefined && ledger.descendants !== null && typeof ledger.descendants === 'object') {
          const descendants = ledger.descendants;
          const nodes = Array.isArray(descendants.nodes) ? descendants.nodes : [];
          if (nodes.length > 0) {
            entries.push({
              key: 'cost-sub-heading',
              heading: t('dialog.subagents') + ' (' + String(num(descendants.sessions) ?? nodes.length) + ')',
            });
            entries.push({
              key: 'cost-sub-total',
              label: t('dialog.subagents'),
              value: t('dialog.subagentsValue', {
                count: num(descendants.sessions) ?? nodes.length,
                cost: nodes.every(node => onlyKimiPlan(node?.own)) && !(num(descendants.total) > 0)
                  ? kimiPlanLabel : formatCosts(descendants.costs, num(descendants.total), 4) ?? '—',
              }),
            });
            for (const node of nodes) {
              if (node === null || typeof node !== 'object') continue;
              const nodeOwn = node.own !== null && typeof node.own === 'object' ? node.own : {};
              entries.push({
                key: 'cost-sub-' + String(node.id),
                label: subagentLabel(node),
                value: t('dialog.subagentRow', {
                  cost: onlyKimiPlan(nodeOwn) ? kimiPlanLabel : formatCosts(nodeOwn.totals, num(nodeOwn.total), 4) ?? '—',
                  count: num(nodeOwn.messages) ?? 0,
                }),
                className: 'dshpb-sub',
              });
            }
          }
        }

        if (ledger !== null && ledger !== undefined && costTotal !== null && (planMetered !== true || costTotal > 0)) {
          // Warn only about money that could not be priced: a plan route's calls
          // are unpriced by design and must not colour the money total.
          let moneyUnpriced = 0;
          if (planMetered === true) {
            const addMoneyUnpriced = (summary) => {
              if (summary === null || summary === undefined || !Array.isArray(summary.byRoute)) return;
              for (const row of summary.byRoute) {
                if (row === null || typeof row !== 'object') continue;
                if (typeof row.account === 'string' && (num(row.unpriced) ?? 0) > 0) moneyUnpriced += num(row.unpriced);
              }
            };
            addMoneyUnpriced(own);
            const nodes = ledger.descendants !== null && typeof ledger.descendants === 'object' && Array.isArray(ledger.descendants.nodes)
              ? ledger.descendants.nodes
              : [];
            for (const node of nodes) addMoneyUnpriced(node?.own);
          }
          entries.push({
            key: 'cost-total',
            label: t('dialog.total'),
            value: formatCosts(ledger !== null ? ledger.costs : null, costTotal, 4) ?? '—',
            warn: planMetered === true ? moneyUnpriced > 0 : (num(ledger.unpriced) ?? 0) > 0,
          });
        }

        if (own !== null && own !== undefined && showOwnSplit && Array.isArray(own.byRoute) && own.byRoute.length > 0) {
          entries.push({ key: 'cost-model-heading', heading: t('dialog.byModel') });
          for (const row of own.byRoute) {
            if (row === null || typeof row !== 'object') continue;
            entries.push({
              key: 'cost-model-' + String(row.provider) + '-' + String(row.model) + '-' + String(row.currency ?? ''),
              label: String(row.provider) + '/' + String(row.model),
              value: (row.provider === 'kimi-plan' ? kimiPlanLabel : formatMoney(num(row.total) ?? 0, row.currency || 'USD', 4)) +
                ' · ' + t('dialog.messagesValue', { count: num(row.messages) ?? 0 }),
            });
          }
        }

        if (own !== null && own !== undefined && showOwnSplit && Array.isArray(own.byWindow) && own.byWindow.length > 0) {
          entries.push({ key: 'cost-window-heading', heading: t('dialog.byWindow') });
          for (const row of own.byWindow) {
            if (row === null || typeof row !== 'object') continue;
            const window = row.window === 'peak' ? t('dialog.peakShort') : row.window === 'off-peak' ? t('dialog.offPeakShort') : String(row.window ?? '—');
            entries.push({
              key: 'cost-window-' + String(row.window) + '-' + String(row.currency ?? ''),
              label: window,
              value: formatMoney(num(row.total) ?? 0, row.currency || 'USD', 4) + ' · ' + t('dialog.messagesValue', { count: num(row.messages) ?? 0 }),
            });
          }
        }

        return entries;
      }

      /**
       * The composer-dock pill: estimated session cost plus the current
       * provider's actionable credit figure, with the full breakdown behind it.
       */
      function BudgetPill({ budgetStore, useProjection, useSessions, sessionId, t }) {
        const state = React.useSyncExternalStore(budgetStore.subscribe, budgetStore.getSnapshot);
        const usage = useProjection('tokenUsage');
        const data = state.data;
        const price = data === null || data === undefined ? null : data.price;
        const route = data === null || data === undefined ? null : data.route;
        const accounts = data === null || data === undefined ? null : data.accounts;
        const account = route === null || route === undefined || accounts === null ? null : accounts[route.account];
        const subtree = useSessionTreeUsage(useSessions, sessionId, route);
        const { open, setOpen, rootRef, panelRef, pos } = useStatDialog();

        // The details list hides its scrollbar, so offer the chat's own
        // scroll-to-bottom affordance while the reader is above the floor.
        const detailsRef = React.useRef(null);
        const [canScrollDown, setCanScrollDown] = React.useState(false);
        const updateScrollState = React.useCallback(() => {
          const node = detailsRef.current;
          if (node === null) {
            setCanScrollDown(false);
            return;
          }
          setCanScrollDown(node.scrollHeight - node.scrollTop - node.clientHeight > 2);
        }, []);
        const scrollDetailsDown = React.useCallback(() => {
          const node = detailsRef.current;
          if (node === null) return;
          if (typeof node.scrollTo === 'function') node.scrollTo({ top: node.scrollHeight, behavior: 'smooth' });
          else node.scrollTop = node.scrollHeight;
        }, []);
        React.useLayoutEffect(() => {
          if (open) updateScrollState();
        });
        React.useEffect(() => {
          if (!open) return undefined;
          const node = detailsRef.current;
          if (node === null) return undefined;
          const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(() => updateScrollState()) : null;
          observer?.observe(node);
          return () => observer?.disconnect();
        }, [open, updateScrollState]);

        // Ask the host to quote every route in the tree, so a child on another
        // model is priced at its own rate instead of the session's.
        const routesKey = React.useMemo(() => routesForPricing(route, subtree.nodes), [route, subtree.nodes]);
        React.useEffect(() => {
          budgetStore.focus(sessionId, routesKey);
        }, [budgetStore, sessionId, routesKey]);

        // A message lands in the projection before the next poll; ask the host
        // for its ledger once, quietly, so the pill catches up immediately.
        React.useEffect(() => {
          if (usage === undefined) return undefined;
          const timer = setTimeout(() => void budgetStore.refresh(), 250);
          return () => clearTimeout(timer);
        }, [budgetStore, usage]);

        const ledger =
          data !== null && data !== undefined && data.cost !== null && typeof data.cost === 'object' && data.cost.error === undefined
            ? data.cost
            : null;
        const own = ledger !== null && ledger.own !== null && typeof ledger.own === 'object' ? ledger.own : null;
        const startBalance =
          ledger !== null && ledger.startBalance !== null && typeof ledger.startBalance === 'object' ? ledger.startBalance : null;
        const routedAccount = route !== null && route !== undefined && typeof route.account === 'string' ? route.account : null;
        const fallback = treeCost(data, usage, route, subtree.nodes);
        const fallbackCost = fallback.priced === 0 && fallback.unpriced > 0 ? null : fallback.cost;
        const cost = own !== null ? num(own.total) : fallbackCost;
        const costTotal = ledger !== null ? num(ledger.total) : cost;
        const estimated =
          ledger !== null && (ledger.estimated === true || ledger.storage === 'estimate-only' || ledger.reconciling === true);
        const hasCost =
          costTotal !== null &&
          (ledger !== null
            ? (num(own?.messages) ?? 0) > 0 || costTotal > 0 || (num(ledger.own?.otherCalls) ?? 0) > 0
            : totalTokens(addUsage(addUsage(emptyUsage(), usage), subtree.usage)) > 0);
        // A route whose provider meters plan windows shows time, not money: a
        // subscription has no per-call price for this pill to report.
        const planWindows = quotaSegments(
          data !== null && data !== undefined ? data.quota : null,
          data !== null && data !== undefined ? data.route : null,
          t,
        );
        const kimiPlan = route?.provider === 'kimi-plan';
        if (kimiPlan && !planWindows.length) planWindows.push({ key: 'kimi-plan', text: kimiPlanLabel, aria: kimiPlanLabel });
        // A plan-metered route reports time instead of money, but a chat tree
        // that also spent money (an earlier model, a paid subagent) keeps the
        // cost segment: hiding real spend behind a subscription would be worse.
        const costText =
          hasCost && (planWindows.length === 0 || (costTotal !== null && costTotal > 0))
            ? (estimated ? '~' : '') + formatCosts(ledger !== null ? ledger.costs : null, costTotal, 4)
            : null;
        const credits = creditSegments(account, t);
        // Plan-metered routes (ChatGPT) show time in this popup; money-metered
        // routes keep their costs, balances, and per-model prices.
        const quotaProvider = quotaProviderFor(
          data !== null && data !== undefined ? data.quota : null,
          data !== null && data !== undefined ? data.route : null,
        );
        const planMetered = kimiPlan || quotaProvider !== undefined;

        if (costText === null && credits.length === 0 && planWindows.length === 0) return null;

        const separator = (key) => h('span', { key, className: 'dshpb-sep', 'aria-hidden': true }, '·');
        const label = [];
        if (costText !== null) label.push(h('span', { key: 'cost' }, costText));
        for (const segment of [...credits, ...planWindows]) {
          if (label.length > 0) label.push(separator('sep-' + segment.key));
          label.push(h('span', { key: segment.key }, segment.node ?? segment.text));
        }

        const parts = [];
        if (costText !== null) parts.push(t('pill.cost', { amount: costText }));
        for (const segment of [...credits, ...planWindows]) parts.push(segment.aria);
        const ariaLabel = parts.join(' · ');

        const now = Date.now();
        const updatedAt = account === null || account === undefined ? null : account.updatedAt;
        // The popup bills one block per provider the chat touched: the current
        // route, every model it ran earlier, and every subagent's own account.
        // The host resolves them on the ledger, so a custom route/account table
        // is honoured; only the current route is added from this side.
        const involvedAccounts = new Set();
        const ledgerAccounts = ledger !== null && Array.isArray(ledger.accounts) ? ledger.accounts : [];
        for (const id of ledgerAccounts) involvedAccounts.add(id);
        if (routedAccount !== null) involvedAccounts.add(routedAccount);
        const scopedData = scopeAccounts(data, involvedAccounts);
        // A plan-metered route has no account of its own and must not fall back
        // to the host's whole table; it lists only money accounts a model switch
        // or a subagent chat actually billed.
        const accountEntries =
          data === null || data === undefined || (planMetered && involvedAccounts.size === 0)
            ? []
            : accountRows(scopedData, t, startBalance);

        // Per-chat cost breakdown. The host supplies the whole tree; the client
        // only formats it, so a cold child is not silently dropped. A plan chat
        // with no money spend of its own shows only what its subagents used.
        const costEntries = costRows({ own, ledger, planMetered, costTotal }, t);
        const sessionEntries = [];
        if (route !== null && route !== undefined) {
          sessionEntries.push({ key: 'provider', label: t('dialog.provider'), value: String(route.provider) });
          sessionEntries.push({ key: 'model', label: t('dialog.model'), value: String(route.model) });
        }
        if (!planMetered && price !== null && price !== undefined && price.perMillion !== null && price.perMillion !== undefined) {
          sessionEntries.push({
            key: 'rate',
            label: t('dialog.rate'),
            value: t('dialog.rateValue', {
              prompt: formatMoney(num(price.perMillion.prompt) ?? 0, price.currency || 'USD', 3),
              completion: formatMoney(num(price.perMillion.completion) ?? 0, price.currency || 'USD', 3),
            }),
          });
          if (price.source === 'deepseek-peak' || price.source === 'deepseek-off-peak') {
            sessionEntries.push({
              key: 'window',
              label: t('dialog.window'),
              value: price.source === 'deepseek-peak' ? t('dialog.peak') : t('dialog.offPeak'),
            });
          }
        }

        const note = [];
        // Freshness belongs with the figures it describes, not in a footer note.
        const freshnessMs = quotaProvider !== undefined
          ? (() => {
              const stamp = quotaProvider.fetchedAt ?? (data !== null && data !== undefined ? data.quota?.generatedAt : undefined);
              const parsed = typeof stamp === 'string' ? Date.parse(stamp) : null;
              return parsed !== null && Number.isFinite(parsed) ? parsed : null;
            })()
          : updatedAt ?? null;
        const freshness = freshnessMs === null ? t('dialog.never') : formatAge(Math.max(0, now - freshnessMs), t);

        const quotaEntries = [];
        if (kimiPlan) {
          quotaEntries.push({
            key: 'kimi', label: kimiPlanLabel,
            value: h('a', { href: kimiConsole, target: '_blank', rel: 'noopener noreferrer' }, 'Kimi Code Console'),
          });
        }
        if (quotaProvider !== undefined) {
          if (!kimiPlan) quotaEntries.push({
            key: 'plan',
            label: t('dialog.plan'),
            value: planTierLabel(quotaProvider) ?? '—',
          });
          for (const window of Array.isArray(quotaProvider.windows) ? quotaProvider.windows : []) {
            if (window === null || typeof window !== 'object' || typeof window.usedPercent !== 'number') continue;
            const reset = typeof window.resetsAt === 'string' ? Date.parse(window.resetsAt) : null;
            quotaEntries.push({
              key: 'quota-' + String(window.id),
              label: t('dialog.windowLabel', { label: window.label }),
              value: t('dialog.windowValue', {
                used: kimiPlan ? kimiPercent(window.usedPercent) : String(Math.round(window.usedPercent)),
                time: reset === null || !Number.isFinite(reset) ? '—' : formatWhen(reset),
              }),
            });
          }
          if (typeof quotaProvider.resetCredits === 'number') {
            quotaEntries.push({
              key: 'reset-credits',
              label: t('dialog.resetCredits'),
              value: String(quotaProvider.resetCredits),
            });
          }
        } else if (!kimiPlan) {
          quotaEntries.push({ key: 'billing', label: t('dialog.billing'), value: t('dialog.billingElsewhere') });
        }

        const dialog =
          open === false
            ? null
            : createPortal(
                h(
                  'div',
                  {
                    ref: panelRef,
                    className: 'dshpb-panel',
                    role: 'dialog',
                    'aria-label': t('dialog.title'),
                    style:
                      pos === null
                        ? { visibility: 'hidden', left: 0, top: 0 }
                        : { left: pos.left + 'px', top: pos.top + 'px' },
                  },
                  h(
                    'div',
                    { className: 'dshpb-title' },
                    h('span', { className: 'dshpb-titleLabel' }, h(Icon, null), t('dialog.title')),
                    h(
                      'span',
                      { className: 'dshpb-titleValue' },
                      kimiPlan ? kimiPlanLabel : planMetered
                        ? planTierLabel(quotaProvider) ?? ''
                        : costText ?? formatCosts(ledger !== null ? ledger.costs : null, costTotal, 4) ?? '—',
                    ),
                  ),
                  h('div', { className: 'dshpb-rule', 'aria-hidden': true }),
                  h(
                    'div',
                    {
                      className: 'dshpb-scroll',
                      'data-scroll-down': canScrollDown ? 'true' : undefined,
                    },
                    h(
                      'dl',
                      { ref: detailsRef, className: 'dshpb-details', tabIndex: 0, onScroll: updateScrollState },
                      renderRows(costEntries),
                      sessionEntries.length === 0 ? null : h('dt', { key: 'session-heading', className: 'dshpb-heading' }, t('dialog.session')),
                      renderRows(sessionEntries),
                      planMetered
                        ? h('dt', { key: 'quota-heading', className: 'dshpb-heading' }, t('dialog.plan'))
                        : null,
                      planMetered ? renderRows(quotaEntries) : null,
                      accountEntries.length === 0
                        ? null
                        : h('dt', { key: 'accounts-heading', className: 'dshpb-heading' }, t('dialog.accounts')),
                      renderRows(accountEntries),
                      kimiPlan && !quotaProvider ? null : renderRows([{ key: 'updated', label: t('dialog.updatedLabel'), value: freshness }]),
                    ),
                    canScrollDown
                      ? h(
                          'button',
                          {
                            type: 'button',
                            className: 'dshpb-down',
                            onClick: scrollDetailsDown,
                            'aria-label': t('dialog.scrollToBottom'),
                            title: t('dialog.scrollToBottom'),
                          },
                          h(ChevronDown, null),
                        )
                      : null,
                  ),
                  note.length === 0 && state.error === null
                    ? null
                    : h('div', { className: 'dshpb-note' }, note.join(' '), state.error === null ? null : ' · ' + t('dialog.error', { message: state.error.message })),
                ),
                document.body,
              );

        return h(
          'span',
          { ref: rootRef, className: 'dshpb-anchor', 'data-composer-stat': 'provider-budget' },
          h(
            'button',
            {
              type: 'button',
              className: 'dshpb-pill',
              'aria-haspopup': 'dialog',
              'aria-expanded': open,
              'aria-label': ariaLabel,
              onClick: () => setOpen(!open),
            },
            h(Icon, null),
            h('span', { className: 'dshpb-label' }, label),
          ),
          dialog,
        );
      }

      /** Services the pill needs; the slot and the dictionary are the whole surface. */
      const inject = ['slots', 'locale'];

      /**
       * Mount the poller, the dictionary, and the dock pill.
       * @param ctx - client root context.
       */
      function apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'provider-budget: dictionaries');
        ctx.effect(installStyles, 'provider-budget: styles');
        const store = createBudgetStore();
        ctx.effect(
          () => {
            const timer = setInterval(() => void store.refresh(), POLL_MS);
            return () => clearInterval(timer);
          },
          'provider-budget: poll',
        );
        void store.refresh();
        ctx.slots.inject('conversation.composer.dock', () =>
          ctx.slots.register(
            {
              name: 'conversation.composer.dock',
              id: 'provider-budget',
              order: 2,
              locale: NS,
              inject: () => ({ budgetStore: store }),
            },
            BudgetPill,
          ),
        );
      }

      // Test seam: test/dialog.test.mjs adds `__test` to this return.
      return { inject, apply };
    }

    /** Provider balances, key limits, and token usage in the sidebar. */
    function makeUsageClient(require) {
      const React = require('react');
      const h = React.createElement;

      /** Dictionary namespace owned by this plugin. */
      const NS = 'provider-usage';
      /** The sidebar entry id; the owner dispatches the same id to the `main` slot. */
      const PANEL_ID = 'provider-usage';
      /** Route the Host half serves; both halves spell it here. */
      const SNAPSHOT_PATH = '/__dsh_provider_usage/snapshot';
      /** Plan-window snapshot from the quota plugin; absent is not an error. */
      const QUOTA_PATH = '/__dsh_quota/snapshot';
      /** Browser poll cadence; the Host serves its own cached readings. */
      const POLL_MS = 30_000;

      const en = {
        'page.title': 'Provider usage',
        'page.subtitle': 'Balances and key limits from each provider, token usage from every session on this machine.',
        'page.refresh': 'Refresh',
        'page.refreshing': 'Refreshing…',
        'page.total': 'Total tokens',
        'page.totalHint': 'across {count} sessions',
        'page.scanning': 'Reading session logs — {scanned} of {total} sessions…',
        'page.scanFailed': '{count} session logs could not be read and are not counted.',
        'page.updated': 'Updated {age} ago',
        'page.never': 'No reading yet',
        'page.estimateNote': 'Token totals are the usage each provider reported, summed over committed assistant messages.',
        'page.empty': 'No providers configured.',
        'page.loading': 'Reading providers…',
        'page.error': 'Could not read the snapshot: {message}',
        'bucket.input': 'Input',
        'bucket.output': 'Output',
        'bucket.cacheRead': 'Cache read',
        'bucket.cacheWrite': 'Cache write',
        'card.ok': 'Connected',
        'card.error': 'Unavailable',
        'card.pending': 'Reading…',
        'card.balance': 'Balance',
        'card.limit': 'Key limit',
        'card.remaining': 'Left on key',
        'card.resetLabel': 'Resets',
        'card.spend': 'Spent (reported)',
        'card.spendValue': '{total} all time · {today} today',
        'card.spendValueTotal': '{total} all time',
        'card.tokens': 'Tokens used',
        'card.sessions': 'Sessions',
        'card.models': 'By model',
        'card.window': '{label} window',
        'card.windowValue': '{used}% used · {left}% left · resets {time}',
        'card.resetCredits': 'Reset credits',
        'card.noLimit': 'No per-key cap — billed from the balance',
        'card.unlimited': 'No limit set',
        'card.reset': '{period} reset',
        'card.period.day': 'Daily',
        'card.period.week': 'Weekly',
        'card.period.month': 'Monthly',
        'card.period.none': 'No reset',
        'card.creditsHint': 'Account credits need an OpenRouter management key.',
        'card.noTokens': 'No usage recorded yet',
        'foot.left': '{amount} left on the key',
        'foot.noKey': 'no key limit',
        'foot.balance': 'balance {amount}',
        'foot.unavailable': 'unavailable',
        'foot.loading': 'Reading balances…',
        'foot.open': 'Provider balances — open the usage page',
        'foot.close': 'Provider balances — back to the session',
        'foot.row': '{name} — {key}, {balance}',
        'age.seconds': '{count}s',
        'age.minutes': '{count}m',
        'age.hours': '{count}h',
        'age.days': '{count}d',
      };

      const zh = {
        'page.title': '提供商用量',
        'page.subtitle': '提供商账户余额与密钥限额，以及本机全部会话累计的 token 用量。',
        'page.refresh': '刷新',
        'page.refreshing': '正在刷新…',
        'page.total': '累计 token',
        'page.totalHint': '共 {count} 个会话',
        'page.scanning': '正在读取会话日志——{scanned}/{total} 个会话…',
        'page.scanFailed': '{count} 个会话日志无法读取，未计入统计。',
        'page.updated': '{age}前更新',
        'page.never': '暂无数据',
        'page.estimateNote': 'token 总量为各提供商在已提交的助手消息中报告的用量之和。',
        'page.empty': '未配置任何提供商。',
        'page.loading': '正在读取提供商…',
        'page.error': '无法读取快照：{message}',
        'bucket.input': '输入',
        'bucket.output': '输出',
        'bucket.cacheRead': '缓存读取',
        'bucket.cacheWrite': '缓存写入',
        'card.ok': '已连接',
        'card.error': '不可用',
        'card.pending': '读取中…',
        'card.balance': '余额',
        'card.limit': '密钥限额',
        'card.remaining': '密钥剩余',
        'card.resetLabel': '重置周期',
        'card.spend': '已支出（提供商报告）',
        'card.spendValue': '累计 {total} · 今日 {today}',
        'card.spendValueTotal': '累计 {total}',
        'card.tokens': '已用 token',
        'card.sessions': '会话数',
        'card.models': '按模型',
        'card.window': '{label} 窗口',
        'card.windowValue': '已用 {used}% · 剩余 {left}% · {time} 重置',
        'card.resetCredits': '重置次数',
        'card.noLimit': '无密钥限额，按账户余额计费',
        'card.unlimited': '未设置限额',
        'card.reset': '{period}重置',
        'card.period.day': '每日',
        'card.period.week': '每周',
        'card.period.month': '每月',
        'card.period.none': '不重置',
        'card.creditsHint': '账户余额需要 OpenRouter 管理密钥。',
        'card.noTokens': '暂无用量记录',
        'foot.left': '密钥剩余 {amount}',
        'foot.noKey': '无密钥限额',
        'foot.balance': '余额 {amount}',
        'foot.unavailable': '不可用',
        'foot.loading': '正在读取余额…',
        'foot.open': '提供商余额——打开用量页面',
        'foot.close': '提供商余额——返回会话',
        'foot.row': '{name}——{key}，{balance}',
        'age.seconds': '{count} 秒',
        'age.minutes': '{count} 分钟',
        'age.hours': '{count} 小时',
        'age.days': '{count} 天',
      };

      /**
       * Page styles. Every color is a `--dsw-alias-*` theme token with a literal
       * fallback, so a renamed token degrades instead of blanking the page, and
       * light/dark switching follows the host without a second stylesheet.
       */
      const CSS = `
  .dshpu-page{box-sizing:border-box;height:100%;overflow-y:auto;color:var(--dsw-alias-label-primary,CanvasText);background:var(--dsw-alias-bg-base,Canvas);padding:28px 32px 48px;font-size:calc(var(--dsh-content-font-size-secondary,13px) + 1px);line-height:1.5}
  .dshpu-inner{max-width:920px;margin:0 auto}
  .dshpu-head{align-items:flex-start;gap:16px;display:flex;justify-content:space-between;margin-bottom:22px}
  .dshpu-headMain{align-items:center;gap:12px;min-width:0;display:flex}
  .dshpu-title{color:var(--dsw-alias-label-primary,CanvasText);letter-spacing:-.01em;margin:0;font-size:17px;font-weight:600;line-height:24px}
  .dshpu-sub{color:var(--dsw-alias-label-secondary,currentColor);margin:2px 0 0;font-size:calc(var(--dsh-content-font-size-secondary,13px) - 1px);line-height:18px}
  .dshpu-refresh{box-sizing:border-box;align-items:center;gap:6px;display:inline-flex;border:1px solid var(--dsw-alias-border-l1,rgba(128,128,128,.35));background:var(--dsw-alias-bg-layer-1,transparent);color:var(--dsw-alias-label-secondary,currentColor);cursor:pointer;border-radius:8px;flex:none;padding:5px 11px;font:inherit;font-size:calc(var(--dsh-content-font-size-secondary,13px) - 1px);white-space:nowrap}
  .dshpu-refresh:hover:not(:disabled){background:var(--dsw-alias-bg-layer-2,rgba(128,128,128,.12));color:var(--dsw-alias-label-primary,CanvasText)}
  .dshpu-refresh:disabled{opacity:.6;cursor:default}
  .dshpu-refresh:focus-visible{outline:2px solid var(--dsw-alias-brand-primary,#4d6bfe);outline-offset:2px}
  .dshpu-summary{border:1px solid var(--dsw-alias-border-l1,rgba(128,128,128,.3));background:var(--dsw-alias-bg-layer-1,transparent);border-radius:12px;align-items:center;gap:28px;flex-wrap:wrap;display:flex;padding:18px 20px;margin-bottom:20px}
  .dshpu-summaryMain{flex-direction:column;gap:2px;min-width:150px;display:flex}
  .dshpu-summaryValue{color:var(--dsw-alias-label-primary,CanvasText);font-variant-numeric:tabular-nums;font-size:30px;font-weight:600;line-height:36px;letter-spacing:-.02em}
  .dshpu-summaryLabel{color:var(--dsw-alias-label-secondary,currentColor);font-size:calc(var(--dsh-content-font-size-secondary,13px) - 1px)}
  .dshpu-buckets{grid-template-columns:repeat(2,minmax(96px,auto));gap:10px 28px;margin:0;display:grid}
  .dshpu-buckets div{flex-direction:column;gap:1px;display:flex}
  .dshpu-buckets dt{color:var(--dsw-alias-label-secondary,currentColor);font-size:calc(var(--dsh-content-font-size-secondary,13px) - 2px);line-height:16px}
  .dshpu-buckets dd{color:var(--dsw-alias-label-primary,CanvasText);font-variant-numeric:tabular-nums;margin:0;font-size:calc(var(--dsh-content-font-size-secondary,13px) + 1px);line-height:20px}
  .dshpu-summaryMeta{color:var(--dsw-alias-label-secondary,currentColor);margin-left:auto;font-size:calc(var(--dsh-content-font-size-secondary,13px) - 2px);text-align:right}
  .dshpu-notice{border-radius:8px;background:var(--dsw-alias-bg-layer-2,rgba(128,128,128,.1));color:var(--dsw-alias-label-secondary,currentColor);padding:8px 12px;margin-bottom:16px;font-size:calc(var(--dsh-content-font-size-secondary,13px) - 2px);line-height:17px}
  .dshpu-notice[data-tone="warn"]{color:var(--dsw-alias-state-warn-primary,#b45309)}
  .dshpu-notice[data-tone="error"]{color:var(--dsw-alias-state-error-primary,#c62828)}
  .dshpu-grid{grid-template-columns:repeat(2,minmax(0,1fr));gap:14px;display:grid}@media (max-width:900px){.dshpu-grid{grid-template-columns:minmax(0,1fr)}}
  .dshpu-card{border:1px solid var(--dsw-alias-border-l1,rgba(128,128,128,.3));background:var(--dsw-alias-bg-layer-1,transparent);border-radius:12px;flex-direction:column;gap:12px;display:flex;padding:16px 18px 18px;min-width:0}
  .dshpu-cardHead{align-items:center;gap:10px;display:flex;justify-content:space-between;min-width:0}
  .dshpu-cardName{color:var(--dsw-alias-label-primary,CanvasText);margin:0;font-size:calc(var(--dsh-content-font-size-secondary,13px) + 2px);font-weight:600;line-height:20px;text-overflow:ellipsis;white-space:nowrap;overflow:hidden}
  .dshpu-status{align-items:center;gap:5px;display:inline-flex;color:var(--dsw-alias-label-secondary,currentColor);font-size:calc(var(--dsh-content-font-size-secondary,13px) - 3px);white-space:nowrap}
  .dshpu-dot{background:currentColor;border-radius:50%;flex:none;width:6px;height:6px}
  .dshpu-status[data-state="ok"]{color:var(--dsw-alias-state-success-primary,#2e7d32)}
  .dshpu-status[data-state="error"]{color:var(--dsw-alias-state-error-primary,#c62828)}
  .dshpu-status[data-state="pending"]{color:var(--dsw-alias-state-idle-primary,var(--dsw-alias-label-secondary,#888))}
  .dshpu-rows{grid-template-columns:minmax(0,auto) minmax(0,1fr);gap:7px 16px;margin:0;display:grid}
  .dshpu-rows div{display:contents}
  .dshpu-rows dt{color:var(--dsw-alias-label-secondary,currentColor);font-size:calc(var(--dsh-content-font-size-secondary,13px) - 2px);min-width:0}
  .dshpu-rows dd{color:var(--dsw-alias-label-primary,CanvasText);font-variant-numeric:tabular-nums;text-align:right;margin:0;font-size:calc(var(--dsh-content-font-size-secondary,13px) - 1px);overflow-wrap:anywhere}
  .dshpu-muted{color:var(--dsw-alias-label-secondary,currentColor);font-variant-numeric:tabular-nums;font-size:calc(var(--dsh-content-font-size-secondary,13px) - 2px)}
  .dshpu-models{border-top:1px solid var(--dsw-alias-border-l1,rgba(128,128,128,.22));flex-direction:column;gap:4px;margin-top:2px;padding-top:10px;display:flex}
  .dshpu-modelsTitle{color:var(--dsw-alias-label-secondary,currentColor);font-size:calc(var(--dsh-content-font-size-secondary,13px) - 3px);letter-spacing:.02em;text-transform:uppercase}
  .dshpu-model{align-items:baseline;gap:12px;justify-content:space-between;display:flex;min-width:0}
  .dshpu-modelName{color:var(--dsw-alias-label-secondary,currentColor);text-overflow:ellipsis;white-space:nowrap;overflow:hidden;font-size:calc(var(--dsh-content-font-size-secondary,13px) - 2px)}
  .dshpu-modelValue{color:var(--dsw-alias-label-primary,CanvasText);font-variant-numeric:tabular-nums;flex:none;font-size:calc(var(--dsh-content-font-size-secondary,13px) - 2px)}
  .dshpu-error{color:var(--dsw-alias-state-error-primary,#c62828);margin:0;font-size:calc(var(--dsh-content-font-size-secondary,13px) - 2px);overflow-wrap:anywhere}
  .dshpu-foot{color:var(--dsw-alias-label-secondary,currentColor);border-top:1px solid var(--dsw-alias-border-l1,rgba(128,128,128,.22));margin-top:22px;padding-top:12px;font-size:calc(var(--dsh-content-font-size-secondary,13px) - 3px);line-height:17px}
  .dshpu-loading{color:var(--dsw-alias-label-secondary,currentColor);padding:32px 0;font-size:calc(var(--dsh-content-font-size-secondary,13px) - 1px);text-align:center}
  .dshpu-balance{box-sizing:border-box;flex:1 1 auto;min-width:0;width:100%;display:grid;grid-template-columns:minmax(0,1fr) max-content max-content max-content;column-gap:8px;row-gap:1px;align-items:baseline;margin:0;padding:6px calc(var(--dsh-sidebar-row-padding,12px) - var(--dsh-sidebar-paint-inset,3px));border:0;border-inline:var(--dsh-sidebar-paint-inset,3px) solid transparent;border-radius:var(--dsw-radius-md,8px);background:0 0;color:var(--dsw-alias-label-primary,CanvasText);font:inherit;font-size:12px;line-height:17px;text-align:left;cursor:pointer}
  .dshpu-balance:hover{background-color:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.14))}
  .dshpu-balance:focus-visible{outline:2px solid var(--dsw-alias-brand-primary,#4d6bfe);outline-offset:1px}
  .dshpu-balanceName{color:var(--dsw-alias-label-secondary,currentColor);text-overflow:ellipsis;white-space:nowrap;min-width:0;overflow:hidden}
  .dshpu-balanceKey{color:var(--dsw-alias-label-secondary,currentColor);font-variant-numeric:tabular-nums;text-align:right;white-space:nowrap}
  .dshpu-balanceSep{color:var(--dsw-alias-label-secondary,currentColor);text-align:center;opacity:.7}
  .dshpu-balanceValue{color:var(--dsw-alias-label-primary,CanvasText);font-variant-numeric:tabular-nums;text-align:right;white-space:nowrap}
  .dshpu-amt{display:inline-flex;align-items:baseline;font-variant-numeric:tabular-nums;white-space:nowrap}
  .dshpu-amtFrac{display:inline-block;min-width:2ch;text-align:left}
  .dshpu-balanceMore{grid-column:1 / -1;color:var(--dsw-alias-label-secondary,currentColor);font-size:11px;line-height:15px}
  .dshpu-balanceRail{box-sizing:border-box;width:36px;height:36px;flex:none;justify-content:center;align-items:center;display:inline-flex;margin:0;padding:0;border:0;border-radius:var(--dsw-radius-md,8px);background:0 0;color:var(--dsw-alias-label-secondary,currentColor);cursor:pointer}
  .dshpu-balanceRail:hover{background-color:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.14));color:var(--dsw-alias-label-primary,CanvasText)}
  .dshpu-balanceRail:focus-visible{outline:2px solid var(--dsw-alias-brand-primary,#4d6bfe);outline-offset:1px}
  `;

      /** Install the stylesheet once, and remove it when the plugin unloads. */
      function installStyles() {
        const tagId = 'dsh-yuki-balance/usage.module.css';
        if (document.querySelector('style[data-plugin-css=' + JSON.stringify(tagId) + ']') !== null) return () => {};
        const tag = document.createElement('style');
        tag.dataset.plugin = 'dsh-yuki-balance';
        tag.dataset.pluginCss = tagId;
        tag.textContent = CSS;
        document.head.appendChild(tag);
        return () => {
          tag.remove();
        };
      }

      /** A finite number, or null. */
      function num(value) {
        return typeof value === 'number' && Number.isFinite(value) ? value : null;
      }

      /** Money for display in the provider's own currency. */
      function formatMoney(value, currency, precision) {
        if (typeof value !== 'number' || !Number.isFinite(value)) return '—';
        const kind = currency || 'USD';
        const digits = precision ?? (Math.abs(value) < 0.01 ? 4 : 2);
        try {
          return new Intl.NumberFormat(undefined, {
            style: 'currency',
            currency: kind,
            currencyDisplay: 'narrowSymbol',
            minimumFractionDigits: Math.min(digits, 2),
            maximumFractionDigits: digits,
          }).format(value);
        } catch {
          const symbol = kind === 'CNY' ? '¥' : kind === 'EUR' ? '€' : '$';
          return symbol + value.toFixed(digits);
        }
      }

      /** Compact token counts: 812, 4.2k, 13.4M, 884.5M, 1.2B. */
      function formatCount(value) {
        const count = num(value);
        if (count === null) return '—';
        const abs = Math.abs(count);
        if (abs < 1000) return String(Math.round(count));
        if (abs < 1e6) return (count / 1e3).toFixed(abs < 1e4 ? 1 : 0) + 'k';
        if (abs < 1e9) return (count / 1e6).toFixed(abs < 1e7 ? 2 : 1) + 'M';
        return (count / 1e9).toFixed(2) + 'B';
      }

      /** Age of one reading in the harness's compact style. */
      function formatAge(ms, t) {
        const seconds = Math.max(0, Math.round(ms / 1000));
        if (seconds < 60) return t('age.seconds', { count: seconds });
        const minutes = Math.round(seconds / 60);
        if (minutes < 60) return t('age.minutes', { count: minutes });
        const hours = Math.round(minutes / 60);
        if (hours < 48) return t('age.hours', { count: hours });
        return t('age.days', { count: Math.round(hours / 24) });
      }

      /** Fallback translate: the English dictionary, used only when the owner passes none. */
      function makeFallbackTranslate() {
        const replace = (template, values) => {
          if (values === undefined || values === null) return template;
          return template.replace(/\{(\w+)\}/gu, (match, key) =>
            Object.prototype.hasOwnProperty.call(values, key) ? String(values[key]) : match,
          );
        };
        return (key, values) => replace(en[key] ?? key, values);
      }

      /**
       * One shared snapshot store: the sidebar icon and the page share a single
       * poller, and a mounted page polls; an unmounted page costs nothing.
       */
      function chatgptQuota(quota) {
        const plan = quota?.providers?.chatgpt;
        return plan?.ok && Array.isArray(plan.windows) ? plan : undefined;
      }

      /** Local time for a plan-window reset, with the date when it is not today. */
      function formatResetAt(iso) {
        if (typeof iso !== 'string') return '—';
        const at = new Date(iso);
        const now = new Date();
        try {
          return at.toDateString() === now.toDateString()
            ? at.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
            : at.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
        } catch {
          return at.toISOString().slice(11, 16);
        }
      }

      function createUsageStore() {
        let state = { data: null, error: null, loading: false };
        const listeners = new Set();
        let inflight = null;
        let subscribers = 0;
        let timer = null;
        const emit = () => {
          for (const listener of Array.from(listeners)) listener();
        };
        const set = (patch) => {
          state = { ...state, ...patch };
          emit();
        };
        const refresh = (force) => {
          if (inflight !== null) return inflight;
          set({ loading: true });
          const url = SNAPSHOT_PATH + (force === true ? '?force=1' : '');
          inflight = (async () => {
            try {
              const response = await fetch(url, {
                headers: { accept: 'application/json' },
                cache: 'no-store',
                credentials: 'same-origin',
              });
              if (!response.ok) throw new Error('HTTP ' + response.status);
              const body = await response.json();
              if (body === null || typeof body !== 'object' || body.v !== 1) throw new Error('unexpected snapshot');
              set({ data: body, error: null });
              let quota = null;
              try {
                const quotaResponse = await fetch(QUOTA_PATH + (force ? '?refresh=1' : ''), {
                  headers: { accept: 'application/json' },
                  cache: 'no-store',
                  credentials: 'same-origin',
                });
                if (quotaResponse.ok) quota = await quotaResponse.json();
              } catch {
                quota = null;
              }
              set({ data: body, quota, error: null, loading: false });
            } catch (error) {
              set({ error: { message: error instanceof Error ? error.message : String(error) }, loading: false });
            } finally {
              inflight = null;
            }
          })();
          return inflight;
        };
        return {
          subscribe(listener) {
            listeners.add(listener);
            subscribers += 1;
            if (timer === null) {
              timer = setInterval(() => void refresh(false), POLL_MS);
              void refresh(false);
            }
            return () => {
              listeners.delete(listener);
              subscribers -= 1;
              if (subscribers <= 0 && timer !== null) {
                clearInterval(timer);
                timer = null;
              }
            };
          },
          getSnapshot() {
            return state;
          },
          refresh,
        };
      }

      /** Small wallet-and-coins glyph shared by the sidebar entry and the page header. */
      function WalletGlyph({ size, weight }) {
        return h(
          'svg',
          {
            viewBox: '0 0 20 20',
            width: size,
            height: size,
            'aria-hidden': true,
            focusable: 'false',
            style: { display: 'block', flex: 'none' },
          },
          h('path', {
            d: 'M3.2 6.4a1.9 1.9 0 0 1 1.9-1.9h8.6a1.9 1.9 0 0 1 1.9 1.9v.55H5.1a1.9 1.9 0 0 0 0 3.8h10.5v4.85a1.9 1.9 0 0 1-1.9 1.9H5.1a1.9 1.9 0 0 1-1.9-1.9z',
            fill: 'none',
            stroke: 'currentColor',
            strokeWidth: weight,
            strokeLinejoin: 'round',
            strokeLinecap: 'round',
          }),
          h('path', {
            d: 'M3.2 10.75h10.5a1.9 1.9 0 0 1 1.9 1.9v1.4a1.9 1.9 0 0 1-1.9 1.9H5.1',
            fill: 'none',
            stroke: 'currentColor',
            strokeWidth: weight,
            strokeLinejoin: 'round',
          }),
          h('circle', { cx: '13.1', cy: '12.4', r: '0.95', fill: 'currentColor' }),
        );
      }

      /** The wallet cell the foot readout uses in the collapsed rail. */
      function PanelIcon(props) {
        const size = typeof props.size === 'number' && props.size > 0 ? props.size : 20;
        return h(WalletGlyph, { size, weight: props.active === true ? 1.75 : 1.5 });
      }

      /** One definition-list row. */
      function Row({ label, value, muted }) {
        return h(
          'div',
          null,
          h('dt', null, label),
          h('dd', { className: muted === true ? 'dshpu-muted' : undefined }, value),
        );
      }

      /** The reset window a key limit carries, when the provider names one. */
      function resetText(key, t) {
        const period = key.reset;
        if (period === 'day' || period === 'daily') return t('card.reset', { period: t('card.period.day') });
        if (period === 'week' || period === 'weekly') return t('card.reset', { period: t('card.period.week') });
        if (period === 'month' || period === 'monthly') return t('card.reset', { period: t('card.period.month') });
        return t('card.period.none');
      }

      /** The balance, key-limit, and token block of one provider. */
      function AccountCard({ account, tokenUsage, t }) {
        const currency = account.currency || 'USD';
        const key = account.key === undefined ? undefined : account.key;
        const balance = account.balance === null || account.balance === undefined ? null : account.balance;
        const usage = account.usage === null || account.usage === undefined ? null : account.usage;
        const tokens = tokenUsage === null || tokenUsage === undefined ? null : tokenUsage;
        const state = account.pending === true ? 'pending' : account.ok === true ? 'ok' : 'error';
        const limit = key === null || key === undefined ? null : num(key.limit);
        const remaining = key === null || key === undefined ? null : num(key.remaining);

        const rows = [];
        if (balance !== null) {
          rows.push({
            key: 'balance',
            label: t('card.balance'),
            value: formatMoney(num(balance.amount), currency),
          });
        }
        if (key === null) {
          rows.push({ key: 'limit', label: t('card.limit'), value: t('card.noLimit'), muted: true });
        } else if (key !== undefined) {
          rows.push({
            key: 'limit',
            label: t('card.limit'),
            value: limit === null ? t('card.unlimited') : formatMoney(limit, currency),
            muted: limit === null,
          });
          if (limit !== null) {
            rows.push({
              key: 'remaining',
              label: t('card.remaining'),
              value: remaining === null ? '—' : formatMoney(remaining, currency),
            });
            rows.push({ key: 'reset', label: t('card.resetLabel'), value: resetText(key, t), muted: true });
          }
        }
        if (usage !== null && num(usage.allTime) !== null) {
          const total = formatMoney(num(usage.allTime), currency);
          const today = num(usage.daily);
          rows.push({
            key: 'spend',
            label: t('card.spend'),
            value:
              today === null
                ? t('card.spendValueTotal', { total })
                : t('card.spendValue', { total, today: formatMoney(today, currency) }),
          });
        }
        if (tokens !== null) {
          rows.push({ key: 'tokens', label: t('card.tokens'), value: formatCount(tokens.total) });
          rows.push({ key: 'sessions', label: t('card.sessions'), value: String(tokens.sessions) });
        }

        const models =
          tokens !== null && Array.isArray(tokens.routes)
            ? tokens.routes
                .filter((route) => route.total > 0)
                .slice(0, 5)
                .map((route) =>
                  h(
                    'div',
                    { key: route.provider + '|' + route.model, className: 'dshpu-model' },
                    h('span', { className: 'dshpu-modelName', title: route.provider }, route.model || route.provider),
                    h('span', { className: 'dshpu-modelValue' }, formatCount(route.total)),
                  ),
                )
            : [];

        return h(
          'article',
          { className: 'dshpu-card' },
          h(
            'div',
            { className: 'dshpu-cardHead' },
            h('h2', { className: 'dshpu-cardName' }, account.label || account.id),
            h(
              'span',
              { className: 'dshpu-status', 'data-state': state },
              h('span', { className: 'dshpu-dot', 'aria-hidden': true }),
              state === 'ok' ? t('card.ok') : state === 'pending' ? t('card.pending') : t('card.error'),
            ),
          ),
          rows.length === 0
            ? null
            : h(
                'dl',
                { className: 'dshpu-rows' },
                rows.map((row) => h(Row, { key: row.key, label: row.label, value: row.value, muted: row.muted })),
              ),
          tokens !== null && tokens.total === 0
            ? h('p', { className: 'dshpu-muted' }, t('card.noTokens'))
            : null,
          models.length === 0
            ? null
            : h(
                'div',
                { className: 'dshpu-models' },
                h('span', { className: 'dshpu-modelsTitle' }, t('card.models')),
                models,
              ),
          account.ok === false && account.error !== null && account.error !== undefined
            ? h('p', { className: 'dshpu-error' }, account.error.message)
            : null,
          account.note !== null && account.note !== undefined && account.note.code === 'management-key-required'
            ? h('p', { className: 'dshpu-muted' }, t('card.creditsHint'))
            : null,
        );
      }

      /** Stand-in for a host variant whose footer slot exposes no layout selector. */
      const useNoPanelInfo = () => null;

      /**
       * Prefer the translate the slot owner supplies (it follows the active
       * locale) but only when it is bound to this plugin's namespace: a `t` from
       * another namespace answers the raw key, and the bound fallback is then
       * the honest choice.
       */
      function pickTranslate(props, translate) {
        const candidate = typeof props.t === 'function' ? props.t : null;
        if (candidate !== null) {
          try {
            if (candidate('foot.open') !== 'foot.open') return candidate;
          } catch {
            /* fall through to the bound dictionary */
          }
        }
        return typeof props.translate === 'function' ? props.translate : translate;
      }

      /**
       * One money figure split at its decimal separator: the integer side keeps
       * its own width and everything from the separator on lives in a fixed box,
       * so figures align on the point across rows. The box is what makes the
       * `--` fallback line up with real digits — dashes are narrower than
       * figures, and right-aligning the string alone cannot fix that.
       */
      function MoneyText({ text }) {
        const value = typeof text === 'string' ? text : String(text);
        const at = value.lastIndexOf('.');
        if (at < 0) return h('span', { className: 'dshpu-amt' }, value);
        return h(
          'span',
          { className: 'dshpu-amt' },
          // The point rides at the integer side's right edge; the fraction gets a
          // fixed-width box, so the point lands at the same offset for every
          // figure on the row — digits or the narrower `--` fallback.
          h('span', { className: 'dshpu-amtInt' }, value.slice(0, at + 1)),
          h('span', { className: 'dshpu-amtFrac' }, value.slice(at + 1)),
        );
      }

      // Share a stable order between the sidebar, its accessible label and the usage page.
      const providerNames = {
        deepseek: 'DeepSeek API', chatgpt: 'ChatGPT', 'kimi-plan': 'Kimi Code', moonshotai: 'Kimi API', zai: 'Z.AI', openrouter: 'OpenRouter',
      };
      function orderedAccounts(data) {
        const accounts = data?.accounts ?? {};
        const order = Array.isArray(data?.order) ? data.order : Object.keys(accounts);
        const rows = [];
        for (const [id, label] of Object.entries(providerNames)) {
          if (id === 'kimi-plan') {
            if (data?.kimiPlanConfigured || data?.tokens?.accounts?.[id]) rows.push({ id, label });
            continue;
          }
          if (id === 'chatgpt' || data == null) rows.push({ id, label });
          else if (order.includes(id) && accounts[id]) {
            const account = accounts[id];
            const useDefault = (id === 'deepseek' && account.label === 'DeepSeek') ||
              (id === 'moonshotai' && account.label === 'Kimi');
            rows.push(useDefault ? { ...account, label } : account);
          }
        }
        // Keep custom accounts visible after the built-in providers.
        for (const id of order) {
          if (!Object.hasOwn(providerNames, id) && accounts[id]) rows.push(accounts[id]);
        }
        return rows;
      }

      /** A page with no recorded usage still shows zeroed figures. */
      const EMPTY_TOKEN_USAGE = { total: 0, sessions: 0, routes: [] };

      /**
       * The sidebar-foot readout, and the plugin's only entry point: one line per
       * provider — name left, then a right-aligned amount group. When the
       * provider publishes a remaining key limit the group reads
       * `$5.31 / $2.32`; with no limit it is just the balance, `$17.15`, with no
       * placeholder and no separator. Both figures carry two decimals, so the
       * balance's separator lines up across rows.
       * Clicking opens the page; clicking the same readout again returns to the
       * session. The foot renders `sidebar.footer.action` as a
       * flex row directly above Settings, so this block takes the remaining
       * width; in the 56px rail (`wide === false`) the same entry collapses to a
       * single 36px glyph so the page stays reachable.
       */
      function BalanceSummary(props) {
        const t = pickTranslate(props, props.translate);
        const store = props.usageStore;
        const subscribe = React.useCallback((listener) => store.subscribe(listener), [store]);
        const state = React.useSyncExternalStore(subscribe, store.getSnapshot);
        // The readout is the page's only entry point, so it also closes it: the
        // same click that opened the cards returns to the session behind them.
        const usePanelInfo = typeof props.usePanelInfo === 'function' ? props.usePanelInfo : useNoPanelInfo;
        const activePanelId = usePanelInfo((info) => (info === null || info === undefined ? null : info.activePanelId));
        const openLabel = t(activePanelId === PANEL_ID ? 'foot.close' : 'foot.open');
        const togglePanel = () => {
          if (typeof props.openPanel === 'function') props.openPanel(activePanelId === PANEL_ID);
        };
        if (props.wide === false) {
          const railLabel = openLabel;
          return h(
            'button',
            {
              type: 'button',
              className: 'dshpu-balanceRail',
              title: railLabel,
              'aria-label': railLabel,
              onClick: togglePanel,
            },
            h(PanelIcon, { size: 18 }),
          );
        }

        /** Keep the column and the decimal seat when there is no figure. */
        const NONE = '--.--';
        const data = state.data;
        const rows = [];
        for (const account of orderedAccounts(data)) {
          const id = account.id;
          if (id === 'kimi-plan') {
            const windows = kimiQuota(state.quota)?.windows ?? [];
            const figures = compactKimiWindows(windows).map(w => w.label + ' ' + kimiPercent(w.usedPercent) + '%');
            const note = windows.map(w => w.label + ' ' + kimiPercent(w.usedPercent) + '% used').join(' · ');
            rows.push({
              id, name: account.label,
              key: figures.length > 1 ? figures.slice(0, -1).join(' · ') : null,
              balance: figures.length ? figures.at(-1) + ' used' : '--',
              note: note || 'Quota unavailable. Check the Kimi Code Console.',
            });
            continue;
          }
          if (id === 'chatgpt') {
            const plan = chatgptQuota(state.quota);
            const figures = (plan?.windows ?? []).filter(w => Number.isFinite(w?.usedPercent))
              .map(w => w.label + ' ' + Math.round(w.usedPercent) + '% used');
            rows.push({
              id, name: 'ChatGPT', note: null,
              key: figures.length > 1 ? figures.slice(0, -1).join(' · ') : null,
              balance: figures.at(-1) ?? '--',
            });
            continue;
          }
          const currency = account.currency || 'USD';
          const unavailable = account.ok === false;
          const balance = account.balance === null || account.balance === undefined ? null : num(account.balance.amount);
          const key = account.key;
          const remaining = key !== null && key !== undefined && typeof key === 'object' ? num(key.remaining) : null;
          rows.push({
            id,
            name: account.label || id,
            unavailable,
            // A missing key limit is omitted, not placeholder-ed: only a real
            // remaining figure earns the column and its separator.
            key: unavailable || remaining === null ? null : formatMoney(remaining, currency, 2),
            balance: unavailable || balance === null ? NONE : formatMoney(balance, currency, 2),
            note: unavailable && account.error !== null && account.error !== undefined ? account.error.message : null,
          });
        }

        const detail = rows.map((row) => {
          if (row.id === 'kimi-plan') return row.name + ' ' + row.note;
          if (row.id === 'chatgpt') return row.name + ' ' + [row.key, row.balance].filter(Boolean).join(' · ');
          const key = row.unavailable ? t('foot.unavailable') : row.key === null ? t('foot.noKey') : t('foot.left', { amount: row.key });
          const balance = row.unavailable ? t('foot.unavailable') : t('foot.balance', { amount: row.balance });
          return t('foot.row', { name: row.name, key, balance });
        });
        const summary = [openLabel, ...detail].join(' · ');

        // Four cells per provider, always in the same order: the grid keeps one
        // column per figure, so a provider with no key limit leaves its key and
        // slash cells empty and its balance still lands under the other
        // balances, with every slash in the same column.
        const cells = [];
        for (const row of rows) {
          const hasKey = row.key !== null;
          const figure = text => row.id === 'chatgpt' || row.id === 'kimi-plan' ? text : h(MoneyText, { text });
          cells.push(
            h(
              'span',
              { key: row.id + '.name', className: 'dshpu-balanceName', title: row.note === null ? undefined : row.note },
              row.name,
            ),
          );
          cells.push(
            h('span', { key: row.id + '.key', className: 'dshpu-balanceKey' }, hasKey ? figure(row.key) : null),
          );
          cells.push(
            h('span', { key: row.id + '.sep', className: 'dshpu-balanceSep', 'aria-hidden': true }, hasKey ? '/' : null),
          );
          cells.push(
            h('span', { key: row.id + '.balance', className: 'dshpu-balanceValue' }, figure(row.balance)),
          );
        }
        return h(
          'button',
          {
            type: 'button',
            className: 'dshpu-balance',
            title: summary,
            'aria-label': summary,
            onClick: togglePanel,
          },
          cells,
        );
      }

      function KimiPlanCard({ tokens, quota, t }) {
        const windows = kimiQuota(quota)?.windows ?? [];
        return h('article', { className: 'dshpu-card' },
          h('div', { className: 'dshpu-cardHead' },
            h('h2', { className: 'dshpu-cardName' }, kimiPlanLabel),
            h('a', { href: kimiConsole, target: '_blank', rel: 'noopener noreferrer' }, 'View quota ↗')),
          windows.length ? h('dl', { className: 'dshpu-rows' }, windows.map(w =>
            h('div', { key: w.id },
              h('dt', null, w.label),
              h('dd', null, t('card.windowValue', {
                used: kimiPercent(w.usedPercent), left: kimiPercent(w.remainingPercent),
                time: formatResetAt(w.resetsAt),
              }))))) : h('div', { className: 'dshpu-sub' }, 'Quota unavailable. Check the Kimi Code Console.'),
          h('div', { className: 'dshpu-sub' }, 'Usage on this host'),
          h('dl', { className: 'dshpu-rows' },
            h('dt', null, t('card.tokens')), h('dd', null, formatCount(tokens.total)),
            h('dt', null, t('card.sessions')), h('dd', null, String(tokens.sessions))));
      }

      /** One plan-metered provider: its windows and their reset times. */
      function QuotaCard({ provider = {}, t }) {
        const windows = Array.isArray(provider.windows) ? provider.windows : [];
        const rows = windows
          .filter((window) => window !== null && typeof window === 'object' && typeof window.remainingPercent === 'number')
          .map((window) => ({
            key: String(window.id),
            label: t('card.window', { label: window.label }),
            value: t('card.windowValue', {
              used: String(Math.round(window.usedPercent)),
              left: String(Math.round(window.remainingPercent)),
              time: formatResetAt(window.resetsAt),
            }),
          }));
        if (typeof provider.resetCredits === 'number') {
          rows.push({ key: 'reset-credits', label: t('card.resetCredits'), value: String(provider.resetCredits) });
        }
        return h(
          'article',
          { className: 'dshpu-card' },
          h(
            'div',
            { className: 'dshpu-cardHead' },
            h('h2', { className: 'dshpu-cardName' }, provider.label ?? 'ChatGPT'),
            h(
              'span',
              { className: 'dshpu-status', 'data-state': rows.length ? 'ok' : 'pending' },
              h('span', { className: 'dshpu-dot', 'aria-hidden': true }),
              rows.length ? planTierLabel(provider) ?? t('card.ok') : '--',
            ),
          ),
          rows.length === 0
            ? null
            : h('dl', { className: 'dshpu-rows' }, rows.map((row) => h(Row, { key: row.key, label: row.label, value: row.value }))),
        );
      }

      /** The whole page: one total, then one card per provider. */
      function UsagePage(props) {
        const translate = props.translate;
        const t = pickTranslate(props, translate);
        const store = props.usageStore;
        const subscribe = React.useCallback((listener) => store.subscribe(listener), [store]);
        const state = React.useSyncExternalStore(subscribe, store.getSnapshot);
        const data = state.data;
        const tokens = data === null || data === undefined ? null : data.tokens;
        const totals = tokens === null || tokens === undefined ? null : tokens.totals;
        const now = Date.now();

        const header = h(
          'header',
          { className: 'dshpu-head' },
          h(
            'div',
            { className: 'dshpu-headMain' },
            h('span', { style: { color: 'var(--dsw-alias-brand-primary,#4d6bfe)' } }, h(WalletGlyph, { size: 22, weight: 1.5 })),
            h(
              'div',
              { style: { minWidth: 0 } },
              h('h1', { className: 'dshpu-title' }, t('page.title')),
              h('p', { className: 'dshpu-sub' }, t('page.subtitle')),
            ),
          ),
          h(
            'button',
            {
              type: 'button',
              className: 'dshpu-refresh',
              onClick: () => void store.refresh(true),
              disabled: state.loading === true,
            },
            state.loading === true ? t('page.refreshing') : t('page.refresh'),
          ),
        );

        if (data === null) {
          return h(
            'div',
            { className: 'dshpu-page' },
            h(
              'div',
              { className: 'dshpu-inner' },
              header,
              state.error === null
                ? h('div', { className: 'dshpu-loading' }, t('page.loading'))
                : h('div', { className: 'dshpu-notice', 'data-tone': 'error' }, t('page.error', { message: state.error.message })),
            ),
          );
        }

        const notices = [];
        if (state.error !== null) {
          notices.push(h('div', { key: 'net', className: 'dshpu-notice', 'data-tone': 'error' }, t('page.error', { message: state.error.message })));
        }
        if (tokens !== null && tokens.status === 'scanning') {
          notices.push(
            h(
              'div',
              { key: 'scan', className: 'dshpu-notice' },
              t('page.scanning', { scanned: tokens.scanned, total: tokens.total }),
            ),
          );
        }
        if (tokens !== null && tokens.failed > 0) {
          notices.push(
            h('div', { key: 'failed', className: 'dshpu-notice', 'data-tone': 'warn' }, t('page.scanFailed', { count: tokens.failed })),
          );
        }

        const cards = orderedAccounts(data).map((account) => {
          const key = account.id;
          if (key === 'chatgpt') return h(QuotaCard, { key, provider: chatgptQuota(state.quota), t });
          const tokenUsage = tokens?.accounts?.[key] ?? EMPTY_TOKEN_USAGE;
          if (key === 'kimi-plan') return h(KimiPlanCard, { key, tokens: tokenUsage, quota: state.quota, t });
          return h(AccountCard, { key, account, tokenUsage, t });
        });

        const updatedAt =
          tokens === null
            ? null
            : typeof tokens.updatedAt === 'number'
              ? tokens.updatedAt
              : tokens.finishedAt !== null
                ? tokens.finishedAt
                : null;

        return h(
          'div',
          { className: 'dshpu-page' },
          h(
            'div',
            { className: 'dshpu-inner' },
            header,
            notices,
            h(
              'section',
              { className: 'dshpu-summary', 'aria-label': t('page.total') },
              h(
                'div',
                { className: 'dshpu-summaryMain' },
                h('span', { className: 'dshpu-summaryValue' }, formatCount(totals === null ? null : totals.total)),
                h('span', { className: 'dshpu-summaryLabel' }, t('page.total')),
              ),
              h(
                'dl',
                { className: 'dshpu-buckets' },
                h('div', null, h('dt', null, t('bucket.input')), h('dd', null, formatCount(totals === null ? null : totals.input))),
                h('div', null, h('dt', null, t('bucket.output')), h('dd', null, formatCount(totals === null ? null : totals.output))),
                h('div', null, h('dt', null, t('bucket.cacheRead')), h('dd', null, formatCount(totals === null ? null : totals.cacheRead))),
                h('div', null, h('dt', null, t('bucket.cacheWrite')), h('dd', null, formatCount(totals === null ? null : totals.cacheWrite))),
              ),
              h(
                'div',
                { className: 'dshpu-summaryMeta' },
                tokens === null ? '—' : t('page.totalHint', { count: totals === null ? 0 : totals.sessions }),
              ),
            ),
            h('div', { className: 'dshpu-grid' }, cards),
            h(
              'footer',
              { className: 'dshpu-foot' },
              t('page.estimateNote'),
              ' ',
              updatedAt === null ? t('page.never') : t('page.updated', { age: formatAge(Math.max(0, now - updatedAt), t) }),
            ),
          ),
        );
      }

      /** Services the page needs; the slots and the dictionary are the whole surface. */
      const inject = ['slots', 'locale'];

      /**
       * Mount the dictionary, the styles, the shared poller, the sidebar entry,
       * and the panel it opens.
       * @param ctx - client root context.
       */
      function apply(ctx) {
        // The dictionary is registered before anything reads it: `translate` is
        // only bound to the namespace once its English fallback exists.
        ctx.effect(() => ctx.locale.register(NS, { en, zh }), 'provider-usage: dictionaries');
        ctx.effect(installStyles, 'provider-usage: styles');

        const fallback = makeFallbackTranslate();
        const translate = typeof ctx.locale.bind === 'function' ? ctx.locale.bind(NS) : fallback;
        const usageStore = createUsageStore();
        /**
         * Toggle the page from the foot readout. The selector says whether the
         * cards are already the active main panel; a second click clears it and
         * returns to the Session the main panel showed before.
         */
        const openPanel = (isOpen) => {
          try {
            ctx.get('layout')?.selectPanel?.(isOpen === true ? null : PANEL_ID);
          } catch {
            /* the main registration is gone; nothing to select */
          }
        };

        // The page itself.
        ctx.slots.inject('main', () =>
          ctx.slots.register(
            {
              name: 'main',
              key: PANEL_ID,
              locale: NS,
              inject: () => ({ usageStore, translate }),
            },
            UsagePage,
          ),
        );

        // The always-visible readout at the sidebar foot, directly above the
        // Settings row (the same flex row as any other footer action).
        ctx.slots.inject('sidebar.footer.action', () =>
          ctx.slots.register(
            {
              name: 'sidebar.footer.action',
              id: 'provider-usage-balance',
              order: -10,
              label: () => translate('foot.open'),
              locale: NS,
              inject: () => ({ usageStore, translate, openPanel }),
            },
            BalanceSummary,
          ),
        );
      }

      // Test seam: test/usage-card.test.mjs adds `__test` to this return.
      return { inject, apply };
    }

    const cost = makeCostClient(require);
    const usage = makeUsageClient(require);
    return {
      inject: [...new Set([...cost.inject, ...usage.inject])],
      /** Internal test seam: the factories' own bags, once a test patches them in. */
      __test: { ...(cost.__test ?? {}), ...(usage.__test ?? {}) },
      apply(ctx) {
        cost.apply(ctx);
        usage.apply(ctx);
      },
    };
  },
});
