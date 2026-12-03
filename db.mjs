import { MongoClient } from 'mongodb';
import { randomBytes, scrypt as derive, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';

const scrypt = promisify(derive);

export async function connect() {
  if (!process.env.MONGODB_URI) throw new Error('MONGODB_URI is required');
  const client = new MongoClient(process.env.MONGODB_URI);
  await client.connect();
  const db = client.db(process.env.MONGODB_DB || 'leadsense');
  await Promise.all([
    db.collection('users').createIndex({ email: 1 }, { unique: true }),
    db.collection('sessions').createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 }),
    db.collection('limits').createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 }),
    db.collection('leads').createIndex({ tenantId: 1, createdAt: -1 }),
    db.collection('leads').createIndex({ tenantId: 1, source: 1, externalId: 1 },
      { unique: true, partialFilterExpression: { externalId: { $type: 'string' } } }),
  ]);
  return db;
}

export async function hashPassword(password, salt = randomBytes(16).toString('hex')) {
  const key = await scrypt(password, salt, 64);
  return salt + ':' + key.toString('hex');
}

export async function verifyPassword(password, stored) {
  const hash = await hashPassword(password, stored?.split(':')[0] || 'unknown-account');
  return !!stored && timingSafeEqual(Buffer.from(hash), Buffer.from(stored));
}
