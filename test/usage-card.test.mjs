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
      + '      return { inject, apply, __test: { AccountCard, BalanceSummary } };',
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
