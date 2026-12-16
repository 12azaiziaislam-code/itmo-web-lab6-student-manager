import { createHmac, timingSafeEqual } from 'node:crypto';

const ALG_MAP = {
  HS256: 'sha256',
  HS384: 'sha384',
  HS512: 'sha512'
};

function decodeBase64Url(str) {
  const base64 = str.replace(/-/g, '+').replace(/_/g, '/');
  const pad = (4 - (base64.length % 4)) % 4;
  return Buffer.from(base64 + '='.repeat(pad), 'base64');
}

export function parseCookies(cookieHeader) {
  const cookies = {};
  if (!cookieHeader || typeof cookieHeader !== 'string') {
    return cookies;
  }

  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    const rawVal = part.slice(idx + 1).trim();
    if (!key) continue;
    try {
      cookies[key] = decodeURIComponent(rawVal);
    } catch {
      cookies[key] = rawVal;
    }
  }

  return cookies;
}

export function verifyAccessToken(token, secret) {
  if (!token || typeof token !== 'string' || !secret) {
    return null;
  }

  const parts = token.split('.');
  if (parts.length !== 3) {
    return null;
  }

  let header;
  let payload;
  try {
    header = JSON.parse(decodeBase64Url(parts[0]).toString('utf8'));
    payload = JSON.parse(decodeBase64Url(parts[1]).toString('utf8'));
  } catch {
    return null;
  }

  const hashAlg = ALG_MAP[header?.alg];
  if (!hashAlg) {
    return null;
  }

  const expectedSig = createHmac(hashAlg, Buffer.from(secret, 'utf8'))
    .update(`${parts[0]}.${parts[1]}`)
    .digest();
  const actualSig = decodeBase64Url(parts[2]);

  if (expectedSig.length !== actualSig.length || !timingSafeEqual(expectedSig, actualSig)) {
    return null;
  }

  if (payload?.type !== 'access') {
    return null;
  }

  if (typeof payload?.exp !== 'number' || Date.now() >= payload.exp * 1000) {
    return null;
  }

  if (!payload?.sub || !payload?.role) {
    return null;
  }

  return {
    username: String(payload.sub),
    role: String(payload.role)
  };
}
