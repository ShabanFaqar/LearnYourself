import { httpError } from './http.js';

const timeout = (ms) => AbortSignal.timeout(ms);

export function env() {
  const url = (process.env.SUPABASE_URL || '').replace(/\/+$/, '');
  const anon = process.env.SUPABASE_ANON_KEY || '';
  const service = process.env.SUPABASE_SERVICE_ROLE_KEY || '';
  return { url, anon, service };
}

export function missingEnv() {
  const need = ['SUPABASE_URL', 'SUPABASE_ANON_KEY', 'SUPABASE_SERVICE_ROLE_KEY', 'KEY_ENCRYPTION_SECRET'];
  return need.filter((k) => !process.env[k]);
}

// Legacy Supabase keys are JWTs (eyJ…) and go in both headers. The newer
// sb_publishable_/sb_secret_ keys are not JWTs and go only in `apikey`.
function keyHeaders(key) {
  const h = { apikey: key };
  if (key.startsWith('eyJ')) h.Authorization = `Bearer ${key}`;
  return h;
}

// Verifies the caller's Supabase access token by asking Supabase Auth who it
// belongs to. Works with both legacy HS256 and new asymmetric JWT signing.
export async function getUser(token) {
  const { url, anon } = env();
  if (!url || !anon) throw httpError(503, 'not-configured');
  if (!token || token.length > 4096) throw httpError(401, 'unauthorized');
  let r;
  try {
    r = await fetch(`${url}/auth/v1/user`, { headers: { apikey: anon, Authorization: `Bearer ${token}` }, signal: timeout(8000) });
  } catch {
    throw httpError(502, 'auth-unreachable');
  }
  if (r.status === 401 || r.status === 403) throw httpError(401, 'unauthorized');
  if (!r.ok) throw httpError(502, 'auth-error');
  const user = await r.json();
  if (!user || !user.id) throw httpError(401, 'unauthorized');
  return user;
}

// Server-side PostgREST call with the service role (bypasses RLS). Only used
// for the user_gemini_keys table, always filtered by the verified user id.
export async function adminRest(path, { method = 'GET', body, prefer } = {}) {
  const { url, service } = env();
  if (!url || !service) throw httpError(503, 'not-configured');
  const headers = { ...keyHeaders(service), 'Content-Type': 'application/json' };
  if (prefer) headers.Prefer = prefer;
  let r;
  try {
    r = await fetch(`${url}/rest/v1/${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: timeout(8000) });
  } catch {
    throw httpError(502, 'db-unreachable');
  }
  if (!r.ok) {
    const text = await r.text().catch(() => '');
    console.error('[db]', method, path.split('?')[0], r.status, text.slice(0, 300));
    throw httpError(502, 'db-error');
  }
  if (r.status === 204) return null;
  const text = await r.text();
  return text ? JSON.parse(text) : null;
}
