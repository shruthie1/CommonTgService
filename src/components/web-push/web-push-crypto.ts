import {
  createCipheriv,
  createECDH,
  createPrivateKey,
  createSign,
  hkdfSync,
  randomBytes,
} from 'crypto';

export interface PushKeys {
  p256dh: string;
  auth: string;
}

export interface VapidConfig {
  publicKey: string;
  privateKey: string;
  subject: string;
}

function toBase64Url(buf: Buffer): string {
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function fromBase64Url(str: string): Buffer {
  const padded = str + '='.repeat((4 - (str.length % 4)) % 4);
  return Buffer.from(padded.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
}

const ALLOWED_PUSH_HOST_PATTERNS: RegExp[] = [
  /^fcm\.googleapis\.com$/i,
  /^android\.googleapis\.com$/i,
  /^updates\.push\.services\.mozilla\.com$/i,
  /^(?:[a-z0-9-]+\.)?push\.apple\.com$/i,
  /^(?:[a-z0-9-]+\.)?notify\.windows\.com$/i,
  /^(?:[a-z0-9-]+\.)?push\.samsungosp\.com$/i,
  /^(?:[a-z0-9-]+\.)?push\.opera\.com$/i,
];

export function isAllowedPushEndpoint(endpoint: string): boolean {
  try {
    const parsed = new URL(endpoint);
    if (parsed.protocol !== 'https:') return false;
    if (parsed.username || parsed.password) return false;
    if (parsed.port && parsed.port !== '443') return false;
    return ALLOWED_PUSH_HOST_PATTERNS.some((pattern) => pattern.test(parsed.hostname));
  } catch {
    return false;
  }
}

export function isValidPushKeys(keys?: Partial<PushKeys>): boolean {
  if (!keys?.p256dh || !keys?.auth) return false;
  try {
    const pub = fromBase64Url(keys.p256dh);
    const auth = fromBase64Url(keys.auth);
    return pub.length === 65 && pub[0] === 0x04 && auth.length === 16;
  } catch {
    return false;
  }
}

export function generateVapidKeyPair(): { publicKey: string; privateKey: string } {
  const ecdh = createECDH('prime256v1');
  ecdh.generateKeys();
  return {
    publicKey: toBase64Url(ecdh.getPublicKey()),
    privateKey: toBase64Url(ecdh.getPrivateKey()),
  };
}

/**
 * Generates an RFC 8292 VAPID ES256 Authorization header (`vapid t=<jwt>, k=<pub>`).
 */
export function buildVapidAuthHeader(endpoint: string, vapid: VapidConfig, nowSec = Math.floor(Date.now() / 1000)): string {
  const origin = new URL(endpoint).origin;
  const header = toBase64Url(Buffer.from(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const claims = toBase64Url(
    Buffer.from(
      JSON.stringify({
        aud: origin,
        exp: nowSec + 12 * 60 * 60,
        sub: vapid.subject,
      }),
    ),
  );
  const signingInput = `${header}.${claims}`;

  const rawPub = fromBase64Url(vapid.publicKey);
  if (rawPub.length !== 65 || rawPub[0] !== 0x04) {
    throw new Error('Invalid VAPID public key (expected 65-byte uncompressed P-256 point)');
  }
  const x = toBase64Url(rawPub.subarray(1, 33));
  const y = toBase64Url(rawPub.subarray(33, 65));
  const d = vapid.privateKey;

  const privateKey = createPrivateKey({
    key: { kty: 'EC', crv: 'P-256', x, y, d },
    format: 'jwk',
  });

  const signer = createSign('SHA256');
  signer.update(signingInput);
  signer.end();
  const signature = signer.sign({ key: privateKey, dsaEncoding: 'ieee-p1363' });

  return `vapid t=${signingInput}.${toBase64Url(signature)}, k=${vapid.publicKey}`;
}

/**
 * Encrypts a UTF-8 Web Push payload using RFC 8291 (`aes128gcm` content encoding).
 */
export function encryptWebPushPayload(plaintext: string | Buffer, keys: PushKeys): Buffer {
  const userPublicKey = fromBase64Url(keys.p256dh);
  const authSecret = fromBase64Url(keys.auth);
  if (userPublicKey.length !== 65 || userPublicKey[0] !== 0x04) {
    throw new Error('Invalid subscription p256dh key');
  }
  if (authSecret.length !== 16) {
    throw new Error('Invalid subscription auth secret');
  }

  const localEcdh = createECDH('prime256v1');
  localEcdh.generateKeys();
  const localPublicKey = localEcdh.getPublicKey();
  const sharedSecret = localEcdh.computeSecret(userPublicKey);

  const salt = randomBytes(16);
  const keyInfo = Buffer.concat([
    Buffer.from('WebPush: info\0', 'utf8'),
    userPublicKey,
    localPublicKey,
  ]);
  const ikm = Buffer.from(hkdfSync('sha256', sharedSecret, authSecret, keyInfo, 32));

  const cek = Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0', 'utf8'), 16));
  const nonce = Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0', 'utf8'), 12));

  const recordPayload = Buffer.concat([
    Buffer.isBuffer(plaintext) ? plaintext : Buffer.from(plaintext, 'utf8'),
    Buffer.from([0x02]),
  ]);

  const cipher = createCipheriv('aes-128-gcm', cek, nonce);
  const ciphertext = Buffer.concat([cipher.update(recordPayload), cipher.final(), cipher.getAuthTag()]);

  const recordSize = Buffer.alloc(4);
  recordSize.writeUInt32BE(4096, 0);
  const header = Buffer.concat([salt, recordSize, Buffer.from([localPublicKey.length]), localPublicKey]);

  return Buffer.concat([header, ciphertext]);
}
