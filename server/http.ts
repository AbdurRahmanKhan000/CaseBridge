/**
 * Small HTTP helpers shared by the Vercel function (api/cb.ts) and the local
 * development server. They turn a raw request into a CoreRequest.
 */
import type { CoreRequest } from './core.js';

export function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of String(header || '').split(';')) {
    const eq = part.indexOf('=');
    if (eq < 1) continue;
    out[part.slice(0, eq).trim()] = part.slice(eq + 1).trim();
  }
  return out;
}

type Headers = Record<string, string | string[] | undefined>;
const one = (v: string | string[] | undefined): string => (Array.isArray(v) ? v[0] : v) || '';

/** A browser request from another website is refused (cross-site request forgery defence). */
export function sameOrigin(headers: Headers): boolean {
  const origin = one(headers.origin);
  if (!origin) return true;
  const host = one(headers['x-forwarded-host']) || one(headers.host);
  try {
    return new URL(origin).host === host;
  } catch {
    return false;
  }
}

export function toCoreRequest(action: string, body: unknown, headers: Headers, socketAddress?: string): CoreRequest {
  const forwarded = one(headers['x-forwarded-for']).split(',')[0].trim();
  const proto = one(headers['x-forwarded-proto']).split(',')[0].trim();
  return {
    action,
    body,
    cookies: parseCookies(one(headers.cookie)),
    ip: forwarded || socketAddress || 'unknown',
    secure: proto === 'https',
    origin: (() => {
      const host = one(headers['x-forwarded-host']) || one(headers.host);
      return host ? `${proto === 'https' ? 'https' : 'http'}://${host}` : undefined;
    })(),
  };
}
