const BASE = 'https://generativelanguage.googleapis.com/v1beta';
const FALLBACK_MODEL = 'gemini-flash-latest';
const KEY_PATTERN = /^[0-9A-Za-z][0-9A-Za-z_.\-]{19,199}$/;

function failure(code, detail, status) {
  const error = new Error(code);
  error.detail = detail;
  if (status) error.status = status;
  return error;
}

export function looksLikeGeminiKey(key) {
  return typeof key === 'string' && KEY_PATTERN.test(key.trim());
}

async function request(url, options, timeoutMs, fetchImpl) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetchImpl(url, { ...options, signal: controller.signal });
  } catch (error) {
    if (error.name === 'AbortError') throw failure('gemini-timeout', 'Gemini took too long to respond.');
    throw failure('gemini-unreachable', 'Could not reach Google. Check your connection and try again.');
  } finally {
    clearTimeout(timer);
  }
}

export async function validateKey(apiKey, { fetchImpl = globalThis.fetch } = {}) {
  const key = typeof apiKey === 'string' ? apiKey.trim() : '';
  if (!looksLikeGeminiKey(key)) {
    throw failure('key-format', 'That does not look like a Gemini API key. Copy the whole key from aistudio.google.com/apikey.');
  }

  const response = await request(`${BASE}/models?pageSize=1`, {
    headers: { 'x-goog-api-key': key },
  }, 10_000, fetchImpl);
  if (response.ok || response.status === 429) return true;
  if ([400, 401, 403].includes(response.status)) {
    throw failure('key-invalid', 'Google rejected this API key. Check that it is active and enabled for the Gemini API.', response.status);
  }
  throw failure('gemini-error', 'Google returned an error while checking the key. Try again.', response.status);
}

function cleanMessages(raw) {
  if (!Array.isArray(raw) || !raw.length) throw failure('no-messages', 'Enter a question and try again.');
  const messages = raw.slice(-20)
    .filter((message) => message && typeof message.content === 'string' && message.content.trim())
    .map((message) => ({
      role: message.role === 'assistant' ? 'model' : 'user',
      text: message.content.slice(0, 6000),
    }));
  const merged = [];
  for (const message of messages) {
    if (!merged.length && message.role === 'model') continue;
    const last = merged[merged.length - 1];
    if (last && last.role === message.role) last.text += '\n\n' + message.text;
    else merged.push({ ...message });
  }
  if (!merged.length || merged[merged.length - 1].role !== 'user') {
    throw failure('last-message-must-be-user', 'Your last message must be a question.');
  }
  return merged.map((message) => ({ role: message.role, parts: [{ text: message.text }] }));
}

function selectChunks(raw, question) {
  if (!Array.isArray(raw)) return [];
  const chunks = raw.slice(0, 400)
    .filter((chunk) => chunk && typeof chunk.content === 'string')
    .map((chunk) => ({
      page: Number.isFinite(+chunk.page) ? Math.trunc(+chunk.page) : 0,
      content: chunk.content.slice(0, 2200),
    }));
  if (chunks.length <= 14) return chunks;
  const words = new Set(question.toLowerCase().match(/[a-z0-9]{3,}/g) || []);
  return chunks.map((chunk, index) => ({
    chunk,
    index,
    score: (chunk.content.toLowerCase().match(/[a-z0-9]{3,}/g) || []).filter((word) => words.has(word)).length,
  }))
    .sort((a, b) => b.score - a.score || a.index - b.index)
    .slice(0, 14)
    .sort((a, b) => a.index - b.index)
    .map(({ chunk }) => chunk);
}

function parseJsonLoose(text) {
  const cleaned = (text || '').trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '');
  try { return JSON.parse(cleaned); } catch {}
  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  if (start !== -1 && end > start) {
    try { return JSON.parse(cleaned.slice(start, end + 1)); } catch {}
  }
  return null;
}

function systemPrompt(level, chunks) {
  let prompt =
    `You are LearnYourself, a friendly study assistant for university students. ` +
    `Explain at ${level} level: clear, accurate, with a short example when it helps. ` +
    `Keep answers focused (usually under 250 words) and use plain text with simple bullet points ("• "), no markdown headings. ` +
    `Always return JSON: {"reply": string, "follow_ups": [up to 3 short follow-up questions the student might ask next], "citations": [{"page": int, "excerpt": short quote}]}.`;
  if (chunks.length) {
    prompt +=
      `\n\nThe student attached a document. Answer ONLY from the excerpts below and cite the page numbers you used in "citations". ` +
      `If the excerpts do not cover the question, say so honestly in "reply" and return an empty "citations" list. Never invent page numbers.\n\n` +
      chunks.map((chunk) => `[page ${chunk.page}]\n${chunk.content}`).join('\n\n');
  } else {
    prompt += ' Leave "citations" empty.';
  }
  return prompt;
}

async function generateForModel(apiKey, model, payload, deadline, fetchImpl) {
  const remaining = deadline - Date.now();
  if (remaining < 1000) throw failure('gemini-timeout', 'Gemini took too long. Try again.');
  const response = await request(`${BASE}/models/${encodeURIComponent(model)}:generateContent`, {
    method: 'POST',
    headers: { 'x-goog-api-key': apiKey, 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  }, remaining, fetchImpl);
  if (response.status === 404) return { notFound: true };
  if (response.ok) return response.json();

  const text = await response.text().catch(() => '');
  if ((response.status === 400 && /API_KEY_INVALID|API key not valid/i.test(text)) || [401, 403].includes(response.status)) {
    throw failure('key-invalid', 'Google rejected this API key. Update it in Settings.', response.status);
  }
  if (response.status === 429) throw failure('gemini-quota', 'Gemini’s free-tier quota is used up for now. Try again later.', 429);
  if (response.status === 400) {
    let message = '';
    try { message = String(JSON.parse(text).error.message || ''); } catch {}
    throw failure('gemini-rejected', 'Gemini: ' + (message.slice(0, 200) || 'the request was rejected.'), 400);
  }
  throw failure('gemini-error', 'Gemini returned an error. Try again.', response.status);
}

export async function generate(apiKey, body, { model = 'gemini-flash-latest', fetchImpl = globalThis.fetch } = {}) {
  const contents = cleanMessages(body.messages);
  const question = contents[contents.length - 1].parts[0].text;
  const chunks = selectChunks(body.context_chunks, question);
  const payload = {
    systemInstruction: { parts: [{ text: systemPrompt(body.level || 'Intermediate', chunks) }] },
    contents,
    generationConfig: {
      temperature: 0.6,
      maxOutputTokens: 8192,
      responseMimeType: 'application/json',
      responseSchema: {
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
      },
    },
  };
  const deadline = Date.now() + 55_000;
  let usedModel = model.trim();
  let data = await generateForModel(apiKey, usedModel, payload, deadline, fetchImpl);
  if (data.notFound && usedModel !== FALLBACK_MODEL) {
    usedModel = FALLBACK_MODEL;
    data = await generateForModel(apiKey, usedModel, payload, deadline, fetchImpl);
  }
  if (data.notFound) throw failure('model-not-found', `Model "${model}" is not available.`);

  const candidate = data.candidates && data.candidates[0];
  if (!candidate) {
    const reason = data.promptFeedback && data.promptFeedback.blockReason;
    throw failure('blocked', reason ? `Gemini declined this prompt (${reason}).` : 'Gemini returned no answer.');
  }
  const text = ((candidate.content && candidate.content.parts) || [])
    .filter((part) => typeof part.text === 'string' && !part.thought)
    .map((part) => part.text)
    .join('');
  const parsed = parseJsonLoose(text);
  if (!parsed && candidate.finishReason === 'MAX_TOKENS') {
    throw failure('truncated', 'The answer was too long and got cut off. Ask for a shorter explanation.');
  }
  if (!parsed && candidate.finishReason === 'SAFETY') throw failure('blocked', 'Gemini declined to answer this.');
  const reply = parsed && typeof parsed.reply === 'string' ? parsed.reply.trim() : text.trim();
  if (!reply) throw failure('empty-answer', 'Gemini returned an empty answer. Try again.');

  const pages = new Set(chunks.map((chunk) => chunk.page));
  const citations = (parsed && Array.isArray(parsed.citations) ? parsed.citations : [])
    .filter((citation) => citation && pages.has(Math.trunc(+citation.page)))
    .slice(0, 5)
    .map((citation) => ({ page: Math.trunc(+citation.page), excerpt: String(citation.excerpt || '').slice(0, 200) }));
  const followUps = (parsed && Array.isArray(parsed.follow_ups) ? parsed.follow_ups : [])
    .filter((followUp) => typeof followUp === 'string' && followUp.trim())
    .slice(0, 3)
    .map((followUp) => followUp.trim().slice(0, 140));
  return { reply: reply.slice(0, 20_000), follow_ups: followUps, citations, model: usedModel };
}
