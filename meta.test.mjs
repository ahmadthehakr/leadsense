import { createHmac } from 'node:crypto';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { validMetaSignature, metaLeadIds } from './meta.mjs';

test('only a matching signature over the raw payload is accepted', () => {
  const raw = Buffer.from('{"object":"page"}');
  const signature = 'sha256=' + createHmac('sha256', 'test-secret').update(raw).digest('hex');
  assert.equal(validMetaSignature('test-secret', raw, signature), true);
  assert.equal(validMetaSignature('test-secret', Buffer.from('{}'), signature), false);
  assert.equal(validMetaSignature('test-secret', raw, 'sha256=bad'), false);
});

test('only configured page lead IDs are accepted and repeats collapse', () => {
  const lead = leadgen_id => ({ field: 'leadgen', value: { leadgen_id } });
  assert.deepEqual(metaLeadIds({ object: 'page', entry: [
    { id: '42', changes: [lead('123'), lead('123'), lead('../unexpected')] },
    { id: '99', changes: [lead('456')] },
  ] }, '42'), ['123']);
});

