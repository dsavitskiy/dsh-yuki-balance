import test from 'node:test';
import assert from 'node:assert/strict';
import {
  catalogCandidates,
  chooseCharged,
  computeCost,
  deepSeekPriceAt,
  deepSeekWindow,
  effectivePricing,
  isDeepSeekPeak,
  normalizeUsage,
  moonshotPriceAt,
  openAiApiPriceAt,
  perMillionFromPricing,
  selectPresetEndpoint,
  zaiPriceAt,
} from '../host/cost-model.js';

const usage = { inputTokens: 1117, outputTokens: 1026, cacheReadTokens: 25088, cacheWriteTokens: 0 };
const monday = (hour, minute = 0) => Date.UTC(2026, 10, 9, hour, minute);
const sunday = (hour, minute = 0) => Date.UTC(2026, 10, 8, hour, minute);

test('DeepSeek peak boundaries', () => {
  assert.equal(isDeepSeekPeak(monday(0, 59)), false);
  assert.equal(isDeepSeekPeak(monday(1, 0)), true);
  assert.equal(isDeepSeekPeak(monday(3, 59)), true);
  assert.equal(isDeepSeekPeak(monday(4, 0)), false);
  assert.equal(isDeepSeekPeak(monday(5, 59)), false);
  assert.equal(isDeepSeekPeak(monday(6, 0)), true);
  assert.equal(isDeepSeekPeak(monday(9, 59)), true);
  assert.equal(isDeepSeekPeak(monday(10, 0)), false);
  assert.equal(isDeepSeekPeak(sunday(2, 0)), false);
});

test('DeepSeek prices for both models and windows', () => {
  const flashPeak = deepSeekPriceAt('deepseek-flash', monday(2));
  const flashOff = deepSeekPriceAt('deepseek-flash', monday(10));
  const proPeak = deepSeekPriceAt('deepseek-v4-pro', monday(2));
  const proOff = deepSeekPriceAt('deepseek-v4-pro', monday(10));
  assert.equal(flashPeak.source, 'deepseek-peak');
  assert.equal(flashOff.source, 'deepseek-off-peak');
  assert.deepEqual(flashPeak.perMillion, { prompt: 0.3, completion: 1.2, cacheRead: 0.006, cacheWrite: 0.3 });
  assert.deepEqual(flashOff.perMillion, { prompt: 0.15, completion: 0.6, cacheRead: 0.003, cacheWrite: 0.15 });
  assert.deepEqual(proPeak.perMillion, { prompt: 1.32, completion: 3.96, cacheRead: 0.044, cacheWrite: 1.32 });
  assert.deepEqual(proOff.perMillion, { prompt: 0.66, completion: 1.98, cacheRead: 0.022, cacheWrite: 0.66 });
});

test('four-bucket cost and cache fallbacks', () => {
  const peak = deepSeekPriceAt('deepseek-flash', monday(2));
  assert.ok(Math.abs(computeCost(usage, peak.perMillion) - 0.001716828) < 1e-12);
  // Without a cache-read rate the prompt rate is the conservative fallback,
  // so the same buckets cost more than the table's discounted cache rate.
  assert.ok(computeCost(usage, { prompt: 0.3, completion: 1.2 }) > 0.001716828);
  assert.equal(computeCost(null, peak.perMillion), null);
  assert.deepEqual(normalizeUsage({ inputTokens: 1 }), { inputTokens: 1, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 });
});

test('DeepSeek window crossing takes peak', () => {
  assert.deepEqual(deepSeekWindow(monday(3, 59), monday(4, 0)), { window: 'peak', basis: 'conservative' });
  assert.deepEqual(deepSeekWindow(monday(10, 0), monday(10, 1)), { window: 'off-peak', basis: 'completion' });
});

test('direct Z.AI prices the published table, not an OpenRouter endpoint', () => {
  const price = zaiPriceAt('glm-5.3', monday(2));
  assert.equal(price.source, 'zai-published');
  assert.deepEqual(price.perMillion, { prompt: 1.4, completion: 4.4, cacheRead: 0.26, cacheWrite: 0 });
  assert.deepEqual(zaiPriceAt('glm-5.3-flash').perMillion, {
    prompt: 0.15,
    completion: 0.5,
    cacheRead: 0.03,
    cacheWrite: 0,
  });
  assert.deepEqual(zaiPriceAt('glm-5.4').perMillion, { prompt: 1.4, completion: 4.4, cacheRead: 0.26, cacheWrite: 0 });
  // An unpublished id stays unpriced: never guessed from another route.
  assert.equal(zaiPriceAt('unknown'), null);
});

test('Kimi published prices price the direct Moonshot route', () => {
  const k26 = moonshotPriceAt('kimi-k2.6', monday(2));
  assert.equal(k26.source, 'moonshot-published');
  assert.deepEqual(k26.perMillion, { prompt: 0.95, completion: 4, cacheRead: 0.16, cacheWrite: 0 });
  assert.deepEqual(moonshotPriceAt('kimi-k3').perMillion, { prompt: 3, completion: 15, cacheRead: 0.3, cacheWrite: 3 });
  assert.deepEqual(moonshotPriceAt('kimi-k3.1-pro-highspeed').perMillion, {
    prompt: 4,
    completion: 20,
    cacheRead: 0.2,
    cacheWrite: 4,
  });
  // An unlisted id is unpriced, never guessed from a neighbouring model.
  assert.equal(moonshotPriceAt('kimi-k4'), null);
  // 1M input + 1M output on kimi-k2.6 is $0.95 + $4.00.
  assert.equal(computeCost({ inputTokens: 1_000_000, outputTokens: 1_000_000 }, k26.perMillion), 4.95);
});

test('paid OpenAI API list prices price Astra and Luna, never the ChatGPT plan', () => {
  const astra = openAiApiPriceAt('gpt-6.3-astra', monday(2));
  assert.equal(astra.source, 'openai-api-published');
  assert.deepEqual(astra.perMillion, { prompt: 8, completion: 40, cacheRead: 0.4, cacheWrite: 10 });
  const luna = openAiApiPriceAt('gpt-6-luna', monday(2));
  assert.equal(luna.source, 'openai-api-published');
  assert.deepEqual(luna.perMillion, { prompt: 0.1, completion: 0.5, cacheRead: 0.01, cacheWrite: 0.125 });
  assert.equal(computeCost({ inputTokens: 1_000_000, outputTokens: 1_000_000 }, astra.perMillion), 48);
  assert.equal(computeCost({ inputTokens: 1_000_000, outputTokens: 1_000_000 }, luna.perMillion), 0.6);
  // The first live GPT-6 Luna test message: 3 uncached input, 31 output,
  // 52,174 cache-write tokens. $0.00653755 rounds to micro-dollars.
  const testUsage = { inputTokens: 3, outputTokens: 31, cacheReadTokens: 0, cacheWriteTokens: 52174 };
  assert.ok(Math.abs(computeCost(testUsage, luna.perMillion) - 0.00653755) < 1e-12);
  assert.equal(openAiApiPriceAt('gpt-6-sol'), null);
  assert.equal(openAiApiPriceAt('unknown'), null);
});

test('reported actual wins and computed is the fallback', () => {
  assert.deepEqual(chooseCharged({ computed: 0.001, reported: 0.002 }), { charged: 0.002, confidence: 'exact', method: 'reported' });
  assert.deepEqual(chooseCharged({ computed: 0.002, reported: 0.001 }), { charged: 0.001, confidence: 'exact', method: 'reported' });
  assert.deepEqual(chooseCharged({ computed: 0.002, reported: 0.001, conservativeMax: true }), { charged: 0.002, confidence: 'calculated', method: 'conservative-max' });
  assert.deepEqual(chooseCharged({ computed: 0.002, reported: null }), { charged: 0.002, confidence: 'calculated', method: 'list-price' });
  assert.deepEqual(chooseCharged({ computed: null, reported: null }), { charged: 0, confidence: 'unpriced', method: 'unpriced' });
});

test('OpenRouter overrides accept hour and hundredth-hour bounds', () => {
  const pricing = {
    prompt: '0.00000001',
    completion: '0.00000002',
    input_cache_read: '0.000000001',
    overrides: [{ utc_start: 400, utc_end: 600, prompt: '0.00000003' }],
  };
  const price = effectivePricing(pricing, Date.UTC(2026, 10, 9, 5, 0, 0));
  assert.equal(price.prompt, 3e-8);
  assert.equal(price.completion, 2e-8);
  assert.equal(price.cacheRead, 1e-9);
});

test('catalog candidates strip routing suffixes', () => {
  assert.deepEqual(catalogCandidates('deepseek/deepseek-v4.1-flash-1017:floor'), [
    'deepseek/deepseek-v4.1-flash-1017:floor',
    'deepseek/deepseek-v4.1-flash-1017',
  ]);
});

test('catalog endpoint pricing converts to per-million USD', () => {
  const perMillion = perMillionFromPricing({
    prompt: '0.000001051',
    completion: '0.000004902',
    input_cache_read: '0.000000213',
  });
  assert.deepEqual(perMillion, { prompt: 1.051, completion: 4.902, cacheRead: 0.213, cacheWrite: null });
  assert.equal(perMillionFromPricing({ input_cache_read: '0.0000001' }), null);
  assert.equal(perMillionFromPricing(null), null);
});

test('a preset prices the endpoint it pins first', () => {
  const endpoints = [
    { provider_name: 'Z.AI', quantization: 'fp8', pricing: { prompt: '0.0000014', completion: '0.0000044' } },
    { provider_name: 'Morph', quantization: 'fp8', pricing: { prompt: '0.000001051', completion: '0.000004902' } },
    { provider_name: 'Morph', quantization: 'nvfp4', pricing: { prompt: '0.0000099', completion: '0.0000099' } },
  ];
  const pin = selectPresetEndpoint(
    { order: ['morph', 'z-ai'], quantizations: ['fp8', 'nvfp4'] },
    endpoints,
  );
  assert.deepEqual(pin, { provider: 'Morph', perMillion: { prompt: 1.051, completion: 4.902, cacheRead: null, cacheWrite: null } });
  // The quantization filter keeps a same-provider different-quantization entry
  // from standing in for the pinned one.
  assert.equal(selectPresetEndpoint({ order: ['z-ai'] }, endpoints).provider, 'Z.AI');
  // No order falls back to `only`; an unknown provider yields nothing.
  assert.equal(selectPresetEndpoint({ only: ['mistral'] }, endpoints), null);
  assert.equal(selectPresetEndpoint({ order: [] }, endpoints), null);
});
