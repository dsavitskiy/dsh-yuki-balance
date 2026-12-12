import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeStartBalance } from '../host/cost-accounting.js';

test('start balance keeps each account amount and reading time', () => {
  const record = normalizeStartBalance({
    v: 1,
    kind: 'start-balance',
    sessionId: 'session-1',
    startedAt: 100,
    capturedAt: 200,
    account: 'openrouter',
    route: { provider: 'openrouter-fp8-flash', model: '@preset/fp8-flash' },
    balances: {
      openrouter: { amount: 15.689377, currency: 'USD', asOf: 150 },
      deepseek: { amount: '10.08', asOf: 160 },
      broken: { amount: 'not-a-number' },
    },
  });
  assert.equal(record.sessionId, 'session-1');
  assert.equal(record.account, 'openrouter');
  assert.deepEqual(record.route, { provider: 'openrouter-fp8-flash', model: '@preset/fp8-flash' });
  assert.deepEqual(record.balances.openrouter, { amount: 15.689377, currency: 'USD', asOf: 150 });
  assert.deepEqual(record.balances.deepseek, { amount: 10.08, currency: 'USD', asOf: 160 });
  assert.equal(record.balances.broken, undefined);
});

test('start balance rejects foreign or empty records', () => {
  assert.equal(normalizeStartBalance(null), null);
  assert.equal(normalizeStartBalance({ v: 2, kind: 'start-balance', balances: { a: { amount: 1 } } }), null);
  assert.equal(normalizeStartBalance({ v: 1, kind: 'message-cost', balances: { a: { amount: 1 } } }), null);
  assert.equal(normalizeStartBalance({ v: 1, kind: 'start-balance', balances: {} }), null);
  assert.equal(normalizeStartBalance({ v: 1, kind: 'start-balance', balances: { a: { amount: null } } }), null);
});
