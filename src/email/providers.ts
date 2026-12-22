import nodemailer from "nodemailer";
import type { Config } from "../config.js";

export interface OutgoingEmail {
  from: string;
  to: string;
  subject: string;
  html: string;
  text: string;
  headers?: Record<string, string>;
  attachments?: Array<{ filename: string; contentType: string; content: string /* base64 */ }>;
}

export interface EmailProvider {
  readonly name: string;
  send(email: OutgoingEmail): Promise<{ id: string }>;
}

/** Keeps emails in memory. Used by tests and handy for demos. */
export class MemoryEmailProvider implements EmailProvider {
  readonly name = "memory";
  readonly sent: OutgoingEmail[] = [];
  async send(email: OutgoingEmail) {
    this.sent.push(email);
    return { id: `mem-${this.sent.length}` };
  }
  last(to?: string): OutgoingEmail | undefined {
    const list = to ? this.sent.filter((e) => e.to === to) : this.sent;
    return list[list.length - 1];
  }
  clear() {
    this.sent.length = 0;
  }
}

/** Logs a one-line summary (never the body, which can hold tokens) — the default in development. */
export class LogEmailProvider implements EmailProvider {
  readonly name = "log";
  constructor(private readonly log: (msg: string) => void) {}
  async send(email: OutgoingEmail) {
    this.log(`[email:log] to=${email.to} subject=${JSON.stringify(email.subject)}`);
    return { id: `log-${Date.now()}` };
  }
}

/** Any SMTP server: Mailpit locally, or SES/Postmark/Mailgun SMTP in production. */
export class SmtpEmailProvider implements EmailProvider {
  readonly name = "smtp";
  private readonly transport;
  constructor(cfg: Config) {
    this.transport = nodemailer.createTransport({
      host: cfg.SMTP_HOST,
      port: cfg.SMTP_PORT,
      secure: cfg.SMTP_SECURE,
      auth: cfg.SMTP_USER ? { user: cfg.SMTP_USER, pass: cfg.SMTP_PASS } : undefined,
    });
  }
  async send(email: OutgoingEmail) {
    const info = await this.transport.sendMail({
      ...email,
      attachments: email.attachments?.map((a) => ({ filename: a.filename, contentType: a.contentType, content: Buffer.from(a.content, "base64") })),
    });
    return { id: info.messageId };
  }
}

/** Resend HTTP API (https://resend.com/docs/api-reference/emails/send-email). */
export class ResendEmailProvider implements EmailProvider {
  readonly name = "resend";
  constructor(
    private readonly apiKey: string,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}
  async send(email: OutgoingEmail) {
    const res = await this.fetchImpl("https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: `Bearer ${this.apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        from: email.from,
        to: [email.to],
        subject: email.subject,
        html: email.html,
        text: email.text,
        headers: email.headers,
        attachments: email.attachments?.map((a) => ({ filename: a.filename, content: a.content, content_type: a.contentType })),
      }),
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) {
      throw new Error(`Resend responded ${res.status}: ${(await res.text()).slice(0, 300)}`);
    }
    const body = (await res.json()) as { id: string };
    return { id: body.id };
  }
}

export function createEmailProvider(cfg: Config, log: (msg: string) => void): EmailProvider {
  switch (cfg.EMAIL_PROVIDER) {
    case "smtp":
      return new SmtpEmailProvider(cfg);
    case "resend":
      return new ResendEmailProvider(cfg.RESEND_API_KEY!);
    case "memory":
      return new MemoryEmailProvider();
    default:
      return new LogEmailProvider(log);
  }
}
