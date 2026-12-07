/**
 * CaseBridge shared rules (no browser or server dependencies).
 * Used by the server functions and by the browser client so both apply
 * exactly the same lifecycle, deadline and attachment rules.
 */

export type RuleStatus = 'Received' | 'Assigned' | 'In Review' | 'Action Required' | 'Resolved' | 'Closed';
export type RulePriority = 'Low' | 'Medium' | 'High' | 'Critical';
export type RuleRole = 'COMMITTEE_MEMBER' | 'COMMITTEE_LEAD' | 'SYSTEM_ADMIN';

export const STATUSES: RuleStatus[] = ['Received', 'Assigned', 'In Review', 'Action Required', 'Resolved', 'Closed'];
export const PRIORITIES: RulePriority[] = ['Low', 'Medium', 'High', 'Critical'];
export const ROLES: RuleRole[] = ['COMMITTEE_MEMBER', 'COMMITTEE_LEAD', 'SYSTEM_ADMIN'];

export const STATUS_TRANSITIONS: Record<RuleStatus, RuleStatus[]> = {
  Received: ['Assigned', 'In Review', 'Closed'],
  Assigned: ['In Review', 'Action Required', 'Resolved', 'Closed'],
  'In Review': ['Action Required', 'Resolved', 'Closed'],
  'Action Required': ['In Review', 'Resolved', 'Closed'],
  Resolved: ['Closed', 'In Review'],
  Closed: ['In Review'],
};

export function allowedTransitions(current: RuleStatus): RuleStatus[] {
  return STATUS_TRANSITIONS[current] || [];
}

export function deadlineDays(priority: RulePriority, categorySlaDays: number): number {
  if (priority === 'Critical') return 1;
  if (priority === 'High') return 3;
  if (priority === 'Low') return Math.max(10, categorySlaDays);
  return categorySlaDays;
}

export function isOverdue(status: RuleStatus, deadlineAtMs: number, nowMs: number): boolean {
  if (status === 'Resolved' || status === 'Closed') return false;
  return nowMs > deadlineAtMs;
}

export function canAccessCase(role: RuleRole | undefined, userId: string | undefined, assignedToId: string | undefined | null): boolean {
  if (!role || !userId) return false;
  if (role === 'SYSTEM_ADMIN' || role === 'COMMITTEE_LEAD') return true;
  return role === 'COMMITTEE_MEMBER' && !!assignedToId && assignedToId === userId;
}

export const ALLOWED_ATTACHMENT_EXTENSIONS = ['pdf', 'png', 'jpg', 'jpeg'];
export const ALLOWED_ATTACHMENT_MIMES = ['application/pdf', 'image/png', 'image/jpeg', 'image/jpg'];
export const MAX_ATTACHMENT_BYTES = 5 * 1024 * 1024;
export const MAX_ATTACHMENTS_PER_CASE = 10;
/** Files travel in pieces so each request stays under the hosting request limit. */
export const ATTACHMENT_CHUNK_BYTES = 3 * 512 * 1024;

export function validateAttachmentMeta(
  file: { fileName: string; fileSizeBytes: number; mimeType: string },
  maxBytes: number = MAX_ATTACHMENT_BYTES
): { valid: boolean; error?: string } {
  const name = String(file.fileName || '');
  if (!(file.fileSizeBytes > 0) || file.fileSizeBytes > maxBytes) {
    return { valid: false, error: `File "${name}" exceeds the 5MB size limit or is empty.` };
  }
  if (!name || name.length > 255 || name.includes('/') || name.includes('\\') || name.includes('..')) {
    return { valid: false, error: `File name "${name}" contains prohibited path traversal sequences.` };
  }
  const ext = name.includes('.') ? name.split('.').pop()!.toLowerCase() : '';
  if (!ext || !ALLOWED_ATTACHMENT_EXTENSIONS.includes(ext)) {
    return { valid: false, error: `File "${name}" has an unauthorized extension not supported. Allowed: PDF, PNG, JPG, JPEG.` };
  }
  if (!ALLOWED_ATTACHMENT_MIMES.includes(String(file.mimeType || '').toLowerCase())) {
    return { valid: false, error: `File "${name}" has an untrusted MIME content-type: ${file.mimeType}.` };
  }
  return { valid: true };
}

/** Checks the first bytes of a file really match the type it claims to be. */
export function contentMatchesType(firstBytes: Uint8Array, mimeType: string): boolean {
  const b = firstBytes;
  const m = String(mimeType || '').toLowerCase();
  if (m === 'application/pdf') return b.length >= 4 && b[0] === 0x25 && b[1] === 0x50 && b[2] === 0x44 && b[3] === 0x46;
  if (m === 'image/png') return b.length >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47 && b[4] === 0x0d && b[5] === 0x0a && b[6] === 0x1a && b[7] === 0x0a;
  if (m === 'image/jpeg' || m === 'image/jpg') return b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff;
  return false;
}

const CODE_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
export const TRACKING_ALPHABET = CODE_ALPHABET;

/** Returns the 12 code characters (no prefix, no dashes) or null when the format is wrong. */
export function normalizeTrackingCode(raw: string): string | null {
  const clean = String(raw || '').trim().toUpperCase().replace(/\s+/g, '');
  if (/^CB-[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}$/.test(clean)) return clean.slice(3).replace(/-/g, '');
  if (/^[A-Z2-9]{12}$/.test(clean)) return clean;
  return null;
}

export function formatTrackingCode(core12: string): string {
  return `CB-${core12.slice(0, 4)}-${core12.slice(4, 8)}-${core12.slice(8, 12)}`;
}

export function sanitizeText(input: string): string {
  if (!input) return '';
  return String(input)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}
