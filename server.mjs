import express from 'express';
import helmet from 'helmet';
import { z } from 'zod';
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { validMetaSignature, metaLeadIds, fetchMetaLead } from './meta.mjs';
import { connect, hashPassword, verifyPassword } from './db.mjs';
import { scoreLead, tiers, duplicates, analytics, responseStats } from './metrics.mjs';

const origin = new URL(process.env.APP_ORIGIN || 'http://localhost:3000');
if (origin.protocol !== 'https:' && origin.hostname !== 'localhost') throw new Error('APP_ORIGIN must use HTTPS');
const timeZone = process.env.CRM_TIME_ZONE || 'Asia/Karachi';
const dayFormat = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' });
const db = await connect();
const users = db.collection('users');
const leads = db.collection('leads');
const sessions = db.collection('sessions');
const limits = db.collection('limits');
const app = express();
const dist = fileURLToPath(new URL('./dist/', import.meta.url));
const secure = origin.protocol === 'https:';
const sessionName = secure ? '__Host-leadsense' : 'leadsense';
const cookieOptions = { httpOnly: true, sameSite: 'strict', secure, path: '/' };
const digest = value => createHash('sha256').update(value).digest('hex');
const userView = ({ _id, name, role, email }) => ({ id: _id, name, role, email });
const leadView = ({ _id, tenantId, ...lead }) => ({ ...lead, id: _id, tier: tiers(lead.score) });
const admin = user => ['admin', 'super-admin'].includes(user.role);
const fail = (res, status, error) => res.status(status).json({ error });

app.disable('x-powered-by');
app.use(helmet({ contentSecurityPolicy: { directives: { imgSrc: ["'self'", 'blob:'], styleSrc: ["'self'", "'unsafe-inline'"], upgradeInsecureRequests: secure ? [] : null } } }));
app.use('/api', (req, res, next) => {
  res.set('Cache-Control', 'no-store');
  if (['GET', 'HEAD'].includes(req.method) || ['/ingest', '/integrations/meta'].includes(req.path) || req.get('origin') === origin.origin) return next();
  return fail(res, 403, 'Request origin rejected');
});
const parseJson = express.json({ limit: '96kb' });
app.use('/api', (req, res, next) => req.path === '/integrations/meta' ? next() : parseJson(req, res, next));

const email = z.email().max(254).transform(value => value.toLowerCase());
const password = z.string().min(16).max(128);
const sessionToken = req => /(?:^|;\s*)(?:__Host-)?leadsense=([a-f0-9]{64})(?:;|$)/.exec(req.headers.cookie || '')?.[1];

app.get('/api/health', async (_req, res) => {
  await db.command({ ping: 1 });
  res.json({ status: 'ok' });
});

app.post('/api/login', async (req, res) => {
  const payload = z.object({ email, password: z.string().min(1).max(128) }).parse(req.body);
  const bucket = Math.floor(Date.now() / 900000);
  for (const key of ['login:global', 'login:' + digest(payload.email)]) {
    const limit = await limits.findOneAndUpdate({ _id: key + ':' + bucket },
      { $inc: { count: 1 }, $setOnInsert: { expiresAt: new Date((bucket + 2) * 900000) } },
      { upsert: true, returnDocument: 'after' });
    if (limit.count > (key === 'login:global' ? 250 : 12)) return fail(res, 429, 'Try again in 15 minutes');
  }
  const user = await users.findOne({ email: payload.email });
  if (!await verifyPassword(payload.password, user?.passwordHash)) return fail(res, 401, 'Invalid email or password');
  const token = randomBytes(32).toString('hex');
  const expiresAt = new Date(Date.now() + 8 * 3600000);
  await sessions.insertOne({ _id: digest(token), userId: user._id, expiresAt });
  res.cookie(sessionName, token, { ...cookieOptions, expires: expiresAt }).json(userView(user));
});

const leadInput = z.object({
  name: z.string().trim().min(1).max(120),
  email: z.union([email, z.literal('')]).default(''),
  phone: z.string().trim().max(35).regex(/^[+\d().\s-]*$/).transform(value => {
    const digits = value.replace(/\D/g, '');
    return digits.startsWith('00') ? digits.slice(2) : digits;
  }).pipe(z.union([z.string().min(7).max(15), z.literal('')])).default(''),
  source: z.string().trim().min(1).max(80),
  value: z.number().min(0).max(1e12).default(0),
  stage: z.enum(['new', 'qualified', 'won', 'lost']).default('new'),
  expectedClose: z.union([z.iso.date(), z.literal('')]).default(''),
  assignee: z.string().max(80).default(''),
  notes: z.string().max(4000).default(''),
});
const stageIsClosed = stage => ['won', 'lost'].includes(stage);
const byTenant = req => ({ tenantId: req.user.tenantId });

app.post('/api/ingest', async (req, res) => {
  const key = process.env.CRM_INGEST_KEY;
  const tenantId = process.env.CRM_INGEST_TENANT;
  if (!key || key.length < 32 || !tenantId) return fail(res, 503, 'Integration is disabled');
  const { timingSafeEqual } = await import('node:crypto');
  if (!timingSafeEqual(Buffer.from(digest(req.get('authorization') || '')), Buffer.from(digest('Bearer ' + key)))) return fail(res, 401, 'Invalid integration credentials');
  const { externalId, modelScore, ...input } = leadInput.omit({ assignee: true, stage: true }).extend({
    externalId: z.string().min(1).max(140),
    modelScore: z.number().int().min(0).max(100).optional(),
  }).parse(req.body);
  const created = await upsertInboundLead(tenantId, externalId, input, new Date(), modelScore);
  res.status(created ? 201 : 200).json({ created });
});

async function upsertInboundLead(tenantId, externalId, input, createdAt, modelScore) {
  const data = { ...input, stage: 'new', assignee: '' };
  const scored = scoreLead(data, modelScore);
  const identity = { tenantId, source: input.source, externalId };
  try {
    const result = await leads.updateOne(identity, {
      $setOnInsert: { ...data, ...scored, ...(modelScore === undefined ? {} : { modelScore }), ...identity, _id: randomUUID(), createdAt },
    }, { upsert: true });
    return !!result.upsertedCount;
  } catch (error) {
    if (error.code === 11000 && await leads.findOne(identity, { projection: { _id: 1 } })) return false;
    throw error;
  }
}

const equalSecrets = (a, b) => timingSafeEqual(Buffer.from(digest(a)), Buffer.from(digest(b)));
const meta = {
  secret: process.env.META_APP_SECRET, verifyToken: process.env.META_VERIFY_TOKEN, token: process.env.META_PAGE_TOKEN,
  pageId: process.env.META_PAGE_ID, version: process.env.META_GRAPH_VERSION, tenantId: process.env.CRM_INGEST_TENANT,
};
const metaEnabled = Object.values(meta).every(Boolean) && /^v[0-9]+\.[0-9]+$/.test(meta.version);

app.get('/api/integrations/meta', (req, res) => {
  if (!metaEnabled) return fail(res, 503, 'Integration is disabled');
  const mode = req.query['hub.mode'];
  const token = req.query['hub.verify_token'];
  const challenge = req.query['hub.challenge'];
  if (mode !== 'subscribe' || typeof token !== 'string' || typeof challenge !== 'string' || !equalSecrets(token, meta.verifyToken)) {
    return fail(res, 403, 'Verification rejected');
  }
  res.type('text/plain').send(challenge);
});

app.post('/api/integrations/meta', express.raw({ type: 'application/json', limit: '96kb' }), async (req, res) => {
  if (!metaEnabled) return fail(res, 503, 'Integration is disabled');
  if (!validMetaSignature(meta.secret, req.body, req.get('x-hub-signature-256'))) return fail(res, 401, 'Invalid webhook signature');
  let payload;
  try { payload = JSON.parse(req.body.toString('utf8')); }
  catch { return fail(res, 400, 'Malformed webhook'); }
  const ids = metaLeadIds(payload, meta.pageId);
  if (ids.length > 50) return fail(res, 413, 'Webhook exceeds supported batch size');
  for (const externalId of ids) {
    if (await leads.findOne({ tenantId: meta.tenantId, source: 'Meta Lead Ads', externalId }, { projection: { _id: 1 } })) continue;
    const record = await fetchMetaLead(meta, externalId);
    const verifiedEmail = email.safeParse(record.email);
    const validPhone = leadInput.shape.phone.safeParse(record.phone);
    const input = leadInput.parse({ name: record.name, source: 'Meta Lead Ads',
      email: verifiedEmail.success ? verifiedEmail.data : '',
      phone: validPhone.success ? validPhone.data : '' });
    await upsertInboundLead(meta.tenantId, externalId, input, record.createdAt);
  }
  res.sendStatus(200);
});

app.use('/api', async (req, res, next) => {
  const token = sessionToken(req);
  const session = token && await sessions.findOne({ _id: digest(token), expiresAt: { $gt: new Date() } });
  const user = session && await users.findOne({ _id: session.userId });
  if (!user) return fail(res, 401, 'Sign in to continue');
  req.user = user;
  next();
});

app.post('/api/logout', async (req, res) => {
  await sessions.deleteOne({ _id: digest(sessionToken(req)) });
  res.clearCookie(sessionName, cookieOptions).sendStatus(204);
});

app.get('/api/me', (req, res) => res.json({ ...userView(req.user), avatar: !!req.user.avatar }));
app.get('/api/me/avatar', (req, res) => {
  if (!req.user.avatar) return res.sendStatus(404);
  res.type(req.user.avatarType).send(Buffer.from(req.user.avatar, 'base64'));
});
app.put('/api/me/avatar', express.raw({ type: ['image/png', 'image/jpeg', 'image/webp'], limit: '1mb' }), async (req, res) => {
  const file = req.body;
  if (!Buffer.isBuffer(file)) return fail(res, 415, 'Choose PNG, JPEG or WebP');
  const type = file.subarray(0, 8).toString('hex') === '89504e470d0a1a0a' ? 'image/png'
    : file.subarray(0, 3).toString('hex') === 'ffd8ff' ? 'image/jpeg'
    : file.toString('ascii', 0, 4) === 'RIFF' && file.toString('ascii', 8, 12) === 'WEBP' ? 'image/webp' : '';
  if (!type || type !== req.get('content-type')) return fail(res, 415, 'Invalid image');
  await users.updateOne({ _id: req.user._id }, { $set: { avatar: file.toString('base64'), avatarType: type } });
  res.sendStatus(204);
});
app.put('/api/me/password', async (req, res) => {
  const input = z.object({ current: z.string().max(128), password }).parse(req.body);
  if (!await verifyPassword(input.current, req.user.passwordHash)) return fail(res, 400, 'Current password is incorrect');
  await users.updateOne({ _id: req.user._id }, { $set: { passwordHash: await hashPassword(input.password) } });
  await sessions.deleteMany({ userId: req.user._id });
  res.clearCookie(sessionName, cookieOptions).sendStatus(204);
});

app.get('/api/team', async (req, res) => res.json((await users.find(byTenant(req), { projection: { avatar: 0, passwordHash: 0 } }).sort({ name: 1 }).toArray()).map(userView)));
app.post('/api/team', async (req, res) => {
  if (!admin(req.user)) return fail(res, 403, 'Administrator access required');
  const { password: secret, ...input } = z.object({ name: z.string().trim().min(1).max(120), email, password, role: z.enum(['staff', 'admin']) }).parse(req.body);
  const user = { ...input, ...byTenant(req), _id: randomUUID(), passwordHash: await hashPassword(secret) };
  await users.insertOne(user);
  res.status(201).json(userView(user));
});
app.get('/api/leads', async (req, res) => {
  const page = z.coerce.number().int().min(0).max(1000000).parse(req.query.page ?? 0);
  const filter = byTenant(req);
  const records = await leads.find(filter).sort({ createdAt: -1, _id: -1 }).skip(page * 50).limit(51).toArray();
  res.json({ items: records.slice(0, 50).map(leadView), next: records.length > 50 });
});
app.get('/api/leads/:id', async (req, res) => {
  const record = await leads.findOne({ _id: req.params.id, ...byTenant(req) });
  if (!record) return fail(res, 404, 'Lead not found');
  res.json(leadView(record));
});
app.post('/api/leads', async (req, res) => {
  const input = leadInput.parse(req.body);
  if (input.assignee && !await users.findOne({ _id: input.assignee, ...byTenant(req) })) return fail(res, 400, 'Invalid assignee');
  const now = new Date();
  const record = { ...input, ...scoreLead(input), ...byTenant(req), _id: randomUUID(), createdAt: now,
    closedAt: stageIsClosed(input.stage) ? now : null, version: 0 };
  await leads.insertOne(record);
  res.status(201).json(leadView(record));
});
app.put('/api/leads/:id', async (req, res) => {
  const { version, ...input } = leadInput.extend({ version: z.number().int().min(0) }).parse(req.body);
  const filter = { _id: req.params.id, ...byTenant(req) };
  const current = await leads.findOne(filter);
  if (!current) return fail(res, 404, 'Lead not found');
  if (input.assignee && !await users.findOne({ _id: input.assignee, ...byTenant(req) })) return fail(res, 400, 'Invalid assignee');
  const closedAt = stageIsClosed(input.stage) ? (current.stage === input.stage && current.closedAt ? current.closedAt : new Date()) : null;
  const result = await leads.findOneAndUpdate({ ...filter, ...(version === 0 ? { $or: [{ version: 0 }, { version: { $exists: false } }] } : { version }) },
    { $set: { ...input, ...scoreLead(input, current.modelScore), closedAt }, $inc: { version: 1 } }, { returnDocument: 'after' });
  if (!result) return fail(res, 409, 'Lead was edited elsewhere. Reload and try again.');
  res.json(leadView(result));
});
app.post('/api/leads/:id/response', async (req, res) => {
  const result = await leads.updateOne({ _id: req.params.id, ...byTenant(req), firstResponseAt: null },
    { $set: { firstResponseAt: new Date(), firstResponseBy: req.user._id } });
  if (!result.modifiedCount) return fail(res, 409, 'Lead is unavailable or already has a first response');
  res.sendStatus(204);
});
app.get('/api/duplicates', async (req, res) => {
  const records = await leads.find(byTenant(req), { projection: { notes: 0 } }).toArray();
  res.json(duplicates(records.map(leadView)));
});
app.get('/api/overview', async (req, res) => {
  const period = z.enum(['Daily', 'Weekly', 'Monthly', 'Yearly']).parse(req.query.period || 'Daily');
  const today = dayFormat.format(new Date());
  const [year, month, day] = today.split('-').map(Number);
  const week = new Date(Date.UTC(year, month - 1, day));
  week.setUTCDate(day - (week.getUTCDay() + 6) % 7);
  const prefix = { Daily: today, Monthly: today.slice(0, 7), Yearly: today.slice(0, 4) };
  const records = await leads.find(byTenant(req), { projection: { notes: 0 } }).toArray();
  const total = records.filter(record => {
    const date = dayFormat.format(record.createdAt);
    return period === 'Weekly' ? date >= week.toISOString().slice(0, 10) && date <= today : date.startsWith(prefix[period]);
  }).length;
  const attention = records.filter(lead => !stageIsClosed(lead.stage)).sort((a, b) => b.score - a.score || a.createdAt - b.createdAt).slice(0, 15).map(leadView);
  const history = Array.from({ length: 6 }, (_, index) => {
    const offset = index - 5;
    const key = new Date(Date.UTC(year, month - 1 + offset, 1)).toISOString().slice(0, 7);
    const cohort = records.filter(lead => dayFormat.format(lead.createdAt).startsWith(key));
    return { label: key, ...analytics(cohort),
      revenue: records.filter(lead => lead.stage === 'won' && lead.closedAt && dayFormat.format(lead.closedAt).startsWith(key))
        .reduce((sum, lead) => sum + lead.value, 0) };
  });
  res.json({ total, attention, history });
});
app.get('/api/admin', async (req, res) => {
  if (!admin(req.user)) return fail(res, 403, 'Administrator access required');
  const filter = byTenant(req);
  const [records, members] = await Promise.all([
    leads.find(filter, { projection: { notes: 0 } }).toArray(),
    users.find(filter, { projection: { avatar: 0, passwordHash: 0 } }).toArray(),
  ]);
  res.json({ ...analytics(records), response: responseStats(records, members.map(userView)) });
});

app.use('/api', (_req, res) => fail(res, 404, 'Endpoint not found'));
app.use(express.static(dist, { index: 'index.html' }));
app.get('/{*path}', (_req, res) => res.sendFile(dist + 'index.html'));
app.use((error, _req, res, _next) => {
  if (error instanceof z.ZodError) return fail(res, 400, error.issues.map(issue => issue.path.join('.') + ' ' + issue.message).join(', '));
  if (error.code === 11000) return fail(res, 409, 'A record with that identifier already exists');
  if (error.status === 413) return fail(res, 413, 'Request is too large');
  if (error.status === 400) return fail(res, 400, 'Malformed request');
  console.error(error.name, error.code || '');
  return fail(res, 500, 'Unexpected server error');
});
app.listen(Number(process.env.PORT || 3000), () => console.log('LeadSense ready'));

