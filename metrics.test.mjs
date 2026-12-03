import { test } from 'node:test';
import assert from 'node:assert/strict';
import { analytics, duplicates, responseStats, scoreLead, tiers } from './metrics.mjs';

test('rules produce an explainable score and ordered tiers', () => {
  const result = scoreLead({ email: 'record@example.test', phone: '923001234567', value: 100, expectedClose: '2026-12-15', stage: 'qualified' });
  assert.equal(result.score, 100);
  assert.equal(result.reasons.reduce((total, reason) => total + reason.weight, 0), 100);
  assert.deepEqual([75, 74, 45, 44].map(tiers), ['High', 'Medium', 'Medium', 'Low']);
});

test('duplicate groups retain every record and ignore blank contact fields', () => {
  const records = [{ email: 'x@example.test' }, { email: 'x@example.test', phone: '123' }, { phone: '123' }, {}, {}];
  assert.deepEqual(duplicates(records).map(([key, list]) => [key, list.length]), [['Email: x@example.test', 2], ['Phone: 123', 2]]);
});

test('closed records do not inflate open value or sales forecast', () => {
  const now = Date.parse('2026-12-03T12:00:00Z');
  const data = analytics([
    { stage: 'won', value: 800, source: 'Referral' },
    { stage: 'lost', value: 600, source: 'Other' },
    { stage: 'qualified', value: 200, source: 'Referral', expectedClose: '2026-12-15' },
    { stage: 'new', value: 100, source: 'Other', expectedClose: '2027-01-20' },
  ], now);
  assert.equal(data.revenue, 800);
  assert.equal(data.pipeline, 300);
  assert.equal(data.conversion, 50);
  assert.ok(Math.abs(data.forecast - 110) < 0.001);
});

test('response windows are inclusive and actual responders get credit', () => {
  const createdAt = new Date('2026-12-01T00:00:00Z');
  const now = Date.parse('2026-12-03T00:00:01Z');
  const records = [
    { createdAt, assignee: 'a', firstResponseBy: 'b', firstResponseAt: new Date('2026-12-02T00:00:00Z') },
    { createdAt, assignee: 'a' },
  ];
  assert.deepEqual(responseStats(records, [{ id: 'a', name: 'A' }, { id: 'b', name: 'B' }], now), [
    { name: 'A', total: 1, responded: 0, within24: 0, within48: 0, overdue24: 1, overdue48: 1 },
    { name: 'B', total: 1, responded: 1, within24: 1, within48: 1, overdue24: 0, overdue48: 0 },
  ]);
});

