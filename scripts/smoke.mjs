import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { MongoClient } from 'mongodb';
import { hashPassword } from '../db.mjs';

const uri = process.env.MONGODB_URI;
if (!uri || !/^mongodb:\/\/(?:localhost|127\.0\.0\.1):\d+$/.test(uri)) {
  throw new Error('Use a disposable local MongoDB instance for this test.');
}
const origin = 'http://localhost:33817';
const password = randomBytes(24).toString('hex');
const env = { ...process.env, APP_ORIGIN: origin, PORT: '33817',
  MONGODB_DB: 'leadsense_verify_' + randomUUID().replaceAll('-', ''),
  CRM_ADMIN_EMAIL: 'admin@example.test', CRM_ADMIN_PASSWORD: password,
  CRM_INGEST_KEY: randomBytes(24).toString('hex'),
  META_APP_SECRET: randomBytes(24).toString('hex'),
  META_VERIFY_TOKEN: randomBytes(24).toString('hex'),
  META_PAGE_TOKEN: 'unused-test-token', META_PAGE_ID: '42', META_GRAPH_VERSION: 'v25.0',
};
const client = new MongoClient(uri);
let server;
let cookie = '';

async function request(path, status, method = 'GET', body, session = cookie) {
  const isImage = body instanceof Uint8Array;
  const response = await fetch(origin + '/api/' + path, {
    method, headers: { Origin: origin, Cookie: session,
      ...(body ? { 'Content-Type': isImage ? 'image/png' : 'application/json' } : {}) },
    body: body ? (isImage ? body : JSON.stringify(body)) : undefined,
  });
  assert.equal(response.status, status, path);
  return response;
}

async function login(email, secret) {
  const response = await request('login', 200, 'POST', { email, password: secret }, '');
  const value = response.headers.get('set-cookie');
  assert.match(value, /HttpOnly/i);
  assert.match(value, /SameSite=Strict/i);
  return value.split(';')[0];
}

try {
  const bootstrap = spawn(process.execPath, ['bootstrap.mjs'], { env, stdio: 'inherit' });
  assert.equal((await once(bootstrap, 'exit'))[0], 0);
  await client.connect();
  env.CRM_INGEST_TENANT = (await client.db(env.MONGODB_DB).collection('users').findOne({ _id: 'bootstrap-super-admin' })).tenantId;
  server = spawn(process.execPath, ['server.mjs'], { env, stdio: 'inherit' });
  for (let attempt = 0; attempt < 180; attempt++) {
    if (server.exitCode !== null) throw new Error('CRM server exited: ' + server.exitCode);
    const health = await fetch(origin + '/api/health').catch(() => null);
    if (health?.ok) break;
    await delay(250);
  }
  const health = await request('health', 200);
  assert.equal(health.headers.get('x-content-type-options'), 'nosniff');
  assert.match(health.headers.get('content-security-policy'), /frame-ancestors 'self'/);
  assert.equal(health.headers.get('cache-control'), 'no-store');
  const home = await fetch(origin);
  assert.equal(home.status, 200);
  assert.match(await home.text(), /LeadSense CRM/);
  await request('leads', 401);
  await request('login', 401, 'POST', { email: env.CRM_ADMIN_EMAIL, password: 'wrong password' }, '');
  cookie = await login(env.CRM_ADMIN_EMAIL, env.CRM_ADMIN_PASSWORD);
  const overview = await (await request('overview', 200)).json();
  assert.equal(overview.total, 0);
  const query = new URLSearchParams({
    'hub.mode': 'subscribe', 'hub.verify_token': env.META_VERIFY_TOKEN, 'hub.challenge': '123456',
  });
  const verification = await request('integrations/meta?' + query, 200, 'GET', undefined, '');
  assert.equal(await verification.text(), '123456');
  const webhookBody = JSON.stringify({ object: 'page', entry: [] });
  const signature = 'sha256=' + createHmac('sha256', env.META_APP_SECRET).update(webhookBody).digest('hex');
  const webhook = signature => fetch(origin + '/api/integrations/meta', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Hub-Signature-256': signature }, body: webhookBody,
  });
  assert.equal((await webhook('invalid')).status, 401);
  assert.equal((await webhook(signature)).status, 200);
  for (const status of [201, 200]) {
    const ingest = await fetch(origin + '/api/ingest', { method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + env.CRM_INGEST_KEY },
      body: JSON.stringify({ externalId: 'test-1', source: 'Automation', name: 'Automated intake' }),
    });
    assert.equal(ingest.status, status);
  }
  const staffPassword = randomBytes(24).toString('hex');
  const staffEmail = 'agent@example.test';
  const staff = await (await request('team', 201, 'POST', { name: 'Agent', email: staffEmail, password: staffPassword, role: 'staff' })).json();
  const staffCookie = await login(staffEmail, staffPassword);
  await request('admin', 403, 'GET', undefined, staffCookie);
  const data = { name: 'Verification lead', email: 'lead@example.test', source: 'Referral', assignee: staff.id };
  const lead = await (await request('leads', 201, 'POST', data)).json();
  await request('leads', 201, 'POST', { ...data, name: 'Second lead' });
  const forbiddenOrigin = await fetch(origin + '/api/leads', {
    method: 'POST',
    headers: { Origin: 'https://other.example', Cookie: cookie, 'Content-Type': 'application/json' },
    body: JSON.stringify(data),
  });
  assert.equal(forbiddenOrigin.status, 403);
  await request('leads', 400, 'POST', { ...data, value: -1 });
  const outsiderEmail = 'outsider@example.test';
  const outsiderPassword = randomBytes(24).toString('hex');
  await client.db(env.MONGODB_DB).collection('users').insertOne({
    _id: randomUUID(), tenantId: randomUUID(), email: outsiderEmail, name: 'Other workspace',
    role: 'admin', passwordHash: await hashPassword(outsiderPassword),
  });
  const outsiderCookie = await login(outsiderEmail, outsiderPassword);
  const outsiderLeads = await (await request('leads', 200, 'GET', undefined, outsiderCookie)).json();
  assert.deepEqual(outsiderLeads.items, []);
  await request('leads/' + lead.id, 404, 'GET', undefined, outsiderCookie);
  await request('leads/' + lead.id, 404, 'PUT', { ...data, version: 0 }, outsiderCookie);
  await request('leads/' + lead.id + '/response', 409, 'POST', undefined, outsiderCookie);
  const groups = await (await request('duplicates', 200)).json();
  assert.equal(groups[0][1].length, 2);
  await request('leads/' + lead.id + '/response', 204, 'POST', undefined, staffCookie);
  await request('leads/' + lead.id + '/response', 409, 'POST', undefined, staffCookie);
  const report = await (await request('admin', 200)).json();
  assert.equal(report.response.find(row => row.name === 'Agent').within24, 1);
  await request('leads/' + lead.id, 200, 'PUT', { ...data, version: 0, notes: 'Recorded' });
  await request('leads/' + lead.id, 409, 'PUT', { ...data, version: 0 });
  const expectedClose = new Date(Date.now() + 7 * 86400000).toISOString().slice(0, 10);
  await request('leads', 201, 'POST', { ...data, name: 'High priority', phone: '+923001234567',
    expectedClose, value: 200, stage: 'qualified' });
  await request('leads', 201, 'POST', { ...data, name: 'Won', value: 800, stage: 'won' });
  for (const period of ['Daily', 'Weekly', 'Monthly', 'Yearly']) {
    const dashboard = await (await request('overview?period=' + period, 200)).json();
    assert.equal(dashboard.total, 5);
    assert.equal(dashboard.attention[0].tier, 'High');
    assert.equal(dashboard.attention[0].score, 100);
    const point = dashboard.history.at(-1);
    assert.equal(point.revenue, 800);
    assert.equal(point.active, 4);
    assert.equal(point.conversion, 100);
    assert.equal(point.pipeline, 200);
  }
  const reporting = await (await request('admin', 200)).json();
  assert.ok(Math.abs(reporting.forecast - 110) < 0.001);
  assert.equal(Object.fromEntries(reporting.sources).Referral, 4);
  await request('me/avatar', 415, 'PUT', Buffer.from('invalid'));
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==', 'base64');
  await request('me/avatar', 204, 'PUT', png);
  const image = await request('me/avatar', 200);
  assert.equal(image.headers.get('content-type'), 'image/png');
  await request('logout', 204, 'POST');
  await request('me', 401);
  const oldSession = await login(env.CRM_ADMIN_EMAIL, env.CRM_ADMIN_PASSWORD);
  const newPassword = randomBytes(24).toString('hex');
  await request('me/password', 204, 'PUT', { current: env.CRM_ADMIN_PASSWORD, password: newPassword }, oldSession);
  await request('me', 401, 'GET', undefined, oldSession);
  await login(env.CRM_ADMIN_EMAIL, newPassword);
  console.log('CRM smoke check passed.');
} finally {
  if (server && server.exitCode === null) {
    const exited = once(server, 'exit');
    server.kill();
    await exited;
  }
  await client.connect();
  await client.db(env.MONGODB_DB).dropDatabase();
  await client.close();
}


