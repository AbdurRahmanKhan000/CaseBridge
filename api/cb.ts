/**
 * CaseBridge data API (Vercel serverless function).
 * One endpoint: POST /api/cb?action=<name> with a JSON body.
 * All rules live in server/core.ts; this file only connects it to
 * the shared PostgreSQL database (DATABASE_URL) and to the mail sender.
 */
import type { VercelRequest, VercelResponse } from '@vercel/node';
import pg from 'pg';
import { handle, type Db } from '../server/core.js';
import { sameOrigin, toCoreRequest } from '../server/http.js';
import { sendAlertMail, sendOtpMail } from '../server/mail.js';

let pool: pg.Pool | null = null;

function getDb(): Db | null {
  const url = process.env.DATABASE_URL;
  if (!url) return null;
  if (!pool) {
    const local = /@(localhost|127\.0\.0\.1)[:/]/.test(url);
    // Small pool and plain (unnamed) queries: safe behind Supabase's transaction pooler.
    pool = new pg.Pool({
      connectionString: url,
      max: 2,
      idleTimeoutMillis: 30000,
      connectionTimeoutMillis: 10000,
      ssl: local ? undefined : { rejectUnauthorized: false },
    });
    pool.on('error', () => undefined);
  }
  const p = pool;
  return { query: (text, params) => p.query(text, params as any[]) };
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  res.setHeader('Cache-Control', 'no-store');
  const action = String(Array.isArray(req.query.action) ? req.query.action[0] : req.query.action || '');
  // Vercel's daily cron calls GET /api/cb?action=sweep. Nothing else is allowed by GET.
  const isCronSweep = req.method === 'GET' && action === 'sweep';
  if (req.method !== 'POST' && !isCronSweep) {
    return res.status(405).json({ success: false, error: 'Method not allowed.' });
  }
  if (!sameOrigin(req.headers)) {
    return res.status(403).json({ success: false, error: 'Request refused.' });
  }
  let body: unknown;
  try {
    body = isCronSweep ? {} : typeof req.body === 'string' ? JSON.parse(req.body || '{}') : req.body || {};
  } catch {
    return res.status(400).json({ success: false, error: 'Request body must be valid JSON.' });
  }
  const db = getDb();
  if (!db) {
    return res.status(503).json({ success: false, error: 'The shared database is not configured (DATABASE_URL).' });
  }
  const result = await handle(toCoreRequest(action, body, req.headers, req.socket?.remoteAddress), {
    db,
    env: process.env,
    sendOtp: (to, name, code) => sendOtpMail(process.env, to, name, code),
    sendAlert: (to, subject, text, html) => sendAlertMail(process.env, to, subject, text, html),
  });
  // Alert mails are sent after the database work. Where the host can keep the function
  // alive after the response (Vercel waitUntil) the user does not wait for them.
  if (result.background.length > 0) {
    const pending = Promise.allSettled(result.background);
    const ctx = (globalThis as any)[Symbol.for('@vercel/request-context')]?.get?.();
    if (typeof ctx?.waitUntil === 'function') ctx.waitUntil(pending);
    else await pending;
  }
  if (result.setCookies.length > 0) res.setHeader('Set-Cookie', result.setCookies);
  return res.status(result.status).json(result.body);
}

export const config = { api: { bodyParser: { sizeLimit: '4mb' } } };
