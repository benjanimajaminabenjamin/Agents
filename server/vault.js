// Credentials are encrypted at rest and only decrypted at the moment a request leaves the gateway.
import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

const sha = s => createHash('sha256').update(s).digest();

function fromFile(dir, name, make, announce) {
  const f = join(dir, name);
  if (!existsSync(f)) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(f, make(), { mode: 0o600 });
    announce?.(readFileSync(f, 'utf8'));
  }
  return readFileSync(f, 'utf8').trim();
}

export function openVault({ dir, secret, password, log }) {
  if (secret && secret.length < 32) throw new Error('APP_SECRET must be at least 32 characters. Try: openssl rand -hex 32');
  if (password && password.length < 10) throw new Error('APP_PASSWORD must be at least 10 characters.');
  const master = secret || fromFile(dir, 'secret.key', () => randomBytes(32).toString('hex'));
  const pass = password || fromFile(dir, 'password', () => randomBytes(12).toString('base64url'),
    p => log(`No APP_PASSWORD set, so one was created: ${p}  (also saved in ${join(dir, 'password')})`));
  const key = sha(`encrypt:${master}`);
  // Changing the password or the secret signs everyone out.
  const sign = s => createHmac('sha256', sha(`session:${master}:${pass}`)).update(s).digest('base64url');
  const same = (a, b) => timingSafeEqual(sha(a), sha(b));

  return {
    encrypt(id, text) {
      const iv = randomBytes(12), c = createCipheriv('aes-256-gcm', key, iv).setAAD(Buffer.from(id));
      const body = Buffer.concat([c.update(text, 'utf8'), c.final()]);
      return Buffer.concat([iv, c.getAuthTag(), body]).toString('base64');
    },
    decrypt(id, blob) {
      const b = Buffer.from(blob, 'base64');
      const d = createDecipheriv('aes-256-gcm', key, b.subarray(0, 12)).setAAD(Buffer.from(id)).setAuthTag(b.subarray(12, 28));
      return Buffer.concat([d.update(b.subarray(28)), d.final()]).toString('utf8');
    },
    checkPassword: p => same(String(p), pass),
    newSession(days = 30) { const exp = String(Date.now() + days * 864e5); return `${exp}.${sign(exp)}`; },
    checkSession(t = '') { const [exp, sig] = t.split('.'); return !!sig && same(sig, sign(exp)) && Number(exp) > Date.now(); },
  };
}
