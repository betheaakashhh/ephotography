// Minimal AWS Signature V4 for S3-compatible storage (AWS S3, Cloudflare R2,
// Backblaze B2, MinIO, Wasabi). No SDK needed - keeps the installer small.
import crypto from 'node:crypto';

const sha256hex = (data) => crypto.createHash('sha256').update(data).digest('hex');
const hmac = (key, data) => crypto.createHmac('sha256', key).update(data).digest();

export const EMPTY_SHA256 = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';

// RFC 3986 encoding as required by SigV4 (S3 keeps '/' in paths)
export function uriEncode(str, keepSlash = false) {
  return encodeURIComponent(str)
    .replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase())
    .replace(keepSlash ? /%2F/g : /$^/, '/');
}

function amzDate(date) {
  return date.toISOString().replace(/[:-]|\.\d{3}/g, '');
}

function signingKey(secret, dateStamp, region, service) {
  const kDate = hmac('AWS4' + secret, dateStamp);
  const kRegion = hmac(kDate, region);
  const kService = hmac(kRegion, service);
  return hmac(kService, 'aws4_request');
}

function canonicalQuery(query) {
  return Object.keys(query)
    .sort()
    .map((k) => `${uriEncode(k)}=${uriEncode(String(query[k]))}`)
    .join('&');
}

/**
 * Sign a request with an Authorization header.
 * @returns {Record<string,string>} headers to send (includes host, x-amz-date, x-amz-content-sha256, authorization)
 */
export function signRequest({ method, host, path, query = {}, headers = {}, payloadHash = EMPTY_SHA256, accessKeyId, secretAccessKey, region, service = 's3', date = new Date() }) {
  const t = amzDate(date);
  const day = t.slice(0, 8);
  const all = { ...lower(headers), host, 'x-amz-date': t, 'x-amz-content-sha256': payloadHash };
  const names = Object.keys(all).sort();
  const canonicalHeaders = names.map((n) => `${n}:${String(all[n]).trim().replace(/\s+/g, ' ')}\n`).join('');
  const signedHeaders = names.join(';');
  const canonicalRequest = [method, uriEncode(path, true), canonicalQuery(query), canonicalHeaders, signedHeaders, payloadHash].join('\n');
  const scope = `${day}/${region}/${service}/aws4_request`;
  const stringToSign = ['AWS4-HMAC-SHA256', t, scope, sha256hex(canonicalRequest)].join('\n');
  const signature = crypto.createHmac('sha256', signingKey(secretAccessKey, day, region, service)).update(stringToSign).digest('hex');
  return {
    ...all,
    authorization: `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
  };
}

/** Pre-signed GET URL (share links that work in any browser / WhatsApp). */
export function presignUrl({ method = 'GET', protocol = 'https:', host, path, accessKeyId, secretAccessKey, region, expires = 3600, service = 's3', date = new Date() }) {
  const t = amzDate(date);
  const day = t.slice(0, 8);
  const scope = `${day}/${region}/${service}/aws4_request`;
  const query = {
    'X-Amz-Algorithm': 'AWS4-HMAC-SHA256',
    'X-Amz-Credential': `${accessKeyId}/${scope}`,
    'X-Amz-Date': t,
    'X-Amz-Expires': String(expires),
    'X-Amz-SignedHeaders': 'host',
  };
  const canonicalRequest = [method, uriEncode(path, true), canonicalQuery(query), `host:${host}\n`, 'host', 'UNSIGNED-PAYLOAD'].join('\n');
  const stringToSign = ['AWS4-HMAC-SHA256', t, scope, sha256hex(canonicalRequest)].join('\n');
  const signature = crypto.createHmac('sha256', signingKey(secretAccessKey, day, region, service)).update(stringToSign).digest('hex');
  return `${protocol}//${host}${uriEncode(path, true)}?${canonicalQuery(query)}&X-Amz-Signature=${signature}`;
}

function lower(h) {
  const o = {};
  for (const [k, v] of Object.entries(h)) o[k.toLowerCase()] = v;
  return o;
}

export { sha256hex };
