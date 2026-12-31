// AWS Signature Version 4.
import { createHash, createHmac } from 'node:crypto';

const hash = s => createHash('sha256').update(s).digest('hex');
const hmac = (k, s) => createHmac('sha256', k).update(s).digest();
const enc = s => encodeURIComponent(s).replace(/[!'()*]/g, c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

export function signAws({ method, url, body = '', type, region, service, keyId, secret, now = new Date() }) {
  const date = now.toISOString().replace(/[-:]|\.\d{3}/g, ''), day = date.slice(0, 8);
  const signed = new URL(url);
  const query = [...signed.searchParams].map(([k, v]) => [enc(k), enc(v)]).sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : 1)).map(p => p.join('=')).join('&');
  signed.search = query;
  const path = signed.pathname.split('/').map(p => { const once = enc(decodeURIComponent(p)); return service === 's3' ? once : enc(once); }).join('/');
  if (service === 's3') signed.pathname = path;
  const headers = { host: signed.host, 'x-amz-date': date, ...(service === 's3' && { 'x-amz-content-sha256': hash(body) }), ...(type && { 'content-type': type }) };
  const names = Object.keys(headers).sort(), list = names.join(';');
  const canonical = [method, path, query, ...names.map(n => `${n}:${headers[n]}`), '', list, hash(body)].join('\n');
  const scope = `${day}/${region}/${service}/aws4_request`;
  const key = ['aws4_request', service, region, day].reduceRight((k, s) => hmac(k, s), `AWS4${secret}`);
  const signature = hmac(key, ['AWS4-HMAC-SHA256', date, scope, hash(canonical)].join('\n')).toString('hex');
  const { host, ...send } = headers;
  return { url: signed, headers: { ...send, authorization: `AWS4-HMAC-SHA256 Credential=${keyId}/${scope}, SignedHeaders=${list}, Signature=${signature}` } };
}
