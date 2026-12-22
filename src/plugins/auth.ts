import { eq } from "drizzle-orm";
import type { FastifyReply, FastifyRequest } from "fastify";
import fp from "fastify-plugin";
import type { Db } from "../db/client.js";
import { users, type Role } from "../db/schema.js";
import { forbidden, unauthorized } from "../lib/errors.js";

export interface AuthUser {
  id: string;
  orgId: string;
  role: Role;
  email: string;
  name: string;
}

declare module "@fastify/jwt" {
  interface FastifyJWT {
    payload: { sub: string; org: string; role: Role };
    user: { sub: string; org: string; role: Role };
  }
}

declare module "fastify" {
  interface FastifyRequest {
    auth: AuthUser;
  }
  interface FastifyInstance {
    authenticate: (req: FastifyRequest, reply: FastifyReply) => Promise<void>;
    requireRole: (...roles: Role[]) => (req: FastifyRequest, reply: FastifyReply) => Promise<void>;
  }
}

/**
 * Verifies the bearer access token, then re-loads the user so that
 * deactivation and role changes take effect immediately, not at token expiry.
 */
export const authPlugin = fp<{ db: Db }>(async (app, { db }) => {
  app.decorateRequest("auth", null as unknown as AuthUser);

  app.decorate("authenticate", async (req: FastifyRequest) => {
    try {
      await req.jwtVerify();
    } catch {
      throw unauthorized("Invalid or expired access token");
    }
    const [user] = await db.select().from(users).where(eq(users.id, req.user.sub));
    if (!user || !user.isActive || user.orgId !== req.user.org) throw unauthorized("Account is not active");
    req.auth = { id: user.id, orgId: user.orgId, role: user.role, email: user.email, name: user.name };
  });

  app.decorate("requireRole", (...roles: Role[]) => async (req: FastifyRequest) => {
    if (!req.auth) throw unauthorized();
    if (!roles.includes(req.auth.role)) throw forbidden();
  });
});
