// Notifications to a phone, tablet or computer, using the Web Push standard. The message is encrypted
// for the device, so the browser vendor's relay cannot read it.
import { createCipheriv, createECDH, createHash, createPrivateKey, generateKeyPairSync, hkdfSync, randomBytes, sign } from 'node:crypto';

const b64 = b => Buffer.from(b).toString('base64url');
export function encrypt(text, { p256dh, auth }, salt = randomBytes(16)) {
  const them = Buffer.from(p256dh, 'base64url'), ecdh = createECDH('prime256v1'), us = ecdh.generateKeys();
  const hkdf = (ikm, s, info, len) => Buffer.from(hkdfSync('sha256', ikm, s, info, len));
  const ikm = hkdf(ecdh.computeSecret(them), Buffer.from(auth, 'base64url'), Buffer.concat([Buffer.from('WebPush: info\0'), them, us]), 32);
  const c = createCipheriv('aes-128-gcm', hkdf(ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16), hkdf(ikm, salt, Buffer.from('Content-Encoding: nonce\0'), 12));
  const size = Buffer.alloc(4); size.writeUInt32BE(4096);
  return Buffer.concat([salt, size, Buffer.from([us.length]), us, c.update(Buffer.concat([Buffer.from(text), Buffer.from([2])])), c.final(), c.getAuthTag()]);
}

export function openPush({ db, vault, outbound, log }) {
  function keys() {
    let k = db.setting('push');
    if (!k) { const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' }), j = privateKey.export({ format: 'jwk' }); db.setSetting('push', k = vault.encrypt('push', JSON.stringify(j))); }
    const j = JSON.parse(vault.decrypt('push', k));
    return { priv: createPrivateKey({ key: j, format: 'jwk' }), pub: b64(Buffer.concat([Buffer.from([4]), Buffer.from(j.x, 'base64url'), Buffer.from(j.y, 'base64url')])) };
  }
  return {
    publicKey: () => keys().pub,
    add(s) {
      const ok = v => typeof v === 'string' && /^[\w-]{10,200}={0,2}$/.test(v);
      if (!URL.canParse(s?.endpoint) || !s.endpoint.startsWith('https://') || !ok(s.keys?.p256dh) || !ok(s.keys?.auth)) return false;
      const sub = { endpoint: s.endpoint, p256dh: s.keys.p256dh, auth: s.keys.auth };
      db.run('INSERT INTO devices VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET sub=excluded.sub', createHash('sha256').update(s.endpoint).digest('base64url'), JSON.stringify(sub), Date.now());
      return true;
    },
    remove: endpoint => db.run('DELETE FROM devices WHERE id=?', createHash('sha256').update(String(endpoint)).digest('base64url')),
    async send(title, body, page) {
      const list = db.all('SELECT * FROM devices'); if (!list.length) return;
      const { priv, pub } = keys(), text = JSON.stringify({ title: title.slice(0, 120), body: String(body ?? '').replace(/[*_#`|]/g, '').replace(/\s+/g, ' ').trim().slice(0, 300), page });
      await Promise.all(list.map(async ({ id, sub }) => {
        try {
          const s = JSON.parse(sub), head = `${b64('{"typ":"JWT","alg":"ES256"}')}.${b64(JSON.stringify({ aud: new URL(s.endpoint).origin, exp: Math.floor(Date.now() / 1000) + 43_200, sub: 'https://github.com' }))}`;
          const jwt = `${head}.${b64(sign('sha256', Buffer.from(head), { key: priv, dsaEncoding: 'ieee-p1363' }))}`;
          const r = await outbound(s.endpoint, { method: 'POST', signal: AbortSignal.timeout(15_000), body: encrypt(text, s), headers: { authorization: `vapid t=${jwt}, k=${pub}`, 'content-encoding': 'aes128gcm', 'content-type': 'application/octet-stream', ttl: '43200', urgency: 'high' } });
          if (r.status === 404 || r.status === 410) db.run('DELETE FROM devices WHERE id=?', id); // the person turned it off
        } catch (e) { log(`Notification failed: ${e.message}`); }
      }));
    },
  };
}
