// POST /api/ai/chat — answers with the *caller's own* Gemini key.
// Body: { messages:[{role:'user'|'assistant', content}], level, context_chunks:[{page, content}] }
// Reply: { reply, follow_ups:[str], citations:[{page, excerpt}], model }
import { route, send, readJson, bearer, httpError, rateLimit } from '../_lib/http.js';
import { getUser, adminRest } from '../_lib/supabase.js';
import { decryptKey } from '../_lib/crypto.js';
import { generate, parseJsonLoose } from '../_lib/gemini.js';

const LEVELS = ['Beginner', 'Intermediate', 'Advanced'];
const MAX_MSGS = 20;
const MAX_MSG_CHARS = 6000;
const MAX_CHUNKS = 14;
const MAX_CHUNK_CHARS = 2200;

const RESPONSE_SCHEMA = {
  type: 'OBJECT',
  properties: {
    reply: { type: 'STRING' },
    follow_ups: { type: 'ARRAY', items: { type: 'STRING' } },
    citations: {
      type: 'ARRAY',
      items: { type: 'OBJECT', properties: { page: { type: 'INTEGER' }, excerpt: { type: 'STRING' } }, required: ['page'] },
    },
  },
  required: ['reply'],
};

function cleanMessages(raw) {
  if (!Array.isArray(raw) || !raw.length) throw httpError(400, 'no-messages');
  const msgs = raw
    .slice(-MAX_MSGS)
    .filter((m) => m && typeof m.content === 'string' && m.content.trim())
    .map((m) => ({ role: m.role === 'assistant' ? 'model' : 'user', text: m.content.slice(0, MAX_MSG_CHARS) }));
  // Gemini wants alternating turns that start with the user.
  const merged = [];
  for (const m of msgs) {
    if (!merged.length && m.role === 'model') continue;
    const last = merged[merged.length - 1];
    if (last && last.role === m.role) last.text += '\n\n' + m.text;
    else merged.push({ ...m });
  }
  if (!merged.length || merged[merged.length - 1].role !== 'user') throw httpError(400, 'last-message-must-be-user');
  return merged.map((m) => ({ role: m.role, parts: [{ text: m.text }] }));
}

function cleanChunks(raw) {
  if (!Array.isArray(raw)) return [];
  return raw.slice(0, 400)
    .filter((c) => c && typeof c.content === 'string')
    .map((c) => ({ page: Number.isFinite(+c.page) ? Math.trunc(+c.page) : 0, content: c.content.slice(0, MAX_CHUNK_CHARS) }));
}

// Pick the chunks that share the most words with the question, keep page order.
function selectChunks(chunks, question) {
  if (chunks.length <= MAX_CHUNKS) return chunks;
  const words = new Set(question.toLowerCase().match(/[a-z0-9]{3,}/g) || []);
  return chunks
    .map((c, i) => ({ c, i, s: (c.content.toLowerCase().match(/[a-z0-9]{3,}/g) || []).filter((w) => words.has(w)).length }))
    .sort((a, b) => b.s - a.s || a.i - b.i)
    .slice(0, MAX_CHUNKS)
    .sort((a, b) => a.i - b.i)
    .map((x) => x.c);
}

function systemPrompt(level, chunks) {
  let s =
    `You are LearnYourself, a friendly study assistant for university students. ` +
    `Explain at ${level} level: clear, accurate, with a short example when it helps. ` +
    `Keep answers focused (usually under 250 words) and use plain text with simple bullet points ("• "), no markdown headings. ` +
    `Always return JSON: {"reply": string, "follow_ups": [up to 3 short follow-up questions the student might ask next], "citations": [{"page": int, "excerpt": short quote}]}.`;
  if (chunks.length) {
    s +=
      `\n\nThe student attached a document. Answer ONLY from the excerpts below and cite the page numbers you used in "citations". ` +
      `If the excerpts do not cover the question, say so honestly in "reply" and return an empty "citations" list. Never invent page numbers.\n\n` +
      chunks.map((c) => `[page ${c.page}]\n${c.content}`).join('\n\n');
  } else {
    s += ` Leave "citations" empty.`;
  }
  return s;
}

export default route(['POST'], async (req, res) => {
  const user = await getUser(bearer(req));
  rateLimit('chat:' + user.id, 20);

  const body = await readJson(req);
  const contents = cleanMessages(body.messages);
  const level = LEVELS.includes(body.level) ? body.level : 'Intermediate';
  const question = contents[contents.length - 1].parts[0].text;
  const chunks = selectChunks(cleanChunks(body.context_chunks), question);

  const rows = await adminRest(`user_gemini_keys?select=ciphertext,iv,tag&user_id=eq.${encodeURIComponent(user.id)}`);
  if (!rows || !rows[0]) throw httpError(412, 'no-key', { detail: 'Add your Gemini API key in Settings to use Gemini.' });
  const apiKey = decryptKey(rows[0], user.id);

  const { text, finishReason, model } = await generate(apiKey, {
    systemInstruction: { parts: [{ text: systemPrompt(level, chunks) }] },
    contents,
    generationConfig: {
      temperature: 0.6,
      maxOutputTokens: 8192,
      responseMimeType: 'application/json',
      responseSchema: RESPONSE_SCHEMA,
    },
  });

  const parsed = parseJsonLoose(text);
  if (!parsed && finishReason === 'MAX_TOKENS') {
    throw httpError(502, 'truncated', { detail: 'The answer was too long and got cut off. Ask for a shorter explanation.' });
  }
  if (!parsed && finishReason === 'SAFETY') {
    throw httpError(422, 'blocked', { detail: 'Gemini declined to answer this.' });
  }
  let reply = parsed && typeof parsed.reply === 'string' ? parsed.reply.trim() : (text || '').trim();
  if (!reply) {
    throw httpError(502, 'empty-answer', { detail: finishReason === 'SAFETY' ? 'Gemini declined to answer this.' : 'Gemini returned an empty answer. Try again.' });
  }
  const pages = new Set(chunks.map((c) => c.page));
  const citations = (parsed && Array.isArray(parsed.citations) ? parsed.citations : [])
    .filter((c) => c && pages.has(Math.trunc(+c.page)))
    .slice(0, 5)
    .map((c) => ({ page: Math.trunc(+c.page), excerpt: String(c.excerpt || '').slice(0, 200) }));
  const follow_ups = (parsed && Array.isArray(parsed.follow_ups) ? parsed.follow_ups : [])
    .filter((f) => typeof f === 'string' && f.trim())
    .slice(0, 3)
    .map((f) => f.trim().slice(0, 140));

  send(res, 200, { reply: reply.slice(0, 20000), follow_ups, citations, model });
});
