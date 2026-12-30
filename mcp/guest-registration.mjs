// Only the registration form on this landing page can use this route.
const PAGE = /^\/peregovorka-live(?:\/|\.html)?$/;
const EVENT = 'Переговорка — Совет директоров, 23 января';
const ORIGINS = new Set(['https://median.agency', 'https://www.median.agency']);
const ENDPOINT = 'https://crm.median.agency/local/tools/median-peregovorka/index.php';
const ENCODER = new TextEncoder();
const INPUTS = [
  ['Имя и фамилия', 'name', 180], ['Компания', 'company', 250],
  ['Должность', 'role', 250], ['Telegram или телефон', 'contact', 180],
  ['Согласие на обработку данных', 'consent', 90],
];

export function registration(origin, form, fields) {
  if (form?.form !== 'event' || form.website || !ORIGINS.has(origin)) return null;
  let page;
  try { page = new URL(form.page); } catch { return null; }
  if (page.origin !== origin || !PAGE.test(page.pathname)) return null;
  const data = new Map(fields);
  if (data.size !== fields.length || data.get('Мероприятие') !== EVENT) return null;
  const payload = { source: 'peregovorka-live', version: 1 };
  for (const [label, key, max] of INPUTS) {
    const value = data.get(label);
    if (typeof value !== 'string' || !value.trim() || value.length > max || /[\u0000-\u001f]/.test(value)) return null;
    payload[key] = value.trim();
  }
  return payload;
}

async function deliver(payload, key, transport) {
  const credential = await crypto.subtle.importKey('raw', ENCODER.encode(key),
    { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const body = JSON.stringify(payload);
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt) await new Promise(resolve => setTimeout(resolve, attempt * 450));
    const at = String(Math.floor(Date.now() / 1000));
    const mac = await crypto.subtle.sign('HMAC', credential, ENCODER.encode(at + '.' + body));
    const signature = Array.from(new Uint8Array(mac), b => b.toString(16).padStart(2, '0')).join('');
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5500);
    try {
      const result = await transport(ENDPOINT, {
        method: 'POST', redirect: 'manual', body, signal: controller.signal,
        headers: { 'Content-Type': 'application/json', 'X-Event-Time': at, 'X-Event-Signature': signature },
      });
      if (result.ok && (await result.json()).accepted === true) return true;
      if (result.status < 500 && result.status !== 429) break;
    } catch { /* The receiving side serializes duplicate submissions. */ }
    finally { clearTimeout(timer); }
  }
  console.error('event.registration.failed');
  return false;
}

// Private HEAD check, independent of form handling. Never submits a form or sends mail.
export async function checkRegistration(req, env, transport = fetch) {
  const respond = status => new Response(null, { status, headers: { 'Cache-Control': 'no-store' } });
  const at = req.headers.get('X-Guest-Time') || '';
  const proof = req.headers.get('X-Guest-Check') || '';
  if (!env.MEDIAN_GUEST_KEY || !/^\d{10}$/.test(at) ||
      Math.abs(Date.now()/1000 - Number(at)) > 120 || !/^[a-f0-9]{64}$/.test(proof)) return respond(404);
  try {
    const key = await crypto.subtle.importKey('raw', ENCODER.encode(env.MEDIAN_GUEST_KEY),
      { name: 'HMAC', hash: 'SHA-256' }, false, ['verify']);
    const bytes = Uint8Array.from(proof.match(/../g), hex => Number.parseInt(hex,16));
    if (!await crypto.subtle.verify('HMAC', key, bytes, ENCODER.encode('check.' + at))) return respond(404);
    const valid = await deliver({ source:'peregovorka-live', version:1, check:true }, env.MEDIAN_GUEST_KEY, transport);
    return respond(valid ? 204 : 503);
  } catch { return respond(503); }
}

// No personal data in responses or logs. Keep SMTP and the fallback independent.
export function queueRegistration(execution, env, origin, form, fields, transport = fetch) {
  try {
    if (!execution?.waitUntil || !env.MEDIAN_GUEST_KEY || env.MEDIAN_GUEST_KEY.length < 32) return;
    const payload = registration(origin, form, fields);
    if (!payload) return;
    execution.waitUntil(deliver(payload, env.MEDIAN_GUEST_KEY, transport)
      .catch(() => console.error('event.registration.failed')));
  } catch { console.error('event.registration.setup_failed'); }
}
