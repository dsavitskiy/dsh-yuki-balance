import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

/**
 * Unit tests for the popup's account scoping. The client half is a browser
 * factory; this loads it with stubbed React and exposes two internals so the
 * provider list can be exercised without a page.
 */
const HERE = path.dirname(fileURLToPath(import.meta.url));
const source = fs.readFileSync(path.join(HERE, '..', 'client.js'), 'utf8');

function loadClient() {
  let captured = null;
  // The merged client carries two factories; this seam is the cost one.
  const seam = '      // Test seam: test/dialog.test.mjs adds `__test` to this return.\n      return { inject, apply };';
  const patched = source.replace(
    seam,
    '      // Test seam: test/dialog.test.mjs adds `__test` to this return.\n'
      + '      return { inject, apply, __test: { scopeAccounts, accountRows, costRows, creditSegments, formatWhen, priceFor, quotaSegments } };',
  );
  assert.notEqual(patched, source, 'client factory return statement was not found');
  const sandbox = {
    window: { __ModuleLoader__: { load: (mod) => { captured = mod; } } },
    require: (id) => {
      if (id === 'react') return { createElement: () => null };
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
  'dialog.current': 'current route',
  'dialog.status': 'Status',
  'dialog.keyLimit': 'Key limit',
  'dialog.keyNone': 'No per-key cap',
  'dialog.keyUnlimited': 'No key limit',
  'dialog.keyLimitValue': '{limit} · {remaining} left',
  'dialog.balance': 'Balance',
  'dialog.spend': 'Spend',
  'dialog.spendValue': '{total} all time · {today} today',
  'dialog.creditsHint': 'Account credits need a management key.',
  'dialog.unavailable': 'unavailable',
  'dialog.thisChat': 'This chat',
  'dialog.cost': 'Cost',
  'dialog.costInPlan': 'Included in plan',
  'dialog.balanceAtStart': 'Balance at start',
  'dialog.balanceAtStartValue': '{amount} · {time}',
  'dialog.balanceAtStartMissing': 'Not recorded',
  'dialog.messages': 'Messages',
  'dialog.messagesValue': '{count} messages',
  'dialog.tokens': 'Tokens',
  'dialog.tokensValue': '{input} in · {output} out',
  'dialog.coverage': 'Coverage',
  'dialog.coverageValue': '{recorded} recorded · {estimated} estimated · {unpriced} unpriced',
  'dialog.otherCalls': 'Other LLM calls',
  'dialog.otherCallsValue': '{count} calls · {cost}',
  'dialog.subagents': 'Subagents',
  'dialog.subagentsValue': '{count} chats · {cost}',
  'dialog.subagentRow': '{cost} · {count} messages',
  'dialog.total': 'Total',
  'dialog.byModel': 'By model',
  'dialog.byWindow': 'By window',
  'pill.balance': 'balance {amount}',
  'pill.credits': '{limit} left on the key, balance {balance}',
  'pill.limit': '{amount} left on the key',
  'pill.unavailable': 'unavailable',
  'dialog.peakShort': 'Peak',
  'dialog.offPeakShort': 'Off-peak',
};
function t(key, params) {
  const text = T[key] ?? key;
  if (params === undefined) return text;
  return text.replace(/\{(\w+)\}/g, (_, name) => String(params[name] ?? ''));
}

const ACCOUNTS = {
  openrouter: {
    id: 'openrouter',
    label: 'OpenRouter',
    kind: 'openrouter',
    ok: true,
    currency: 'USD',
    key: { limit: 50, remaining: 49.15, reset: 'daily', unlimited: false },
    balance: { amount: 6.85, purchased: 50, used: 43.15 },
    usage: { allTime: 41.5, daily: 0.85 },
    note: null,
  },
  deepseek: {
    id: 'deepseek',
    label: 'DeepSeek',
    kind: 'deepseek',
    ok: true,
    currency: 'USD',
    key: null,
    balance: { amount: 5.62, granted: 0, toppedUp: 5.62, available: true },
    usage: null,
    note: null,
  },
};
const DATA = {
  route: { provider: 'deepseek-official', model: 'deepseek-flash', account: 'deepseek' },
  accounts: ACCOUNTS,
  order: ['openrouter', 'deepseek'],
};

test('scopeAccounts keeps only the accounts the chat tree used', () => {
  const { scopeAccounts } = loadClient().__test;
  const scoped = scopeAccounts(DATA, ['deepseek']);
  assert.deepEqual(Object.keys(scoped.accounts), ['deepseek']);
  assert.deepEqual(Array.from(scoped.order), ['deepseek']);
  // The route is untouched so accountRows can still mark the current one.
  assert.deepEqual(scoped.route, DATA.route);
});

test('a session that switched models keeps every paying account', () => {
  const { scopeAccounts } = loadClient().__test;
  const scoped = scopeAccounts(DATA, new Set(['deepseek', 'openrouter']));
  assert.deepEqual(Object.keys(scoped.accounts), ['openrouter', 'deepseek']);
  assert.deepEqual(Array.from(scoped.order), ['openrouter', 'deepseek']);
});

test('unknown or empty ids leave the document alone', () => {
  const { scopeAccounts } = loadClient().__test;
  assert.equal(scopeAccounts(DATA, []), DATA);
  assert.equal(scopeAccounts(DATA, ['nope']), DATA);
  assert.equal(scopeAccounts(null, ['deepseek']), null);
  assert.equal(scopeAccounts({ accounts: null, order: [] }, ['deepseek']).accounts, null);
});

test('an account missing from the table is dropped, not invented', () => {
  const { scopeAccounts } = loadClient().__test;
  const scoped = scopeAccounts(DATA, ['openrouter', 'elsewhere']);
  assert.deepEqual(Array.from(scoped.order), ['openrouter']);
  assert.deepEqual(Object.keys(scoped.accounts), ['openrouter']);
});

test('an account missing from order is appended after the known ones', () => {
  const { scopeAccounts } = loadClient().__test;
  const scoped = scopeAccounts({ ...DATA, order: ['deepseek'] }, ['deepseek', 'openrouter']);
  assert.deepEqual(Array.from(scoped.order), ['deepseek', 'openrouter']);
});

test('the dialog renders one block per involved provider', () => {
  const { scopeAccounts, accountRows, costRows, formatWhen } = loadClient().__test;
  const rows = accountRows(scopeAccounts(DATA, ['deepseek', 'openrouter']), t);
  const headings = rows.filter((row) => row.heading !== undefined).map((row) => row.heading);
  assert.deepEqual(Array.from(headings), ['OpenRouter', 'DeepSeek · current route']);
  const balances = rows.filter((row) => row.label === 'Balance');
  assert.equal(balances.length, 2);
  const limits = rows.filter((row) => row.label === 'Key limit');
  assert.equal(limits.length, 2, 'the capped provider is shown and the uncapped one says so');
  assert.ok(rows.some((row) => row.key === 'deepseek-limit' && row.value === 'No per-key cap'));
});

// ---- cost rows: plan-metered chat with paid subagents ---------------------

const PLAN_OWN = {
  total: 0,
  currency: 'USD',
  messages: 9,
  recorded: 9,
  estimated: 0,
  unpriced: 9,
  otherCalls: 1,
  otherTotal: 0,
  tokens: { input: 39267, output: 1567, cacheRead: 246016, cacheWrite: 0 },
  byRoute: [{ provider: 'openai-siwc', model: 'gpt-6.2-sol', account: null, total: 0, messages: 9 }],
  byWindow: [],
  accounts: [],
};
const subagent = (id, name, label, total, messages) => ({
  id,
  name,
  label,
  parentId: 'session-planner',
  depth: 1,
  origin: 'subagent',
  own: { total, messages, unpriced: total === 0 ? messages : 0 },
});
function plannerLedger() {
  return {
    own: PLAN_OWN,
    // Starry (ChatGPT plan) costs nothing in money; Whale and Atlas do.
    descendants: {
      total: 0.544242,
      sessions: 3,
      messages: 88,
      nodes: [
        subagent('starry', 'starry', 'Review step one', 0, 34),
        subagent('atlas', 'atlas', 'Review step one', 0.415206, 27),
        subagent('whale', 'whale', 'Review step one', 0.129036, 27),
      ],
    },
    total: 0.544242,
    unpriced: 43,
  };
}
function costRowsFor(overrides = {}) {
  const { costRows } = loadClient().__test;
  const ledger = overrides.ledger ?? plannerLedger();
  return costRows(
    {
      own: overrides.own ?? PLAN_OWN,
      ledger,
      planMetered: overrides.planMetered ?? true,
      costTotal: overrides.costTotal ?? ledger.total,
    },
    t,
  );
}
const headingsOf = (rows) => Array.from(rows.filter((row) => row.heading !== undefined).map((row) => row.heading));

test('each provider block carries its own start balance', () => {
  const { scopeAccounts, accountRows } = loadClient().__test;
  const data = scopeAccounts(DATA, ['deepseek', 'openrouter']);
  const startBalance = { capturedAt: 500, balances: { deepseek: { amount: 5.8, currency: 'USD', asOf: 400 } } };
  const rows = accountRows(data, t, startBalance);
  const startRows = rows.filter((row) => typeof row.key === 'string' && row.key.endsWith('-start-balance'));
  assert.equal(startRows.length, 2);
  const openrouter = startRows.find((row) => row.key === 'openrouter-start-balance');
  assert.equal(openrouter.value, 'Not recorded', 'a provider added mid-session has no start reading');
  const deepseek = startRows.find((row) => row.key === 'deepseek-start-balance');
  assert.ok(deepseek.value.includes('5.80'), `start value was ${deepseek.value}`);
});

test('a chat without a start snapshot says Not recorded for every provider', () => {
  const { scopeAccounts, accountRows } = loadClient().__test;
  const rows = accountRows(scopeAccounts(DATA, ['deepseek', 'openrouter']), t, null);
  const values = rows
    .filter((row) => typeof row.key === 'string' && row.key.endsWith('-start-balance'))
    .map((row) => row.value);
  assert.deepEqual(Array.from(values), ['Not recorded', 'Not recorded']);
});

test('a plan chat keeps its usage block and the subagents money', () => {
  const rows = costRowsFor();
  const headings = headingsOf(rows);
  assert.ok(headings.includes('This chat'), 'the chat usage block must stay: messages, tokens, coverage');
  assert.ok(headings.includes('Subagents (3)'));
  assert.ok(!headings.includes('By model'), 'the plan route has no money split');
  const ownCost = rows.find((row) => row.key === 'cost-this');
  assert.equal(ownCost.value, 'Included in plan');
  assert.notEqual(ownCost.warn, true);
  const messages = rows.find((row) => row.key === 'cost-messages');
  assert.ok(messages.value.includes('9'), `messages was ${messages.value}`);
  assert.ok(!rows.some((row) => row.key === 'cost-start-balance'), 'the start balance belongs to the provider block');
  const subTotal = rows.find((row) => row.key === 'cost-sub-total');
  assert.ok(subTotal.value.includes('0.5442'), `subagent total was ${subTotal.value}`);
  const total = rows.find((row) => row.key === 'cost-total');
  assert.ok(total.value.includes('0.5442'), `tree total was ${total.value}`);
  assert.notEqual(total.warn, true, 'plan calls are unpriced by design and must not warn on the money total');
});

test('subagent rows show only the child name', () => {
  const rows = costRowsFor();
  const labels = Array.from(
    rows.filter((row) => row.className === 'dshpb-sub').map((row) => row.label),
  );
  assert.deepEqual(labels, ['Starry', 'Atlas', 'Whale']);
});

test('clock times render in 24-hour form', () => {
  const { formatWhen } = loadClient().__test;
  const value = String(formatWhen(Date.now()));
  assert.match(value, /^\d{2}:\d{2}$/);
  assert.ok(!/[ap]\.?m\.?/i.test(value), `time was ${value}`);
});

test('a plan chat with nothing priced still shows its usage, without a money total', () => {
  const ledger = {
    descendants: { total: 0, sessions: 1, messages: 5, nodes: [subagent('starry', 'starry', 'Review', 0, 5)] },
    total: 0,
    unpriced: 14,
  };
  const rows = costRowsFor({ ledger, costTotal: 0 });
  assert.deepEqual(headingsOf(rows), ['This chat', 'Subagents (1)']);
  assert.equal(rows.find((row) => row.key === 'cost-this').value, 'Included in plan');
  assert.ok(!rows.some((row) => row.key === 'cost-total'), 'a subscription chat has no money total');
});

test('money a plan chat spent before switching keeps its this-chat block', () => {
  const own = { ...PLAN_OWN, total: 0.13, unpriced: 0, messages: 4 };
  const rows = costRowsFor({ own, costTotal: 0.67 });
  assert.ok(headingsOf(rows).includes('This chat'));
  const ownCost = rows.find((row) => row.key === 'cost-this');
  assert.ok(ownCost.value.includes('0.13'), `own cost was ${ownCost.value}`);
});

test('a rouble child and a dollar parent keep their own sums', () => {
  const own = {
    ...PLAN_OWN,
    totals: [{ currency: 'USD', total: 0.02 }],
    total: 0.02,
    unpriced: 0,
    messages: 2,
    byRoute: [{ provider: 'deepseek-official', model: 'deepseek-flash', account: 'deepseek', currency: 'USD', total: 0.02, messages: 2 }],
  };
  const ledger = {
    ...plannerLedger(),
    costs: [{ currency: 'RUB', total: 12.34 }, { currency: 'USD', total: 0.02 }],
    descendants: {
      total: 12.34,
      costs: [{ currency: 'RUB', total: 12.34 }],
      sessions: 1,
      messages: 3,
      nodes: [
        {
          id: 'scribe-ru',
          name: 'scribe-ru',
          label: 'Russian text',
          parentId: 'session-planner',
          depth: 1,
          origin: 'subagent',
          own: { total: 12.34, totals: [{ currency: 'RUB', total: 12.34 }], messages: 3, unpriced: 0 },
        },
      ],
    },
  };
  const rows = costRowsFor({ own, ledger, planMetered: false, costTotal: 12.36 });
  const total = rows.find((row) => row.key === 'cost-total');
  assert.ok(total.value.includes('₽'), `tree total was ${total.value}`);
  assert.ok(total.value.includes('$'), `tree total was ${total.value}`);
  const node = rows.find((row) => row.key === 'cost-sub-scribe-ru');
  assert.ok(node.value.includes('₽'), `subagent row was ${node.value}`);
  const model = rows.find((row) => String(row.key).startsWith('cost-model-deepseek-official'));
  assert.ok(model.value.includes('$'), `model row was ${model.value}`);
});

test('a money route keeps the full breakdown', () => {
  const own = { ...PLAN_OWN, total: 0.02, unpriced: 0, messages: 4 };
  const rows = costRowsFor({ own, planMetered: false, costTotal: 0.56 });
  const headings = headingsOf(rows);
  assert.ok(headings.includes('This chat'));
  assert.ok(headings.includes('Subagents (3)'));
  assert.ok(rows.some((row) => row.key === 'cost-total'));
});

const KIMI_DATA = {
  route: { provider: 'moonshotai', model: 'kimi-k2.6', account: 'moonshotai' },
  accounts: {
    moonshotai: {
      id: 'moonshotai',
      label: 'Kimi',
      kind: 'moonshot',
      ok: true,
      currency: 'USD',
      key: null,
      balance: { amount: 0, toppedUp: 0, granted: 0, available: false },
      usage: null,
      note: null,
      updatedAt: 100,
    },
  },
  order: ['moonshotai'],
};

test('a Kimi account shows its prepaid balance and no per-key cap', () => {
  const { accountRows } = loadClient().__test;
  const startBalance = { capturedAt: 500, balances: { moonshotai: { amount: 1.25, currency: 'USD', asOf: 400 } } };
  const rows = accountRows(KIMI_DATA, t, startBalance);
  const byKey = Object.fromEntries(rows.filter((row) => typeof row.key === 'string').map((row) => [row.key, row]));
  assert.equal(byKey['moonshotai-heading'].heading, 'Kimi · current route');
  assert.equal(byKey['moonshotai-limit'].value, 'No per-key cap');
  assert.equal(byKey['moonshotai-balance'].value, '$0.00');
  assert.ok(byKey['moonshotai-start-balance'].value.includes('1.25'), byKey['moonshotai-start-balance'].value);
  assert.equal(byKey['moonshotai-spend'], undefined, 'Moonshot publishes no spend figure');
});

test('the pill shows a Kimi balance alone, with no key-limit pair', () => {
  const { creditSegments } = loadClient().__test;
  const segments = creditSegments(KIMI_DATA.accounts.moonshotai, t);
  assert.equal(segments.length, 1, JSON.stringify(segments));
  assert.equal(segments[0].key, 'balance');
  assert.equal(segments[0].text, '$0.00');
  assert.equal(segments[0].aria, 'balance $0.00');
});

test('Kimi membership carries no parent price and still shows paid siblings', () => {
  const { priceFor } = loadClient().__test;
  const route = { provider: 'kimi-plan', model: 'k3.1-pro' };
  const data = { price: { rate: 1 }, prices: { 'kimi-plan|k3.1-pro': { rate: 2 } } };
  assert.equal(priceFor(data, route), null);
  assert.equal(priceFor(data, { provider: 'moonshot', model: 'kimi-k3.1-pro' }), data.price);
  const own = { ...PLAN_OWN, byRoute: [{ ...route, messages: 1, total: 0 }] };
  const ledger = plannerLedger();
  ledger.descendants.nodes[0].own = own;
  const rows = costRowsFor({ own, ledger });
  assert.equal(rows.find(row => row.key === 'cost-this').value, 'Kimi Code · Pro');
  assert.match(rows.find(row => row.key === 'cost-sub-starry').value, /Kimi Code · Pro/);
  assert.match(rows.find(row => row.key === 'cost-sub-atlas').value, /0\.4152/);
  assert.match(rows.find(row => row.key === 'cost-total').value, /0\.5442/);
});

test('the Kimi pill preserves sub-percent usage and never borrows the paid API quota', () => {
  const { quotaSegments } = loadClient().__test;
  const windows = [{ label: 'Monthly Code', id: 'limit_month_code', usedPercent: 0.07, remainingPercent: 99.93,
    resetsAt: new Date(Date.now() + 60000).toISOString() }];
  const quota = { providers: { 'kimi-plan': { ok: true, windows, routes: ['kimi-plan'] } } };
  const segments = provider => quotaSegments(quota, { provider }, () => '');
  assert.equal(segments('kimi-plan')[0].text, 'mo 0.07% used');
  assert.equal(segments('moonshot').length, 0);
  assert.equal(segments('openrouter-pinned').length, 0);
});
