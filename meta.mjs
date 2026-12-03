import { createHmac, timingSafeEqual } from 'node:crypto';

export function validMetaSignature(secret, body, signature) {
  if (!Buffer.isBuffer(body) || !/^sha256=[a-f0-9]{64}$/i.test(signature || '')) return false;
  const expected = createHmac('sha256', secret).update(body).digest();
  return timingSafeEqual(expected, Buffer.from(signature.slice(7), 'hex'));
}

export function metaLeadIds(payload, pageId) {
  if (payload?.object !== 'page' || !Array.isArray(payload.entry)) return [];
  const ids = new Set();
  for (const entry of payload.entry) {
    if (String(entry?.id) !== pageId || !Array.isArray(entry?.changes)) continue;
    for (const change of entry.changes) {
      const id = String(change?.value?.leadgen_id ?? '');
      if (change?.field === 'leadgen' && /^[0-9]{1,32}$/.test(id)) ids.add(id);
    }
  }
  return [...ids];
}

export async function fetchMetaLead(config, id) {
  const url = new URL('https://graph.facebook.com/' + config.version + '/' + id);
  url.searchParams.set('fields', 'created_time,field_data');
  url.searchParams.set('appsecret_proof', createHmac('sha256', config.secret).update(config.token).digest('hex'));
  const response = await fetch(url, { headers: { Authorization: 'Bearer ' + config.token },
    redirect: 'error', signal: AbortSignal.timeout(7000) });
  if (!response.ok) throw new Error('Meta Graph API returned HTTP ' + response.status);
  const item = await response.json();
  const fields = new Map(Array.isArray(item.field_data) ? item.field_data.map(field => [field.name, field.values?.[0]]) : []);
  const text = key => typeof fields.get(key) === 'string' ? fields.get(key).trim() : '';
  const name = (text('full_name') || [text('first_name'), text('last_name')].filter(Boolean).join(' ') || 'Unnamed Meta lead').slice(0, 120);
  const email = text('email').slice(0, 254);
  const phone = text('phone_number').slice(0, 35);
  const createdAt = new Date(item.created_time);
  return { name, email, phone, createdAt: Number.isNaN(+createdAt) ? new Date() : createdAt };
}

