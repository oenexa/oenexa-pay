import http from 'node:http';
import type { QuantumAuthService } from '../auth/QuantumAuthService.js';
import { parseJsonBody, sendJson } from './httpUtils.js';

export interface AuthRouteDeps {
  quantumAuth: QuantumAuthService;
}

const SESSION_COOKIE_NAME = 'oenexa_pq_session';

function extractSessionToken(req: http.IncomingMessage): string | null {
  const authHeader = req.headers.authorization;
  if (typeof authHeader === 'string' && authHeader.startsWith('Bearer ')) {
    const tok = authHeader.slice(7).trim();
    if (tok) return tok;
  }
  const cookieHeader = req.headers.cookie;
  if (typeof cookieHeader === 'string') {
    for (const part of cookieHeader.split(';')) {
      const idx = part.indexOf('=');
      if (idx <= 0) continue;
      const k = part.slice(0, idx).trim();
      const v = part.slice(idx + 1).trim();
      if (k === SESSION_COOKIE_NAME && v) return decodeURIComponent(v);
    }
  }
  return null;
}

function setSessionCookie(req: http.IncomingMessage, res: http.ServerResponse, token: string): void {
  const isHttps =
    req.headers['x-forwarded-proto'] === 'https' || process.env.NODE_ENV === 'production';
  const attrs = [
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Strict',
    'Max-Age=86400',
    ...(isHttps ? ['Secure'] : []),
  ];
  res.setHeader('Set-Cookie', attrs.join('; '));
}

function clearSessionCookie(req: http.IncomingMessage, res: http.ServerResponse): void {
  const isHttps =
    req.headers['x-forwarded-proto'] === 'https' || process.env.NODE_ENV === 'production';
  const attrs = [
    `${SESSION_COOKIE_NAME}=`,
    'Path=/',
    'HttpOnly',
    'SameSite=Strict',
    'Max-Age=0',
    ...(isHttps ? ['Secure'] : []),
  ];
  res.setHeader('Set-Cookie', attrs.join('; '));
}

export async function handleAuthRoute(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  url: string,
  method: string,
  deps: AuthRouteDeps
): Promise<boolean> {
  const { quantumAuth } = deps;
  const parsedUrl = new URL(url, 'http://localhost');
  const pathname = parsedUrl.pathname;

  if (pathname === '/api/v1/auth/pq/handshake' && method === 'GET') {
    const handshake = quantumAuth.createHandshake();
    sendJson(res, 200, { success: true, data: handshake });
    return true;
  }

  if (pathname === '/api/v1/auth/pq/challenge' && method === 'POST') {
    const body = await parseJsonBody(req);
    const challenge = await quantumAuth.createKeyLoginChallenge(body?.identifier ?? body?.email ?? '');
    sendJson(res, 200, { success: true, data: challenge });
    return true;
  }

  if (pathname === '/api/v1/auth/pq/verify' && method === 'POST') {
    const body = await parseJsonBody(req);
    const session = await quantumAuth.verifyKeyLogin(body);
    setSessionCookie(req, res, session.accessToken);
    sendJson(res, 200, { success: true, ...session });
    return true;
  }

  if (pathname === '/api/v1/auth/register' && method === 'POST') {
    const body = await parseJsonBody(req);
    const session = await quantumAuth.register(body);
    setSessionCookie(req, res, session.accessToken);
    sendJson(res, 201, { success: true, ...session });
    return true;
  }

  if (pathname === '/api/v1/auth/login' && method === 'POST') {
    const body = await parseJsonBody(req);
    const session = await quantumAuth.login(body);
    setSessionCookie(req, res, session.accessToken);
    sendJson(res, 200, { success: true, ...session });
    return true;
  }

  if (pathname === '/api/v1/auth/me' && method === 'GET') {
    const token = extractSessionToken(req);
    if (!token) {
      sendJson(res, 401, { success: false, code: 'UNAUTHENTICATED', error: 'No active quantum session.' });
      return true;
    }
    const profile = await quantumAuth.getAuthenticatedProfile(token);
    if (!profile) {
      clearSessionCookie(req, res);
      sendJson(res, 401, { success: false, code: 'SESSION_EXPIRED', error: 'Quantum session expired or revoked.' });
      return true;
    }
    sendJson(res, 200, { success: true, ...profile });
    return true;
  }

  if (pathname === '/api/v1/auth/logout' && method === 'POST') {
    const token = extractSessionToken(req);
    if (token) {
      await quantumAuth.logout(token);
    }
    clearSessionCookie(req, res);
    sendJson(res, 200, { success: true, revoked: true });
    return true;
  }

  return false;
}
