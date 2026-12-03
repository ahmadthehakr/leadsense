import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { connect } from '../db.mjs';
import { scoreLead } from '../metrics.mjs';

const [filename, ...flags] = process.argv.slice(2);
const tenantId = process.env.CRM_IMPORT_TENANT;
if (!filename || flags.some(flag => flag !== '--apply') || !tenantId) {
  throw new Error('Set CRM_IMPORT_TENANT and run: node scripts/import-leads.mjs reviewed.json [--apply]');
}
const row = z.object({
  externalId: z.string().trim().min(1).max(140),
  name: z.string().trim().min(1).max(120),
  email: z.union([z.email().max(254).transform(value => value.toLowerCase()), z.literal('')]).default(''),
  phone: z.string().regex(/^(?:[1-9][0-9]{6,14})?$/).default(''),
  source: z.string().trim().min(1).max(80),
  stage: z.enum(['new', 'qualified', 'won', 'lost']),
  value: z.number().min(0).max(1e12).default(0),
  notes: z.string().max(4000).default(''),
  expectedClose: z.union([z.iso.date(), z.literal('')]).default(''),
  createdAt: z.iso.datetime({ offset: true }),
  closedAt: z.iso.datetime({ offset: true }).optional(),
}).strict().refine(record => !record.closedAt || Date.parse(record.closedAt) >= Date.parse(record.createdAt));
const records = z.array(row).max(10000).safeParse(JSON.parse(await readFile(filename, 'utf8')));
if (!records.success) throw new Error('Invalid import: ' + records.error.issues.map(issue => issue.path.join('.') + ' ' + issue.message).join('; '));
const identities = new Set();
for (const record of records.data) {
  const identity = JSON.stringify([record.source, record.externalId]);
  if (identities.has(identity)) throw new Error('The reviewed export contains repeated source/ID pairs.');
  identities.add(identity);
}

if (!flags.includes('--apply')) {
  console.log('Validated', records.data.length, 'records. Use --apply to import.');
  process.exit(0);
}
const db = await connect();
if (!await db.collection('users').findOne({ tenantId })) throw new Error('No workspace matches the import tenant ID.');
const leads = db.collection('leads');
let inserted = 0;
for (const { createdAt, closedAt, ...input } of records.data) {
  const record = { ...input, ...scoreLead(input), _id: randomUUID(), tenantId,
    createdAt: new Date(createdAt), closedAt: closedAt ? new Date(closedAt) : null, version: 0, assignee: '' };
  const result = await leads.updateOne({ tenantId, source: input.source, externalId: input.externalId },
    { $setOnInsert: record }, { upsert: true });
  inserted += result.upsertedCount;
}
console.log('Inserted', inserted, 'records. Existing records kept:', records.data.length - inserted);
process.exit(0);

