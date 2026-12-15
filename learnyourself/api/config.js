// GET /api/config — public settings the browser needs to start.
// Only the Supabase URL and the *public* anon key are returned. Never secrets.
import { route, send } from './_lib/http.js';
import { env, missingEnv } from './_lib/supabase.js';
import { primaryModel } from './_lib/gemini.js';

export default route(['GET'], async (_req, res) => {
  const missing = missingEnv();
  if (missing.length) return send(res, 503, { error: 'not-configured', missing });
  const { url, anon } = env();
  send(res, 200, { supabaseUrl: url, supabaseAnonKey: anon, model: primaryModel() }, { 'Cache-Control': 'public, max-age=60' });
});
