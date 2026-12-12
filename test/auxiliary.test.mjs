import test from 'node:test';
import assert from 'node:assert/strict';
import { isMetadataCall } from '../host/cost-accounting.js';

test('a session-title call is metadata, a compaction call is chat work', () => {
  assert.equal(isMetadataCall('session-title'), true);
  assert.equal(isMetadataCall('compaction'), false);
  assert.equal(isMetadataCall(undefined), false);
  assert.equal(isMetadataCall(''), false);
});
