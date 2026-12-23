import path from "node:path";
import { fileURLToPath } from "node:url";
import cookie from "@fastify/cookie";
import cors from "@fastify/cors";
import helmet from "@fastify/helmet";
import jwt from "@fastify/jwt";
import rateLimit from "@fastify/rate-limit";
import fastifyStatic from "@fastify/static";
import swagger from "@fastify/swagger";
import swaggerUi from "@fastify/swagger-ui";
import { sql } from "drizzle-orm";
import Fastify, { type FastifyError, type FastifyInstance } from "fastify";
import {
  hasZodFastifySchemaValidationErrors,
  jsonSchemaTransform,
  serializerCompiler,
  validatorCompiler,
} from "fastify-type-provider-zod";
import type { Config } from "./config.js";
import { createDatabase, type Database, type Db } from "./db/client.js";
import { processOutbox } from "./email/outbox.js";
import { createEmailProvider, type EmailProvider } from "./email/providers.js";
import { DEMO_LOGIN } from "./lib/demo.js";
import { AppError } from "./lib/errors.js";
import { accountRoutes } from "./modules/account/routes.js";
import { authRoutes } from "./modules/auth/routes.js";
import { availabilityRoutes } from "./modules/availability/routes.js";
import { bookingRoutes } from "./modules/bookings/routes.js";
import { invoiceRoutes } from "./modules/invoices/routes.js";
import { publicRoutes } from "./modules/public/routes.js";
import { serviceRoutes } from "./modules/services/routes.js";
import { userRoutes } from "./modules/users/routes.js";
import { authPlugin } from "./plugins/auth.js";
import { runScheduledJobs } from "./jobs/scheduler.js";

export interface AppDeps {
  config: Config;
  database: Database;
  db: Db;
  email: EmailProvider;
  /** Run reminders, overdue-invoice chasers and retention now (also runs on an interval). */
  runJobs: (now?: Date) => ReturnType<typeof runScheduledJobs>;
  /** Deliver queued emails now (the background worker calls this on an interval). */
  flushOutbox: () => Promise<{ sent: number; failed: number }>;
}

declare module "fastify" {
  interface FastifyInstance {
    deps: AppDeps;
  }
}

export interface BuildOptions {
  database?: Database;
  email?: EmailProvider;
  /** Run the email outbox and scheduled-jobs workers on intervals (off in tests). */
  startWorkers?: boolean;
}

const here = path.dirname(fileURLToPath(import.meta.url));

export async function buildApp(config: Config, opts: BuildOptions = {}): Promise<FastifyInstance> {
  const app = Fastify({
    logger:
      config.LOG_LEVEL === "silent"
        ? false
        : {
            level: config.LOG_LEVEL,
            // Never log credentials or tokens.
            redact: ["req.headers.authorization", "req.headers.cookie", "req.body.password", "req.body.token", "req.body.refreshToken"],
            // Pretty logs only for humans at a terminal; JSON everywhere else.
            ...(config.NODE_ENV === "development" && process.stdout.isTTY ? { transport: { target: "pino-pretty" } } : {}),
          },
    trustProxy: config.TRUST_PROXY,
    bodyLimit: 256 * 1024,
    genReqId: () => crypto.randomUUID(),
  });

  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);

  const database = opts.database ?? createDatabase(config.DATABASE_URL);
  await database.migrate();
  const email = opts.email ?? createEmailProvider(config, (m) => app.log.info(m));
  const flushOutbox = () => processOutbox(database.db, email, config.EMAIL_FROM);
  const runJobs = (now?: Date) => runScheduledJobs(database.db, config, now);
  app.decorate("deps", { config, database, db: database.db, email, flushOutbox, runJobs });

  // ───── errors: one consistent JSON shape, no stack traces or internals leaked ─────
  app.setErrorHandler((error, req, reply) => {
    const err = error as FastifyError;
    if (hasZodFastifySchemaValidationErrors(err)) {
      return reply.code(400).send({
        error: {
          code: "validation_error",
          message: "Request validation failed",
          details: err.validation.map((v) => ({ path: v.instancePath, message: v.message })),
        },
      });
    }
    if (err instanceof AppError) {
      return reply.code(err.statusCode).send({ error: { code: err.code, message: err.message, details: err.details } });
    }
    const status = (err as { statusCode?: number }).statusCode ?? 500;
    if (status === 429) {
      return reply.code(429).send({ error: { code: "rate_limited", message: "Too many requests, please slow down" } });
    }
    if (status < 500) {
      return reply.code(status).send({ error: { code: (err as { code?: string }).code ?? "bad_request", message: err.message } });
    }
    req.log.error({ err }, "unhandled error");
    return reply.code(500).send({ error: { code: "internal_error", message: "Something went wrong" } });
  });
  app.setNotFoundHandler((req, reply) => reply.code(404).send({ error: { code: "not_found", message: `Route ${req.method} ${req.url.split("?")[0]} not found` } }));

  // ───── security middleware ─────
  await app.register(helmet, {
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'"],
        styleSrc: ["'self'"],
        imgSrc: ["'self'", "data:"],
        connectSrc: ["'self'"],
        frameAncestors: ["'none'"],
        formAction: ["'self'"],
        objectSrc: ["'none'"],
        baseUri: ["'none'"],
      },
    },
    strictTransportSecurity: config.NODE_ENV === "production" ? { maxAge: 31_536_000, includeSubDomains: true } : false,
    referrerPolicy: { policy: "no-referrer" },
  });
  const origins = config.CORS_ORIGINS.split(",").map((s) => s.trim()).filter(Boolean);
  await app.register(cors, { origin: origins.length ? origins : false, credentials: true });
  await app.register(cookie);
  await app.register(jwt, { secret: config.JWT_SECRET, sign: { algorithm: "HS256", iss: "slotwise" }, verify: { algorithms: ["HS256"], allowedIss: "slotwise" } });
  await app.register(rateLimit, {
    global: true,
    max: config.RATE_LIMIT_MAX,
    timeWindow: "1 minute",
    allowList: config.NODE_ENV === "test" ? [] : undefined,
  });
  await app.register(authPlugin, { db: database.db });

  // ───── OpenAPI ─────
  await app.register(swagger, {
    openapi: {
      openapi: "3.1.0",
      info: {
        title: "Slotwise API",
        version: "1.0.0",
        description:
          "Multi-tenant appointment booking and invoicing for service businesses: public booking pages, staff calendars, double-booking protection, email confirmations with calendar invites, VAT invoices, RBAC, audit log and GDPR/KVKK tooling.",
        license: { name: "MIT" },
      },
      servers: [{ url: config.APP_URL }],
      components: { securitySchemes: { bearerAuth: { type: "http", scheme: "bearer", bearerFormat: "JWT" } } },
      tags: [
        { name: "auth" },
        { name: "account" },
        { name: "organization" },
        { name: "users" },
        { name: "services" },
        { name: "availability" },
        { name: "bookings" },
        { name: "customers" },
        { name: "invoices" },
        { name: "public" },
        { name: "audit" },
        { name: "privacy" },
        { name: "health" },
      ],
    },
    transform: jsonSchemaTransform,
  });
  await app.register(swaggerUi, { routePrefix: "/docs", staticCSP: true });

  // ───── routes ─────
  // The portfolio site pings /health to wake this free-tier demo, so only this
  // response may be read cross-origin; everything else stays same-origin.
  app.get("/health", { schema: { tags: ["health"], summary: "Liveness probe" } }, async (_req, reply) => {
    reply.header("cross-origin-resource-policy", "cross-origin");
    return { status: "ok" };
  });
  app.get("/demo-account", { schema: { tags: ["health"], summary: "The shared demo sign-in, when this server is a public demo" } }, async () => ({ demo: config.DEMO_ACCOUNT ? DEMO_LOGIN : null }));
  app.get("/ready", { schema: { tags: ["health"], summary: "Readiness probe (checks the database)" } }, async (_req, reply) => {
    try {
      await database.db.execute(sql`select 1`);
      return { status: "ready" };
    } catch {
      return reply.code(503).send({ status: "unavailable" });
    }
  });

  await app.register(
    async (api) => {
      await api.register(authRoutes, { prefix: "/auth" });
      await api.register(accountRoutes);
      await api.register(userRoutes, { prefix: "/users" });
      await api.register(serviceRoutes, { prefix: "/services" });
      await api.register(availabilityRoutes);
      await api.register(bookingRoutes);
      await api.register(invoiceRoutes, { prefix: "/invoices" });
      await api.register(publicRoutes, { prefix: "/public" });
    },
    { prefix: "/api/v1" },
  );

  // Staff dashboard and customer booking page (static, same-origin, strict CSP).
  await app.register(fastifyStatic, { root: path.resolve(here, "../public"), prefix: "/", wildcard: false });

  // ───── background workers ─────
  const timers: NodeJS.Timeout[] = [];
  const every = (ms: number, name: string, fn: () => Promise<unknown>) => {
    let running = false;
    const t = setInterval(async () => {
      if (running) return;
      running = true;
      try {
        await fn();
      } catch (err) {
        app.log.error({ err }, `${name} worker failed`);
      } finally {
        running = false;
      }
    }, ms);
    t.unref();
    timers.push(t);
  };
  if (opts.startWorkers) {
    every(config.OUTBOX_POLL_MS, "outbox", flushOutbox);
    every(config.JOBS_POLL_MS, "jobs", () => runJobs());
  }

  app.addHook("onClose", async () => {
    for (const t of timers) clearInterval(t);
    await database.close();
  });

  return app;
}
