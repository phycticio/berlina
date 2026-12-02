import { readFileSync } from 'node:fs';
import nodemailer from 'nodemailer';

/** One email. `fromName` is shown before Berlina's address, e.g. "Javier via Berlina". */
export interface Mail {
  to: string;
  subject: string;
  text: string;
  html: string;
  fromName?: string;
  replyTo?: { name: string; address: string };
}

export type Sender = (mail: Mail) => Promise<void>;

let override: Sender | null | undefined;

/** Tests replace the sender (null = mail not set up). */
export function setSender(sender: Sender | null | undefined): void {
  override = sender;
}

/**
 * Sends through the same Brevo SMTP relay and address as Authelia (compose.yaml mounts Authelia's
 * brevo.username and brevo.password). Without BERLINA_SMTP_HOST, mail is not set up and this is null.
 */
export function mailer(): Sender | null {
  if (override !== undefined) return override;
  const host = process.env.BERLINA_SMTP_HOST;
  if (!host) return null;
  const from = process.env.BERLINA_MAIL_FROM ?? 'berlina@mody.es';
  return async (mail) => {
    // The login is read for each batch, so a new SMTP key needs no restart.
    const read = (name: string) => readFileSync(process.env[name] ?? '', 'utf8').trim();
    const transport = nodemailer.createTransport({
      host,
      port: Number(process.env.BERLINA_SMTP_PORT ?? 587),
      secure: false,
      requireTLS: true, // STARTTLS or nothing
      auth: { user: read('BERLINA_SMTP_USER_FILE'), pass: read('BERLINA_SMTP_PASSWORD_FILE') },
      connectionTimeout: 15_000,
      greetingTimeout: 15_000,
      socketTimeout: 30_000,
    });
    try {
      await transport.sendMail({
        from: { name: mail.fromName ?? 'Berlina', address: from },
        to: mail.to,
        replyTo: mail.replyTo,
        subject: mail.subject,
        text: mail.text,
        html: mail.html,
      });
    } finally {
      transport.close();
    }
  };
}

/** A plain, careful check: one address, no spaces or angle brackets, a dot in the domain. */
export function isEmail(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 254 && /^[^\s@<>()",;:\\[\]]+@[^\s@<>()",;:\\[\]]+\.[^\s@<>()",;:\\[\]]+$/.test(value);
}
