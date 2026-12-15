import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { httpError } from './http.js';

// AES-256-GCM. The 256-bit key is derived from KEY_ENCRYPTION_SECRET (a long
// random string you set in Vercel). The user's id is bound in as additional
// authenticated data, so a ciphertext copied onto another user's row will not
// decrypt.
function masterKey() {
  const secret = process.env.KEY_ENCRYPTION_SECRET || '';
  if (secret.length < 32) throw httpError(503, 'not-configured', { detail: 'KEY_ENCRYPTION_SECRET must be at least 32 characters.' });
  return createHash('sha256').update(secret, 'utf8').digest();
}

export function encryptKey(plain, userId) {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', masterKey(), iv, { authTagLength: 16 });
  c.setAAD(Buffer.from(String(userId), 'utf8'));
  const ct = Buffer.concat([c.update(plain, 'utf8'), c.final()]);
  return { ciphertext: ct.toString('base64'), iv: iv.toString('base64'), tag: c.getAuthTag().toString('base64') };
}

export function decryptKey(row, userId) {
  try {
    const d = createDecipheriv('aes-256-gcm', masterKey(), Buffer.from(row.iv, 'base64'), { authTagLength: 16 });
    d.setAAD(Buffer.from(String(userId), 'utf8'));
    const tag = Buffer.from(row.tag, 'base64');
    if (tag.length !== 16) throw new Error('bad tag');
    d.setAuthTag(tag);
    return Buffer.concat([d.update(Buffer.from(row.ciphertext, 'base64')), d.final()]).toString('utf8');
  } catch (e) {
    if (e.status) throw e;
    // Happens if KEY_ENCRYPTION_SECRET was changed after keys were saved.
    throw httpError(409, 'key-unreadable', { detail: 'Your saved Gemini key could not be decrypted. Please save it again in Settings.' });
  }
}

export function keyHint(plain) {
  return '••••' + plain.slice(-4);
}
