// Small helpers shared by the API routes. Files under api/_lib are not routes
// (Vercel skips paths that start with an underscore).

export function send(res, status, body, headers = {}) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', headers['Cache-Control'] || 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  for (const [k, v] of Object.entries(headers)) if (k !== 'Cache-Control') res.setHeader(k, v);
  res.end(JSON.stringify(body));
}

export async function readJson(req, limitBytes = 400_000) {
  // Vercel parses JSON bodies before the handler runs, so check the declared size first.
  const declared = Number(req.headers?.['content-length'] || 0);
  if (declared > limitBytes) throw httpError(413, 'too-large');
  if (req.body !== undefined && req.body !== null && typeof req.body === 'object' && !Buffer.isBuffer(req.body)) return req.body;
  if (typeof req.body === 'string') {
    if (req.body.length > limitBytes) throw httpError(413, 'too-large');
    return parseOrThrow(req.body);
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limitBytes) throw httpError(413, 'too-large');
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8');
  return raw ? parseOrThrow(raw) : {};
}

function parseOrThrow(raw) {
  try { return JSON.parse(raw); } catch { throw httpError(400, 'bad-json'); }
}

export function httpError(status, code, extra = {}) {
  const e = new Error(code);
  e.status = status;
  e.code = code;
  Object.assign(e, extra);
  return e;
}

export function bearer(req) {
  const h = req.headers?.authorization || req.headers?.Authorization || '';
  const m = /^Bearer\s+(.+)$/i.exec(h);
  return m ? m[1].trim() : null;
}

// Wraps a route so thrown httpErrors become clean JSON responses and nothing
// sensitive (keys, stack traces) ever leaks into a response body.
export function route(methods, fn) {
  return async function handler(req, res) {
    if (!methods.includes(req.method)) {
      return send(res, 405, { error: 'method-not-allowed' }, { Allow: methods.join(', ') });
    }
    try {
      await fn(req, res);
    } catch (e) {
      const status = e.status || e.statusCode || 500;
      if (status >= 500) console.error('[api]', req.url, e.code || e.message);
      const code = e.code && typeof e.code === 'string' && !e.statusCode ? e.code : status === 400 ? 'bad-request' : status === 413 ? 'too-large' : 'server-error';
      send(res, status, { error: code, ...(e.detail ? { detail: e.detail } : {}) });
    }
  };
}

// Tiny per-instance rate limiter (best effort on serverless; protects the
// function quota from a runaway client loop).
const buckets = new Map();
export function rateLimit(key, limit = 20, windowMs = 60_000) {
  const now = Date.now();
  const b = buckets.get(key) || { n: 0, reset: now + windowMs };
  if (now > b.reset) { b.n = 0; b.reset = now + windowMs; }
  b.n += 1;
  buckets.set(key, b);
  if (buckets.size > 5000) for (const [k, v] of buckets) if (now > v.reset) buckets.delete(k);
  if (b.n > limit) throw httpError(429, 'rate-limited', { detail: 'Too many requests — wait a minute.' });
}
