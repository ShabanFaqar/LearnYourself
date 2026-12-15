// /api/key — the signed-in user's own Gemini API key.
//   GET     → { hasKey, hint, updatedAt }   (never returns the key itself)
//   POST    { apiKey } → checks it with Google, encrypts it, saves it
//   DELETE  → removes it
import { route, send, readJson, bearer, httpError, rateLimit } from './_lib/http.js';
import { getUser, adminRest } from './_lib/supabase.js';
import { encryptKey, keyHint } from './_lib/crypto.js';
import { looksLikeGeminiKey, validateKey } from './_lib/gemini.js';

export default route(['GET', 'POST', 'DELETE'], async (req, res) => {
  const user = await getUser(bearer(req));
  const filter = `user_id=eq.${encodeURIComponent(user.id)}`;

  if (req.method === 'GET') {
    const rows = await adminRest(`user_gemini_keys?select=key_hint,updated_at&${filter}`);
    const row = rows && rows[0];
    return send(res, 200, { hasKey: !!row, hint: row ? row.key_hint : null, updatedAt: row ? row.updated_at : null });
  }

  if (req.method === 'DELETE') {
    await adminRest(`user_gemini_keys?${filter}`, { method: 'DELETE' });
    return send(res, 200, { hasKey: false });
  }

  const body = await readJson(req, 4_000);
  rateLimit('key:' + user.id, 8);
  const apiKey = typeof body.apiKey === 'string' ? body.apiKey.trim() : '';
  if (!looksLikeGeminiKey(apiKey)) {
    throw httpError(400, 'key-format', { detail: 'That does not look like a Gemini API key (copy the whole key from aistudio.google.com/apikey).' });
  }
  await validateKey(apiKey);
  const enc = encryptKey(apiKey, user.id);
  const now = new Date().toISOString();
  await adminRest('user_gemini_keys?on_conflict=user_id', {
    method: 'POST',
    prefer: 'resolution=merge-duplicates,return=minimal',
    body: { user_id: user.id, ...enc, key_hint: keyHint(apiKey), updated_at: now },
  });
  send(res, 200, { hasKey: true, hint: keyHint(apiKey), updatedAt: now });
});
