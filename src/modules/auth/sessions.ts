import { randomUUID } from "node:crypto";
import { and, eq, isNull } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import type { Db } from "../../db/client.js";
import { refreshTokens, users, type User } from "../../db/schema.js";
import { audit } from "../../lib/audit.js";
import { hashToken, randomToken } from "../../lib/crypto.js";
import { unauthorized } from "../../lib/errors.js";

export interface SessionTokens {
  accessToken: string;
  refreshToken: string;
  expiresIn: number;
}

export async function issueSession(
  app: FastifyInstance,
  db: Db,
  user: User,
  ctx: { ip?: string; userAgent?: string; familyId?: string },
): Promise<SessionTokens & { refreshId: string }> {
  const cfg = app.deps.config;
  const refreshToken = randomToken();
  const [row] = await db
    .insert(refreshTokens)
    .values({
      userId: user.id,
      tokenHash: hashToken(refreshToken),
      familyId: ctx.familyId ?? randomUUID(),
      expiresAt: new Date(Date.now() + cfg.REFRESH_TOKEN_TTL_DAYS * 86_400_000),
      ip: ctx.ip,
      userAgent: ctx.userAgent?.slice(0, 300),
    })
    .returning({ id: refreshTokens.id });
  const accessToken = app.jwt.sign(
    { sub: user.id, org: user.orgId, role: user.role },
    { expiresIn: cfg.ACCESS_TOKEN_TTL_SECONDS },
  );
  return { accessToken, refreshToken, expiresIn: cfg.ACCESS_TOKEN_TTL_SECONDS, refreshId: row!.id };
}

/**
 * Refresh-token rotation with reuse detection: every refresh token is single
 * use. Presenting an already-rotated token means it was stolen, so the whole
 * token family (every session descended from that login) is revoked.
 */
export async function rotateSession(
  app: FastifyInstance,
  db: Db,
  presented: string,
  ctx: { ip?: string; userAgent?: string },
): Promise<SessionTokens> {
  const [existing] = await db.select().from(refreshTokens).where(eq(refreshTokens.tokenHash, hashToken(presented)));
  if (!existing) throw unauthorized("Invalid refresh token");

  if (existing.revokedAt) {
    await db
      .update(refreshTokens)
      .set({ revokedAt: new Date() })
      .where(and(eq(refreshTokens.familyId, existing.familyId), isNull(refreshTokens.revokedAt)));
    const [u] = await db.select({ orgId: users.orgId }).from(users).where(eq(users.id, existing.userId));
    await audit(db, {
      orgId: u?.orgId ?? null,
      actorUserId: existing.userId,
      action: "auth.refresh_token_reuse_detected",
      ip: ctx.ip,
      metadata: { familyId: existing.familyId },
    });
    throw unauthorized("Refresh token reuse detected; all sessions for this login were revoked");
  }
  if (existing.expiresAt < new Date()) throw unauthorized("Refresh token expired");

  const [user] = await db.select().from(users).where(eq(users.id, existing.userId));
  if (!user || !user.isActive) throw unauthorized("Account is not active");

  const next = await issueSession(app, db, user, { ...ctx, familyId: existing.familyId });
  await db
    .update(refreshTokens)
    .set({ revokedAt: new Date(), replacedById: next.refreshId })
    .where(eq(refreshTokens.id, existing.id));
  return { accessToken: next.accessToken, refreshToken: next.refreshToken, expiresIn: next.expiresIn };
}

export async function revokeAllSessions(db: Db, userId: string): Promise<void> {
  await db
    .update(refreshTokens)
    .set({ revokedAt: new Date() })
    .where(and(eq(refreshTokens.userId, userId), isNull(refreshTokens.revokedAt)));
}
