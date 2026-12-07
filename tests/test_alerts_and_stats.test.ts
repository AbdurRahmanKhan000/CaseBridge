/**
 * Features round 2026-12-07: staff alert mails (assignment, overdue sweep) and dashboard chart numbers.
 * Server tests run against a real PostgreSQL engine (PGlite, in memory) with db/schema.sql.
 */
import { describe, it, expect, beforeAll, beforeEach } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { handle, type CoreDeps, type Db } from '../server/core';
import { toCoreRequest } from '../server/http';
import { computeDashboardStats } from '../src/services/dashboardStats';

const SCHEMA = readFileSync(path.resolve(__dirname, '../db/schema.sql'), 'utf8');
const UPDATE_SQL = readFileSync(path.resolve(__dirname, '../db/update-2026-12-07-alerts.sql'), 'utf8');
const MIN = 60 * 1000;
const DAY = 24 * 60 * MIN;
const ADMIN = 'first.admin@example.test';
const LEAD = 'lead@example.test';
const LEAD2 = 'lead2@example.test';
const MEMBER = 'member@example.test';
const MEMBER2 = 'member2@example.test';
const GATE = 'gate-password-for-tests';
const SUBJECT = 'SECRET-SUBJECT-ZEBRA intimidation in the lab';
const NARRATIVE = 'SECRET-NARRATIVE-QUOKKA a teaching assistant has repeatedly threatened poor marks for asking questions.';

let lite: PGlite;
let db: Db;
let clock: number;
let otps: Array<{ to: string; code: string }>;
let mails: Array<{ to: string; subject: string; text: string; html: string }>;
let failMail: boolean;
let deps: CoreDeps;

class Browser {
  cookies: Record<string, string> = {};
  constructor(public ip = '10.0.0.1') {}
  async call(action: string, body: any = {}) {
    const res = await handle({ action, body, cookies: { ...this.cookies }, ip: this.ip, secure: true, origin: 'https://casebridge.example.test' }, deps);
    await Promise.all(res.background);
    for (const c of res.setCookies) {
      const [pair] = c.split(';');
      const eq = pair.indexOf('=');
      const value = pair.slice(eq + 1);
      if (value) this.cookies[pair.slice(0, eq)] = value;
      else delete this.cookies[pair.slice(0, eq)];
    }
    return res;
  }
}

async function signIn(email: string): Promise<Browser> {
  const b = new Browser('10.0.0.50');
  expect((await b.call('gate', { password: GATE })).status).toBe(200);
  expect((await b.call('request-otp', { email })).status).toBe(200);
  expect((await b.call('verify-otp', { email, code: otps[otps.length - 1].code })).status).toBe(200);
  return b;
}
async function addStaff(admin: Browser, email: string, role: string, fullName: string) {
  const res = await admin.call('user-add', { email, fullName, role, department: 'Ethics Review Committee' });
  expect(res.status).toBe(200);
  return res.body.snapshot.users.find((u: any) => u.email === email);
}
async function submit(over: Record<string, unknown> = {}) {
  const res = await new Browser('10.0.0.9').call('submit', {
    categoryId: 'cat-2', priority: 'Medium', subject: SUBJECT, narrative: NARRATIVE, location: 'SECRET-LOCATION-LAB3', incidentDate: '2026-11-30', ...over,
  });
  expect(res.status).toBe(200);
  return res.body.trackingCode as string;
}
const caseRow = async () => (await lite.query<any>('SELECT * FROM cb_cases ORDER BY created_at')).rows;

function expectNoCaseContent(mail: { subject: string; text: string; html: string }, trackingCode: string) {
  const all = `${mail.subject}\n${mail.text}\n${mail.html}`;
  expect(all).not.toContain('SECRET-');
  expect(all).not.toContain(trackingCode);
  expect(all).not.toContain(trackingCode.replace(/-/g, ''));
  expect(all).not.toMatch(/CB-[A-Z2-9]{4}-/);
}

beforeAll(async () => {
  lite = new PGlite();
  await lite.exec(SCHEMA);
}, 60000);

beforeEach(async () => {
  await lite.exec('TRUNCATE cb_attachment_chunks, cb_attachments, cb_messages, cb_audit_logs, cb_login_otps, cb_cases, cb_staff_users, cb_categories, cb_settings, cb_rate_limits');
  await lite.exec(SCHEMA);
  db = { query: (text, params) => lite.query(text, params as any[]) };
  clock = Date.parse('2026-12-07T10:00:00Z');
  otps = [];
  mails = [];
  failMail = false;
  deps = {
    db,
    env: { TRACKING_CODE_SALT: 'test-tracking-salt-0123456789', SESSION_SECRET: 'test-session-secret-0123456789', STAFF_PORTAL_PASSWORD: GATE, ADMIN_EMAIL: ADMIN, ADMIN_NAME: 'First Admin' },
    now: () => clock,
    sendOtp: async (to, _n, code) => void otps.push({ to, code }),
    sendAlert: async (to, subject, text, html) => {
      if (failMail) throw new Error('smtp down');
      mails.push({ to, subject, text, html });
    },
  };
});

describe('Assignment alert mail', () => {
  it('mails the member once when a case is assigned, with no case content', async () => {
    const admin = await signIn(ADMIN);
    const member = await addStaff(admin, MEMBER, 'COMMITTEE_MEMBER', 'Mina Member');
    const code = await submit();
    const c = (await caseRow())[0];
    const res = await admin.call('case-assign', { caseId: c.id, targetUserId: member.id });
    expect(res.status).toBe(200);
    expect(mails).toHaveLength(1);
    expect(mails[0].to).toBe(MEMBER);
    expect(mails[0].subject).toBe(`CaseBridge: case ${c.case_ref} assigned to you`);
    expect(mails[0].text).toContain(`Reference: ${c.case_ref}`);
    expect(mails[0].text).toContain('Category: Bullying');
    expect(mails[0].text).toContain('Priority: Medium');
    expect(mails[0].text).toContain('Deadline: ');
    expect(mails[0].text).toContain('https://casebridge.example.test/portal');
    expectNoCaseContent(mails[0], code);
  });

  it('mails the new member on reassignment, and nobody when the same member is chosen again or the case is unassigned', async () => {
    const admin = await signIn(ADMIN);
    const m1 = await addStaff(admin, MEMBER, 'COMMITTEE_MEMBER', 'Mina Member');
    const m2 = await addStaff(admin, MEMBER2, 'COMMITTEE_MEMBER', 'Omar Member');
    await submit();
    const c = (await caseRow())[0];
    await admin.call('case-assign', { caseId: c.id, targetUserId: m1.id });
    await admin.call('case-assign', { caseId: c.id, targetUserId: m1.id });
    expect(mails.map((m) => m.to)).toEqual([MEMBER]);
    await admin.call('case-assign', { caseId: c.id, targetUserId: m2.id });
    expect(mails.map((m) => m.to)).toEqual([MEMBER, MEMBER2]);
    await admin.call('case-assign', { caseId: c.id, targetUserId: '' });
    expect(mails).toHaveLength(2);
  });

  it('sends no mail when a lead assigns the case to themselves', async () => {
    const admin = await signIn(ADMIN);
    await addStaff(admin, LEAD, 'COMMITTEE_LEAD', 'Lena Lead');
    const lead = await signIn(LEAD);
    await submit();
    const c = (await caseRow())[0];
    const me = (await lead.call('staff-snapshot')).body.snapshot.user;
    expect((await lead.call('case-assign', { caseId: c.id, targetUserId: me.id })).status).toBe(200);
    expect(mails).toHaveLength(0);
  });

  it('still assigns the case when the mail cannot be sent', async () => {
    const admin = await signIn(ADMIN);
    const member = await addStaff(admin, MEMBER, 'COMMITTEE_MEMBER', 'Mina Member');
    await submit();
    const c = (await caseRow())[0];
    failMail = true;
    const res = await admin.call('case-assign', { caseId: c.id, targetUserId: member.id });
    expect(res.status).toBe(200);
    expect((await caseRow())[0].assigned_to_id).toBe(member.id);
  });

  it('works without any alert sender configured', async () => {
    deps.sendAlert = undefined;
    const admin = await signIn(ADMIN);
    const member = await addStaff(admin, MEMBER, 'COMMITTEE_MEMBER', 'Mina Member');
    await submit();
    const c = (await caseRow())[0];
    expect((await admin.call('case-assign', { caseId: c.id, targetUserId: member.id })).status).toBe(200);
  });
});

describe('Overdue sweep', () => {
  it('mails every active committee lead once per overdue case, with no case content, and never again', async () => {
    const admin = await signIn(ADMIN);
    await addStaff(admin, LEAD, 'COMMITTEE_LEAD', 'Lena Lead');
    await addStaff(admin, LEAD2, 'COMMITTEE_LEAD', 'Luis Lead');
    const code = await submit({ priority: 'Critical' });
    const c = (await caseRow())[0];
    expect((await new Browser().call('sweep')).body).toEqual({ success: true });
    expect(mails).toHaveLength(0);

    clock += 2 * DAY;
    expect((await new Browser().call('sweep')).body).toEqual({ success: true });
    expect(mails.map((m) => m.to).sort()).toEqual([LEAD, LEAD2].sort());
    expect(mails[0].subject).toBe(`CaseBridge: case ${c.case_ref} is overdue`);
    for (const m of mails) expectNoCaseContent(m, code);

    const later = await signIn(ADMIN); // sessions last 8 hours; the clock moved 2 days
    for (let i = 0; i < 5; i++) {
      clock += 11 * MIN;
      await new Browser().call('sweep');
      expect((await later.call('staff-snapshot')).status).toBe(200);
    }
    expect(mails).toHaveLength(2);
    const esc = (await lite.query<any>("SELECT * FROM cb_audit_logs WHERE action_type = 'ESCALATION_TRIGGERED'")).rows;
    expect(esc).toHaveLength(1);
  });

  it('falls back to active system admins when there is no active committee lead', async () => {
    const admin = await signIn(ADMIN);
    const lead = await addStaff(admin, LEAD, 'COMMITTEE_LEAD', 'Lena Lead');
    expect((await admin.call('user-update', { id: lead.id, isActive: false })).status).toBe(200);
    await submit({ priority: 'Critical' });
    clock += 2 * DAY;
    await new Browser().call('sweep');
    expect(mails.map((m) => m.to)).toEqual([ADMIN]);
  });

  it('is throttled: a second sweep inside 10 minutes does nothing, a later one does', async () => {
    const admin = await signIn(ADMIN);
    await addStaff(admin, LEAD, 'COMMITTEE_LEAD', 'Lena Lead');
    await new Browser().call('sweep'); // takes the turn at t0
    await submit({ priority: 'Critical' });
    clock += 2 * DAY; // case is now overdue; the turn is free again
    await new Browser().call('sweep');
    expect(mails).toHaveLength(1);
    await submit({ priority: 'Critical', subject: 'SECRET-SUBJECT second case in the lab' });
    await lite.query("UPDATE cb_cases SET deadline_at = $1 WHERE overdue_alert_at IS NULL", [new Date(clock - MIN).toISOString()]);
    clock += 5 * MIN;
    await new Browser().call('sweep');
    await new Browser('10.9.9.9').call('sweep');
    expect(mails).toHaveLength(1);
    clock += 6 * MIN;
    await new Browser().call('sweep');
    expect(mails).toHaveLength(2);
  });

  it('runs from a staff snapshot too, so no cron is needed for it to work', async () => {
    const admin = await signIn(ADMIN);
    await addStaff(admin, LEAD, 'COMMITTEE_LEAD', 'Lena Lead');
    await submit({ priority: 'High' });
    clock += 4 * DAY;
    const snap = await (await signIn(ADMIN)).call('staff-snapshot');
    expect(snap.status).toBe(200);
    expect(snap.body.snapshot.cases[0].isOverdue).toBe(true);
    expect(mails.map((m) => m.to)).toEqual([LEAD]);
  });

  it('does not mail about resolved or closed cases', async () => {
    const admin = await signIn(ADMIN);
    await addStaff(admin, LEAD, 'COMMITTEE_LEAD', 'Lena Lead');
    await submit({ priority: 'Critical' });
    const c = (await caseRow())[0];
    await admin.call('case-status', { caseId: c.id, status: 'Closed' });
    clock += 3 * DAY;
    await new Browser().call('sweep');
    expect(mails).toHaveLength(0);
  });

  it('tries again at a later sweep when no mail could be delivered, then stops once delivered', async () => {
    const admin = await signIn(ADMIN);
    await addStaff(admin, LEAD, 'COMMITTEE_LEAD', 'Lena Lead');
    await submit({ priority: 'Critical' });
    clock += 2 * DAY;
    failMail = true;
    expect((await new Browser().call('sweep')).status).toBe(200);
    expect(mails).toHaveLength(0);
    expect((await caseRow())[0].overdue_alert_at).toBeNull();
    failMail = false;
    clock += 11 * MIN;
    await new Browser().call('sweep');
    expect(mails).toHaveLength(1);
    clock += 11 * MIN;
    await new Browser().call('sweep');
    expect(mails).toHaveLength(1);
  });

  it('returns no data and needs no sign-in', async () => {
    await submit();
    const res = await new Browser('203.0.113.7').call('sweep');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: true });
    expect(res.setCookies).toEqual([]);
  });

  it('never breaks a staff snapshot when the alert column is missing (update file not run yet), and the update file adds it', async () => {
    const admin = await signIn(ADMIN);
    await addStaff(admin, LEAD, 'COMMITTEE_LEAD', 'Lena Lead');
    await submit({ priority: 'Critical' });
    clock += 2 * DAY;
    await lite.exec('ALTER TABLE cb_cases DROP COLUMN overdue_alert_at');
    const later = await signIn(ADMIN);
    const snap = await later.call('staff-snapshot');
    expect(snap.status).toBe(200);
    expect(snap.body.snapshot.cases[0].isOverdue).toBe(true);
    expect(mails).toHaveLength(0);
    await lite.exec(UPDATE_SQL);
    await lite.exec(UPDATE_SQL);
    clock += 11 * MIN;
    await later.call('staff-snapshot');
    expect(mails).toHaveLength(1);
  });

  it('gives the portal link from the request address and leaves it out when the address is odd', async () => {
    expect(toCoreRequest('sweep', {}, { host: 'cb.example.test', 'x-forwarded-proto': 'https' }).origin).toBe('https://cb.example.test');
    expect(toCoreRequest('sweep', {}, {}).origin).toBeUndefined();
    const admin = await signIn(ADMIN);
    await addStaff(admin, LEAD, 'COMMITTEE_LEAD', 'Lena Lead');
    await submit({ priority: 'Critical' });
    clock += 2 * DAY;
    const res = await handle({ action: 'sweep', body: {}, cookies: {}, ip: '1.1.1.1', secure: true, origin: 'https://evil.example/"><script>' }, deps);
    await Promise.all(res.background);
    expect(mails).toHaveLength(1);
    expect(mails[0].html).not.toContain('evil.example');
    expect(mails[0].text).not.toContain('http');
  });
});

describe('Dashboard chart numbers', () => {
  const at = (d: number) => new Date(Date.parse('2026-12-01T00:00:00Z') + d * DAY).toISOString();
  const mk = (categoryName: string, status: any, created = 0, resolved?: number) => ({ categoryName, status, createdAt: at(created), resolvedAt: resolved === undefined ? undefined : at(resolved) });

  it('gives an empty state: zero bars, six statuses at 0, no average', () => {
    const s = computeDashboardStats([], ['Harassment', 'Bullying']);
    expect(s.total).toBe(0);
    expect(s.byCategory).toEqual([{ label: 'Harassment', count: 0 }, { label: 'Bullying', count: 0 }]);
    expect(s.byStatus.map((r) => r.label)).toEqual(['Received', 'Assigned', 'In Review', 'Action Required', 'Resolved', 'Closed']);
    expect(s.byStatus.every((r) => r.count === 0)).toBe(true);
    expect(s.averageDaysToResolve).toBeNull();
    expect(s.resolvedCount).toBe(0);
  });

  it('counts by category in the configured order and adds a category found only on old cases', () => {
    const s = computeDashboardStats(
      [mk('Bullying', 'Received'), mk('Bullying', 'Assigned'), mk('Harassment', 'In Review'), mk('Retired Category', 'Closed', 0, 1)],
      ['Harassment', 'Bullying', 'Other']
    );
    expect(s.byCategory).toEqual([
      { label: 'Harassment', count: 1 }, { label: 'Bullying', count: 2 }, { label: 'Other', count: 0 }, { label: 'Retired Category', count: 1 },
    ]);
    expect(s.byCategory.reduce((n, r) => n + r.count, 0)).toBe(s.total);
  });

  it('counts the six statuses and they add up to the total', () => {
    const s = computeDashboardStats([
      mk('A', 'Received'), mk('A', 'Received'), mk('A', 'Assigned'), mk('A', 'In Review'), mk('A', 'Action Required'), mk('A', 'Resolved', 0, 2), mk('A', 'Closed', 0, 4),
    ]);
    expect(s.byStatus.map((r) => r.count)).toEqual([2, 1, 1, 1, 1, 1]);
    expect(s.byStatus.reduce((n, r) => n + r.count, 0)).toBe(7);
  });

  it('averages days to resolve over Resolved and Closed cases only, to one decimal', () => {
    const s = computeDashboardStats([
      mk('A', 'Resolved', 0, 2), mk('A', 'Closed', 1, 5), mk('A', 'Closed', 0, 0.5),
      mk('A', 'In Review', 0, 3), // reopened: has an old resolution time but is not resolved now
      mk('A', 'Received'),
    ]);
    expect(s.resolvedCount).toBe(3);
    expect(s.averageDaysToResolve).toBe(2.2); // (2 + 4 + 0.5) / 3 = 2.1666…
  });

  it('ignores a resolved case with a missing or impossible resolution time', () => {
    const s = computeDashboardStats([mk('A', 'Closed'), mk('A', 'Resolved', 5, 1), mk('A', 'Resolved', 0, 3)]);
    expect(s.resolvedCount).toBe(1);
    expect(s.averageDaysToResolve).toBe(3);
  });
});
