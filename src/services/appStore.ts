/**
 * CaseBridge application store (browser side).
 *
 * Nothing is kept in the browser any more. Every case, message, file, staff
 * account, setting and audit record lives in the shared database and is
 * reached through the server API (/api/cb), which applies all access rules.
 * This class only holds the latest copy the server allowed this visitor to see,
 * so the pages can keep reading it the way they always did.
 */
import { Case, Category, User, CaseAuditLog, SystemSettings, CasePriority, CaseStatus, Attachment } from '../types';
import { allowedTransitions, canAccessCase as ruleCanAccessCase, ATTACHMENT_CHUNK_BYTES } from '../../server/rules';

const DEFAULT_SETTINGS: SystemSettings = {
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

interface ApiResult {
  ok: boolean;
  status: number;
  data: any;
}

interface StaffSnapshot {
  user: User;
  cases: Case[];
  users: User[];
  categories: Category[];
  settings: SystemSettings;
  auditLogs: CaseAuditLog[];
}

async function api(action: string, body: unknown = {}): Promise<ApiResult> {
  try {
    const res = await fetch(`/api/cb?action=${encodeURIComponent(action)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'same-origin',
      body: JSON.stringify(body),
    });
    let data: any = null;
    try {
      data = await res.json();
    } catch {
      data = { success: false, error: 'The server did not return a valid response. Please try again.' };
    }
    return { ok: res.ok && data?.success !== false, status: res.status, data };
  } catch (err: any) {
    return { ok: false, status: 0, data: { success: false, error: `Unable to reach the server: ${err?.message || 'Network error'}. Please try again.` } };
  }
}

function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

class AppStore {
  private cases: Case[] = [];
  private categories: Category[] = [];
  private users: User[] = [];
  private settings: SystemSettings = { ...DEFAULT_SETTINGS };
  private currentUser: User | null = null;
  private globalAuditLogs: CaseAuditLog[] = [];
  private listeners = new Set<() => void>();
  private lastError: string | null = null;

  // --- change notification ---
  public subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private notify() {
    for (const l of this.listeners) l();
  }

  public getLastError(): string | null {
    return this.lastError;
  }

  private applySnapshot(snapshot: StaffSnapshot | undefined) {
    if (!snapshot) return;
    this.currentUser = snapshot.user;
    this.cases = snapshot.cases;
    this.users = snapshot.users;
    this.categories = snapshot.categories;
    this.settings = { ...DEFAULT_SETTINGS, ...snapshot.settings };
    this.globalAuditLogs = snapshot.auditLogs;
  }

  private clearStaffData() {
    this.currentUser = null;
    this.cases = [];
    this.users = [];
    this.globalAuditLogs = [];
  }

  /** Runs one staff action and stores the fresh copy the server sends back. */
  private async staffCall(action: string, body: unknown = {}): Promise<boolean> {
    const res = await api(action, body);
    if (res.ok) {
      this.lastError = null;
      this.applySnapshot(res.data.snapshot);
      this.notify();
      return true;
    }
    this.lastError = res.data?.error || 'The request could not be completed.';
    if (res.status === 401) {
      this.clearStaffData();
      this.notify();
    }
    return false;
  }

  // --- start-up ---
  public async init(): Promise<void> {
    const res = await api('bootstrap');
    if (res.ok) {
      this.categories = res.data.categories || [];
      this.settings = { ...DEFAULT_SETTINGS, ...(res.data.settings || {}) };
      this.currentUser = res.data.user || null;
      if (this.currentUser) {
        await this.staffCall('staff-snapshot');
        return;
      }
    } else {
      this.lastError = res.data?.error || null;
    }
    this.notify();
  }

  /** Fetches the latest staff data (new cases, new student messages). */
  public async refresh(): Promise<void> {
    if (!this.currentUser) return;
    await this.staffCall('staff-snapshot');
  }

  // --- Auth / Session ---
  public getCurrentUser(): User | null {
    return this.currentUser;
  }

  public canAccessCase(user: User | null = this.currentUser, c: Case): boolean {
    return ruleCanAccessCase(user?.role, user?.id, c.assignedToId);
  }

  public async unlockPortal(password: string): Promise<{ success: boolean; error?: string }> {
    const res = await api('gate', { password });
    return res.ok ? { success: true } : { success: false, error: res.data?.error };
  }

  /** Staff list shown on the sign-in screen (only after the portal password). */
  public async loadStaffDirectory(): Promise<User[]> {
    const res = await api('staff-directory');
    if (res.ok) {
      this.users = res.data.users || [];
      this.notify();
    }
    return this.getUsers();
  }

  public findUserByEmail(email: string): User | null {
    const clean = (email || '').trim().toLowerCase();
    return this.users.find((u) => u.email.toLowerCase() === clean) || null;
  }

  public async requestLoginOtp(email: string): Promise<{ success: boolean; error?: string; message?: string }> {
    const res = await api('request-otp', { email: email.trim().toLowerCase() });
    if (!res.ok) return { success: false, error: res.data?.error };
    return { success: true, message: res.data.message };
  }

  public async verifyLoginOtp(email: string, enteredCode: string): Promise<{ success: boolean; user?: User; error?: string }> {
    const res = await api('verify-otp', { email: email.trim().toLowerCase(), code: enteredCode.trim() });
    if (!res.ok) return { success: false, error: res.data?.error };
    this.applySnapshot(res.data.snapshot);
    this.currentUser = res.data.user;
    this.notify();
    return { success: true, user: res.data.user };
  }

  public async logoutUser(): Promise<void> {
    await api('logout');
    this.clearStaffData();
    this.notify();
  }

  // --- Categories ---
  public getCategories(activeOnly = true): Category[] {
    return activeOnly ? this.categories.filter((c) => c.isActive) : [...this.categories];
  }

  public addCategory(cat: Omit<Category, 'id'>): Promise<boolean> {
    return this.staffCall('category-add', cat);
  }

  public updateCategory(id: string, updates: Partial<Category>): Promise<boolean> {
    return this.staffCall('category-update', { id, ...updates });
  }

  // --- Users ---
  public getUsers(): User[] {
    return [...this.users];
  }

  public addUser(userData: Omit<User, 'id' | 'createdAt'>): Promise<boolean> {
    return this.staffCall('user-add', userData);
  }

  public updateUser(id: string, updates: Partial<User>): Promise<boolean> {
    return this.staffCall('user-update', { id, isActive: updates.isActive, role: updates.role });
  }

  public async updateUserInDatabase(id: string, updates: Partial<User>): Promise<User | null> {
    const ok = await this.updateUser(id, updates);
    return ok ? this.users.find((u) => u.id === id) || null : null;
  }

  // --- Cases (staff) ---
  public getCases(): Case[] {
    return [...this.cases].sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
  }

  public getCaseById(id: string): Case | null {
    return this.cases.find((c) => c.id === id) || null;
  }

  public getAllowedTransitions(currentStatus: CaseStatus): CaseStatus[] {
    return allowedTransitions(currentStatus);
  }

  public updateCaseStatus(caseId: string, newStatus: CaseStatus): Promise<boolean> {
    return this.staffCall('case-status', { caseId, status: newStatus });
  }

  public updateCasePriority(caseId: string, newPriority: CasePriority): Promise<boolean> {
    return this.staffCall('case-priority', { caseId, priority: newPriority });
  }

  public assignCase(caseId: string, targetUserId: string): Promise<boolean> {
    return this.staffCall('case-assign', { caseId, targetUserId });
  }

  public addCommitteeMessage(caseId: string, body: string, isInternalNote = false): Promise<boolean> {
    return this.staffCall('case-message', { caseId, body, isInternalNote });
  }

  // --- Cases (student, by tracking code only) ---
  public async findCaseByTrackingCode(rawCode: string): Promise<Case | null> {
    const res = await api('track', { code: rawCode });
    if (res.ok) return res.data.case as Case;
    this.lastError = res.data?.error || null;
    return null;
  }

  public async addStudentMessage(trackingCode: string, body: string): Promise<boolean> {
    const res = await api('student-message', { code: trackingCode, body });
    this.lastError = res.ok ? null : res.data?.error || null;
    return res.ok;
  }

  public async submitAnonymousCase(payload: {
    categoryId: string;
    priority: CasePriority;
    subject: string;
    narrative: string;
    location?: string;
    incidentDate?: string;
    attachments?: Array<{ fileName: string; fileSizeBytes: number; mimeType: string; dataUrl?: string }>;
  }): Promise<{ rawTrackingCode: string; attachmentWarning?: string }> {
    const files = payload.attachments || [];
    const res = await api('submit', {
      categoryId: payload.categoryId,
      priority: payload.priority,
      subject: payload.subject,
      narrative: payload.narrative,
      location: payload.location,
      incidentDate: payload.incidentDate,
      attachments: files.map((f) => ({ fileName: f.fileName, fileSizeBytes: f.fileSizeBytes, mimeType: f.mimeType })),
    });
    if (!res.ok) {
      const fieldErrors = res.data?.errors ? Object.values(res.data.errors).join(' ') : '';
      throw new Error(fieldErrors || res.data?.error || 'Unable to complete case submission.');
    }

    const rawTrackingCode: string = res.data.trackingCode;
    const uploads: Array<{ id: string; fileName: string }> = res.data.uploads || [];
    const failed: string[] = [];
    // Each file travels in pieces so that no single request is too large for the server.
    const pieceChars = (ATTACHMENT_CHUNK_BYTES / 3) * 4;
    for (let i = 0; i < uploads.length; i++) {
      const dataUrl = files[i]?.dataUrl || '';
      const b64 = dataUrl.includes(',') ? dataUrl.slice(dataUrl.indexOf(',') + 1) : '';
      let ok = b64.length > 0;
      for (let seq = 0, pos = 0; ok && pos < b64.length; seq++, pos += pieceChars) {
        const up = await api('upload-chunk', {
          code: rawTrackingCode,
          attachmentId: uploads[i].id,
          seq,
          dataBase64: b64.slice(pos, pos + pieceChars),
        });
        ok = up.ok;
      }
      if (!ok) failed.push(uploads[i].fileName);
    }
    return failed.length > 0
      ? { rawTrackingCode, attachmentWarning: `Your report was filed, but these files could not be stored: ${failed.join(', ')}.` }
      : { rawTrackingCode };
  }

  /** Fetches a protected file through the server and hands it to the browser as a download. */
  public async downloadAttachment(att: Attachment, trackingCode?: string): Promise<boolean> {
    const parts: Uint8Array[] = [];
    let mimeType = att.mimeType;
    for (let seq = 0; seq < 64; seq++) {
      const res = await api('attachment-chunk', { attachmentId: att.id, seq, code: trackingCode });
      if (!res.ok) {
        this.lastError = res.data?.error || null;
        return false;
      }
      parts.push(base64ToBytes(res.data.dataBase64));
      mimeType = res.data.mimeType || mimeType;
      if (res.data.last) break;
    }
    const blob = new Blob(parts as BlobPart[], { type: mimeType });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = att.fileName;
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
    return true;
  }

  // --- Audit Trail ---
  public getGlobalAuditLogs(): CaseAuditLog[] {
    return [...this.globalAuditLogs];
  }

  // --- Settings ---
  public getSettings(): SystemSettings {
    return { ...this.settings };
  }

  public updateSettings(newSettings: Partial<SystemSettings>): Promise<boolean> {
    return this.staffCall('settings-update', { settings: newSettings });
  }

  /** Restores default settings and the default categories. Never deletes cases, staff or audit records. */
  public resetToFactoryDefaults(): Promise<boolean> {
    return this.staffCall('settings-reset');
  }
}

export const store = new AppStore();
