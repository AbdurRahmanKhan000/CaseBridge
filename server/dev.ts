/**
 * Local development only: serves /api/cb inside the Vite dev/preview server so
 * the site can be run on a laptop exactly as it runs on Vercel.
 *
 *  - DATABASE_URL set       -> uses that PostgreSQL database.
 *  - CB_DEV_PGLITE=1        -> uses a throw-away in-memory PostgreSQL (PGlite) with db/schema.sql applied.
 *  - CB_DEV_OTP_FILE=<path> -> writes sign-in codes to that file instead of emailing them (testing only).
 *  - CB_DEV_CLOCK_OFFSET_FILE=<path> -> milliseconds to add to the server clock (testing only).
 *
 * None of this code is part of the deployed site.
 */
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Plugin } from 'vite';
import { handle, type Db } from './core.js';
import { sameOrigin, toCoreRequest } from './http.js';
import { sendAlertMail, sendOtpMail } from './mail.js';

let dbPromise: Promise<Db | null> | null = null;

async function openDb(): Promise<Db | null> {
  if (process.env.DATABASE_URL) {
    const pg = (await import('pg')).default;
    const local = /@(localhost|127\.0\.0\.1)[:/]/.test(process.env.DATABASE_URL);
    const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 2, ssl: local ? undefined : { rejectUnauthorized: false } });
    return { query: (text, params) => pool.query(text, params as any[]) };
  }
  if (process.env.CB_DEV_PGLITE === '1') {
    const { PGlite } = await import('@electric-sql/pglite');
    const lite = new PGlite();
    await lite.exec(readFileSync(path.resolve(process.cwd(), 'db/schema.sql'), 'utf8'));
    return { query: (text, params) => lite.query(text, params as any[]) };
  }
  return null;
}

async function onRequest(req: IncomingMessage, res: ServerResponse) {
  const send = (status: number, body: unknown, cookies: string[] = []) => {
    res.statusCode = status;
    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Cache-Control', 'no-store');
    if (cookies.length > 0) res.setHeader('Set-Cookie', cookies);
    res.end(JSON.stringify(body));
  };
  const action = new URL(req.url || '', 'http://localhost').searchParams.get('action') || '';
  const isCronSweep = req.method === 'GET' && action === 'sweep';
  if (req.method !== 'POST' && !isCronSweep) return send(405, { success: false, error: 'Method not allowed.' });
  if (!sameOrigin(req.headers)) return send(403, { success: false, error: 'Request refused.' });

  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  let body: unknown;
  try {
    body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
  } catch {
    return send(400, { success: false, error: 'Request body must be valid JSON.' });
  }

  dbPromise = dbPromise || openDb();
  const db = await dbPromise;
  if (!db) return send(503, { success: false, error: 'The shared database is not configured (DATABASE_URL).' });

  const otpFile = process.env.CB_DEV_OTP_FILE;
  const mailFile = process.env.CB_DEV_MAIL_FILE;
  // Testing aid: a file holding a number of milliseconds moves the server clock forward (to test overdue cases).
  const clockFile = process.env.CB_DEV_CLOCK_OFFSET_FILE;
  const offset = clockFile && existsSync(clockFile) ? Number(readFileSync(clockFile, 'utf8').trim()) || 0 : 0;
  const result = await handle(toCoreRequest(action, body, req.headers, req.socket.remoteAddress), {
    db,
    env: process.env,
    now: () => Date.now() + offset,
    sendOtp: otpFile
      ? async (to, _name, code) => appendFileSync(otpFile, `${to} ${code}\n`)
      : (to, name, code) => sendOtpMail(process.env, to, name, code),
    // Testing aid: with CB_DEV_MAIL_FILE set, alert mails are written to that file (one JSON line each) instead of being sent.
    sendAlert: mailFile
      ? async (to, subject, text, html) => appendFileSync(mailFile, JSON.stringify({ to, subject, text, html }) + '\n')
      : (to, subject, text, html) => sendAlertMail(process.env, to, subject, text, html),
  });
  await Promise.allSettled(result.background);
  send(result.status, result.body, result.setCookies);
}

export function casebridgeApiPlugin(): Plugin {
  const middleware = (req: IncomingMessage, res: ServerResponse, next: () => void) => {
    if (!req.url?.startsWith('/api/cb')) return next();
    onRequest(req, res).catch(() => {
      res.statusCode = 500;
      res.end(JSON.stringify({ success: false, error: 'The server could not complete this request. Please try again.' }));
    });
  };
  return {
    name: 'casebridge-api',
    configureServer(server) {
      server.middlewares.use(middleware);
    },
    configurePreviewServer(server) {
      server.middlewares.use(middleware);
    },
  };
}
