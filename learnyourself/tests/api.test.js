// API tests — run with:  node --test tests/
// No network: Supabase Auth, the database and Gemini are all faked here.
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

process.env.SUPABASE_URL = 'https://fake.supabase.co';
process.env.SUPABASE_ANON_KEY = 'sb_publishable_test';
process.env.SUPABASE_SERVICE_ROLE_KEY = 'sb_secret_test';
process.env.KEY_ENCRYPTION_SECRET = 'x'.repeat(40);
delete process.env.GEMINI_MODEL;

const { default: configHandler } = await import('../api/config.js');
const { default: keyHandler } = await import('../api/key.js');
const { default: chatHandler } = await import('../api/ai/chat.js');
const { encryptKey, decryptKey } = await import('../api/_lib/crypto.js');

const KEY_A = 'AIzaSyA_userA_key_0123456789abcdefghijk';
const KEY_B = 'AIzaSyB_userB_key_0123456789abcdefghijk';
const USERS = { 'token-a': { id: 'aaaaaaaa-0000-0000-0000-000000000001', email: 'a@x.com' }, 'token-b': { id: 'bbbbbbbb-0000-0000-0000-000000000002', email: 'b@x.com' } };

let db, geminiCalls, geminiMode, validKeys;
beforeEach(() => { db = new Map(); geminiCalls = []; geminiMode = 'ok'; validKeys = new Set([KEY_A, KEY_B]); });

globalThis.fetch = async (url, opts = {}) => {
  const u = new URL(url);
  const h = opts.headers || {};
  const json = (status, body) => new Response(body === undefined ? null : JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  if (u.host === 'fake.supabase.co' && u.pathname === '/auth/v1/user') {
    assert.equal(h.apikey, 'sb_publishable_test');
    const user = USERS[(h.Authorization || '').replace('Bearer ', '')];
    return user ? json(200, user) : json(401, { msg: 'bad jwt' });
  }
  if (u.host === 'fake.supabase.co' && u.pathname === '/rest/v1/user_gemini_keys') {
    assert.equal(h.apikey, 'sb_secret_test', 'server uses the secret key');
    assert.equal(h.Authorization, undefined, 'non-JWT secret keys must not be sent as Bearer');
    const m = /user_id=eq\.([^&]+)/.exec(u.search);
    const id = m && decodeURIComponent(m[1]);
    if (opts.method === 'POST') { const row = JSON.parse(opts.body); db.set(row.user_id, row); return json(201); }
    if (opts.method === 'DELETE') { db.delete(id); return json(204); }
    return json(200, db.has(id) ? [db.get(id)] : []);
  }
  if (u.host === 'generativelanguage.googleapis.com') {
    const key = h['x-goog-api-key'];
    if (u.pathname === '/v1beta/models') return validKeys.has(key) ? json(200, { models: [] }) : json(400, { error: { message: 'API key not valid', status: 'INVALID_ARGUMENT', details: [{ reason: 'API_KEY_INVALID' }] } });
    const model = decodeURIComponent(u.pathname.split('/models/')[1].split(':')[0]);
    const body = JSON.parse(opts.body);
    geminiCalls.push({ key, model, body });
    if (geminiMode === 'quota') return json(429, { error: { status: 'RESOURCE_EXHAUSTED' } });
    if (geminiMode === 'location') return json(400, { error: { status: 'FAILED_PRECONDITION', message: 'User location is not supported for the API use.' } });
    if (geminiMode === 'cutoff') return json(200, { candidates: [{ content: { parts: [{ text: '{"reply":"half an ans' }] }, finishReason: 'MAX_TOKENS' }] });
    if (geminiMode === 'retired' && model === 'retired-model') return json(404, { error: { status: 'NOT_FOUND' } });
    const last = body.contents.at(-1).parts[0].text;
    const reply = { reply: `answer to: ${last}`, follow_ups: ['next?'], citations: [{ page: 2, excerpt: 'from p2' }, { page: 99, excerpt: 'invented' }] };
    return json(200, { candidates: [{ content: { parts: [{ text: JSON.stringify(reply) }] }, finishReason: 'STOP' }] });
  }
  throw new Error('unexpected fetch ' + url);
};

async function call(handler, { method = 'GET', token, body } = {}) {
  const req = { method, url: '/test', headers: token ? { authorization: `Bearer ${token}` } : {}, body };
  const res = { statusCode: 0, headers: {}, setHeader(k, v) { this.headers[k.toLowerCase()] = v; }, end(s) { this.raw = s; } };
  await handler(req, res);
  return { status: res.statusCode, body: res.raw ? JSON.parse(res.raw) : null, headers: res.headers };
}
const seedKey = (token, key) => db.set(USERS[token].id, { user_id: USERS[token].id, ...encryptKey(key, USERS[token].id), key_hint: 'x' });
const chatBody = (text, extra = {}) => ({ messages: [{ role: 'user', content: text }], level: 'Beginner', ...extra });

test('config returns only public values', async () => {
  const r = await call(configHandler);
  assert.equal(r.status, 200);
  assert.deepEqual(Object.keys(r.body).sort(), ['model', 'supabaseAnonKey', 'supabaseUrl']);
  assert.ok(!JSON.stringify(r.body).includes('sb_secret'));
});

test('config reports missing env vars', async () => {
  const saved = process.env.KEY_ENCRYPTION_SECRET; delete process.env.KEY_ENCRYPTION_SECRET;
  const r = await call(configHandler);
  process.env.KEY_ENCRYPTION_SECRET = saved;
  assert.equal(r.status, 503);
  assert.deepEqual(r.body.missing, ['KEY_ENCRYPTION_SECRET']);
});

test('key and chat endpoints reject missing or bad tokens', async () => {
  for (const h of [keyHandler, chatHandler]) {
    assert.equal((await call(h, { method: h === keyHandler ? 'GET' : 'POST' })).status, 401);
    assert.equal((await call(h, { method: h === keyHandler ? 'GET' : 'POST', token: 'forged' })).status, 401);
  }
  assert.equal((await call(chatHandler, { method: 'GET', token: 'token-a' })).status, 405);
});

test('saving a key verifies it with Google and stores only ciphertext', async () => {
  assert.deepEqual((await call(keyHandler, { token: 'token-a' })).body.hasKey, false);
  const r = await call(keyHandler, { method: 'POST', token: 'token-a', body: { apiKey: KEY_A } });
  assert.equal(r.status, 200);
  assert.equal(r.body.hint, '••••hijk');
  assert.ok(!JSON.stringify(r.body).includes(KEY_A));
  const row = db.get(USERS['token-a'].id);
  assert.ok(row && row.ciphertext && row.iv && row.tag);
  assert.ok(!JSON.stringify(row).includes(KEY_A), 'plaintext key must not be stored');
  const g = await call(keyHandler, { token: 'token-a' });
  assert.equal(g.body.hasKey, true);
  assert.ok(!JSON.stringify(g.body).includes(KEY_A), 'GET never returns the key');
});

test('bad key format and Google-rejected keys are not saved', async () => {
  let r = await call(keyHandler, { method: 'POST', token: 'token-a', body: { apiKey: 'not-a-key' } });
  assert.equal(r.status, 400); assert.equal(r.body.error, 'key-format');
  validKeys.delete(KEY_A);
  r = await call(keyHandler, { method: 'POST', token: 'token-a', body: { apiKey: KEY_A } });
  assert.equal(r.status, 400); assert.equal(r.body.error, 'key-invalid');
  assert.match(r.body.detail, /active and enabled for the Gemini API/);
  assert.equal(db.size, 0);
});

test('chat without a saved key asks the user to add one', async () => {
  const r = await call(chatHandler, { method: 'POST', token: 'token-a', body: chatBody('hi') });
  assert.equal(r.status, 412); assert.equal(r.body.error, 'no-key');
  assert.equal(geminiCalls.length, 0);
});

test('each user is answered with their OWN key', async () => {
  await call(keyHandler, { method: 'POST', token: 'token-a', body: { apiKey: KEY_A } });
  await call(keyHandler, { method: 'POST', token: 'token-b', body: { apiKey: KEY_B } });
  const a = await call(chatHandler, { method: 'POST', token: 'token-a', body: chatBody('from A') });
  const b = await call(chatHandler, { method: 'POST', token: 'token-b', body: chatBody('from B') });
  assert.equal(a.status, 200); assert.equal(b.status, 200);
  assert.equal(a.body.reply, 'answer to: from A');
  assert.deepEqual(geminiCalls.map((c) => c.key), [KEY_A, KEY_B]);
  assert.equal(geminiCalls[0].model, 'gemini-flash-latest');
  assert.deepEqual(a.body.citations, [], 'no document attached → no citations');
});

test('deleting a key stops Gemini use for that user only', async () => {
  await call(keyHandler, { method: 'POST', token: 'token-a', body: { apiKey: KEY_A } });
  await call(keyHandler, { method: 'POST', token: 'token-b', body: { apiKey: KEY_B } });
  assert.equal((await call(keyHandler, { method: 'DELETE', token: 'token-a' })).status, 200);
  assert.equal((await call(chatHandler, { method: 'POST', token: 'token-a', body: chatBody('x') })).status, 412);
  assert.equal((await call(chatHandler, { method: 'POST', token: 'token-b', body: chatBody('x') })).status, 200);
});

test('document answers keep only citations for pages that were sent', async () => {
  await call(keyHandler, { method: 'POST', token: 'token-a', body: { apiKey: KEY_A } });
  const r = await call(chatHandler, { method: 'POST', token: 'token-a', body: chatBody('what is on page 2?', { context_chunks: [{ page: 1, content: 'one' }, { page: 2, content: 'two' }] }) });
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.citations.map((c) => c.page), [2]);
  assert.match(geminiCalls[0].body.systemInstruction.parts[0].text, /\[page 2\]\ntwo/);
});

test('conversation history is sent as alternating turns ending with the user', async () => {
  await call(keyHandler, { method: 'POST', token: 'token-a', body: { apiKey: KEY_A } });
  const messages = [{ role: 'assistant', content: 'orphan' }, { role: 'user', content: 'q1' }, { role: 'assistant', content: 'a1' }, { role: 'user', content: 'q2' }, { role: 'user', content: 'q2b' }];
  const r = await call(chatHandler, { method: 'POST', token: 'token-a', body: { messages } });
  assert.equal(r.status, 200);
  assert.deepEqual(geminiCalls[0].body.contents.map((c) => c.role), ['user', 'model', 'user']);
  assert.equal(geminiCalls[0].body.contents[2].parts[0].text, 'q2\n\nq2b');
  const bad = await call(chatHandler, { method: 'POST', token: 'token-a', body: { messages: [{ role: 'user', content: 'q' }, { role: 'assistant', content: 'a' }] } });
  assert.equal(bad.status, 400);
});

test('quota errors and retired models are handled', async () => {
  await call(keyHandler, { method: 'POST', token: 'token-a', body: { apiKey: KEY_A } });
  geminiMode = 'quota';
  let r = await call(chatHandler, { method: 'POST', token: 'token-a', body: chatBody('q') });
  assert.equal(r.status, 429); assert.equal(r.body.error, 'gemini-quota');
  geminiMode = 'retired'; geminiCalls = [];
  const previousModel = process.env.GEMINI_MODEL;
  process.env.GEMINI_MODEL = 'retired-model';
  try {
    r = await call(chatHandler, { method: 'POST', token: 'token-a', body: chatBody('q') });
  } finally {
    if (previousModel === undefined) delete process.env.GEMINI_MODEL;
    else process.env.GEMINI_MODEL = previousModel;
  }
  assert.equal(r.status, 200);
  assert.deepEqual(geminiCalls.map((c) => c.model), ['retired-model', 'gemini-flash-latest']);
});

test('ciphertext is bound to its user and tamper-evident', () => {
  const enc = encryptKey(KEY_A, 'user-1');
  assert.equal(decryptKey(enc, 'user-1'), KEY_A);
  assert.throws(() => decryptKey(enc, 'user-2'), /key-unreadable/);
  const tampered = { ...enc, ciphertext: Buffer.from('x' + Buffer.from(enc.ciphertext, 'base64').toString('binary').slice(1), 'binary').toString('base64') };
  assert.throws(() => decryptKey(tampered, 'user-1'), /key-unreadable/);
  assert.notEqual(encryptKey(KEY_A, 'user-1').iv, enc.iv, 'fresh IV every time');
});

test('other Gemini 400s and cut-off answers give clear messages', async () => {
  seedKey('token-a', KEY_A);
  geminiMode = 'location';
  let r = await call(chatHandler, { method: 'POST', token: 'token-a', body: chatBody('q') });
  assert.equal(r.status, 400); assert.match(r.body.detail, /location is not supported/);
  assert.ok(!JSON.stringify(r.body).includes(KEY_A));
  geminiMode = 'cutoff';
  r = await call(chatHandler, { method: 'POST', token: 'token-a', body: chatBody('q') });
  assert.equal(r.body.error, 'truncated');
});

test('oversized bodies are refused before parsing', async () => {
  const req = { method: 'POST', url: '/t', headers: { authorization: 'Bearer token-b', 'content-length': '999999' }, body: { apiKey: KEY_A } };
  const res = { statusCode: 0, setHeader() {}, end(s) { this.raw = s; } };
  await keyHandler(req, res);
  assert.equal(res.statusCode, 413);
});

test('shortened GCM tags are rejected', () => {
  const enc = encryptKey(KEY_A, 'user-1');
  const short = { ...enc, tag: Buffer.from(enc.tag, 'base64').subarray(0, 4).toString('base64') };
  assert.throws(() => decryptKey(short, 'user-1'), /key-unreadable/);
});
