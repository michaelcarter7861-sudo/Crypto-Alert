const encoder = new TextEncoder();

export function escapeHtml(value = '') {
  return String(value).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

function bytesToHex(bytes) {
  return [...new Uint8Array(bytes)].map(b => b.toString(16).padStart(2, '0')).join('');
}

// Hash both values first to keep comparison work independent of input length.
export async function timingSafeEqual(a, b) {
  const [left, right] = await Promise.all([
    crypto.subtle.digest('SHA-256', encoder.encode(String(a ?? ''))),
    crypto.subtle.digest('SHA-256', encoder.encode(String(b ?? '')))
  ]);
  const x = new Uint8Array(left), y = new Uint8Array(right);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0 && String(a ?? '').length === String(b ?? '').length;
}

async function hmac(keyBytes, message) {
  const key = await crypto.subtle.importKey('raw', keyBytes, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return new Uint8Array(await crypto.subtle.sign('HMAC', key, encoder.encode(message)));
}

export async function verifyTelegramInitData(initData, botToken, now = Math.floor(Date.now() / 1000)) {
  if (typeof initData !== 'string' || !botToken || initData.length > 10000) return null;
  const params = new URLSearchParams(initData);
  const supplied = params.get('hash');
  const authDate = Number(params.get('auth_date'));
  if (!supplied || !Number.isInteger(authDate) || authDate > now + 60 || now - authDate > 3600) return null;
  params.delete('hash');
  const dataCheck = [...params.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `${k}=${v}`).join('\n');
  const secret = await hmac(encoder.encode('WebAppData'), botToken);
  const expected = bytesToHex(await hmac(secret, dataCheck));
  if (!(await timingSafeEqual(supplied.toLowerCase(), expected))) return null;
  const userText = params.get('user');
  try {
    const user = JSON.parse(userText || '{}');
    return Number.isSafeInteger(Number(user.id)) ? { id: Number(user.id), authDate } : null;
  } catch { return null; }
}

export function parsePositiveNumber(input, max = 1e15) {
  const text = String(input ?? '').trim().replace(/,/g, '');
  const match = /^(\d+(?:\.\d+)?)([kKmM]?)$/.exec(text);
  if (!match) return null;
  const n = Number(match[1]) * (match[2].toLowerCase() === 'k' ? 1e3 : match[2].toLowerCase() === 'm' ? 1e6 : 1);
  return Number.isFinite(n) && n > 0 && n <= max ? n : null;
}

export function parseAddress(text) {
  const value = String(text ?? '').trim();
  if (/^0x[a-fA-F0-9]{40}$/.test(value)) return { kind: 'evm', ca: value.toLowerCase() };
  if (/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(value)) return { kind: 'solana', ca: value };
  return null;
}

export const CHAIN_CODES = Object.freeze({ solana: 'o', ethereum: 'e', bsc: 'b', base: 's' });
export const CODE_CHAINS = Object.freeze(Object.fromEntries(Object.entries(CHAIN_CODES).map(([k, v]) => [v, k])));
export function callbackChain(code) { return CODE_CHAINS[code] || null; }

export async function safeFetch(url, options = {}, maxLength = 600000) {
  const response = await fetch(url, options);
  if (!response.ok) {
    try { await response.body?.cancel(); } catch {}
    return { ok: false, status: response.status, response };
  }
  const text = await response.text();
  if (text.length > maxLength) return { ok: false, status: response.status, tooLarge: true, response };
  return { ok: true, status: response.status, text, response };
}

export async function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json; charset=utf-8' } });
}

export function utcDate(now = Math.floor(Date.now() / 1000)) {
  return new Date(now * 1000).toISOString().slice(0, 10);
}
