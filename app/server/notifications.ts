import { readFileSync, statSync } from 'node:fs';
import { config } from './config.ts';

/**
 * Authelia sends no email here: it writes each notification to a file, replacing the previous one.
 * This reads that file so an admin can pass a one-time code (for setting up two-factor) on.
 */
export interface LoginServiceMessage {
  writtenAt: string;
  ageSeconds: number;
  recipientName: string;
  recipientEmail: string;
  subject: string;
  code: string | null;
  /** Authelia's one-time codes are valid for a few minutes. */
  probablyExpired: boolean;
}

const CODE_LIFESPAN_S = 5 * 60;

export function parseNotification(text: string): Omit<LoginServiceMessage, 'writtenAt' | 'ageSeconds' | 'probablyExpired'> | null {
  const recipient = /^Recipient: \{(.*) (\S+@\S+)\}$/m.exec(text);
  const subject = /^Subject: (.*)$/m.exec(text);
  if (!recipient || !subject) return null;
  // The code sits alone between two lines of dashes.
  const code = /^-{10,}\s*\n\s*\n?([A-Za-z0-9]{6,16})\s*\n\s*\n?-{10,}$/m.exec(text);
  return {
    recipientName: recipient[1]!.trim(),
    recipientEmail: recipient[2]!,
    subject: subject[1]!.trim(),
    code: code ? code[1]! : null,
  };
}

export function latestMessage(path = config.autheliaNotificationFile, now = Date.now()): LoginServiceMessage | null {
  let text: string;
  let mtimeMs: number;
  try {
    mtimeMs = statSync(path).mtimeMs;
    text = readFileSync(path, 'utf8');
  } catch {
    return null; // nothing has been sent yet
  }
  const parsed = parseNotification(text);
  if (!parsed) return null;
  const ageSeconds = Math.max(0, Math.round((now - mtimeMs) / 1000));
  return { ...parsed, writtenAt: new Date(mtimeMs).toISOString(), ageSeconds, probablyExpired: ageSeconds > CODE_LIFESPAN_S };
}
