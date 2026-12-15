import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generate, looksLikeGeminiKey, validateKey } from '../vendor/gemini-client.js';

const KEY = 'AIzaSyA_userA_key_0123456789abcdefghijk';

function response(status, body) {
  return new Response(body === undefined ? null : JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

test('Gemini key validation checks format and Google response', async () => {
  assert.equal(looksLikeGeminiKey(KEY), true);
  assert.equal(looksLikeGeminiKey('not-a-key'), false);

  let called = false;
  await assert.rejects(() => validateKey('not-a-key', { fetchImpl: async () => { called = true; } }), { message: 'key-format' });
  assert.equal(called, false);

  await assert.rejects(
    () => validateKey(KEY, { fetchImpl: async (url, opts) => {
      assert.match(url, /\/models\?pageSize=1$/);
      assert.equal(opts.headers['x-goog-api-key'], KEY);
      return response(400, { error: { message: 'API key not valid' } });
    } }),
    { message: 'key-invalid' },
  );
});

test('Gemini generation parses response and filters citations to attached pages', async () => {
  const result = await generate(KEY, {
    level: 'Beginner',
    messages: [
      { role: 'assistant', content: 'Ignore a leading assistant message.' },
      { role: 'user', content: 'Explain this' },
      { role: 'user', content: 'with the document' },
    ],
    context_chunks: [{ page: 2, content: 'Relevant document excerpt.' }],
  }, {
    fetchImpl: async (url, opts) => {
      assert.match(url, /\/models\/gemini-flash-latest:generateContent$/);
      assert.equal(opts.headers['x-goog-api-key'], KEY);
      const body = JSON.parse(opts.body);
      assert.deepEqual(body.contents, [{ role: 'user', parts: [{ text: 'Explain this\n\nwith the document' }] }]);
      assert.match(body.systemInstruction.parts[0].text, /\[page 2\]/);
      return response(200, { candidates: [{ content: { parts: [{ text: JSON.stringify({
        reply: 'Answer',
        follow_ups: ['Next question'],
        citations: [{ page: 2, excerpt: 'Quote' }, { page: 99, excerpt: 'Not attached' }],
      }) }] }, finishReason: 'STOP' }] });
    },
  });

  assert.deepEqual(result, {
    reply: 'Answer',
    follow_ups: ['Next question'],
    citations: [{ page: 2, excerpt: 'Quote' }],
    model: 'gemini-flash-latest',
  });
});

test('Gemini generation falls back when the configured model is unavailable', async () => {
  const models = [];
  const result = await generate(KEY, { messages: [{ role: 'user', content: 'Explain recursion' }] }, {
    model: 'retired-model',
    fetchImpl: async (url) => {
      const model = decodeURIComponent(url.split('/models/')[1].split(':')[0]);
      models.push(model);
      if (model === 'retired-model') return response(404, { error: { message: 'not found' } });
      return response(200, { candidates: [{ content: { parts: [{ text: '{"reply":"Fallback answer"}' }] } }] });
    },
  });

  assert.deepEqual(models, ['retired-model', 'gemini-flash-latest']);
  assert.equal(result.reply, 'Fallback answer');
  assert.equal(result.model, 'gemini-flash-latest');
});
