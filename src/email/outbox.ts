import { and, eq, inArray, lte, sql } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { emailOutbox, type EmailAttachment } from "../db/schema.js";
import type { EmailProvider } from "./providers.js";
import type { RenderedEmail } from "./templates.js";

const MAX_ATTEMPTS = 5;

/**
 * Transactional outbox: emails are written in the same DB transaction as the
 * change that caused them, then delivered by a worker with retries. A crash or
 * provider outage never loses an email and never blocks an API request.
 */
export async function enqueueEmail(
  db: Db,
  p: { orgId: string | null; to: string; template: string; email: RenderedEmail; headers?: Record<string, string>; attachments?: EmailAttachment[] },
): Promise<void> {
  await db.insert(emailOutbox).values({
    orgId: p.orgId,
    to: p.to,
    template: p.template,
    subject: p.email.subject,
    html: p.email.html,
    text: p.email.text,
    headers: p.headers ?? {},
    attachments: p.attachments ?? [],
  });
}

export interface OutboxResult {
  sent: number;
  failed: number;
}

export async function processOutbox(db: Db, provider: EmailProvider, from: string, batchSize = 20): Promise<OutboxResult> {
  // Claim a batch. SKIP LOCKED lets several app instances run workers safely.
  const claimed = await db.transaction(async (tx) => {
    const rows = await tx
      .select()
      .from(emailOutbox)
      .where(and(eq(emailOutbox.status, "pending"), lte(emailOutbox.nextAttemptAt, new Date())))
      .orderBy(emailOutbox.createdAt)
      .limit(batchSize)
      .for("update", { skipLocked: true });
    if (rows.length) {
      // Push the claimed rows' next attempt out so a concurrent worker won't pick them up.
      await tx
        .update(emailOutbox)
        .set({ nextAttemptAt: sql`now() + interval '5 minutes'` })
        .where(inArray(emailOutbox.id, rows.map((r) => r.id)));
    }
    return rows;
  });

  const result: OutboxResult = { sent: 0, failed: 0 };
  for (const row of claimed) {
    try {
      const { id } = await provider.send({
        from,
        to: row.to,
        subject: row.subject,
        html: row.html,
        text: row.text,
        headers: row.headers,
        attachments: row.attachments,
      });
      await db
        .update(emailOutbox)
        .set({ status: "sent", sentAt: new Date(), providerMessageId: id, attempts: row.attempts + 1, lastError: null })
        .where(eq(emailOutbox.id, row.id));
      result.sent++;
    } catch (err) {
      const attempts = row.attempts + 1;
      const giveUp = attempts >= MAX_ATTEMPTS;
      const backoffSeconds = 30 * 2 ** (attempts - 1); // 30s, 1m, 2m, 4m
      await db
        .update(emailOutbox)
        .set({
          attempts,
          status: giveUp ? "failed" : "pending",
          lastError: String((err as Error).message ?? err).slice(0, 500),
          nextAttemptAt: new Date(Date.now() + backoffSeconds * 1000),
        })
        .where(eq(emailOutbox.id, row.id));
      result.failed++;
    }
  }
  return result;
}
