import { z } from "zod";

const bool = z
  .enum(["true", "false", "1", "0"])
  .transform((v) => v === "true" || v === "1");

const ConfigSchema = z
  .object({
    NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
    PORT: z.coerce.number().int().positive().default(3000),
    HOST: z.string().default("0.0.0.0"),
    LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"]).default("info"),
    /** Public base URL, used to build links inside emails. */
    APP_URL: z.url().default("http://localhost:3000"),
    /** postgres://... for production, or pglite://<dir> / pglite://memory for zero-install dev. */
    DATABASE_URL: z.string().default("pglite://./.data/pglite"),
    JWT_SECRET: z.string().min(32, "JWT_SECRET must be at least 32 characters"),
    ACCESS_TOKEN_TTL_SECONDS: z.coerce.number().int().positive().default(900),
    REFRESH_TOKEN_TTL_DAYS: z.coerce.number().int().positive().default(14),
    CORS_ORIGINS: z.string().default(""),
    TRUST_PROXY: bool.default(false),
    /** Shows a one-click demo sign-in. Only for public demo sites: scripts/seed.ts creates the account. */
    DEMO_ACCOUNT: bool.default(false),
    RATE_LIMIT_MAX: z.coerce.number().int().positive().default(300),

    EMAIL_PROVIDER: z.enum(["log", "smtp", "resend", "memory"]).default("log"),
    EMAIL_FROM: z.string().default("Slotwise <bookings@slotwise.local>"),
    SMTP_HOST: z.string().default("localhost"),
    SMTP_PORT: z.coerce.number().int().default(1025),
    SMTP_SECURE: bool.default(false),
    SMTP_USER: z.string().optional(),
    SMTP_PASS: z.string().optional(),
    RESEND_API_KEY: z.string().optional(),
    OUTBOX_POLL_MS: z.coerce.number().int().positive().default(2000),
    /** How often the reminder / overdue-invoice scheduler runs. */
    JOBS_POLL_MS: z.coerce.number().int().positive().default(60_000),
  })
  .superRefine((cfg, ctx) => {
    if (cfg.EMAIL_PROVIDER === "resend" && !cfg.RESEND_API_KEY) {
      ctx.addIssue({ code: "custom", path: ["RESEND_API_KEY"], message: "required when EMAIL_PROVIDER=resend" });
    }
    if (cfg.NODE_ENV === "production" && cfg.DATABASE_URL.startsWith("pglite://")) {
      ctx.addIssue({ code: "custom", path: ["DATABASE_URL"], message: "use a PostgreSQL URL in production" });
    }
  });

export type Config = z.infer<typeof ConfigSchema>;

export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
  // On Render, the public URL is provided automatically; an explicit APP_URL still wins.
  const parsed = ConfigSchema.safeParse({ APP_URL: env.RENDER_EXTERNAL_URL, ...env });
  if (!parsed.success) {
    const details = parsed.error.issues.map((i) => `  - ${i.path.join(".")}: ${i.message}`).join("\n");
    throw new Error(`Invalid configuration:\n${details}`);
  }
  return parsed.data;
}

/** Config for tests: safe defaults, everything in memory. */
export function testConfig(overrides: Partial<Record<string, string>> = {}): Config {
  return loadConfig({
    NODE_ENV: "test",
    LOG_LEVEL: "silent",
    DATABASE_URL: "pglite://memory",
    JWT_SECRET: "test-secret-test-secret-test-secret-123",
    EMAIL_PROVIDER: "memory",
    APP_URL: "http://localhost:3000",
    ...overrides,
  });
}
