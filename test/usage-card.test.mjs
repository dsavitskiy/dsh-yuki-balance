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
      + '      return { inject, apply, __test: { AccountCard, BalanceSummary, QuotaCard } };',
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
  'card.balanceUnavailable': 'OpenAI does not expose credit-grant balance to inference API keys; check API Platform billing.',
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
  assert.match(summary.props['aria-label'], /Kimi: no key limit, balance \$0\.00/);
});

const OPENAI = {
  id: 'openai-api',
  label: 'OpenAI API',
  kind: 'openai-api',
  ok: true,
  pending: false,
  currency: 'USD',
  key: undefined,
  balance: null,
  usage: null,
  note: {
    code: 'balance-unavailable',
    message: 'OpenAI API does not expose credit-grant balance to this key; check API Platform billing.',
  },
};

test('the OpenAI API card shows its token usage and an honest balance limitation', () => {
  const { AccountCard } = loadClient().__test;
  const card = AccountCard({
    account: OPENAI,
    tokenUsage: {
      total: 52208,
      sessions: 1,
      routes: [{ provider: 'openai-api', model: 'gpt-6-luna', total: 52208 }],
    },
    t,
  });
  const text = texts(card).join(' | ');
  assert.match(text, /OpenAI API/);
  assert.match(text, /52k/);
  assert.match(text, /Sessions/);
  assert.match(text, /gpt-6-luna/);
  assert.match(text, /does not expose credit-grant balance/);
  assert.doesNotMatch(text, /Balance \| \$/);
  assert.doesNotMatch(text, /No per-key cap/);
});

test('the sidebar foot carries the OpenAI API line and explains its unavailable balance', () => {
  const { BalanceSummary } = loadClient().__test;
  const state = {
    data: { accounts: { moonshotai: KIMI, 'openai-api': OPENAI }, order: ['moonshotai', 'openai-api'] },
    error: null,
    loading: false,
    quota: null,
  };
  const usageStore = { subscribe: () => () => {}, getSnapshot: () => state };
  const summary = BalanceSummary({ usageStore, translate: t, wide: true });
  const names = byClass(summary, 'dshpu-balanceName');
  const values = byClass(summary, 'dshpu-balanceValue');
  assert.deepEqual(names.map(plainText), ['ChatGPT', 'OpenAI API', 'Kimi']);
  assert.match(texts(values[1]).join(' '), /--\.--/);
  assert.equal(names[1].props.title, OPENAI.note.message);
  assert.match(summary.props['aria-label'], /OpenAI API: no key limit, balance --\.--/);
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
  const expectedWithoutOpenAI = ['DeepSeek API', 'ChatGPT', 'Kimi', 'Z.AI', 'OpenRouter'];
  const expectedAll = ['DeepSeek API', 'ChatGPT', 'OpenAI API', 'Kimi', 'Z.AI', 'OpenRouter'];
  for (const state of [
    { data: null, loading: true },
    { data: { accounts }, quota: null },
    { data: { accounts }, quota: { providers: { chatgpt: { ok: false } } } },
    { data: { accounts }, quota: { providers: { chatgpt: { ok: true, windows: [] } } } },
  ]) {
    const usageStore = { getSnapshot: () => state };
    const summary = BalanceSummary({ usageStore, translate: t, wide: true });
    const expected = state.data == null ? expectedAll : expectedWithoutOpenAI;
    assert.deepEqual(byClass(summary, 'dshpu-balanceName').map(plainText), expected);
    assert.equal(plainText(byClass(summary, 'dshpu-balanceValue')[1]), '--');
    assert.equal(plainText(byClass(summary, 'dshpu-balanceSep')[1]), '');
    if (state.data == null) {
      assert.match(summary.props.title, /DeepSeek API.*ChatGPT -- .*OpenAI API.*--\.--.*Kimi.*Z\.AI.*OpenRouter/);
    } else {
      assert.match(summary.props.title, /DeepSeek API.*ChatGPT --.*Kimi.*Z\.AI.*OpenRouter/);
    }
  }
  assert.equal(plainText(QuotaCard({ t })), 'ChatGPT--');
});
