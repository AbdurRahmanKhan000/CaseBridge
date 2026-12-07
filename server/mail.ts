/**
 * CaseBridge staff sign-in mail. Same SMTP settings and same message as the
 * earlier /api/send-otp function; the difference is that the code is created
 * on the server and never comes from the browser.
 */
import nodemailer from 'nodemailer';

export class MailError extends Error {
  status: number;
  constructor(message: string, status = 502) {
    super(message);
    this.status = status;
  }
}

const escapeHtml = (value: string) =>
  value.replace(/[&<>'"]/g, (character) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    "'": '&#39;',
    '"': '&quot;',
  })[character] ?? character);

export async function sendOtpMail(
  env: Record<string, string | undefined>,
  to: string,
  staffNameRaw: string,
  code: string
): Promise<void> {
  const normalizeValue = (value: string | undefined) =>
    value?.trim().replace(/^(["']).*\1$/, (quoted) => quoted.slice(1, -1).trim());
  const host = normalizeValue(env.SMTP_HOST);
  const user = normalizeValue(env.SMTP_USER)?.toLowerCase();
  const passwordValue = normalizeValue(env.SMTP_PASSWORD);
  const password = host?.toLowerCase() === 'smtp.gmail.com' ? passwordValue?.replace(/\s+/g, '') : passwordValue;
  const port = Number.parseInt(normalizeValue(env.SMTP_PORT) || '587', 10);

  if (!host || !user || !password) {
    throw new MailError(
      'Email delivery is not configured on the server. Set SMTP_HOST, SMTP_USER, and SMTP_PASSWORD in Vercel environment variables.',
      503
    );
  }
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new MailError('SMTP_PORT is invalid on the server.', 503);
  }

  const staffName = String(staffNameRaw || 'Staff Member').trim().slice(0, 120);
  const safeName = escapeHtml(staffName);
  const fromName = normalizeValue(env.SMTP_FROM_NAME) || 'ARK Ecosystem — CaseBridge';
  const fromEmail = normalizeValue(env.SMTP_FROM_EMAIL)?.toLowerCase() || user;
  if (fromEmail !== user) {
    throw new MailError('SMTP_FROM_EMAIL must match SMTP_USER for this mail provider.', 503);
  }

  const transporter = nodemailer.createTransport({
    host,
    port,
    secure: port === 465,
    auth: { user, pass: password },
    connectionTimeout: 10000,
    greetingTimeout: 10000,
    socketTimeout: 15000,
  });

  try {
    await transporter.sendMail({
      from: `"${fromName}" <${fromEmail}>`,
      to,
      subject: 'CaseBridge Staff Portal Verification Code',
      text: `Hello ${staffName},\n\nYour CaseBridge verification code is ${code}. It expires in 5 minutes.`,
      html: `<p>Hello <strong>${safeName}</strong>,</p><p>Your CaseBridge verification code is:</p><p style="font-size:28px;font-weight:bold;letter-spacing:.2em">${code}</p><p>This code expires in 5 minutes.</p>`,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message.toLowerCase() : '';
    console.error('[Email Dispatch Error]', error instanceof Error ? error.name : 'UnknownError');
    if (message.includes('authentication') || message.includes('invalid login') || message.includes('535')) {
      throw new MailError('SMTP authentication was rejected. For Gmail, use the SMTP_USER account and its Google App Password in SMTP_PASSWORD.');
    }
    if (message.includes('enotfound') || message.includes('getaddrinfo')) {
      throw new MailError('SMTP_HOST could not be resolved. Check the SMTP host name.');
    }
    if (message.includes('timeout') || message.includes('econnrefused') || message.includes('connect')) {
      throw new MailError('The SMTP server could not be reached. Check SMTP_HOST and SMTP_PORT.');
    }
    throw new MailError('The SMTP provider rejected this email. Check the SMTP account and sender settings.');
  }
}
