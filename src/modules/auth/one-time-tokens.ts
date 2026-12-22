import { and, eq, gt, isNull } from "drizzle-orm";
import type { Db } from "../../db/client.js";
import { oneTimeTokens, users, type User } from "../../db/schema.js";
import { hashToken, randomToken } from "../../lib/crypto.js";
import { badRequest } from "../../lib/errors.js";

type Purpose = "password_reset" | "email_verify" | "invite";

const TTL_MS: Record<Purpose, number> = {
  password_reset: 30 * 60_000,
  email_verify: 24 * 3_600_000,
  invite: 7 * 86_400_000,
};

export async function createOneTimeToken(db: Db, userId: string, purpose: Purpose): Promise<string> {
  // Only the newest token of a purpose is valid.
  await db
    .update(oneTimeTokens)
    .set({ usedAt: new Date() })
    .where(and(eq(oneTimeTokens.userId, userId), eq(oneTimeTokens.purpose, purpose), isNull(oneTimeTokens.usedAt)));
  const token = randomToken();
  await db.insert(oneTimeTokens).values({
    userId,
    purpose,
    tokenHash: hashToken(token),
    expiresAt: new Date(Date.now() + TTL_MS[purpose]),
  });
  return token;
}

/** Atomically marks the token used, so it can never be redeemed twice. */
export async function consumeOneTimeToken(db: Db, token: string, purpose: Purpose): Promise<User> {
  const [row] = await db
    .update(oneTimeTokens)
    .set({ usedAt: new Date() })
    .where(
      and(
        eq(oneTimeTokens.tokenHash, hashToken(token)),
        eq(oneTimeTokens.purpose, purpose),
        isNull(oneTimeTokens.usedAt),
        gt(oneTimeTokens.expiresAt, new Date()),
      ),
    )
    .returning({ userId: oneTimeTokens.userId });
  if (!row) throw badRequest("This link is invalid or has expired");
  const [user] = await db.select().from(users).where(eq(users.id, row.userId));
  if (!user) throw badRequest("This link is invalid or has expired");
  return user;
}
