/**
 * Server API tests: every rule is exercised against a real PostgreSQL engine
 * (PGlite, in memory) with the schema from db/schema.sql.
 */
import { describe, it, expect, beforeAll, beforeEach } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { handle, type CoreDeps, type Db } from '../server/core';
import { parseCookies, sameOrigin, toCoreRequest } from '../server/http';
import { STATUS_TRANSITIONS, STATUSES, ALLOWED_ATTACHMENT_EXTENSIONS, ALLOWED_ATTACHMENT_MIMES, MAX_ATTACHMENT_BYTES, ATTACHMENT_CHUNK_BYTES, deadlineDays } from '../server/rules';
import { LEGAL_STATUS_TRANSITIONS, ALLOWED_ATTACHMENT_EXTENSIONS as OLD_EXT, ALLOWED_ATTACHMENT_MIMES as OLD_MIMES, MAX_ATTACHMENT_BYTES as OLD_MAX } from '../src/services/caseEngine';

const SCHEMA = readFileSync(path.resolve(__dirname, '../db/schema.sql'), 'utf8');
const DAY = 24 * 60 * 60 * 1000;
const ADMIN = 'first.admin@example.test';
const LEAD = 'lead@example.test';
const MEMBER = 'member@example.test';
const MEMBER2 = 'member2@example.test';
const GATE = 'gate-password-for-tests';

let lite: PGlite;
let db: Db;
let clock: number;
let sent: Array<{ to: string; code: string }>;
let env: Record<string, string | undefined>;
let deps: CoreDeps;

class Browser {
  cookies: Record<string, string> = {};
  constructor(public ip = '10.0.0.1') {}
  async call(action: string, body: any = {}) {
    const res = await handle({ action, body, cookies: { ...this.cookies }, ip: this.ip, secure: true }, deps);
    for (const c of res.setCookies) {
      const [pair] = c.split(';');
      const eq = pair.indexOf('=');
      const name = pair.slice(0, eq);
      const value = pair.slice(eq + 1);
      if (value) this.cookies[name] = value;
      else delete this.cookies[name];
    }
    return res;
  }
}

async function signIn(email: string, ip = '10.0.0.50'): Promise<Browser> {
  const b = new Browser(ip);
  expect((await b.call('gate', { password: GATE })).status).toBe(200);
  expect((await b.call('request-otp', { email })).status).toBe(200);
  const code = sent[sent.length - 1].code;
  const res = await b.call('verify-otp', { email, code });
  expect(res.status).toBe(200);
  return b;
}

async function addStaff(admin: Browser, email: string, role: string, fullName: string, department = 'Ethics Review Committee') {
  const res = await admin.call('user-add', { email, fullName, role, department });
  expect(res.status).toBe(200);
  return res.body.snapshot.users.find((u: any) => u.email === email);
}

const goodCase = (over: Record<string, unknown> = {}) => ({
  categoryId: 'cat-2',
  priority: 'Medium',
  subject: 'Repeated intimidation in the lab',
  narrative: 'A teaching assistant has repeatedly threatened poor marks for asking questions in class.',
  location: 'Lab 3',
  incidentDate: '2026-11-30',
  ...over,
});

async function submit(over: Record<string, unknown> = {}, ip = '10.0.0.9') {
  const res = await new Browser(ip).call('submit', goodCase(over));
  expect(res.status).toBe(200);
  return res.body as { trackingCode: string; uploads: Array<{ id: string }>; summary: any };
}

const pdfBytes = (size: number) => {
  const b = Buffer.alloc(size, 0x41);
  b.write('%PDF-1.7\n', 0, 'latin1');
  return b;
};

async function uploadFile(code: string, attachmentId: string, data: Buffer, ip = '10.0.0.9') {
  const b = new Browser(ip);
  let last: any;
  for (let seq = 0, pos = 0; pos < data.length; seq++, pos += ATTACHMENT_CHUNK_BYTES) {
    last = await b.call('upload-chunk', { code, attachmentId, seq, dataBase64: data.subarray(pos, pos + ATTACHMENT_CHUNK_BYTES).toString('base64') });
    if (last.status !== 200) return last;
  }
  return last;
}

async function download(b: Browser, attachmentId: string, code?: string) {
  const parts: Buffer[] = [];
  for (let seq = 0; seq < 20; seq++) {
    const res = await b.call('attachment-chunk', { attachmentId, seq, code });
    if (res.status !== 200) return res;
    parts.push(Buffer.from(res.body.dataBase64, 'base64'));
    if (res.body.last) break;
  }
  return { status: 200, data: Buffer.concat(parts) } as any;
}

beforeAll(async () => {
  lite = new PGlite();
  await lite.exec(SCHEMA);
}, 60000);

beforeEach(async () => {
  // Empty every table, then run the schema file again so its seed rows return (it is written to be re-runnable).
  await lite.exec('TRUNCATE cb_attachment_chunks, cb_attachments, cb_messages, cb_audit_logs, cb_login_otps, cb_cases, cb_staff_users, cb_categories, cb_settings, cb_rate_limits');
  await lite.exec(SCHEMA);
  db = { query: (text, params) => lite.query(text, params as any[]) };
  clock = Date.parse('2026-12-07T10:00:00Z');
  sent = [];
  env = {
    TRACKING_CODE_SALT: 'test-tracking-salt-0123456789',
    SESSION_SECRET: 'test-session-secret-0123456789',
    STAFF_PORTAL_PASSWORD: GATE,
    ADMIN_EMAIL: ADMIN,
    ADMIN_NAME: 'First Admin',
  };
  deps = { db, env, now: () => clock, sendOtp: async (to, _n, code) => void sent.push({ to, code }) };
});

describe('Schema and configuration', () => {
  it('creates the 8 categories and default settings, and the schema can be run twice', async () => {
    await lite.exec(SCHEMA);
    const res = await new Browser().call('bootstrap');
    expect(res.status).toBe(200);
    expect(res.body.categories.map((c: any) => [c.name, c.slaDays])).toEqual([
      ['Harassment', 3], ['Bullying', 5], ['Corruption', 5], ['Discrimination', 5],
      ['Unfair Treatment', 7], ['Academic Issue', 7], ['Administrative Issue', 10], ['Other', 7],
    ]);
    expect(res.body.settings.maxUploadSizeBytes).toBe(5 * 1024 * 1024);
    expect(res.body.user).toBeNull();
  });

  it('refuses to work when the salt or the session secret is missing', async () => {
    env.TRACKING_CODE_SALT = '';
    expect((await new Browser().call('bootstrap')).status).toBe(503);
    env.TRACKING_CODE_SALT = 'test-tracking-salt-0123456789';
    env.SESSION_SECRET = 'short';
    expect((await new Browser().call('bootstrap')).status).toBe(503);
  });

  it('has row level security switched on for every table', async () => {
    const r = await lite.query<{ relname: string; relrowsecurity: boolean }>("SELECT relname, relrowsecurity FROM pg_class WHERE relname LIKE 'cb\\_%' AND relkind = 'r'");
    expect(r.rows.length).toBe(10);
    expect(r.rows.every((x) => x.relrowsecurity)).toBe(true);
  });

  it('answers an unknown action with 404', async () => {
    expect((await new Browser().call('drop-everything')).status).toBe(404);
  });
});

describe('Anonymous submission', () => {
  it('files a case as Received and returns a CB-XXXX-XXXX-XXXX code', async () => {
    const out = await submit();
    expect(out.trackingCode).toMatch(/^CB-[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}$/);
    expect(out.trackingCode.slice(3)).not.toMatch(/[01OI]/);
    expect(out.summary.status).toBe('Received');
  });

  it('never stores the tracking code, only a keyed hash', async () => {
    const out = await submit();
    const core = out.trackingCode.slice(3).replace(/-/g, '');
    const rows = (await lite.query<any>('SELECT * FROM cb_cases')).rows;
    expect(rows).toHaveLength(1);
    const dump = JSON.stringify(rows) + JSON.stringify((await lite.query('SELECT * FROM cb_audit_logs')).rows);
    expect(dump).not.toContain(out.trackingCode);
    expect(dump).not.toContain(core);
    expect(rows[0].code_hash).toMatch(/^[0-9a-f]{64}$/);
  });

  it('stores no network address anywhere', async () => {
    await submit({}, '203.0.113.77');
    await new Browser('203.0.113.77').call('track', { code: 'CB-2222-2222-2222' });
    for (const t of ['cb_cases', 'cb_audit_logs', 'cb_rate_limits', 'cb_messages']) {
      expect(JSON.stringify((await lite.query(`SELECT * FROM ${t}`)).rows)).not.toContain('203.0.113.77');
    }
  });

  it('gives different codes to different cases', async () => {
    const codes = new Set<string>();
    for (let i = 0; i < 20; i++) codes.add((await submit()).trackingCode);
    expect(codes.size).toBe(20);
  });

  it.each([
    ['Critical', 'cat-7', 1],
    ['High', 'cat-7', 3],
    ['Medium', 'cat-7', 10],
    ['Medium', 'cat-1', 3],
    ['Low', 'cat-1', 10],
    ['Low', 'cat-7', 10],
  ])('sets the deadline for %s priority in %s to %i day(s)', async (priority, categoryId, days) => {
    const out = await submit({ priority, categoryId });
    expect(Date.parse(out.summary.deadlineAt) - clock).toBe(days * DAY);
  });

  it.each([
    [{ subject: '   ' }, 'subject'],
    [{ subject: 'x'.repeat(191) }, 'subject'],
    [{ narrative: '' }, 'narrative'],
    [{ narrative: 'too short' }, 'narrative'],
    [{ narrative: 'x'.repeat(10001) }, 'narrative'],
    [{ categoryId: 'cat-999' }, 'categoryId'],
  ])('rejects invalid input %#', async (over, field) => {
    const res = await new Browser().call('submit', goodCase(over as any));
    expect(res.status).toBe(400);
    expect(res.body.errors[field]).toBeTruthy();
    expect((await lite.query('SELECT 1 FROM cb_cases')).rows).toHaveLength(0);
  });

  it('accepts the boundary lengths (190-character subject, 30 and 10,000-character description)', async () => {
    expect((await new Browser().call('submit', goodCase({ subject: 's'.repeat(190), narrative: 'n'.repeat(30) }))).status).toBe(200);
    expect((await new Browser().call('submit', goodCase({ narrative: 'n'.repeat(10000) }))).status).toBe(200);
  });

  it('falls back to Medium for an unknown priority and refuses a switched-off category', async () => {
    const out = await submit({ priority: 'Urgent!!' });
    expect(out.summary.priority).toBe('Medium');
    await lite.query("UPDATE cb_categories SET is_active = false WHERE id = 'cat-3'");
    expect((await new Browser().call('submit', goodCase({ categoryId: 'cat-3' }))).status).toBe(400);
  });

  it('stops a flood of submissions from one network after 30 in an hour', async () => {
    const b = new Browser('10.9.9.9');
    for (let i = 0; i < 30; i++) expect((await b.call('submit', goodCase())).status).toBe(200);
    expect((await b.call('submit', goodCase())).status).toBe(429);
    expect((await new Browser('10.9.9.10').call('submit', goodCase())).status).toBe(200);
  });
});

describe('Tracking by code', () => {
  it('finds the case with dashes, without dashes and in lower case', async () => {
    const { trackingCode } = await submit();
    const b = new Browser();
    for (const code of [trackingCode, trackingCode.toLowerCase(), trackingCode.slice(3).replace(/-/g, ''), `  ${trackingCode}  `]) {
      const res = await b.call('track', { code });
      expect(res.status).toBe(200);
      expect(res.body.case.trackingCode).toBe(trackingCode);
    }
  });

  it('shows the student their own report and nothing internal', async () => {
    const admin = await signIn(ADMIN);
    const member = await addStaff(admin, MEMBER, 'COMMITTEE_MEMBER', 'Member One');
    const { trackingCode } = await submit();
    const caseId = (await admin.call('staff-snapshot')).body.snapshot.cases[0].id;
    await admin.call('case-assign', { caseId, targetUserId: member.id });
    await admin.call('case-message', { caseId, body: 'SECRET internal deliberation', isInternalNote: true });
    const view = (await new Browser().call('track', { code: trackingCode })).body.case;
    expect(view.subject).toBe('Repeated intimidation in the lab');
    expect(view.status).toBe('Assigned');
    expect(view.assignedToId).toBeUndefined();
    expect(view.assignedToName).toBeUndefined();
    expect(view.auditLogs).toEqual([]);
    const dump = JSON.stringify(view);
    expect(dump).not.toContain('SECRET internal');
    expect(dump).not.toContain(caseId);
    expect(dump).not.toContain('Member One');
    expect(dump).not.toContain(member.id);
  });

  it('gives one identical answer for a wrong code and a malformed code', async () => {
    await submit();
    const a = await new Browser('10.1.1.1').call('track', { code: 'CB-2222-3333-4444' });
    const b = await new Browser('10.1.1.2').call('track', { code: 'not a code' });
    expect(a.status).toBe(404);
    expect(b.status).toBe(404);
    expect(a.body.error).toBe(b.body.error);
  });

  it('blocks guessing after 5 wrong codes in a minute, for 2 minutes, without blocking other networks', async () => {
    const { trackingCode } = await submit();
    const b = new Browser('10.2.2.2');
    for (let i = 0; i < 5; i++) expect((await b.call('track', { code: 'CB-2222-3333-4444' })).status).toBe(404);
    expect((await b.call('track', { code: 'CB-2222-3333-4444' })).status).toBe(429);
    expect((await b.call('track', { code: trackingCode })).status).toBe(429);
    expect((await new Browser('10.2.2.3').call('track', { code: trackingCode })).status).toBe(200);
    clock += 121 * 1000;
    expect((await b.call('track', { code: trackingCode })).status).toBe(200);
  });

  it('does not count correct lookups towards the limit', async () => {
    const { trackingCode } = await submit();
    const b = new Browser('10.3.3.3');
    for (let i = 0; i < 12; i++) expect((await b.call('track', { code: trackingCode })).status).toBe(200);
  });
});

describe('Staff sign-in', () => {
  it('refuses every staff action without a session', async () => {
    const b = new Browser();
    for (const action of ['staff-snapshot', 'case-status', 'case-priority', 'case-assign', 'case-message', 'user-add', 'user-update', 'category-add', 'category-update', 'settings-update', 'settings-reset']) {
      expect((await b.call(action, { caseId: 'x' })).status, action).toBe(401);
    }
  });

  it('needs the portal password before the staff list or a sign-in code', async () => {
    const b = new Browser();
    expect((await b.call('staff-directory')).status).toBe(401);
    expect((await b.call('request-otp', { email: ADMIN })).status).toBe(401);
    expect((await b.call('gate', { password: 'wrong' })).status).toBe(401);
    expect((await b.call('request-otp', { email: ADMIN })).status).toBe(401);
    expect((await b.call('gate', { password: GATE })).status).toBe(200);
    const dir = await b.call('staff-directory');
    expect(dir.status).toBe(200);
    expect(dir.body.users.map((u: any) => u.email)).toEqual([ADMIN]);
  });

  it('reports a missing portal password setting instead of letting anyone in', async () => {
    env.STAFF_PORTAL_PASSWORD = '';
    expect((await new Browser().call('gate', { password: '' })).status).toBe(503);
  });

  it('creates the first admin from ADMIN_EMAIL once only', async () => {
    await signIn(ADMIN);
    await signIn(ADMIN, '10.0.0.51');
    const rows = (await lite.query<any>('SELECT * FROM cb_staff_users')).rows;
    expect(rows).toHaveLength(1);
    expect(rows[0].role).toBe('SYSTEM_ADMIN');
    expect(rows[0].full_name).toBe('First Admin');
  });

  it('signs in with the emailed code and sets an HttpOnly, Secure session cookie', async () => {
    const b = new Browser();
    await b.call('gate', { password: GATE });
    const req = await b.call('request-otp', { email: `  ${ADMIN.toUpperCase()} ` });
    expect(req.status).toBe(200);
    expect(JSON.stringify(req.body)).not.toContain(sent[0].code);
    expect(sent[0].to).toBe(ADMIN);
    expect(sent[0].code).toMatch(/^\d{5}$/);
    const res = await handle({ action: 'verify-otp', body: { email: ADMIN, code: sent[0].code }, cookies: b.cookies, ip: b.ip, secure: true }, deps);
    expect(res.status).toBe(200);
    const sessionCookie = res.setCookies.find((c) => c.startsWith('cb_session='))!;
    expect(sessionCookie).toContain('HttpOnly');
    expect(sessionCookie).toContain('Secure');
    expect(sessionCookie).toContain('SameSite=Lax');
    expect(res.body.user.role).toBe('SYSTEM_ADMIN');
  });

  it('stores the sign-in code only as a hash', async () => {
    const b = new Browser();
    await b.call('gate', { password: GATE });
    await b.call('request-otp', { email: ADMIN });
    expect(JSON.stringify((await lite.query('SELECT * FROM cb_login_otps')).rows)).not.toContain(sent[0].code);
  });

  it('rejects unregistered and switched-off accounts', async () => {
    const admin = await signIn(ADMIN);
    const m = await addStaff(admin, MEMBER, 'COMMITTEE_MEMBER', 'Member One');
    await admin.call('user-update', { id: m.id, isActive: false });
    const b = new Browser();
    await b.call('gate', { password: GATE });
    expect((await b.call('request-otp', { email: 'stranger@example.test' })).status).toBe(403);
    expect((await b.call('request-otp', { email: MEMBER })).status).toBe(403);
  });

  it('counts wrong codes down and cancels the code after 5 wrong entries', async () => {
    const b = new Browser();
    await b.call('gate', { password: GATE });
    await b.call('request-otp', { email: ADMIN });
    const wrong = sent[0].code === '00000' ? '11111' : '00000';
    for (let left = 4; left >= 0; left--) {
      const r = await b.call('verify-otp', { email: ADMIN, code: wrong });
      expect(r.status).toBe(400);
      expect(r.body.error).toContain(`${left} attempt(s) remaining`);
    }
    const locked = await b.call('verify-otp', { email: ADMIN, code: sent[0].code });
    expect(locked.status).toBe(400);
    expect(locked.body.error).toContain('Excessive invalid verification attempts');
    expect(b.cookies.cb_session).toBeUndefined();
  });

  it('refuses a code after 5 minutes, a malformed code, and a code used twice', async () => {
    const b = new Browser();
    await b.call('gate', { password: GATE });
    await b.call('request-otp', { email: ADMIN });
    expect((await b.call('verify-otp', { email: ADMIN, code: '12a45' })).status).toBe(400);
    clock += 5 * 60 * 1000 + 1000;
    const late = await b.call('verify-otp', { email: ADMIN, code: sent[0].code });
    expect(late.body.error).toContain('expired');
    await b.call('gate', { password: GATE });
    await b.call('request-otp', { email: ADMIN });
    expect((await b.call('verify-otp', { email: ADMIN, code: sent[1].code })).status).toBe(200);
    const again = new Browser();
    await again.call('gate', { password: GATE });
    expect((await again.call('verify-otp', { email: ADMIN, code: sent[1].code })).status).toBe(400);
  });

  it('limits how many codes can be requested for one account', async () => {
    const b = new Browser();
    await b.call('gate', { password: GATE });
    for (let i = 0; i < 5; i++) expect((await b.call('request-otp', { email: ADMIN })).status).toBe(200);
    expect((await b.call('request-otp', { email: ADMIN })).status).toBe(429);
  });

  it('reports a mail failure and cancels that code', async () => {
    deps.sendOtp = async () => {
      throw Object.assign(new Error('SMTP authentication was rejected.'), { status: 502 });
    };
    const b = new Browser();
    await b.call('gate', { password: GATE });
    const r = await b.call('request-otp', { email: ADMIN });
    expect(r.status).toBe(502);
    expect(r.body.error).toContain('SMTP authentication');
    expect((await lite.query<any>('SELECT is_used FROM cb_login_otps')).rows.every((o) => o.is_used)).toBe(true);
  });

  it('rejects a forged or altered session cookie', async () => {
    const admin = await signIn(ADMIN);
    const [data] = admin.cookies.cb_session.split('.');
    const forged = new Browser();
    forged.cookies.cb_session = `${data}.${'0'.repeat(64)}`;
    expect((await forged.call('staff-snapshot')).status).toBe(401);
    const payload = Buffer.from(JSON.stringify({ u: 'usr-someone-else', e: clock + DAY })).toString('base64url');
    forged.cookies.cb_session = `${payload}.${admin.cookies.cb_session.split('.')[1]}`;
    expect((await forged.call('staff-snapshot')).status).toBe(401);
  });

  it('ends the session after 8 hours, on sign-out, and when the account is switched off', async () => {
    const admin = await signIn(ADMIN);
    const lead = await addStaff(admin, LEAD, 'COMMITTEE_LEAD', 'Lead One');
    const leadB = await signIn(LEAD);
    expect((await leadB.call('staff-snapshot')).status).toBe(200);
    await admin.call('user-update', { id: lead.id, isActive: false });
    expect((await leadB.call('staff-snapshot')).status).toBe(401);

    const other = await signIn(ADMIN, '10.0.0.60');
    await other.call('logout');
    expect(other.cookies.cb_session).toBeUndefined();
    expect((await other.call('staff-snapshot')).status).toBe(401);

    clock += 8 * 60 * 60 * 1000 + 1000;
    expect((await admin.call('staff-snapshot')).status).toBe(401);
  });

  it('restores the signed-in user on page load (bootstrap)', async () => {
    const admin = await signIn(ADMIN);
    expect((await admin.call('bootstrap')).body.user.email).toBe(ADMIN);
  });
});

describe('Roles and case access', () => {
  let admin: Browser, lead: Browser, member: Browser, member2: Browser;
  let memberUser: any, member2User: any;
  let caseA: string, caseB: string;

  beforeEach(async () => {
    admin = await signIn(ADMIN);
    await addStaff(admin, LEAD, 'COMMITTEE_LEAD', 'Lead One', 'Ethics & Compliance Office');
    memberUser = await addStaff(admin, MEMBER, 'COMMITTEE_MEMBER', 'Member One', 'Student Affairs');
    member2User = await addStaff(admin, MEMBER2, 'COMMITTEE_MEMBER', 'Member Two');
    lead = await signIn(LEAD);
    member = await signIn(MEMBER);
    member2 = await signIn(MEMBER2);
    await submit({ subject: 'Case A subject' });
    clock += 1000;
    await submit({ subject: 'Case B subject' });
    const cases = (await lead.call('staff-snapshot')).body.snapshot.cases;
    caseA = cases.find((c: any) => c.subject === 'Case A subject').id;
    caseB = cases.find((c: any) => c.subject === 'Case B subject').id;
  });

  it('shows a lead and an admin every case, newest first, and a member only assigned cases', async () => {
    const leadCases = (await lead.call('staff-snapshot')).body.snapshot.cases;
    expect(leadCases.map((c: any) => c.subject)).toEqual(['Case B subject', 'Case A subject']);
    expect((await admin.call('staff-snapshot')).body.snapshot.cases).toHaveLength(2);
    expect((await member.call('staff-snapshot')).body.snapshot.cases).toHaveLength(0);
    await lead.call('case-assign', { caseId: caseA, targetUserId: memberUser.id });
    const mine = (await member.call('staff-snapshot')).body.snapshot;
    expect(mine.cases.map((c: any) => c.id)).toEqual([caseA]);
    expect(mine.users.map((u: any) => u.email)).toEqual([MEMBER]);
    expect(mine.auditLogs).toEqual([]);
    expect((await member2.call('staff-snapshot')).body.snapshot.cases).toHaveLength(0);
  });

  it('shows staff a case reference, never the student tracking code', async () => {
    const c = (await lead.call('staff-snapshot')).body.snapshot.cases[0];
    expect(c.trackingCode).toMatch(/^REF-[A-Z2-9]{6}$/);
    expect(c.codeHash).toBe('');
  });

  it('stops a member acting on a case that is not assigned to them', async () => {
    await lead.call('case-assign', { caseId: caseA, targetUserId: memberUser.id });
    expect((await member2.call('case-status', { caseId: caseA, status: 'In Review' })).status).toBe(403);
    expect((await member2.call('case-priority', { caseId: caseA, priority: 'High' })).status).toBe(403);
    expect((await member2.call('case-message', { caseId: caseA, body: 'hello' })).status).toBe(403);
    expect((await member.call('case-status', { caseId: caseB, status: 'In Review' })).status).toBe(403);
    expect((await member.call('case-status', { caseId: caseA, status: 'In Review' })).status).toBe(200);
    expect((await member.call('case-priority', { caseId: caseA, priority: 'High' })).status).toBe(200);
  });

  it('lets only a lead or an admin assign, move and remove an assignment', async () => {
    expect((await member.call('case-assign', { caseId: caseA, targetUserId: memberUser.id })).status).toBe(403);
    const first = await lead.call('case-assign', { caseId: caseA, targetUserId: memberUser.id });
    expect(first.status).toBe(200);
    let c = first.body.snapshot.cases.find((x: any) => x.id === caseA);
    expect([c.status, c.assignedToName]).toEqual(['Assigned', 'Member One']);
    const moved = await admin.call('case-assign', { caseId: caseA, targetUserId: member2User.id });
    c = moved.body.snapshot.cases.find((x: any) => x.id === caseA);
    expect(c.assignedToName).toBe('Member Two');
    expect(c.status).toBe('Assigned');
    const removed = await lead.call('case-assign', { caseId: caseA, targetUserId: '' });
    c = removed.body.snapshot.cases.find((x: any) => x.id === caseA);
    expect(c.assignedToId).toBeUndefined();
    expect(c.auditLogs.map((a: any) => a.actionType)).toEqual(['CASE_SUBMITTED', 'ASSIGNMENT_UPDATED', 'ASSIGNMENT_REASSIGNED', 'ASSIGNMENT_REMOVED']);
    expect((await lead.call('case-assign', { caseId: caseA, targetUserId: 'usr-nobody' })).status).toBe(404);
  });

  it('keeps the status when a case that is already In Review is assigned', async () => {
    await lead.call('case-status', { caseId: caseA, status: 'In Review' });
    const r = await lead.call('case-assign', { caseId: caseA, targetUserId: memberUser.id });
    expect(r.body.snapshot.cases.find((x: any) => x.id === caseA).status).toBe('In Review');
  });

  it('keeps administration for the admin only', async () => {
    for (const b of [lead, member]) {
      expect((await b.call('user-add', { email: 'x@example.test', fullName: 'X', role: 'SYSTEM_ADMIN' })).status).toBe(403);
      expect((await b.call('user-update', { id: memberUser.id, role: 'SYSTEM_ADMIN' })).status).toBe(403);
      expect((await b.call('category-add', { name: 'New', slaDays: 5 })).status).toBe(403);
      expect((await b.call('category-update', { id: 'cat-1', isActive: false })).status).toBe(403);
      expect((await b.call('settings-update', { settings: { institutionName: 'Hacked' } })).status).toBe(403);
      expect((await b.call('settings-reset')).status).toBe(403);
    }
  });

  it('applies a role change straight away', async () => {
    await admin.call('user-update', { id: memberUser.id, role: 'COMMITTEE_LEAD' });
    expect((await member.call('staff-snapshot')).body.snapshot.cases).toHaveLength(2);
    expect((await member.call('case-assign', { caseId: caseA, targetUserId: member2User.id })).status).toBe(200);
  });
});

describe('Case lifecycle', () => {
  let lead: Browser;
  let caseId: string;

  beforeEach(async () => {
    const admin = await signIn(ADMIN);
    await addStaff(admin, LEAD, 'COMMITTEE_LEAD', 'Lead One');
    lead = await signIn(LEAD);
    await submit();
    caseId = (await lead.call('staff-snapshot')).body.snapshot.cases[0].id;
  });

  const cases: Array<[string, string, boolean]> = [];
  for (const from of STATUSES) for (const to of STATUSES) if (from !== to) cases.push([from, to, STATUS_TRANSITIONS[from].includes(to)]);

  it.each(cases)('transition %s -> %s allowed: %s', async (from, to, allowed) => {
    await lite.query('UPDATE cb_cases SET status = $1 WHERE id = $2', [from, caseId]);
    const res = await lead.call('case-status', { caseId, status: to });
    expect(res.status).toBe(allowed ? 200 : 409);
    const now = (await lite.query<any>('SELECT status FROM cb_cases WHERE id = $1', [caseId])).rows[0].status;
    expect(now).toBe(allowed ? to : from);
  });

  it('rejects an unknown status and an unknown priority', async () => {
    expect((await lead.call('case-status', { caseId, status: 'Deleted' })).status).toBe(400);
    expect((await lead.call('case-priority', { caseId, priority: 'Extreme' })).status).toBe(400);
    expect((await lead.call('case-status', { caseId: 'case-missing', status: 'Closed' })).status).toBe(404);
  });

  it('records the resolved time and the audit entry', async () => {
    await lead.call('case-status', { caseId, status: 'In Review' });
    const r = await lead.call('case-status', { caseId, status: 'Resolved' });
    const c = r.body.snapshot.cases[0];
    expect(c.resolvedAt).toBe(new Date(clock).toISOString());
    const last = c.auditLogs[c.auditLogs.length - 1];
    expect(last.actionType).toBe('STATUS_UPDATED');
    expect(last.details).toBe('Status changed from "In Review" to "Resolved" by Lead One');
    expect(last.actorRole).toBe('COMMITTEE_LEAD');
  });

  it.each(['Low', 'Medium', 'High', 'Critical'])('changes priority to %s and audits it', async (priority) => {
    const r = await lead.call('case-priority', { caseId, priority });
    const c = r.body.snapshot.cases[0];
    expect(c.priority).toBe(priority);
    expect(c.auditLogs[c.auditLogs.length - 1].actionType).toBe('PRIORITY_UPDATED');
  });

  it('flags a case overdue after its deadline, records one escalation, and clears the flag once resolved', async () => {
    expect((await lead.call('staff-snapshot')).body.snapshot.cases[0].isOverdue).toBe(false);
    clock += 5 * DAY + 1000;
    lead = await signIn(LEAD); // the earlier session has expired by now
    const snap = (await lead.call('staff-snapshot')).body.snapshot;
    expect(snap.cases[0].isOverdue).toBe(true);
    await lead.call('staff-snapshot');
    const esc = (await lite.query<any>("SELECT * FROM cb_audit_logs WHERE action_type = 'ESCALATION_TRIGGERED'")).rows;
    expect(esc).toHaveLength(1);
    expect(esc[0].actor_name).toBe('CaseBridge SLA Monitor');
    const { trackingCode } = await submit();
    void trackingCode;
    await lead.call('case-status', { caseId, status: 'In Review' });
    const done = await lead.call('case-status', { caseId, status: 'Resolved' });
    expect(done.body.snapshot.cases.find((c: any) => c.id === caseId).isOverdue).toBe(false);
  });

  it('shows the overdue flag to the student too', async () => {
    const { trackingCode } = await submit({ priority: 'Critical' });
    clock += DAY + 1000;
    expect((await new Browser().call('track', { code: trackingCode })).body.case.isOverdue).toBe(true);
  });
});

describe('Two-way messages and internal notes', () => {
  let lead: Browser;
  let caseId: string;
  let code: string;

  beforeEach(async () => {
    const admin = await signIn(ADMIN);
    await addStaff(admin, LEAD, 'COMMITTEE_LEAD', 'Lead One', 'Ethics & Compliance Office');
    lead = await signIn(LEAD);
    code = (await submit()).trackingCode;
    caseId = (await lead.call('staff-snapshot')).body.snapshot.cases[0].id;
  });

  it('carries a student message to staff and a staff reply to the student under the office name', async () => {
    const student = new Browser('10.7.7.7');
    const sentMsg = await student.call('student-message', { code, body: '  I have more details to add.  ' });
    expect(sentMsg.status).toBe(200);
    const staffView = (await lead.call('staff-snapshot')).body.snapshot.cases[0];
    expect(staffView.messages.map((m: any) => [m.senderType, m.messageBody])).toEqual([['STUDENT', 'I have more details to add.']]);
    await lead.call('case-message', { caseId, body: 'Thank you, we are reviewing this.', isInternalNote: false });
    const view = (await student.call('track', { code })).body.case;
    expect(view.messages).toHaveLength(2);
    expect(view.messages[1].senderName).toBe('Ethics & Compliance Office');
    expect(JSON.stringify(view)).not.toContain('Lead One');
    expect(view.messages[1].senderUserId).toBeUndefined();
  });

  it('keeps internal notes for staff only', async () => {
    await lead.call('case-message', { caseId, body: 'Witness list is in the shared drive', isInternalNote: true });
    const staffView = (await lead.call('staff-snapshot')).body.snapshot.cases[0];
    expect(staffView.messages[0].isInternalNote).toBe(true);
    expect(staffView.messages[0].senderName).toBe('Lead One (Ethics & Compliance Office)');
    expect((await new Browser().call('track', { code })).body.case.messages).toEqual([]);
  });

  it('rejects empty messages from both sides and messages with a wrong code', async () => {
    expect((await new Browser().call('student-message', { code, body: '   ' })).status).toBe(400);
    expect((await lead.call('case-message', { caseId, body: '' })).status).toBe(400);
    expect((await new Browser().call('student-message', { code: 'CB-2222-3333-4444', body: 'hello there' })).status).toBe(404);
    expect((await lite.query('SELECT 1 FROM cb_messages')).rows).toHaveLength(0);
  });

  it('does not let staff write on a closed case', async () => {
    await lead.call('case-status', { caseId, status: 'Closed' });
    expect((await lead.call('case-message', { caseId, body: 'late note', isInternalNote: true })).status).toBe(409);
  });

  it('keeps the words of the report and of messages out of the audit trail', async () => {
    await new Browser().call('student-message', { code, body: 'UNIQUE-STUDENT-WORDS-123' });
    await lead.call('case-message', { caseId, body: 'UNIQUE-STAFF-WORDS-456', isInternalNote: false });
    const dump = JSON.stringify((await lite.query('SELECT * FROM cb_audit_logs')).rows);
    expect(dump).not.toContain('UNIQUE-STUDENT-WORDS-123');
    expect(dump).not.toContain('UNIQUE-STAFF-WORDS-456');
    expect(dump).not.toContain('threatened poor marks');
    expect(dump).toContain('STUDENT_MESSAGE_SENT');
    expect(dump).toContain('COMMITTEE_MESSAGE_SENT');
  });
});

describe('Evidence files', () => {
  const meta = (fileName: string, size: number, mimeType = 'application/pdf') => ({ fileName, fileSizeBytes: size, mimeType });

  it('stores a 5 MB file in pieces and returns it byte for byte to the student and to permitted staff', async () => {
    const admin = await signIn(ADMIN);
    const data = pdfBytes(MAX_ATTACHMENT_BYTES);
    const out = await submit({ attachments: [meta('evidence.pdf', data.length)] });
    expect((await new Browser().call('track', { code: out.trackingCode })).body.case.attachments).toEqual([]);
    const up = await uploadFile(out.trackingCode, out.uploads[0].id, data);
    expect(up.body.complete).toBe(true);
    const view = (await new Browser().call('track', { code: out.trackingCode })).body.case;
    expect(view.attachments).toHaveLength(1);
    expect(view.attachments[0].dataUrl).toBeUndefined();
    const forStudent = await download(new Browser(), out.uploads[0].id, out.trackingCode);
    expect(Buffer.compare(forStudent.data, data)).toBe(0);
    const forStaff = await download(admin, out.uploads[0].id);
    expect(Buffer.compare(forStaff.data, data)).toBe(0);
  });

  it('refuses a download without the right code or a permitted staff session', async () => {
    const admin = await signIn(ADMIN);
    const m = await addStaff(admin, MEMBER, 'COMMITTEE_MEMBER', 'Member One');
    const member = await signIn(MEMBER);
    const data = pdfBytes(2000);
    const a = await submit({ attachments: [meta('a.pdf', data.length)] });
    await uploadFile(a.trackingCode, a.uploads[0].id, data);
    const b = await submit();
    const id = a.uploads[0].id;
    expect((await new Browser().call('attachment-chunk', { attachmentId: id, seq: 0 })).status).toBe(401);
    expect((await new Browser().call('attachment-chunk', { attachmentId: id, seq: 0, code: b.trackingCode })).status).toBe(404);
    expect((await new Browser().call('attachment-chunk', { attachmentId: id, seq: 0, code: 'CB-2222-3333-4444' })).status).toBe(404);
    expect((await member.call('attachment-chunk', { attachmentId: id, seq: 0 })).status).toBe(403);
    const caseId = (await admin.call('staff-snapshot')).body.snapshot.cases.find((c: any) => c.attachments.length === 1).id;
    await admin.call('case-assign', { caseId, targetUserId: m.id });
    expect((await member.call('attachment-chunk', { attachmentId: id, seq: 0 })).status).toBe(200);
  });

  it.each([
    [meta('notes.txt', 100, 'text/plain')],
    [meta('report.docx', 100, 'application/vnd.openxmlformats-officedocument.wordprocessingml.document')],
    [meta('virus.exe', 100, 'application/pdf')],
    [meta('photo.png', 100, 'application/x-msdownload')],
    [meta('../../etc/passwd.pdf', 100)],
    [meta('folder/file.pdf', 100)],
    [meta('empty.pdf', 0)],
    [meta('big.pdf', MAX_ATTACHMENT_BYTES + 1)],
  ])('rejects the file %j at submission', async (file) => {
    const res = await new Browser().call('submit', goodCase({ attachments: [file] }));
    expect(res.status).toBe(400);
    expect(res.body.errors.attachments).toBeTruthy();
  });

  it.each([
    ['ok.pdf', 'application/pdf'],
    ['ok.png', 'image/png'],
    ['ok.jpg', 'image/jpeg'],
    ['ok.JPEG', 'image/jpeg'],
  ])('accepts %s (%s)', async (fileName, mimeType) => {
    const res = await new Browser().call('submit', goodCase({ attachments: [meta(fileName, 5000, mimeType)] }));
    expect(res.status).toBe(200);
  });

  it('rejects a file whose content is not what it claims to be, and removes it', async () => {
    const out = await submit({ attachments: [meta('fake.pdf', 500)] });
    const res = await uploadFile(out.trackingCode, out.uploads[0].id, Buffer.alloc(500, 0x4d));
    expect(res.status).toBe(400);
    expect((await lite.query('SELECT 1 FROM cb_attachments')).rows).toHaveLength(0);
    expect((await lite.query('SELECT 1 FROM cb_attachment_chunks')).rows).toHaveLength(0);
  });

  it('accepts real PNG and JPEG content', async () => {
    const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(300, 1)]);
    const jpg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(300, 1)]);
    const out = await submit({ attachments: [meta('a.png', png.length, 'image/png'), meta('b.jpg', jpg.length, 'image/jpeg')] });
    expect((await uploadFile(out.trackingCode, out.uploads[0].id, png)).body.complete).toBe(true);
    expect((await uploadFile(out.trackingCode, out.uploads[1].id, jpg)).body.complete).toBe(true);
  });

  it('rejects more content than declared, pieces out of order, and a second upload of a finished file', async () => {
    const data = pdfBytes(1000);
    const out = await submit({ attachments: [meta('a.pdf', 1000), meta('b.pdf', 1000), meta('c.pdf', 1000)] });
    const b = new Browser();
    expect((await b.call('upload-chunk', { code: out.trackingCode, attachmentId: out.uploads[0].id, seq: 0, dataBase64: pdfBytes(1001).toString('base64') })).status).toBe(400);
    expect((await b.call('upload-chunk', { code: out.trackingCode, attachmentId: out.uploads[1].id, seq: 3, dataBase64: data.toString('base64') })).status).toBe(409);
    expect((await uploadFile(out.trackingCode, out.uploads[2].id, data)).body.complete).toBe(true);
    expect((await b.call('upload-chunk', { code: out.trackingCode, attachmentId: out.uploads[2].id, seq: 1, dataBase64: data.toString('base64') })).status).toBe(404);
  });

  it('closes the upload window 30 minutes after submission and needs the right code', async () => {
    const data = pdfBytes(1000);
    const out = await submit({ attachments: [meta('a.pdf', 1000)] });
    const other = await submit();
    expect((await new Browser().call('upload-chunk', { code: other.trackingCode, attachmentId: out.uploads[0].id, seq: 0, dataBase64: data.toString('base64') })).status).toBe(404);
    clock += 31 * 60 * 1000;
    expect((await new Browser().call('upload-chunk', { code: out.trackingCode, attachmentId: out.uploads[0].id, seq: 0, dataBase64: data.toString('base64') })).status).toBe(403);
  });

  it('refuses files when uploads are switched off, and more than 10 files', async () => {
    const tooMany = Array.from({ length: 11 }, (_, i) => meta(`f${i}.pdf`, 100));
    expect((await new Browser().call('submit', goodCase({ attachments: tooMany }))).status).toBe(400);
    const admin = await signIn(ADMIN);
    await admin.call('settings-update', { settings: { allowFileUploads: false } });
    expect((await new Browser().call('submit', goodCase({ attachments: [meta('a.pdf', 100)] }))).status).toBe(400);
    expect((await new Browser().call('submit', goodCase())).status).toBe(200);
  });
});

describe('Administration', () => {
  let admin: Browser;
  beforeEach(async () => {
    admin = await signIn(ADMIN);
  });

  it('adds staff, refuses duplicates and bad input', async () => {
    const u = await addStaff(admin, 'New.Person@Example.test', 'COMMITTEE_MEMBER', 'New Person', '');
    expect(u).toBeUndefined();
    const users = (await admin.call('staff-snapshot')).body.snapshot.users;
    const made = users.find((x: any) => x.email === 'new.person@example.test');
    expect([made.role, made.department, made.isActive]).toEqual(['COMMITTEE_MEMBER', 'Ethics & Integrity Office', true]);
    expect((await admin.call('user-add', { email: 'new.person@example.test', fullName: 'Again', role: 'COMMITTEE_MEMBER' })).status).toBe(409);
    expect((await admin.call('user-add', { email: 'not-an-email', fullName: 'X', role: 'COMMITTEE_MEMBER' })).status).toBe(400);
    expect((await admin.call('user-add', { email: 'a@example.test', fullName: '', role: 'COMMITTEE_MEMBER' })).status).toBe(400);
    expect((await admin.call('user-add', { email: 'a@example.test', fullName: 'A', role: 'OWNER' })).status).toBe(400);
  });

  it('switches accounts off and on and changes roles', async () => {
    const m = await addStaff(admin, MEMBER, 'COMMITTEE_MEMBER', 'Member One');
    let r = await admin.call('user-update', { id: m.id, isActive: false });
    expect(r.body.snapshot.users.find((u: any) => u.id === m.id).isActive).toBe(false);
    r = await admin.call('user-update', { id: m.id, isActive: true, role: 'COMMITTEE_LEAD' });
    const after = r.body.snapshot.users.find((u: any) => u.id === m.id);
    expect([after.isActive, after.role]).toEqual([true, 'COMMITTEE_LEAD']);
    expect((await admin.call('user-update', { id: 'usr-none', isActive: false })).status).toBe(404);
  });

  it('never lets the last active admin be switched off or demoted', async () => {
    const me = (await admin.call('staff-snapshot')).body.snapshot.user;
    expect((await admin.call('user-update', { id: me.id, isActive: false })).status).toBe(409);
    expect((await admin.call('user-update', { id: me.id, role: 'COMMITTEE_MEMBER' })).status).toBe(409);
    await addStaff(admin, 'second.admin@example.test', 'SYSTEM_ADMIN', 'Second Admin');
    expect((await admin.call('user-update', { id: me.id, role: 'COMMITTEE_MEMBER' })).status).toBe(200);
  });

  it('adds a category, changes its response time, and hides a switched-off category from students', async () => {
    const r = await admin.call('category-add', { name: 'Research Ethics Violation', description: 'Data fabrication', slaDays: 4 });
    const cat = r.body.snapshot.categories.find((c: any) => c.name === 'Research Ethics Violation');
    expect(cat.slaDays).toBe(4);
    expect((await new Browser().call('bootstrap')).body.categories).toHaveLength(9);
    await admin.call('category-update', { id: cat.id, slaDays: 2 });
    const out = await submit({ categoryId: cat.id, priority: 'Medium' });
    expect(Date.parse(out.summary.deadlineAt) - clock).toBe(2 * DAY);
    await admin.call('category-update', { id: cat.id, isActive: false });
    expect((await new Browser().call('bootstrap')).body.categories).toHaveLength(8);
    expect((await admin.call('staff-snapshot')).body.snapshot.categories).toHaveLength(9);
    expect((await admin.call('category-add', { name: '', slaDays: 4 })).status).toBe(400);
    expect((await admin.call('category-add', { name: 'Zero', slaDays: 0 })).status).toBe(400);
  });

  it('saves settings for everyone and ignores unknown keys', async () => {
    const r = await admin.call('settings-update', { settings: { institutionName: 'UET Peshawar', emergencyPhone: '1122', dataRetentionDays: 365, evil: 'x' } });
    expect(r.status).toBe(200);
    const s = (await new Browser('10.5.5.5').call('bootstrap')).body.settings;
    expect([s.institutionName, s.emergencyPhone, s.dataRetentionDays, s.slaDaysHigh]).toEqual(['UET Peshawar', '1122', 365, 3]);
    expect(s.evil).toBeUndefined();
  });

  it('restores default settings and categories without deleting cases, staff or audit records', async () => {
    await addStaff(admin, MEMBER, 'COMMITTEE_MEMBER', 'Member One');
    await submit();
    await admin.call('settings-update', { settings: { institutionName: 'Changed' } });
    await admin.call('category-update', { id: 'cat-1', slaDays: 99, isActive: false });
    const auditsBefore = (await lite.query('SELECT 1 FROM cb_audit_logs')).rows.length;
    const r = await admin.call('settings-reset');
    const snap = r.body.snapshot;
    expect(snap.settings.institutionName).toBe('Metropolitan University Integrity & Case Office');
    expect(snap.categories.find((c: any) => c.id === 'cat-1')).toMatchObject({ slaDays: 3, isActive: true });
    expect(snap.cases).toHaveLength(1);
    expect(snap.users).toHaveLength(2);
    expect((await lite.query('SELECT 1 FROM cb_audit_logs')).rows.length).toBe(auditsBefore + 1);
  });

  it('gives the admin the full audit trail, newest first, with actor and time', async () => {
    await addStaff(admin, MEMBER, 'COMMITTEE_MEMBER', 'Member One');
    clock += 1000;
    await submit();
    clock += 1000;
    await admin.call('category-update', { id: 'cat-1', slaDays: 4 });
    const logs = (await admin.call('staff-snapshot')).body.snapshot.auditLogs;
    expect(logs.map((l: any) => l.actionType)).toEqual(['CATEGORY_UPDATED', 'CASE_SUBMITTED', 'USER_CREATED', 'STAFF_LOGIN', 'STAFF_LOGIN_OTP_REQUESTED']);
    expect(logs[0]).toMatchObject({ actorRole: 'SYSTEM_ADMIN', actorName: 'First Admin' });
    expect(logs[1]).toMatchObject({ actorRole: 'ANONYMOUS_STUDENT', actorName: 'Anonymous Submitter' });
    expect(logs[1].caseRef).toMatch(/^REF-/);
    expect(Date.parse(logs[0].createdAt)).toBe(clock);
  });

  it('has no API action that edits or deletes audit records', async () => {
    for (const action of ['audit-delete', 'audit-update', 'audit-clear']) {
      expect((await admin.call(action, {})).status).toBe(404);
    }
  });
});

describe('Shared rules and HTTP helpers', () => {
  it('uses exactly the lifecycle and file rules of the original case engine', () => {
    expect(STATUS_TRANSITIONS).toEqual(LEGAL_STATUS_TRANSITIONS);
    expect(ALLOWED_ATTACHMENT_EXTENSIONS).toEqual(OLD_EXT);
    expect(ALLOWED_ATTACHMENT_MIMES).toEqual(OLD_MIMES);
    expect(MAX_ATTACHMENT_BYTES).toBe(OLD_MAX);
    expect([deadlineDays('Critical', 7), deadlineDays('High', 7), deadlineDays('Medium', 7), deadlineDays('Low', 7), deadlineDays('Low', 14)]).toEqual([1, 3, 7, 10, 14]);
  });

  it('keeps file pieces small enough for one request and a whole number of base64 groups', () => {
    expect(ATTACHMENT_CHUNK_BYTES % 3).toBe(0);
    expect((ATTACHMENT_CHUNK_BYTES / 3) * 4).toBeLessThan(4 * 1024 * 1024);
  });

  it('refuses requests that come from another website', () => {
    expect(sameOrigin({ host: 'arkecosystem.vercel.app', origin: 'https://arkecosystem.vercel.app' })).toBe(true);
    expect(sameOrigin({ host: 'arkecosystem.vercel.app' })).toBe(true);
    expect(sameOrigin({ host: 'arkecosystem.vercel.app', origin: 'https://evil.example' })).toBe(false);
    expect(sameOrigin({ host: 'arkecosystem.vercel.app', origin: 'garbage' })).toBe(false);
  });

  it('reads cookies, the caller address and HTTPS from request headers', () => {
    expect(parseCookies('a=1; cb_session=abc.def; b=')).toEqual({ a: '1', cb_session: 'abc.def', b: '' });
    const req = toCoreRequest('track', { code: 'x' }, { cookie: 'cb_gate=g', 'x-forwarded-for': '198.51.100.4, 10.0.0.1', 'x-forwarded-proto': 'https' }, '127.0.0.1');
    expect(req).toMatchObject({ action: 'track', ip: '198.51.100.4', secure: true, cookies: { cb_gate: 'g' } });
    expect(toCoreRequest('x', {}, {}, '127.0.0.1')).toMatchObject({ ip: '127.0.0.1', secure: false });
  });
});
