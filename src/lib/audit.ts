import type { Db } from "../db/client.js";
import { auditEvents } from "../db/schema.js";

export interface AuditInput {
  orgId: string | null;
  actorUserId?: string | null;
  action: string;
  targetType?: string;
  targetId?: string;
  ip?: string;
  metadata?: Record<string, unknown>;
}

/** Append-only security/audit trail. Never store secrets or message bodies here. */
export async function audit(db: Db, e: AuditInput): Promise<void> {
  await db.insert(auditEvents).values({
    orgId: e.orgId,
    actorUserId: e.actorUserId ?? null,
    action: e.action,
    targetType: e.targetType,
    targetId: e.targetId,
    ip: e.ip,
    metadata: e.metadata ?? {},
  });
}
