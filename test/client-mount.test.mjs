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
