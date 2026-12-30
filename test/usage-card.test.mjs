import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

/**
 * Render the page's per-provider card and the sidebar-foot readout with a
 * stubbed React, so the Kimi account's figures are checked without a browser.
 */
const HERE = path.dirname(fileURLToPath(import.meta.url));
const source = fs.readFileSync(path.join(HERE, '..', 'client.js'), 'utf8');

function loadClient() {
  let captured = null;
  // The merged client carries two factories; this seam is the usage one.
  const seam = '      // Test seam: test/usage-card.test.mjs adds `__test` to this return.\n      return { inject, apply };';
  const patched = source.replace(
    seam,
    '      // Test seam: test/usage-card.test.mjs adds `__test` to this return.\n'
      + '      return { inject, apply, __test: { AccountCard, BalanceSummary, QuotaCard, KimiPlanCard, UsagePage } };',
  );
  assert.notEqual(patched, source, 'client factory return statement was not found');
  const sandbox = {
    window: { __ModuleLoader__: { load: (mod) => { captured = mod; } } },
    require: (id) => {
      if (id === 'react') {
        return {
          createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity) }),
          useCallback: (fn) => fn,
          useSyncExternalStore: (subscribe, getSnapshot) => getSnapshot(),
        };
      }
      // The merged client also builds the cost half, which imports react-dom.
      if (id === 'react-dom') return { createPortal: () => null };
      throw new Error(`unexpected require: ${id}`);
    },
    console,
  };
  vm.createContext(sandbox);
  vm.runInContext(patched, sandbox, { filename: 'client.js' });
  assert.ok(captured !== null, 'module factory was not registered');
  return captured.factory(sandbox.require);
}

const T = {
  'card.balance': 'Balance',
  'card.limit': 'Key limit',
  'card.noLimit': 'No per-key cap',
  'card.remaining': 'Remaining',
  'card.resetLabel': 'Resets',
  'card.spend': 'Spend',
  'card.tokens': 'Tokens',
  'card.sessions': 'Sessions',
  'card.ok': 'Live',
  'card.pending': 'Reading',
  'card.error': 'Unavailable',
  'card.noTokens': 'No tokens recorded',
  'card.window': '{label} window',
  'card.windowValue': '{used}% used · {left}% left · resets {time}',
  'foot.open': 'Open provider usage',
  'foot.row': '{name}: {key}, {balance}',
  'foot.left': '{amount} left',
  'foot.noKey': 'no key limit',
  'foot.balance': 'balance {amount}',
  'foot.unavailable': 'unavailable',
  'foot.loading': 'Reading providers…',
  'foot.more': '+{count} more',
};
function t(key, params) {
  const text = T[key] ?? key;
  if (params === undefined) return text;
  return text.replace(/\{(\w+)\}/g, (_, name) => String(params[name] ?? ''));
}

const KIMI = {
  id: 'moonshotai',
  label: 'Kimi',
  kind: 'moonshot',
  ok: true,
  pending: false,
  currency: 'USD',
  key: null,
  balance: { amount: 0, toppedUp: 0, granted: 0, available: false },
  usage: null,
  note: null,
};

function texts(node, out = []) {
  if (node === null || node === undefined || node === false) return out;
  if (typeof node === 'string' || typeof node === 'number') {
    out.push(String(node));
    return out;
  }
  if (Array.isArray(node)) {
    for (const child of node) texts(child, out);
    return out;
  }
  if (typeof node === 'object') {
    if (Array.isArray(node.children)) for (const child of node.children) texts(child, out);
    for (const value of Object.values(node.props ?? {})) {
      if (typeof value === 'string') out.push(value);
    }
  }
  return out;
}

function plainText(node) {
  if (node === null || node === undefined || node === false) return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(plainText).join('');
  if (typeof node === 'object' && Array.isArray(node.children)) return node.children.map(plainText).join('');
  return '';
}

function byClass(node, className, out = []) {
  if (node === null || node === undefined || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    for (const child of node) byClass(child, className, out);
    return out;
  }
  const classes = typeof node.props?.className === 'string' ? node.props.className.split(/\s+/) : [];
  if (classes.includes(className)) out.push(node);
  if (Array.isArray(node.children)) for (const child of node.children) byClass(child, className, out);
  return out;
}

test('a Kimi card shows the prepaid balance and no per-key cap', () => {
  const { AccountCard } = loadClient().__test;
  const card = AccountCard({ account: KIMI, tokenUsage: { total: 0, sessions: 0, routes: [] }, t });
  const text = texts(card).join(' | ');
  assert.match(text, /Kimi/);
  assert.match(text, /Balance/);
  assert.match(text, /\$0\.00/);
  assert.match(text, /No per-key cap/);
  assert.match(text, /No tokens recorded/);
});

test('the sidebar foot lists the Kimi balance beside the other providers', () => {
  const { BalanceSummary } = loadClient().__test;
  const state = {
    data: { accounts: { moonshotai: KIMI }, order: ['moonshotai'] },
    error: null,
    loading: false,
    quota: null,
  };
  const usageStore = { subscribe: () => () => {}, getSnapshot: () => state };
  const summary = BalanceSummary({ usageStore, translate: t, wide: true });
  const text = texts(summary).join(' | ');
  assert.match(text, /Kimi/);
  assert.match(text, /\$0\.00/);
  assert.match(summary.props['aria-label'], /Kimi API: no key limit, balance \$0\.00/);
});

const PRO100 = {
  provider: 'chatgpt',
  label: 'ChatGPT',
  ok: true,
  planType: 'prolite',
  planLabel: 'Pro 100',
  windows: [
    {
      id: 'primary',
      usedPercent: 0,
      remainingPercent: 100,
      windowMinutes: 10080,
      resetsAt: '2026-12-24T08:43:20.000Z',
      label: '1w',
    },
  ],
};

function usageState(quota) {
  return {
    data: { accounts: { moonshotai: KIMI }, order: ['moonshotai'] },
    error: null,
    loading: false,
    quota,
  };
}

test('a one-window plan uses the rightmost, right-aligned balance cell', () => {
  const { BalanceSummary } = loadClient().__test;
  const usageStore = { subscribe: () => () => {}, getSnapshot: () => usageState({ providers: { chatgpt: PRO100 } }) };
  const summary = BalanceSummary({ usageStore, translate: t, wide: true });
  const names = byClass(summary, 'dshpu-balanceName');
  const keys = byClass(summary, 'dshpu-balanceKey');
  const seps = byClass(summary, 'dshpu-balanceSep');
  const values = byClass(summary, 'dshpu-balanceValue');
  assert.equal(names.length, 2);
  assert.equal(plainText(names[0]), 'ChatGPT');
  assert.equal(plainText(keys[0]), '', 'the lone weekly window must not sit in the key-limit cell');
  assert.equal(plainText(seps[0]), '', 'there is no key/balance pair to separate');
  assert.equal(plainText(values[0]), '1w 0% used');
  assert.match(summary.props['aria-label'], /ChatGPT 1w 0% used/);
});

test('a two-window plan still fills the key-limit cell and the balance cell', () => {
  const { BalanceSummary } = loadClient().__test;
  const plus = {
    ...PRO100,
    planType: 'plus',
    planLabel: 'Plus',
    windows: [
      { ...PRO100.windows[0], id: 'primary', usedPercent: 10, remainingPercent: 90, windowMinutes: 300, label: '5h' },
      { ...PRO100.windows[0], id: 'secondary', usedPercent: 20, remainingPercent: 80, label: '1w' },
    ],
  };
  const usageStore = { subscribe: () => () => {}, getSnapshot: () => usageState({ providers: { chatgpt: plus } }) };
  const summary = BalanceSummary({ usageStore, translate: t, wide: true });
  const keys = byClass(summary, 'dshpu-balanceKey');
  const seps = byClass(summary, 'dshpu-balanceSep');
  const values = byClass(summary, 'dshpu-balanceValue');
  assert.equal(plainText(keys[0]), '5h 10% used');
  assert.equal(plainText(seps[0]), '/');
  assert.equal(plainText(values[0]), '1w 20% used');
});

test('the plan card names Pro 100 and lists only its reported window', () => {
  const { QuotaCard } = loadClient().__test;
  const text = texts(QuotaCard({ provider: PRO100, t })).join(' | ');
  assert.match(text, /ChatGPT/);
  assert.match(text, /Pro 100/);
  assert.match(text, /1w window/);
  assert.match(text, /0% used/);
  assert.doesNotMatch(text, /5h window/);
});

test('ChatGPT reserves the second row before the first fetch and during quota failures', () => {
  const { BalanceSummary, QuotaCard } = loadClient().__test;
  const accounts = { openrouter: { label: 'OpenRouter' }, zai: { label: 'Z.AI' }, moonshotai: KIMI, deepseek: { label: 'DeepSeek' } };
  for (const [id, account] of Object.entries(accounts)) account.id = id;
  const expected = ['DeepSeek API', 'ChatGPT', 'Kimi API', 'Z.AI', 'OpenRouter'];
  for (const state of [
    { data: null, loading: true },
    { data: { accounts }, quota: null },
    { data: { accounts }, quota: { providers: { chatgpt: { ok: false } } } },
    { data: { accounts }, quota: { providers: { chatgpt: { ok: true, windows: [] } } } },
  ]) {
    const usageStore = { getSnapshot: () => state };
    const summary = BalanceSummary({ usageStore, translate: t, wide: true });
    assert.deepEqual(byClass(summary, 'dshpu-balanceName').map(plainText), expected);
    assert.equal(plainText(byClass(summary, 'dshpu-balanceValue')[1]), '--');
    assert.equal(plainText(byClass(summary, 'dshpu-balanceSep')[1]), '');
    assert.match(summary.props.title, /DeepSeek API.*ChatGPT --.*Kimi.*Z\.AI.*OpenRouter/);
  }
  assert.equal(plainText(QuotaCard({ t })), 'ChatGPT--');
});

test('Kimi membership shows local usage and the console without a monetary balance', () => {
  const { KimiPlanCard } = loadClient().__test;
  const card = KimiPlanCard({ tokens: { total: 42, sessions: 3 }, t });
  assert.match(plainText(card), /Kimi Code · Pro.*Console.*Tokens42.*Sessions3/);
  assert.doesNotMatch(plainText(card), /\$|balance|unlimited|free/i);
  assert.match(JSON.stringify(card), /https:\/\/www\.kimi\.ai\/code\/console/);
});

test('the sidebar and full usage page agree on the plan before and after the first call', () => {
  const { BalanceSummary, UsagePage, KimiPlanCard } = loadClient().__test;
  for (const [configured, history, show] of [
    [true, false, true], [true, true, true], [false, true, true], [false, false, false],
  ]) {
    const state = usageState(null);
    state.data.kimiPlanConfigured = configured;
    state.data.tokens = {
      accounts: history ? { 'kimi-plan': { total: 42, sessions: 3 } } : {},
      totals: { total: 0, sessions: 0 }, status: history ? 'ready' : 'scanning', finishedAt: null,
    };
    const props = { usageStore: { getSnapshot: () => state }, translate: t, wide: true };
    const summary = BalanceSummary(props);
    assert.deepEqual(byClass(summary, 'dshpu-balanceName').map(plainText),
      show ? ['ChatGPT', 'Kimi Code', 'Kimi API'] : ['ChatGPT', 'Kimi API']);
    const grid = byClass(UsagePage(props), 'dshpu-grid')[0];
    const plans = grid.children.filter(child => child.type === KimiPlanCard);
    assert.equal(plans.length, show ? 1 : 0);
    if (!show) continue;
    assert.equal(plainText(byClass(summary, 'dshpu-balanceValue')[1]), '--');
    assert.match(summary.props.title, /Kimi Code Quota unavailable.*Kimi API: no key limit, balance \$0\.00/);
    const card = KimiPlanCard(plans[0].props);
    assert.match(plainText(card), history ? /Tokens42Sessions3/ : /Tokens0Sessions0/);
    assert.match(plainText(card), /View quota/);
    assert.doesNotMatch(plainText(card), /\$|unlimited|free/i);
  }
});

test('the first host snapshot describes the plan without resolving or exposing credentials', async () => {
  const { apply } = await import('../host/usage.js');
  const called = [];
  let handler;
  let configured = true;
  const credentials = {
    describe: async ref => {
      called.push(ref);
      if (configured === null) throw Error('unavailable');
      return { configured, masked: 'private-test-mask' };
    },
    resolve: () => { called.push('unexpected resolve'); },
  };
  apply({
    webServer: { register: route => { handler = route.handler; } },
    get: name => name === 'credentials' ? credentials : undefined,
    effect: (fn, title) => { if (title.endsWith('snapshot route')) fn(); },
    on() {},
  }, { accounts: {} });
  for (configured of [true, false, null]) {
    let payload;
    await handler({ method: 'GET', socket: { remoteAddress: '127.0.0.1' } }, {
      writeHead: code => assert.equal(code, 200),
      end: text => { payload = text; },
    });
    const data = JSON.parse(payload);
    assert.equal(data.kimiPlanConfigured, configured === true);
    assert.equal(data.tokens.accounts['kimi-plan'], undefined);
    assert.doesNotMatch(payload, /private-test-mask|KIMI_CODE_API_KEY/);
  }
  assert.deepEqual(called, Array(3).fill('KIMI_CODE_API_KEY'));
});

test('Kimi shows the tighter monthly and 5h figures, with all windows on the card, independently of ChatGPT', () => {
  const { BalanceSummary, UsagePage, KimiPlanCard } = loadClient().__test;
  const resetsAt = new Date(Date.now() + 3600000).toISOString();
  const windows = [
    { id: 'limit_5h', label: '5h', usedPercent: 1.35, remainingPercent: 98.65, resetsAt },
    { id: 'limit_month_code', label: 'Monthly Code', usedPercent: 0.07, remainingPercent: 99.93, resetsAt },
    { id: 'limit_month_total', label: 'Monthly total', usedPercent: 0.15, remainingPercent: 99.85, resetsAt },
  ];
  const plan = { ok: true, routes: ['kimi-plan'], windows };
  const state = usageState({ providers: { 'kimi-plan': plan, chatgpt: PRO100 } });
  state.data.kimiPlanConfigured = true;
  state.data.tokens = { totals: null, accounts: {}, finishedAt: null };
  const props = { usageStore: { getSnapshot: () => state }, translate: t, wide: true };
  const sidebar = BalanceSummary(props);
  assert.equal(plainText(byClass(sidebar, 'dshpu-balanceValue')[0]), '1w 0% used');
  assert.equal(plainText(byClass(sidebar, 'dshpu-balanceKey')[1]), '5h 1.35%');
  assert.equal(plainText(byClass(sidebar, 'dshpu-balanceValue')[1]), 'mo 0.15% used');
  const card = byClass(UsagePage(props), 'dshpu-grid')[0].children.find(c => c.type === KimiPlanCard);
  const text = plainText(KimiPlanCard(card.props));
  assert.match(text, /Monthly Code0.07% used · 99.93% left · resets/);
  assert.match(text, /Monthly total0.15% used · 99.85% left/);
  assert.doesNotMatch(text, /\$/);
  plan.ok = false;
  assert.equal(plainText(byClass(BalanceSummary(props), 'dshpu-balanceValue')[1]), '--');
  assert.doesNotMatch(plainText(KimiPlanCard(card.props)), /%/);
  plan.ok = true;
  for (const w of windows) w.resetsAt = '2000-01-01T00:00:00Z';
  assert.equal(plainText(byClass(BalanceSummary(props), 'dshpu-balanceValue')[1]), '--');
});
