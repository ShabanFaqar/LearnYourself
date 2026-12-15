import { httpError } from './http.js';

const BASE = 'https://generativelanguage.googleapis.com/v1beta';
const FALLBACK_MODEL = 'gemini-flash-latest';

export function primaryModel() {
  return (process.env.GEMINI_MODEL || 'gemini-flash-latest').trim();
}

// Keys come as "AIza…" (classic) or "AQ.…" (newer): only sanity-check the shape; Google validates the real key.
export function looksLikeGeminiKey(k) {
  return typeof k === 'string' && /^[0-9A-Za-z][0-9A-Za-z_.\-]{19,199}$/.test(k.trim());
}

// Cheap, quota-free check: list one model with the key.
export async function validateKey(apiKey) {
  let r;
  try {
    r = await fetch(`${BASE}/models?pageSize=1`, { headers: { 'x-goog-api-key': apiKey }, signal: AbortSignal.timeout(10_000) });
  } catch {
    throw httpError(502, 'gemini-unreachable', { detail: 'Could not reach Google to check the key. Try again.' });
  }
  if (r.ok) return true;
  if (r.status === 400 || r.status === 401 || r.status === 403) {
    throw httpError(400, 'key-invalid', { detail: 'Google rejected this API key. Check that it is active and enabled for the Gemini API. For cloud accounts, website-referrer-only restrictions will not work because requests come from the server.' });
  }
  if (r.status === 429) return true; // valid key, just rate limited right now
  throw httpError(502, 'gemini-error', { detail: 'Google returned an error while checking the key. Try again.' });
}

// One overall deadline for the whole request so we always answer before Vercel's 60 s limit.
async function callModel(model, apiKey, payload, deadline, attempt = 0) {
  const remaining = deadline - Date.now();
  if (remaining < 3000) throw httpError(504, 'gemini-timeout', { detail: 'Gemini took too long to answer. Try a shorter question.' });
  let r;
  try {
    r = await fetch(`${BASE}/models/${encodeURIComponent(model)}:generateContent`, {
      method: 'POST',
      headers: { 'x-goog-api-key': apiKey, 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(remaining),
    });
  } catch (e) {
    if (e.name === 'TimeoutError' || e.name === 'AbortError') {
      throw httpError(504, 'gemini-timeout', { detail: 'Gemini took too long to answer. Try a shorter question.' });
    }
    throw httpError(502, 'gemini-unreachable', { detail: 'Could not reach Gemini. Try again.' });
  }
  if (r.ok) return r.json();
  const errText = await r.text().catch(() => '');
  let gMsg = '';
  try { gMsg = String(JSON.parse(errText).error.message || ''); } catch {}
  if (r.status === 404) return { __notFound: true };
  if (r.status === 400 && /API_KEY_INVALID|API key not valid/i.test(errText)) {
    throw httpError(401, 'key-invalid', { detail: 'Your Gemini key was rejected by Google. Update it in Settings.' });
  }
  if (r.status === 401 || r.status === 403) {
    throw httpError(401, 'key-invalid', { detail: 'Your Gemini key is not allowed to use this model. Check it in Settings.' });
  }
  if (r.status === 429) {
    throw httpError(429, 'gemini-quota', { detail: 'Your Gemini free-tier quota is used up for now. Try again in a minute.' });
  }
  if (r.status === 400) {
    // e.g. "User location is not supported for the API use." — safe to show, never contains the key.
    throw httpError(400, 'gemini-rejected', { detail: 'Gemini: ' + (gMsg.slice(0, 200) || 'the request was rejected.') });
  }
  if (r.status >= 500 && attempt < 1 && deadline - Date.now() > 15000) {
    await new Promise((res) => setTimeout(res, 800));
    return callModel(model, apiKey, payload, deadline, attempt + 1);
  }
  console.error('[gemini]', model, r.status, errText.slice(0, 300));
  throw httpError(502, 'gemini-error', { detail: 'Gemini returned an error. Try again.' });
}

export async function generate(apiKey, payload) {
  const first = primaryModel();
  const deadline = Date.now() + 50_000;
  let data = await callModel(first, apiKey, payload, deadline);
  let used = first;
  if (data.__notFound && first !== FALLBACK_MODEL) {
    data = await callModel(FALLBACK_MODEL, apiKey, payload, deadline);
    used = FALLBACK_MODEL;
  }
  if (data.__notFound) throw httpError(502, 'model-not-found', { detail: `Model "${first}" is not available. Set GEMINI_MODEL in Vercel.` });

  const cand = data.candidates && data.candidates[0];
  if (!cand) {
    const reason = data.promptFeedback && data.promptFeedback.blockReason;
    throw httpError(422, 'blocked', { detail: reason ? `Gemini declined this prompt (${reason}).` : 'Gemini returned no answer.' });
  }
  const text = ((cand.content && cand.content.parts) || [])
    .filter((p) => typeof p.text === 'string' && !p.thought)
    .map((p) => p.text)
    .join('');
  return { text, finishReason: cand.finishReason, model: used };
}

// Gemini is asked for JSON; this tolerates code fences or stray prose.
export function parseJsonLoose(text) {
  if (!text) return null;
  const cleaned = text.trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '');
  try { return JSON.parse(cleaned); } catch {}
  const s = cleaned.indexOf('{');
  const e = cleaned.lastIndexOf('}');
  if (s !== -1 && e > s) {
    try { return JSON.parse(cleaned.slice(s, e + 1)); } catch {}
  }
  return null;
}
