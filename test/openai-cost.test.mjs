import test from 'node:test';
import assert from 'node:assert/strict';
import { createCostRuntime } from '../host/cost-accounting.js';
import { openAiApiPriceAt } from '../host/cost-model.js';

test('historical unpriced OpenAI API message is costed in memory and attributed to its account', async () => {
  const completedAt = Date.parse('2026-12-25T16:03:08.208Z');
  const record = {
    v: 1,
    kind: 'message',
    messageId: 'm1',
    messageSeq: 1,
    turn: 1,
    step: 1,
    provider: 'openai-api',
    model: 'gpt-6-luna',
    account: null,
    usage: { inputTokens: 3, outputTokens: 31, cacheReadTokens: 0, cacheWriteTokens: 52174 },
    startedAt: completedAt - 1000,
    completedAt,
    responseId: null,
    computed: null,
    reported: null,
    charged: 0,
    currency: 'USD',
    method: 'unpriced',
    confidence: 'unpriced',
    pricing: null,
    revision: 1,
    recordedAt: completedAt + 1,
    backfill: false,
  };
  const events = [{ seq: 0, time: completedAt, type: 'plugin:provider-budget/message-cost', data: record, ignorable: true }];
  const accounts = { 'openai-api': { kind: 'openai-api' } };
  const config = {
    accounts,
    routes: { 'openai-api': 'openai-api' },
    prices: {},
    recordCosts: false,
    repriceUnpriced: true,
  };
  const runtime = {
    state: { accounts: {} },
    accountForProvider: (provider) => (provider === 'openai-api' ? 'openai-api' : null),
    priceForRoute: (route, accountId, at) =>
      accountId === 'openai-api' ? openAiApiPriceAt(route.model, at) : null,
  };
  const ctx = {
    get(name) {
      if (name !== 'sessionQuery') return undefined;
      return { readSession: async (id) => ({ inheritedEventCount: 0, session: { id }, events }) };
    },
    on() {},
    logger: { warn() {} },
  };
  const cost = createCostRuntime(ctx, config, runtime, {});
  try {
    const snapshot = await cost.snapshot('session-openai-test');
    assert.equal(snapshot.own.messages, 1);
    assert.equal(snapshot.own.unpriced, 0);
    assert.equal(snapshot.own.total, 0.006538);
    assert.deepEqual(snapshot.own.accounts, ['openai-api']);
    assert.equal(snapshot.own.byRoute[0].provider, 'openai-api');
    assert.equal(snapshot.own.byRoute[0].model, 'gpt-6-luna');
    assert.equal(snapshot.own.byRoute[0].account, 'openai-api');
  } finally {
    cost.dispose();
  }
});

test('Kimi membership stays unpriced even when the same model has an API price', async () => {
  const events = ['kimi-plan', 'moonshot'].map((provider, seq) => ({
    seq, time: 100 + seq, type: 'plugin:provider-budget/message-cost', ignorable: true,
    data: {
      v: 1, kind: 'message', messageId: 'message-' + seq, messageSeq: seq + 1,
      turn: 1, step: seq + 1, provider, model: 'k3.1-pro', account: null,
      usage: { inputTokens: 1000, outputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 0 },
      startedAt: 90, completedAt: 100 + seq, responseId: null, computed: null,
      reported: null, charged: 0, currency: 'USD', method: 'unpriced', confidence: 'unpriced',
      pricing: null, revision: 1, recordedAt: 101 + seq, backfill: false,
    },
  }));
  const config = {
    accounts: {}, routes: {}, prices: { 'k3.1-pro': { prompt: 1, completion: 2 } },
    recordCosts: false, repriceUnpriced: true,
  };
  const ctx = {
    get: name => name === 'sessionQuery'
      ? { readSession: async id => ({ inheritedEventCount: 0, session: { id }, events }) }
      : undefined,
    on() {}, logger: { warn() {} },
  };
  const runtime = { state: { accounts: {} }, accountForProvider: () => null, priceForRoute: () => null };
  const cost = createCostRuntime(ctx, config, runtime, {});
  try {
    const { own } = await cost.snapshot('mixed-billing');
    assert.equal(own.messages, 2);
    assert.equal(own.byRoute.find(r => r.provider === 'kimi-plan').unpriced, 1);
    assert.equal(own.total, 0.0012);
    assert.equal(own.byRoute.find(r => r.provider === 'kimi-plan').total, 0);
    assert.equal(own.byRoute.find(r => r.provider === 'moonshot').total, 0.0012);
  } finally {
    cost.dispose();
  }
});
