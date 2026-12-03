import { randomUUID } from 'node:crypto';
import { connect, hashPassword } from './db.mjs';

const email = process.env.CRM_ADMIN_EMAIL?.trim().toLowerCase();
const password = process.env.CRM_ADMIN_PASSWORD;
if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || !password || password.length < 16 || password.length > 128) {
  throw new Error('Set CRM_ADMIN_EMAIL and a unique CRM_ADMIN_PASSWORD of 16–128 characters');
}
const db = await connect();
const result = await db.collection('users').updateOne(
  { _id: 'bootstrap-super-admin' },
  { $setOnInsert: { tenantId: randomUUID(), email, name: 'Super Admin', role: 'super-admin', passwordHash: await hashPassword(password) } },
  { upsert: true },
);
console.log(result.upsertedCount ? 'Super-admin created.' : 'Super-admin already exists.');
process.exit(0);
