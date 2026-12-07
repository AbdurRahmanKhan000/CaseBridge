/**
 * CaseBridge server core.
 *
 * Every rule that protects a case runs here, on the server, against one shared
 * PostgreSQL database: student access only by tracking code, staff access only
 * with a signed session cookie, role checks on every staff action, tracking
 * codes stored only as a keyed hash, and abuse limits.
 *
 * This file has no hosting-specific code. api/cb.ts adapts it to Vercel and the
 * tests / local server call handle() directly.
 */
import { createHmac, randomBytes, randomInt, randomUUID, timingSafeEqual } from 'node:crypto';
import {
  ALLOWED_ATTACHMENT_MIMES,
  ATTACHMENT_CHUNK_BYTES,
  MAX_ATTACHMENTS_PER_CASE,
  MAX_ATTACHMENT_BYTES,
  PRIORITIES,
  ROLES,
  STATUSES,
  TRACKING_ALPHABET,
  allowedTransitions,
  canAccessCase,
  contentMatchesType,
  deadlineDays,
  formatTrackingCode,
  isOverdue,
  normalizeTrackingCode,
  validateAttachmentMeta,
  type RulePriority,
  type RuleRole,
  type RuleStatus,
} from './rules.js';

export interface Db {
  query(text: string, params?: unknown[]): Promise<{ rows: any[] }>;
}

export interface CoreDeps {
  db: Db;
  env: Record<string, string | undefined>;
  /** Delivers the sign-in code. Throws an Error with a user-readable message (and optional .status) on failure. */
  sendOtp: (to: string, staffName: string, code: string) => Promise<void>;
  /** Delivers a staff alert (assignment, overdue). Optional: without it no alert mail is sent. */
  sendAlert?: (to: string, subject: string, text: string, html: string) => Promise<void>;
  now?: () => number;
}

export interface CoreRequest {
  action: string;
  body: any;
  cookies: Record<string, string>;
  /** Network address of the caller. Only ever stored as a keyed hash. */
  ip: string;
  /** True when the request arrived over HTTPS (adds the Secure flag to cookies). */
  secure: boolean;
  /** Public address of the site (https://host), used only for the portal link in staff alert mails. */
  origin?: string;
}

export interface CoreResponse {
  status: number;
  body: any;
  setCookies: string[];
  /** Alert mails still being sent. They never change the response; the host lets them finish. */
  background: Promise<void>[];
}

const SESSION_COOKIE = 'cb_session';
const GATE_COOKIE = 'cb_gate';
const SESSION_TTL_MS = 8 * 60 * 60 * 1000;
const GATE_TTL_MS = 30 * 60 * 1000;
const OTP_TTL_MS = 5 * 60 * 1000;
const OTP_MAX_ATTEMPTS = 5;
const UPLOAD_WINDOW_MS = 30 * 60 * 1000;

const DEFAULT_SETTINGS = {
  institutionName: 'Metropolitan University Integrity & Case Office',
  supportEmail: 'integrity-helpdesk@university.edu',
  emergencyPhone: '555-0199',
  dataRetentionDays: 180,
  slaDaysLow: 14,
  slaDaysMedium: 7,
  slaDaysHigh: 3,
  slaDaysCriticalHours: 24,
  allowFileUploads: true,
  maxUploadSizeBytes: 5 * 1024 * 1024,
};

const DEFAULT_CATEGORIES: Array<[string, string, string, number]> = [
  ['cat-1', 'Harassment', 'Unwanted verbal, physical, sexual, or visual conduct violating dignity.', 3],
  ['cat-2', 'Bullying', 'Persistent intimidation, humiliation, or psychological distress by peers or faculty.', 5],
  ['cat-3', 'Corruption', 'Misuse of authority, bribery, financial fraud, or grade altering for favors.', 5],
  ['cat-4', 'Discrimination', 'Unfavorable treatment based on race, gender, disability, religion, or origin.', 5],
  ['cat-5', 'Unfair Treatment', 'Arbitrary grading, procedural bias, or violation of student handbook policies.', 7],
  ['cat-6', 'Academic Issue', 'Plagiarism disputes, exam misconduct allegations, or advisor neglect.', 7],
  ['cat-7', 'Administrative Issue', 'Fee mismanagement, enrollment obstacles, or delayed transcript services.', 10],
  ['cat-8', 'Other', 'Other institutional grievances not captured in predefined categories.', 7],
];

class HttpError extends Error {
  status: number;
  extra?: Record<string, unknown>;
  constructor(status: number, message: string, extra?: Record<string, unknown>) {
    super(message);
    this.status = status;
    this.extra = extra;
  }
}

interface StaffUser {
  id: string;
  email: string;
  fullName: string;
  role: RuleRole;
  department: string;
  isActive: boolean;
  createdAt: string;
  lastLoginAt?: string;
}

const iso = (v: unknown): string => (v instanceof Date ? v : new Date(v as any)).toISOString();
const isoOpt = (v: unknown): string | undefined => (v === null || v === undefined ? undefined : iso(v));
const str = (v: unknown, max = 20000): string => (typeof v === 'string' ? v : v === null || v === undefined ? '' : String(v)).slice(0, max);
const newId = (prefix: string) => `${prefix}-${randomUUID()}`;

function hmac(secret: string, value: string): string {
  return createHmac('sha256', secret).update(value).digest('hex');
}

function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

function mapUser(r: any): StaffUser {
  return {
    id: r.id,
    email: r.email,
    fullName: r.full_name,
    role: r.role,
    department: r.department,
    isActive: r.is_active,
    createdAt: iso(r.created_at),
    lastLoginAt: isoOpt(r.last_login_at),
  };
}

function mapCategory(r: any) {
  return { id: r.id, name: r.name, description: r.description, slaDays: r.sla_days, isActive: r.is_active };
}

function mapAudit(r: any) {
  return {
    id: r.id,
    caseId: r.case_id ?? undefined,
    caseRef: r.case_ref ?? undefined,
    actionType: r.action_type,
    actorRole: r.actor_role,
    actorName: r.actor_name,
    details: r.details,
    createdAt: iso(r.created_at),
  };
}

export async function handle(req: CoreRequest, deps: CoreDeps): Promise<CoreResponse> {
  const setCookies: string[] = [];
  const background: Promise<void>[] = [];
  try {
    const body = await run(req, deps, setCookies, background);
    return { status: 200, body, setCookies, background };
  } catch (err) {
    if (err instanceof HttpError) {
      return { status: err.status, body: { success: false, error: err.message, ...(err.extra || {}) }, setCookies, background };
    }
    console.error('[CaseBridge API]', err instanceof Error ? err.message : 'Unknown error');
    return { status: 500, body: { success: false, error: 'The server could not complete this request. Please try again.' }, setCookies, background };
  }
}

const SWEEP_INTERVAL_MS = 10 * 60 * 1000;
const escapeHtml = (value: string) =>
  value.replace(/[&<>'"]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;' })[ch] ?? ch);

async function run(req: CoreRequest, deps: CoreDeps, setCookies: string[], background: Promise<void>[]): Promise<any> {
  const { db, env } = deps;
  const now = () => (deps.now ? deps.now() : Date.now());
  const body = req.body && typeof req.body === 'object' ? req.body : {};

  const trackingSalt = env.TRACKING_CODE_SALT || '';
  const sessionSecret = env.SESSION_SECRET || '';
  if (trackingSalt.length < 16 || sessionSecret.length < 16) {
    throw new HttpError(503, 'The server is not configured yet. TRACKING_CODE_SALT and SESSION_SECRET must be set.');
  }

  // ---------- shared helpers ----------
  const hashCode = (core12: string) => hmac(trackingSalt, `tracking:${core12}`);
  const ipKey = (scope: string) => `${scope}:${hmac(sessionSecret, `ip:${req.ip || 'unknown'}`).slice(0, 40)}`;

  const cookie = (name: string, value: string, maxAgeMs: number) =>
    `${name}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${Math.floor(maxAgeMs / 1000)}${req.secure ? '; Secure' : ''}`;

  const signToken = (payload: Record<string, unknown>) => {
    const data = Buffer.from(JSON.stringify(payload)).toString('base64url');
    return `${data}.${hmac(sessionSecret, `cookie:${data}`)}`;
  };
  const readToken = (raw: string | undefined): Record<string, any> | null => {
    if (!raw) return null;
    const dot = raw.lastIndexOf('.');
    if (dot < 1) return null;
    const data = raw.slice(0, dot);
    if (!safeEqual(raw.slice(dot + 1), hmac(sessionSecret, `cookie:${data}`))) return null;
    try {
      const payload = JSON.parse(Buffer.from(data, 'base64url').toString('utf8'));
      if (typeof payload.e !== 'number' || payload.e < now()) return null;
      return payload;
    } catch {
      return null;
    }
  };

  const audit = async (entry: {
    caseId?: string;
    caseRef?: string;
    actionType: string;
    actorRole: string;
    actorName: string;
    details: string;
  }) => {
    await db.query(
      'INSERT INTO cb_audit_logs (id, case_id, case_ref, action_type, actor_role, actor_name, details, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)',
      [newId('aud'), entry.caseId ?? null, entry.caseRef ?? null, entry.actionType, entry.actorRole, entry.actorName, entry.details, new Date(now()).toISOString()]
    );
  };

  /** Counts one attempt. Returns retry seconds when the caller is over the limit. */
  const rateHit = async (key: string, max: number, windowMs: number, blockMs: number): Promise<number | null> => {
    const t = now();
    const found = await db.query('SELECT attempts, window_start, blocked_until FROM cb_rate_limits WHERE key = $1', [key]);
    const row = found.rows[0];
    if (row?.blocked_until && new Date(row.blocked_until).getTime() > t) {
      return Math.ceil((new Date(row.blocked_until).getTime() - t) / 1000);
    }
    if (!row || t - new Date(row.window_start).getTime() > windowMs) {
      await db.query(
        `INSERT INTO cb_rate_limits (key, attempts, window_start, blocked_until) VALUES ($1, 1, $2, NULL)
         ON CONFLICT (key) DO UPDATE SET attempts = 1, window_start = EXCLUDED.window_start, blocked_until = NULL`,
        [key, new Date(t).toISOString()]
      );
      return null;
    }
    const attempts = Number(row.attempts) + 1;
    if (attempts > max) {
      await db.query('UPDATE cb_rate_limits SET attempts = $2, blocked_until = $3 WHERE key = $1', [key, attempts, new Date(t + blockMs).toISOString()]);
      return Math.ceil(blockMs / 1000);
    }
    await db.query('UPDATE cb_rate_limits SET attempts = $2 WHERE key = $1', [key, attempts]);
    return null;
  };
  const rateBlocked = async (key: string): Promise<number | null> => {
    const found = await db.query('SELECT blocked_until FROM cb_rate_limits WHERE key = $1', [key]);
    const until = found.rows[0]?.blocked_until ? new Date(found.rows[0].blocked_until).getTime() : 0;
    return until > now() ? Math.ceil((until - now()) / 1000) : null;
  };

  const getSettings = async () => {
    const r = await db.query('SELECT data FROM cb_settings WHERE id = 1');
    const data = r.rows[0]?.data;
    const parsed = typeof data === 'string' ? JSON.parse(data) : data;
    return { ...DEFAULT_SETTINGS, ...(parsed || {}) };
  };

  const ensureFirstAdmin = async () => {
    const email = (env.ADMIN_EMAIL || '').trim().toLowerCase();
    if (!email || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return;
    await db.query(
      `INSERT INTO cb_staff_users (id, email, full_name, role, department, is_active, created_at)
       VALUES ($1, $2, $3, 'SYSTEM_ADMIN', $4, true, $5) ON CONFLICT (email) DO NOTHING`,
      [newId('usr'), email, (env.ADMIN_NAME || '').trim() || 'System Administrator', 'Institutional Oversight IT', new Date(now()).toISOString()]
    );
  };

  const sessionUser = async (): Promise<StaffUser | null> => {
    const token = readToken(req.cookies[SESSION_COOKIE]);
    if (!token?.u) return null;
    const r = await db.query('SELECT * FROM cb_staff_users WHERE id = $1', [token.u]);
    if (!r.rows[0] || !r.rows[0].is_active) return null;
    return mapUser(r.rows[0]);
  };
  const requireStaff = async (): Promise<StaffUser> => {
    const u = await sessionUser();
    if (!u) throw new HttpError(401, 'Your staff session has ended. Please sign in again.');
    return u;
  };
  const requireRole = async (...roles: RuleRole[]): Promise<StaffUser> => {
    const u = await requireStaff();
    if (!roles.includes(u.role)) throw new HttpError(403, 'Your role is not permitted to perform this action.');
    return u;
  };
  const gatePassed = () => !!readToken(req.cookies[GATE_COOKIE])?.g;

  const caseForStaff = async (user: StaffUser, caseId: string) => {
    const r = await db.query('SELECT * FROM cb_cases WHERE id = $1', [str(caseId, 200)]);
    const c = r.rows[0];
    if (!c) throw new HttpError(404, 'Case not found.');
    if (!canAccessCase(user.role, user.id, c.assigned_to_id)) {
      throw new HttpError(403, 'This case record is not assigned to your staff profile.');
    }
    return c;
  };

  /** Finds a case by tracking code. Wrong and unknown codes get one identical answer. */
  const caseForStudent = async (rawCode: unknown) => {
    const key = ipKey('lookup');
    const blocked = await rateBlocked(key);
    if (blocked) {
      throw new HttpError(429, `Lookup limit reached. Please wait ${blocked} seconds before trying again.`, { retryAfter: blocked });
    }
    const core12 = normalizeTrackingCode(str(rawCode, 64));
    const found = core12 ? await db.query('SELECT * FROM cb_cases WHERE code_hash = $1', [hashCode(core12)]) : { rows: [] };
    if (!found.rows[0]) {
      const retry = await rateHit(key, 5, 60 * 1000, 120 * 1000);
      if (retry) {
        throw new HttpError(429, `Lookup limit reached. Please wait ${retry} seconds before trying again.`, { retryAfter: retry });
      }
      throw new HttpError(404, 'Case Not Found: No case record was found matching the provided code.');
    }
    return { row: found.rows[0], code: formatTrackingCode(core12!) };
  };

  const attachmentsOf = async (caseId: string) => {
    const r = await db.query(
      'SELECT id, file_name, file_size_bytes, mime_type, created_at FROM cb_attachments WHERE case_id = $1 AND is_complete = true ORDER BY created_at, id',
      [caseId]
    );
    return r.rows.map((a) => ({
      id: a.id,
      fileName: a.file_name,
      fileSizeBytes: a.file_size_bytes,
      mimeType: a.mime_type,
      hasData: true,
      createdAt: iso(a.created_at),
    }));
  };

  const studentView = async (row: any, code: string) => {
    const msgs = await db.query(
      'SELECT id, sender_type, sender_name, message_body, created_at FROM cb_messages WHERE case_id = $1 AND is_internal_note = false ORDER BY created_at, seq',
      [row.id]
    );
    return {
      // The student never receives the internal case number, the assignee or any internal note.
      id: 'student-view',
      trackingCode: code,
      codeHash: '',
      categoryId: row.category_id,
      categoryName: row.category_name,
      priority: row.priority,
      status: row.status,
      subject: row.subject,
      narrative: row.narrative,
      location: row.location ?? undefined,
      incidentDate: row.incident_date ?? undefined,
      deadlineAt: iso(row.deadline_at),
      createdAt: iso(row.created_at),
      updatedAt: iso(row.updated_at),
      resolvedAt: isoOpt(row.resolved_at),
      isOverdue: isOverdue(row.status, new Date(row.deadline_at).getTime(), now()),
      attachments: await attachmentsOf(row.id),
      messages: msgs.rows.map((m) => ({
        id: m.id,
        caseId: 'student-view',
        senderType: m.sender_type,
        senderName: m.sender_type === 'COMMITTEE' ? m.sender_name || 'Review Committee' : undefined,
        messageBody: m.message_body,
        isInternalNote: false,
        createdAt: iso(m.created_at),
      })),
      auditLogs: [],
    };
  };

  // ---------- staff alert mails ----------
  // An alert never carries case content: no subject, description, message or tracking code.
  // Only the staff reference, category, priority, deadline and a link to the portal.
  const portalLink = /^https?:\/\/[a-z0-9.-]+(:\d+)?$/i.test(req.origin || '') ? `${req.origin}/portal` : '';
  const alertMail = (to: string, name: string, headline: string, c: { case_ref: string; category_name: string; priority: string; deadline_at: unknown }) => {
    const lines: Array<[string, string]> = [
      ['Reference', c.case_ref],
      ['Category', c.category_name],
      ['Priority', c.priority],
      ['Deadline', `${iso(c.deadline_at).slice(0, 16).replace('T', ' ')} UTC`],
    ];
    const tail = 'For privacy this email contains no case details. Sign in to the Staff Portal to read the case.';
    const text =
      `Hello ${name},\n\n${headline}\n\n` +
      lines.map(([k, v]) => `${k}: ${v}`).join('\n') +
      `\n\n${tail}` +
      (portalLink ? `\n${portalLink}` : '') +
      '\n';
    const html =
      `<p>Hello <strong>${escapeHtml(name)}</strong>,</p><p>${escapeHtml(headline)}</p><table cellpadding="4">` +
      lines.map(([k, v]) => `<tr><td><strong>${k}</strong></td><td>${escapeHtml(v)}</td></tr>`).join('') +
      `</table><p>${tail}</p>` +
      (portalLink ? `<p><a href="${portalLink}">Open the Staff Portal</a></p>` : '');
    return { to, text, html };
  };
  /** Starts the mails after the database work. A failed mail never fails the staff member's action. */
  const sendInBackground = (subject: string, mails: Array<{ to: string; text: string; html: string }>, onAllFailed?: () => Promise<unknown>) => {
    const send = deps.sendAlert;
    if (!send || mails.length === 0) return;
    background.push(
      (async () => {
        let delivered = 0;
        for (const m of mails) {
          try {
            await send(m.to, subject, m.text, m.html);
            delivered += 1;
          } catch (err) {
            console.error('[CaseBridge alert mail]', err instanceof Error ? err.name : 'UnknownError');
          }
        }
        if (delivered === 0 && onAllFailed) {
          try {
            await onAllFailed();
          } catch {
            /* nothing more to do */
          }
        }
      })()
    );
  };

  /** Flags cases whose deadline has passed and records it once (audit entry). */
  const escalateOverdue = async (t: number) => {
    const due = await db.query(
      `UPDATE cb_cases SET escalated_at = $1 WHERE escalated_at IS NULL AND deadline_at < $1 AND status NOT IN ('Resolved', 'Closed')
       RETURNING id, case_ref, deadline_at`,
      [new Date(t).toISOString()]
    );
    for (const c of due.rows) {
      await audit({
        caseId: c.id,
        caseRef: c.case_ref,
        actionType: 'ESCALATION_TRIGGERED',
        actorRole: 'SYSTEM',
        actorName: 'CaseBridge SLA Monitor',
        details: `Resolution deadline (${iso(c.deadline_at).slice(0, 10)}) exceeded. Escalated to Committee Lead.`,
      });
    }
  };

  /**
   * Overdue alert sweep. Runs at most once every 10 minutes for the whole system
   * (the turn is taken in the database), and each overdue case is mailed once only.
   * Any failure here is swallowed: it must never break the request that triggered it.
   */
  const overdueSweep = async () => {
    try {
      const t = now();
      const turn = await db.query(
        `INSERT INTO cb_rate_limits (key, attempts, window_start) VALUES ('sweep:overdue', 1, $1)
         ON CONFLICT (key) DO UPDATE SET window_start = EXCLUDED.window_start, attempts = cb_rate_limits.attempts + 1
         WHERE cb_rate_limits.window_start <= $2
         RETURNING key`,
        [new Date(t).toISOString(), new Date(t - SWEEP_INTERVAL_MS).toISOString()]
      );
      if (turn.rows.length === 0) return;
      await escalateOverdue(t);
      const claimed = await db.query(
        `UPDATE cb_cases SET overdue_alert_at = $1
         WHERE overdue_alert_at IS NULL AND escalated_at IS NOT NULL AND deadline_at < $1 AND status NOT IN ('Resolved', 'Closed')
         RETURNING id, case_ref, category_name, priority, deadline_at`,
        [new Date(t).toISOString()]
      );
      if (claimed.rows.length === 0 || !deps.sendAlert) return;
      let leads = (await db.query(`SELECT email, full_name FROM cb_staff_users WHERE is_active = true AND role = 'COMMITTEE_LEAD' ORDER BY created_at, id`)).rows;
      if (leads.length === 0) {
        leads = (await db.query(`SELECT email, full_name FROM cb_staff_users WHERE is_active = true AND role = 'SYSTEM_ADMIN' ORDER BY created_at, id`)).rows;
      }
      for (const c of claimed.rows) {
        sendInBackground(
          `CaseBridge: case ${c.case_ref} is overdue`,
          leads.map((l) => alertMail(l.email, l.full_name, 'A case has passed its response deadline and needs your attention.', c)),
          // If no mail could be delivered at all, the case is released so a later sweep tries again.
          () => db.query('UPDATE cb_cases SET overdue_alert_at = NULL WHERE id = $1', [c.id])
        );
      }
    } catch (err) {
      console.error('[CaseBridge overdue sweep]', err instanceof Error ? err.message.slice(0, 120) : 'Unknown error');
    }
  };

  const staffSnapshot = async (user: StaffUser) => {
    const t = now();
    // Escalation: flag every case whose deadline has passed and record it once.
    await escalateOverdue(t);
    await overdueSweep();

    const seeAll = user.role !== 'COMMITTEE_MEMBER';
    const scope = seeAll ? null : user.id;
    const inScope = '(SELECT id FROM cb_cases WHERE ($1::text IS NULL OR assigned_to_id = $1))';
    const [cases, messages, attachments, caseAudits, users, categories, settings, globalAudits] = [
      await db.query('SELECT * FROM cb_cases WHERE ($1::text IS NULL OR assigned_to_id = $1) ORDER BY created_at DESC', [scope]),
      await db.query(`SELECT * FROM cb_messages WHERE case_id IN ${inScope} ORDER BY created_at, seq`, [scope]),
      await db.query(`SELECT id, case_id, file_name, file_size_bytes, mime_type, created_at FROM cb_attachments WHERE is_complete = true AND case_id IN ${inScope} ORDER BY created_at, id`, [scope]),
      await db.query(`SELECT * FROM cb_audit_logs WHERE case_id IN ${inScope} ORDER BY created_at, seq`, [scope]),
      seeAll
        ? await db.query('SELECT * FROM cb_staff_users ORDER BY created_at, id')
        : await db.query('SELECT * FROM cb_staff_users WHERE id = $1', [user.id]),
      await db.query('SELECT * FROM cb_categories ORDER BY sort_order, created_at, id'),
      await getSettings(),
      seeAll ? await db.query('SELECT * FROM cb_audit_logs ORDER BY created_at DESC, seq DESC LIMIT 500') : { rows: [] },
    ];

    const group = (rows: any[]) => {
      const map = new Map<string, any[]>();
      for (const r of rows) {
        if (!map.has(r.case_id)) map.set(r.case_id, []);
        map.get(r.case_id)!.push(r);
      }
      return map;
    };
    const msgBy = group(messages.rows);
    const attBy = group(attachments.rows);
    const audBy = group(caseAudits.rows);

    return {
      user,
      cases: cases.rows.map((c) => ({
        id: c.id,
        // Staff see a case reference. The student's tracking code is never stored, only its hash.
        trackingCode: c.case_ref,
        codeHash: '',
        categoryId: c.category_id,
        categoryName: c.category_name,
        priority: c.priority,
        status: c.status,
        subject: c.subject,
        narrative: c.narrative,
        location: c.location ?? undefined,
        incidentDate: c.incident_date ?? undefined,
        assignedToId: c.assigned_to_id ?? undefined,
        assignedToName: c.assigned_to_name ?? undefined,
        deadlineAt: iso(c.deadline_at),
        createdAt: iso(c.created_at),
        updatedAt: iso(c.updated_at),
        resolvedAt: isoOpt(c.resolved_at),
        isOverdue: isOverdue(c.status, new Date(c.deadline_at).getTime(), t),
        attachments: (attBy.get(c.id) || []).map((a) => ({
          id: a.id,
          fileName: a.file_name,
          fileSizeBytes: a.file_size_bytes,
          mimeType: a.mime_type,
          hasData: true,
          createdAt: iso(a.created_at),
        })),
        messages: (msgBy.get(c.id) || []).map((m) => ({
          id: m.id,
          caseId: m.case_id,
          senderType: m.sender_type,
          senderUserId: m.sender_user_id ?? undefined,
          senderName: m.sender_name ?? undefined,
          messageBody: m.message_body,
          isInternalNote: m.is_internal_note,
          createdAt: iso(m.created_at),
        })),
        auditLogs: (audBy.get(c.id) || []).map(mapAudit),
      })),
      users: users.rows.map(mapUser),
      categories: categories.rows.map(mapCategory),
      settings,
      auditLogs: globalAudits.rows.map(mapAudit),
    };
  };

  const touchCase = (caseId: string) => db.query('UPDATE cb_cases SET updated_at = $2 WHERE id = $1', [caseId, new Date(now()).toISOString()]);

  // ---------- actions ----------
  switch (req.action) {
    // ===== public =====
    case 'bootstrap': {
      const cats = await db.query('SELECT * FROM cb_categories WHERE is_active = true ORDER BY sort_order, created_at, id');
      return { success: true, categories: cats.rows.map(mapCategory), settings: await getSettings(), user: await sessionUser() };
    }

    case 'submit': {
      const retry = await rateHit(ipKey('submit'), 30, 60 * 60 * 1000, 60 * 60 * 1000);
      if (retry) throw new HttpError(429, 'Too many reports were filed from this network. Please try again later.', { retryAfter: retry });

      const errors: Record<string, string> = {};
      const catRes = await db.query('SELECT * FROM cb_categories WHERE id = $1 AND is_active = true', [str(body.categoryId, 200)]);
      const category = catRes.rows[0];
      if (!category) errors.categoryId = 'Invalid grievance category selected.';

      const subject = str(body.subject).trim();
      if (!subject) errors.subject = 'A concise incident subject or title is required.';
      else if (subject.length > 190) errors.subject = 'Subject cannot exceed 190 characters.';

      const narrative = str(body.narrative).trim();
      if (!narrative) errors.narrative = 'Please provide an incident description. A narrative statement is required.';
      else if (narrative.length < 30) errors.narrative = 'Please provide at least 30 characters in the incident narrative to enable investigation.';
      else if (narrative.length > 10000) errors.narrative = 'Narrative exceeds maximum allowed length of 10,000 characters.';

      const priority: RulePriority = PRIORITIES.includes(body.priority) ? body.priority : 'Medium';
      const location = str(body.location, 300).trim() || null;
      const incidentDate = /^\d{4}-\d{2}-\d{2}$/.test(str(body.incidentDate, 20)) ? str(body.incidentDate, 20) : null;

      const settings = await getSettings();
      const files: Array<{ fileName: string; fileSizeBytes: number; mimeType: string }> = Array.isArray(body.attachments) ? body.attachments : [];
      if (files.length > 0) {
        if (!settings.allowFileUploads) errors.attachments = 'File uploads are currently switched off.';
        else if (files.length > MAX_ATTACHMENTS_PER_CASE) errors.attachments = `No more than ${MAX_ATTACHMENTS_PER_CASE} files can be attached to one report.`;
        else {
          const maxBytes = Math.min(Number(settings.maxUploadSizeBytes) || MAX_ATTACHMENT_BYTES, MAX_ATTACHMENT_BYTES);
          for (const f of files) {
            const check = validateAttachmentMeta(
              { fileName: str(f?.fileName, 400), fileSizeBytes: Number(f?.fileSizeBytes), mimeType: str(f?.mimeType, 100) },
              maxBytes
            );
            if (!check.valid) {
              errors.attachments = check.error || 'Invalid attachment provided.';
              break;
            }
          }
        }
      }
      if (Object.keys(errors).length > 0) throw new HttpError(400, 'Please review your entries and try again.', { errors });

      // Unpredictable code from the server's secure random source. Only its keyed hash is stored.
      let core12 = '';
      const bytes = randomBytes(12);
      for (let i = 0; i < 12; i++) core12 += TRACKING_ALPHABET[bytes[i] % TRACKING_ALPHABET.length];
      let ref = 'REF-';
      for (let i = 0; i < 6; i++) ref += TRACKING_ALPHABET[randomInt(TRACKING_ALPHABET.length)];

      const t = now();
      const createdAt = new Date(t).toISOString();
      const deadlineAt = new Date(t + deadlineDays(priority, category.sla_days) * 24 * 60 * 60 * 1000).toISOString();
      const caseId = newId('case');
      await db.query(
        `INSERT INTO cb_cases (id, case_ref, code_hash, category_id, category_name, priority, status, subject, narrative, location, incident_date, deadline_at, created_at, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,'Received',$7,$8,$9,$10,$11,$12,$12)`,
        [caseId, ref, hashCode(core12), category.id, category.name, priority, subject, narrative, location, incidentDate, deadlineAt, createdAt]
      );
      const uploads: Array<{ id: string; fileName: string }> = [];
      for (const f of files) {
        const id = newId('att');
        await db.query(
          'INSERT INTO cb_attachments (id, case_id, file_name, file_size_bytes, mime_type, created_at) VALUES ($1,$2,$3,$4,$5,$6)',
          [id, caseId, str(f.fileName, 400), Number(f.fileSizeBytes), str(f.mimeType, 100).toLowerCase(), createdAt]
        );
        uploads.push({ id, fileName: str(f.fileName, 400) });
      }
      await audit({
        caseId,
        caseRef: ref,
        actionType: 'CASE_SUBMITTED',
        actorRole: 'ANONYMOUS_STUDENT',
        actorName: 'Anonymous Submitter',
        details: `Anonymous complaint submitted under "${category.name}" with priority "${priority}". Zero direct identifiers persisted.`,
      });
      return {
        success: true,
        trackingCode: formatTrackingCode(core12),
        uploads,
        chunkBytes: ATTACHMENT_CHUNK_BYTES,
        summary: { subject, categoryName: category.name, priority, status: 'Received', deadlineAt, createdAt },
      };
    }

    case 'upload-chunk': {
      const { row } = await caseForStudent(body.code);
      if (now() - new Date(row.created_at).getTime() > UPLOAD_WINDOW_MS) {
        throw new HttpError(403, 'The upload window for this report has closed.');
      }
      const a = (await db.query('SELECT * FROM cb_attachments WHERE id = $1 AND case_id = $2', [str(body.attachmentId, 200), row.id])).rows[0];
      if (!a || a.is_complete) throw new HttpError(404, 'Attachment not found.');
      const data = Buffer.from(str(body.dataBase64, 4 * 1024 * 1024), 'base64');
      const seq = Number(body.seq);
      const have = (await db.query('SELECT COUNT(*)::int AS n FROM cb_attachment_chunks WHERE attachment_id = $1', [a.id])).rows[0].n;
      const reject = async (message: string) => {
        await db.query('DELETE FROM cb_attachments WHERE id = $1', [a.id]);
        throw new HttpError(400, message);
      };
      if (!Number.isInteger(seq) || seq !== have) throw new HttpError(409, 'File pieces arrived out of order. Please try again.');
      if (data.length === 0 || data.length > ATTACHMENT_CHUNK_BYTES) await reject('Invalid file piece.');
      if (a.received_bytes + data.length > a.file_size_bytes) await reject(`File "${a.file_name}" is larger than declared.`);
      if (seq === 0 && (!ALLOWED_ATTACHMENT_MIMES.includes(a.mime_type) || !contentMatchesType(data, a.mime_type))) {
        await reject(`File "${a.file_name}" does not match its declared type.`);
      }
      await db.query('INSERT INTO cb_attachment_chunks (attachment_id, seq, data) VALUES ($1,$2,$3)', [a.id, seq, data]);
      const received = a.received_bytes + data.length;
      const complete = received === a.file_size_bytes;
      await db.query('UPDATE cb_attachments SET received_bytes = $2, is_complete = $3 WHERE id = $1', [a.id, received, complete]);
      return { success: true, complete };
    }

    case 'track': {
      const { row, code } = await caseForStudent(body.code);
      return { success: true, case: await studentView(row, code) };
    }

    case 'student-message': {
      const { row, code } = await caseForStudent(body.code);
      const text = str(body.body).trim();
      if (!text) throw new HttpError(400, 'Message body cannot be empty.');
      if (text.length > 10000) throw new HttpError(400, 'Message exceeds maximum allowed length of 10,000 characters.');
      const retry = await rateHit(`msg:${row.id}`, 20, 10 * 60 * 1000, 10 * 60 * 1000);
      if (retry) throw new HttpError(429, 'Too many messages were sent on this case. Please try again later.', { retryAfter: retry });
      await db.query(
        `INSERT INTO cb_messages (id, case_id, sender_type, message_body, is_internal_note, created_at) VALUES ($1,$2,'STUDENT',$3,false,$4)`,
        [newId('msg'), row.id, text, new Date(now()).toISOString()]
      );
      await touchCase(row.id);
      await audit({
        caseId: row.id,
        caseRef: row.case_ref,
        actionType: 'STUDENT_MESSAGE_SENT',
        actorRole: 'ANONYMOUS_STUDENT',
        actorName: 'Anonymous Student',
        details: 'Anonymous student sent follow-up message via tracking portal',
      });
      const fresh = (await db.query('SELECT * FROM cb_cases WHERE id = $1', [row.id])).rows[0];
      return { success: true, case: await studentView(fresh, code) };
    }

    case 'attachment-chunk': {
      // A file leaves the server only for the student holding the code or staff allowed to open the case.
      const a = (await db.query('SELECT * FROM cb_attachments WHERE id = $1 AND is_complete = true', [str(body.attachmentId, 200)])).rows[0];
      if (body.code) {
        const { row } = await caseForStudent(body.code);
        if (!a || a.case_id !== row.id) throw new HttpError(404, 'Attachment not found.');
      } else {
        const user = await requireStaff();
        if (!a) throw new HttpError(404, 'Attachment not found.');
        await caseForStaff(user, a.case_id);
      }
      const seq = Number(body.seq) || 0;
      const chunk = (await db.query('SELECT data FROM cb_attachment_chunks WHERE attachment_id = $1 AND seq = $2', [a.id, seq])).rows[0];
      if (!chunk) throw new HttpError(404, 'Attachment not found.');
      const total = (await db.query('SELECT COUNT(*)::int AS n FROM cb_attachment_chunks WHERE attachment_id = $1', [a.id])).rows[0].n;
      return {
        success: true,
        fileName: a.file_name,
        mimeType: a.mime_type,
        dataBase64: Buffer.from(chunk.data).toString('base64'),
        last: seq >= total - 1,
      };
    }

    // ===== staff sign-in =====
    case 'gate': {
      const expected = env.STAFF_PORTAL_PASSWORD || '';
      const retry = await rateHit(ipKey('gate'), 10, 10 * 60 * 1000, 10 * 60 * 1000);
      if (retry) throw new HttpError(429, 'Too many attempts. Please wait and try again.', { retryAfter: retry });
      if (!expected) throw new HttpError(503, 'The staff portal password is not configured on the server (STAFF_PORTAL_PASSWORD).');
      if (!safeEqual(hmac(sessionSecret, `gate:${str(body.password, 500)}`), hmac(sessionSecret, `gate:${expected}`))) {
        throw new HttpError(401, 'Incorrect password. Please try again.');
      }
      setCookies.push(cookie(GATE_COOKIE, signToken({ g: 1, e: now() + GATE_TTL_MS }), GATE_TTL_MS));
      return { success: true };
    }

    case 'staff-directory': {
      if (!gatePassed() && !(await sessionUser())) throw new HttpError(401, 'Enter the staff portal password first.');
      await ensureFirstAdmin();
      const r = await db.query('SELECT * FROM cb_staff_users ORDER BY created_at, id');
      return { success: true, users: r.rows.map(mapUser) };
    }

    case 'request-otp': {
      if (!gatePassed()) throw new HttpError(401, 'Enter the staff portal password first.');
      await ensureFirstAdmin();
      const email = str(body.email, 320).trim().toLowerCase();
      const row = (await db.query('SELECT * FROM cb_staff_users WHERE email = $1', [email])).rows[0];
      if (!row) throw new HttpError(403, 'Unregistered email address. Access is restricted to approved staff accounts.');
      if (!row.is_active) throw new HttpError(403, 'Account is currently inactive or revoked. Please contact the System Administrator.');
      const retry = await rateHit(`otp:${row.id}`, 5, 10 * 60 * 1000, 10 * 60 * 1000);
      if (retry) throw new HttpError(429, `Too many verification codes were requested. Please wait ${retry} seconds.`, { retryAfter: retry });

      const t = now();
      await db.query('UPDATE cb_login_otps SET is_used = true WHERE user_id = $1 AND is_used = false AND expires_at < $2', [row.id, new Date(t).toISOString()]);
      const code = String(randomInt(10000, 100000));
      const otpId = newId('otp');
      await db.query('INSERT INTO cb_login_otps (id, user_id, code_hash, expires_at, created_at) VALUES ($1,$2,$3,$4,$5)', [
        otpId,
        row.id,
        hmac(sessionSecret, `otp:${otpId}:${code}`),
        new Date(t + OTP_TTL_MS).toISOString(),
        new Date(t).toISOString(),
      ]);
      try {
        await deps.sendOtp(row.email, row.full_name, code);
      } catch (err: any) {
        await db.query('UPDATE cb_login_otps SET is_used = true WHERE id = $1', [otpId]);
        throw new HttpError(Number(err?.status) || 502, err instanceof Error && err.message ? err.message : 'Failed to dispatch email. Please verify SMTP settings and try again.');
      }
      await audit({
        actionType: 'STAFF_LOGIN_OTP_REQUESTED',
        actorRole: row.role,
        actorName: row.full_name,
        details: `Login OTP verification code dispatched for ${row.email} (CaseBridge).`,
      });
      return { success: true, message: `A 5-digit verification code has been dispatched to ${email}. Code expires in 5 minutes.` };
    }

    case 'verify-otp': {
      if (!gatePassed()) throw new HttpError(401, 'Enter the staff portal password first.');
      const email = str(body.email, 320).trim().toLowerCase();
      const code = str(body.code, 20).trim();
      const row = (await db.query('SELECT * FROM cb_staff_users WHERE email = $1', [email])).rows[0];
      if (!row) throw new HttpError(403, 'Unregistered email address. Access is restricted to approved staff accounts.');
      if (!row.is_active) throw new HttpError(403, 'Account is currently inactive or revoked.');
      if (!/^\d{5}$/.test(code)) throw new HttpError(400, 'Please enter the exact 5-digit verification code.');

      const t = now();
      const otps = (await db.query('SELECT * FROM cb_login_otps WHERE user_id = $1 AND is_used = false ORDER BY created_at DESC, id', [row.id])).rows;
      if (otps.length === 0) throw new HttpError(400, 'No active verification code found. Please request a new code.');
      const locked = otps.find((o) => o.attempts >= OTP_MAX_ATTEMPTS);
      if (locked) {
        await db.query('UPDATE cb_login_otps SET is_used = true WHERE id = $1', [locked.id]);
        throw new HttpError(400, 'Excessive invalid verification attempts. Code invalidated. Please request a new code.');
      }
      const valid = otps.filter((o) => new Date(o.expires_at).getTime() >= t);
      if (valid.length === 0) throw new HttpError(400, 'Verification code has expired (5-minute limit). Please request a new code.');
      const matched = valid.find((o) => safeEqual(o.code_hash, hmac(sessionSecret, `otp:${o.id}:${code}`)));
      if (!matched) {
        const latest = valid[0];
        const attempts = latest.attempts + 1;
        await db.query('UPDATE cb_login_otps SET attempts = $2 WHERE id = $1', [latest.id, attempts]);
        throw new HttpError(400, `Invalid verification code. ${Math.max(0, OTP_MAX_ATTEMPTS - attempts)} attempt(s) remaining.`);
      }
      await db.query('UPDATE cb_login_otps SET is_used = true WHERE user_id = $1 AND is_used = false', [row.id]);
      await db.query('UPDATE cb_staff_users SET last_login_at = $2 WHERE id = $1', [row.id, new Date(t).toISOString()]);
      setCookies.push(cookie(SESSION_COOKIE, signToken({ u: row.id, e: t + SESSION_TTL_MS }), SESSION_TTL_MS));
      await audit({
        actionType: 'STAFF_LOGIN',
        actorRole: row.role,
        actorName: row.full_name,
        details: `Staff session authenticated via email OTP for ${row.full_name} (${row.role}).`,
      });
      const user = mapUser({ ...row, last_login_at: new Date(t) });
      return { success: true, user, snapshot: await staffSnapshot(user) };
    }

    case 'logout': {
      const user = await sessionUser();
      if (user) {
        await audit({ actionType: 'STAFF_LOGOUT', actorRole: user.role, actorName: user.fullName, details: `Staff member logged out: ${user.fullName}` });
      }
      setCookies.push(cookie(SESSION_COOKIE, '', 0), cookie(GATE_COOKIE, '', 0));
      return { success: true };
    }

    // ===== housekeeping =====
    // Safe to be public: it only runs the throttled overdue sweep and returns no data.
    case 'sweep': {
      await overdueSweep();
      return { success: true };
    }

    // ===== staff work =====
    case 'staff-snapshot': {
      const user = await requireStaff();
      return { success: true, snapshot: await staffSnapshot(user) };
    }

    case 'case-status': {
      const user = await requireStaff();
      const c = await caseForStaff(user, body.caseId);
      const next = body.status as RuleStatus;
      if (!STATUSES.includes(next)) throw new HttpError(400, 'Unknown status.');
      if (next !== c.status && !allowedTransitions(c.status).includes(next)) {
        throw new HttpError(409, `Illegal status transition: cannot move from "${c.status}" to "${next}".`);
      }
      const t = new Date(now()).toISOString();
      const resolving = next === 'Resolved' || next === 'Closed';
      await db.query('UPDATE cb_cases SET status = $2, updated_at = $3, resolved_at = CASE WHEN $4 THEN $3::timestamptz ELSE resolved_at END WHERE id = $1', [c.id, next, t, resolving]);
      await audit({
        caseId: c.id,
        caseRef: c.case_ref,
        actionType: 'STATUS_UPDATED',
        actorRole: user.role,
        actorName: user.fullName,
        details: `Status changed from "${c.status}" to "${next}" by ${user.fullName}`,
      });
      return { success: true, snapshot: await staffSnapshot(user) };
    }

    case 'case-priority': {
      const user = await requireStaff();
      const c = await caseForStaff(user, body.caseId);
      const next = body.priority as RulePriority;
      if (!PRIORITIES.includes(next)) throw new HttpError(400, 'Unknown priority.');
      await db.query('UPDATE cb_cases SET priority = $2, updated_at = $3 WHERE id = $1', [c.id, next, new Date(now()).toISOString()]);
      await audit({
        caseId: c.id,
        caseRef: c.case_ref,
        actionType: 'PRIORITY_UPDATED',
        actorRole: user.role,
        actorName: user.fullName,
        details: `Priority adjusted from "${c.priority}" to "${next}" by ${user.fullName}`,
      });
      return { success: true, snapshot: await staffSnapshot(user) };
    }

    case 'case-assign': {
      const user = await requireStaff();
      if (user.role !== 'COMMITTEE_LEAD' && user.role !== 'SYSTEM_ADMIN') {
        throw new HttpError(403, 'Only Committee Leads or System Admins may assign cases.');
      }
      const c = await caseForStaff(user, body.caseId);
      const targetId = str(body.targetUserId, 200);
      const t = new Date(now()).toISOString();
      if (!targetId) {
        await db.query('UPDATE cb_cases SET assigned_to_id = NULL, assigned_to_name = NULL, updated_at = $2 WHERE id = $1', [c.id, t]);
        await audit({
          caseId: c.id,
          caseRef: c.case_ref,
          actionType: 'ASSIGNMENT_REMOVED',
          actorRole: user.role,
          actorName: user.fullName,
          details: `Case unassigned (previously assigned to ${c.assigned_to_name || 'Unassigned'}) by ${user.fullName}`,
        });
        return { success: true, snapshot: await staffSnapshot(user) };
      }
      const target = (await db.query('SELECT * FROM cb_staff_users WHERE id = $1', [targetId])).rows[0];
      if (!target) throw new HttpError(404, 'Staff member not found.');
      const isReassign = !!c.assigned_to_id && c.assigned_to_id !== target.id;
      await db.query(
        `UPDATE cb_cases SET assigned_to_id = $2, assigned_to_name = $3, updated_at = $4,
           status = CASE WHEN status = 'Received' THEN 'Assigned' ELSE status END WHERE id = $1`,
        [c.id, target.id, target.full_name, t]
      );
      await audit({
        caseId: c.id,
        caseRef: c.case_ref,
        actionType: isReassign ? 'ASSIGNMENT_REASSIGNED' : 'ASSIGNMENT_UPDATED',
        actorRole: user.role,
        actorName: user.fullName,
        details: isReassign
          ? `Case reassigned to ${target.full_name} (${target.role}) by ${user.fullName}`
          : `Case assigned to ${target.full_name} (${target.role}) by ${user.fullName}`,
      });
      // Tell the member by email (not when they assign a case to themselves, or it was already theirs).
      if (target.is_active && target.id !== user.id && c.assigned_to_id !== target.id) {
        sendInBackground(`CaseBridge: case ${c.case_ref} assigned to you`, [
          alertMail(target.email, target.full_name, 'A case has been assigned to you for review.', c),
        ]);
      }
      return { success: true, snapshot: await staffSnapshot(user) };
    }

    case 'case-message': {
      const user = await requireStaff();
      const c = await caseForStaff(user, body.caseId);
      if (c.status === 'Closed') throw new HttpError(409, 'Case is closed. Message additions prohibited.');
      const text = str(body.body).trim();
      if (!text) throw new HttpError(400, 'Message content cannot be empty.');
      if (text.length > 10000) throw new HttpError(400, 'Message exceeds maximum allowed length of 10,000 characters.');
      const internal = body.isInternalNote === true;
      await db.query(
        `INSERT INTO cb_messages (id, case_id, sender_type, sender_user_id, sender_name, message_body, is_internal_note, created_at)
         VALUES ($1,$2,'COMMITTEE',$3,$4,$5,$6,$7)`,
        [newId('msg'), c.id, user.id, internal ? `${user.fullName} (${user.department})` : `${user.department}`, text, internal, new Date(now()).toISOString()]
      );
      await touchCase(c.id);
      await audit({
        caseId: c.id,
        caseRef: c.case_ref,
        actionType: internal ? 'INTERNAL_NOTE_ADDED' : 'COMMITTEE_MESSAGE_SENT',
        actorRole: user.role,
        actorName: user.fullName,
        details: internal ? `Internal note added by ${user.fullName}` : `Official committee response sent to student by ${user.fullName}`,
      });
      return { success: true, snapshot: await staffSnapshot(user) };
    }

    // ===== administration =====
    case 'user-add': {
      const user = await requireRole('SYSTEM_ADMIN');
      const email = str(body.email, 320).trim().toLowerCase();
      const fullName = str(body.fullName, 200).trim();
      const role = body.role as RuleRole;
      if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new HttpError(400, 'Please enter a valid email address.');
      if (!fullName) throw new HttpError(400, 'Full name is required.');
      if (!ROLES.includes(role)) throw new HttpError(400, 'Unknown role.');
      const exists = await db.query('SELECT 1 FROM cb_staff_users WHERE email = $1', [email]);
      if (exists.rows[0]) throw new HttpError(409, 'A staff account with this email address already exists.');
      await db.query('INSERT INTO cb_staff_users (id, email, full_name, role, department, is_active, created_at) VALUES ($1,$2,$3,$4,$5,true,$6)', [
        newId('usr'),
        email,
        fullName,
        role,
        str(body.department, 200).trim() || 'Ethics & Integrity Office',
        new Date(now()).toISOString(),
      ]);
      await audit({ actionType: 'USER_CREATED', actorRole: user.role, actorName: user.fullName, details: `New staff user added: ${fullName} (${email}) as ${role}` });
      return { success: true, snapshot: await staffSnapshot(user) };
    }

    case 'user-update': {
      const user = await requireRole('SYSTEM_ADMIN');
      const target = (await db.query('SELECT * FROM cb_staff_users WHERE id = $1', [str(body.id, 200)])).rows[0];
      if (!target) throw new HttpError(404, 'Staff member not found.');
      const nextRole: RuleRole = body.role === undefined ? target.role : body.role;
      const nextActive: boolean = body.isActive === undefined ? target.is_active : body.isActive === true;
      if (!ROLES.includes(nextRole)) throw new HttpError(400, 'Unknown role.');
      if (target.role === 'SYSTEM_ADMIN' && target.is_active && (nextRole !== 'SYSTEM_ADMIN' || !nextActive)) {
        const admins = (await db.query(`SELECT COUNT(*)::int AS n FROM cb_staff_users WHERE role = 'SYSTEM_ADMIN' AND is_active = true`)).rows[0].n;
        if (admins <= 1) throw new HttpError(409, 'The last active System Admin cannot be removed or switched off.');
      }
      await db.query('UPDATE cb_staff_users SET role = $2, is_active = $3 WHERE id = $1', [target.id, nextRole, nextActive]);
      await audit({
        actionType: 'USER_UPDATED',
        actorRole: user.role,
        actorName: user.fullName,
        details: `User profile modified: ${target.full_name} (${nextRole}, Active: ${nextActive})`,
      });
      const fresh = await sessionUser();
      return { success: true, snapshot: await staffSnapshot(fresh || user) };
    }

    case 'category-add': {
      const user = await requireRole('SYSTEM_ADMIN');
      const name = str(body.name, 120).trim();
      const sla = Math.floor(Number(body.slaDays));
      if (!name) throw new HttpError(400, 'Category name is required.');
      if (!(sla >= 1 && sla <= 365)) throw new HttpError(400, 'Response time must be between 1 and 365 days.');
      const order = (await db.query('SELECT COALESCE(MAX(sort_order), 0)::int + 1 AS n FROM cb_categories')).rows[0].n;
      await db.query('INSERT INTO cb_categories (id, name, description, sla_days, is_active, sort_order, created_at) VALUES ($1,$2,$3,$4,true,$5,$6)', [
        newId('cat'),
        name,
        str(body.description, 1000).trim(),
        sla,
        order,
        new Date(now()).toISOString(),
      ]);
      await audit({ actionType: 'CATEGORY_CREATED', actorRole: user.role, actorName: user.fullName, details: `New category created: "${name}" with SLA of ${sla} days` });
      return { success: true, snapshot: await staffSnapshot(user) };
    }

    case 'category-update': {
      const user = await requireRole('SYSTEM_ADMIN');
      const cat = (await db.query('SELECT * FROM cb_categories WHERE id = $1', [str(body.id, 200)])).rows[0];
      if (!cat) throw new HttpError(404, 'Category not found.');
      const sla = body.slaDays === undefined ? cat.sla_days : Math.floor(Number(body.slaDays));
      const active = body.isActive === undefined ? cat.is_active : body.isActive === true;
      if (!(sla >= 1 && sla <= 365)) throw new HttpError(400, 'Response time must be between 1 and 365 days.');
      await db.query('UPDATE cb_categories SET sla_days = $2, is_active = $3 WHERE id = $1', [cat.id, sla, active]);
      await audit({ actionType: 'CATEGORY_UPDATED', actorRole: user.role, actorName: user.fullName, details: `Category "${cat.name}" updated` });
      return { success: true, snapshot: await staffSnapshot(user) };
    }

    case 'settings-update': {
      const user = await requireRole('SYSTEM_ADMIN');
      const current = await getSettings();
      const input = body.settings && typeof body.settings === 'object' ? body.settings : {};
      const next: Record<string, unknown> = { ...current };
      for (const key of Object.keys(DEFAULT_SETTINGS) as Array<keyof typeof DEFAULT_SETTINGS>) {
        if (input[key] === undefined) continue;
        const kind = typeof DEFAULT_SETTINGS[key];
        if (kind === 'number') {
          const n = Number(input[key]);
          if (Number.isFinite(n) && n >= 0) next[key] = n;
        } else if (kind === 'boolean') next[key] = input[key] === true;
        else next[key] = str(input[key], 300);
      }
      await db.query(
        `INSERT INTO cb_settings (id, data, updated_at) VALUES (1, $1::jsonb, $2)
         ON CONFLICT (id) DO UPDATE SET data = EXCLUDED.data, updated_at = EXCLUDED.updated_at`,
        [JSON.stringify(next), new Date(now()).toISOString()]
      );
      await audit({ actionType: 'SETTINGS_UPDATED', actorRole: user.role, actorName: user.fullName, details: 'System configuration settings updated' });
      return { success: true, snapshot: await staffSnapshot(user) };
    }

    case 'settings-reset': {
      // Restores the default settings and the 8 default categories only.
      // Cases, messages, files, staff accounts and audit records are never deleted here.
      const user = await requireRole('SYSTEM_ADMIN');
      const t = new Date(now()).toISOString();
      await db.query(
        `INSERT INTO cb_settings (id, data, updated_at) VALUES (1, $1::jsonb, $2)
         ON CONFLICT (id) DO UPDATE SET data = EXCLUDED.data, updated_at = EXCLUDED.updated_at`,
        [JSON.stringify(DEFAULT_SETTINGS), t]
      );
      let order = 0;
      for (const [id, name, description, sla] of DEFAULT_CATEGORIES) {
        order += 1;
        await db.query(
          `INSERT INTO cb_categories (id, name, description, sla_days, is_active, sort_order, created_at) VALUES ($1,$2,$3,$4,true,$5,$6)
           ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, description = EXCLUDED.description, sla_days = EXCLUDED.sla_days, is_active = true`,
          [id, name, description, sla, order, t]
        );
      }
      await audit({ actionType: 'SETTINGS_RESET', actorRole: user.role, actorName: user.fullName, details: 'Settings and default categories restored to defaults' });
      return { success: true, snapshot: await staffSnapshot(user) };
    }

    default:
      throw new HttpError(404, 'Unknown request.');
  }
}
