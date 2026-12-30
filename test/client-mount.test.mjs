import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

/**
 * Mounting test for the merged client: one module id, both factories, and the
 * three slots each half owns. React, the DOM, and the Host are stubbed, so a
 * missing merge step (a dropped slot, a dictionary left unregistered) fails
 * here instead of in the page.
 */
const HERE = path.dirname(fileURLToPath(import.meta.url));
const source = fs.readFileSync(path.join(HERE, '..', 'client.js'), 'utf8');

function loadModule() {
  let captured = null;
  const noop = () => {};
  const sandbox = {
    window: { __ModuleLoader__: { load: (mod) => { captured = mod; } } },
    require: (id) => {
      if (id === 'react') {
        return {
          createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
          createPortal: (node) => node,
          Fragment: 'fragment',
          useSyncExternalStore: (subscribe, getSnapshot) => getSnapshot(),
        };
      }
      if (id === 'react-dom') return { createPortal: (node) => node };
      throw new Error(`unexpected require: ${id}`);
    },
    document: {
      querySelector: () => null,
      createElement: () => ({ dataset: {}, setAttribute: noop, appendChild: noop, remove: noop, style: {} }),
      head: { appendChild: noop },
      body: {},
      addEventListener: noop,
      removeEventListener: noop,
    },
    // The stores poll on mount; a pending promise keeps them from settling.
    fetch: () => new Promise(() => {}),
    setInterval: () => 0,
    clearInterval: noop,
    setTimeout: () => 0,
    clearTimeout: noop,
    console,
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(source, sandbox, { filename: 'client.js' });
  assert.ok(captured !== null, 'module factory was not registered');
  return captured;
}

test('one client module mounts both halves', () => {
  const mod = loadModule();
  assert.equal(mod.id, 'dsh-yuki-balance', 'the factory id must equal the package name');

  const slots = [];
  const locales = [];
  const client = mod.factory((id) => {
    if (id === 'react') {
      return {
        createElement: () => null,
        createPortal: () => null,
        Fragment: 'fragment',
        useSyncExternalStore: (subscribe, getSnapshot) => getSnapshot(),
      };
    }
    if (id === 'react-dom') return { createPortal: () => null };
    throw new Error(`unexpected require: ${id}`);
  });
  assert.deepEqual([...client.inject].sort(), ['locale', 'slots']);

  client.apply({
    effect: (run) => {
      const cleanup = run();
      return typeof cleanup === 'function' ? cleanup : () => {};
    },
    locale: {
      register: (ns) => { locales.push(ns); return () => {}; },
      bind: () => () => '',
    },
    slots: {
      inject: (_name, register) => { register(); },
      register: (options) => { slots.push(options); return () => {}; },
    },
    get: () => undefined,
  });

  assert.deepEqual(
    slots.map((slot) => slot.name).sort(),
    ['conversation.composer.dock', 'main', 'sidebar.footer.action'],
    'the pill, the sidebar page, and the foot readout must all register',
  );
  assert.deepEqual(
    [...locales].sort(),
    ['provider-budget', 'provider-usage'],
    'each half keeps its own dictionary namespace',
  );
});

// Render the registered composer slot and open its actual portal. The quota
// fixture is shared across routes, just as it is in the running client.
function costCard(data) {
  let pill, dictionary, open = false;
  const react = {
    createElement: (type, props, ...children) => ({ type, props, children }),
    useSyncExternalStore: (_, read) => read(),
    useMemo: fn => fn(),
    useCallback: fn => fn,
    useEffect() {},
    useLayoutEffect() {},
    useRef: current => ({ current }),
    useState: initial => [initial, () => {}],
  };
  const client = loadModule().factory(id => id === 'react' ? react : { createPortal: node => node });
  client.apply({
    effect: run => run(),
    locale: {
      register(ns, locales) { if (ns === 'provider-budget') dictionary = locales.en; },
      bind: () => () => '',
    },
    slots: {
      inject: (_, register) => register(),
      register(options, component) { if (options.name === 'conversation.composer.dock') pill = component; },
    },
  });
  const render = () => {
    let first = true;
    react.useState = initial => {
      if (!first) return [initial, () => {}];
      first = false;
      return [open, value => { open = value; }];
    };
    return pill({
      budgetStore: { getSnapshot: () => ({ data, error: null }) },
      useSessions: read => read({}),
      useProjection: () => undefined,
      t: (key, params) => dictionary[key].replace(/\{(\w+)\}/g, (_, name) => params[name]),
    });
  };
  const text = node => Array.isArray(node) ? node.map(text).join('') :
    typeof node === 'object' && node ? text(node.children) : String(node ?? '');
  const [button, closed] = render().children;
  assert.equal(closed, null);
  button.props.onClick();
  const dialog = render().children[1];
  assert.equal(dialog.props.role, 'dialog');
  return { button: text(button), dialog: text(dialog), markup: JSON.stringify(dialog) };
}

function quotas() {
  const resetsAt = new Date(Date.now() + 3600000).toISOString();
  const window = (id, label, usedPercent) => ({ id, label, usedPercent, remainingPercent: 100 - usedPercent, resetsAt });
  return { providers: {
    chatgpt: { ok: true, routes: ['openai', 'openai-siwc'], label: 'ChatGPT', planLabel: 'Pro 100', resetCredits: 3,
      windows: [window('primary', '1w', 42)], fetchedAt: new Date(Date.now() - 300000).toISOString() },
    'kimi-plan': { ok: true, routes: ['kimi-plan'], fetchedAt: new Date(Date.now() - 120000).toISOString(),
      windows: [window('limit_5h', '5h', 1.23), window('limit_month_code', 'Monthly Code', 0.08),
        window('limit_month_total', 'Monthly total', 0.19)] },
  } };
}

test('ChatGPT cost card includes Kimi Code usage before any subagent calls on either host', () => {
  for (const provider of ['openai', 'openai-siwc']) {
    const { button, dialog, markup } = costCard({ quota: quotas(), route: { provider } });
    assert.equal(button, '1w 42% used');
    assert.match(dialog, /ChatGPT · Pro 1001w window42% used · resets .+Reset credits3Updated5m/);
    assert.match(dialog, /Kimi Code · Pro.*5h window1\.23% used · resets .+Monthly Code window0\.08% used · resets .+Monthly total window0\.19% used · resets .+Updated2m/);
    assert.match(markup, /https:\/\/www\.kimi\.ai\/code\/console/);
  }
});

test('Kimi as the current route has a single set of windows and no borrowed quota', () => {
  const { button, dialog } = costCard({ quota: quotas(), route: { provider: 'kimi-plan' } });
  assert.equal(button, '5h 1.23% used·mo 0.19% used');
  assert.equal(dialog.match(/% used/g).length, 3);
  assert.doesNotMatch(dialog, /ChatGPT|Reset credits/);
});

test('the card keeps API money separate and never shows a failed or expired reading', () => {
  const quota = quotas();
  const data = { quota, route: { provider: 'moonshot', account: 'moonshotai' },
    accounts: { moonshotai: { label: 'Kimi API', balance: { amount: 8.25 }, currency: 'USD' } } };
  const { button, dialog } = costCard(data);
  assert.equal(button, '$8.25');
  assert.match(dialog, /Monthly total window0\.19% used.*Kimi API.*\$8\.25/);
  for (const row of quota.providers['kimi-plan'].windows) row.resetsAt = new Date(0).toISOString();
  assert.doesNotMatch(costCard(data).dialog, /Kimi Code|% used/);
  quota.providers['kimi-plan'] = { ...quotas().providers['kimi-plan'], ok: false };
  assert.doesNotMatch(costCard(data).dialog, /Kimi Code|% used/);
  const failed = costCard({ quota, route: { provider: 'kimi-plan' } });
  assert.match(failed.dialog, /Kimi Code · Pro.*Statusunavailable/);
  assert.doesNotMatch(failed.dialog, /% used/);
});
