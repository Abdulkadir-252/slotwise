# Slotwise

**Open-source appointment booking and invoicing for small service businesses: a public booking page, staff calendars, guaranteed no double-booking, email confirmations with calendar invites, VAT invoices, role-based access, an audit log and GDPR/KVKK tooling.**

[![CI](https://github.com/Abdulkadir-252/slotwise/actions/workflows/ci.yml/badge.svg)](https://github.com/Abdulkadir-252/slotwise/actions/workflows/ci.yml)
![License: MIT](https://img.shields.io/badge/license-MIT-blue)
![Node](https://img.shields.io/badge/node-%E2%89%A522-339933)
![OpenAPI 3.1](https://img.shields.io/badge/OpenAPI-3.1-6BA539)

**Live demo:** https://slotwise-vyxz.onrender.com (choose "Try the demo"; free hosting, so the first visit after a quiet spell takes about a minute)

A physiotherapist, salon or consultancy shares a link such as `/book.html#cankaya-physio`. Customers pick a service and a free time; they get a confirmation email with a calendar invite and a private link to move or cancel it. Staff see the week in a calendar, add walk-ins, record no-shows, and turn an appointment into an invoice that is numbered, emailed and chased automatically when it becomes overdue.

![Calendar](docs/screenshots/calendar.png)

> **Status:** a portfolio project built to production standards. It is well tested, but it has **not** been independently security-audited, it is **not** certified for GDPR/KVKK compliance, and its invoices are **not** a certified e-invoicing system (such as Turkey's e-Fatura / e-Arşiv). Review it before you trust it with real customer data or use it for tax records.

---

## Features

| Area | What you get |
|---|---|
| **Public booking page** | Service picker, 14-day date strip, free times in the business's time zone, consent checkbox, spam honeypot, per-IP rate limits. No account needed for customers |
| **Availability engine** | Weekly working hours per staff member, time off, buffer time after each appointment, minimum notice, maximum days ahead, "anyone available" across staff. Time-zone and **DST-correct** (built on Luxon; tested on the Europe/London clock change) |
| **No double-booking** | Two layers: the slot check, and a PostgreSQL **exclusion constraint** (`btree_gist`, `tstzrange && …`) so even simultaneous requests can never overlap for the same staff member. Tested with concurrent requests |
| **Customer self-service** | Confirmation email with an `.ics` invite (RFC 5545, works with Google, Outlook and Apple calendars), a private manage link (stored only as a hash), moving or cancelling until a configurable deadline. Moving updates the same event in the customer's calendar, and cancelling removes it. "Add to Google Calendar" and an `.ics` download after booking |
| **Staff calendar** | Week view per staff member, booked revenue, walk-ins and bookings outside working hours (still overlap-checked), moving a booking to another free time or colleague, completed / no-show outcomes, internal notes, customer list with search, CSV downloads |
| **Invoicing** | Drafts with multiple lines and per-line VAT; money held as integer minor units and VAT as basis points, so rounding is exact. Issuing assigns a **gap-free, per-organisation number** (`CPM-2026-0001`) under a row lock and freezes the billing details; issued invoices are immutable and can only be paid or voided. Invoice, receipt and overdue-reminder emails. Search, CSV download and a print layout for paper or PDF |
| **Scheduled jobs** | Appointment reminders a day ahead (each claimed atomically, so it is sent once even with several instances), weekly overdue-invoice chasers, retention purges. Run in-process on an interval or from cron (`npm run jobs`) |
| **Email** | Transactional **outbox** with retries and exponential backoff, attachments, pluggable providers: **SMTP** (Mailpit locally, or SES/Postmark/Mailgun), **Resend**, or console logging |
| **Auth & RBAC** | Argon2id passwords, short-lived JWT access tokens, rotating refresh tokens in an httpOnly cookie with **reuse detection**, email verification, invitations, account lockout. Roles: `owner`, `admin` (services, invoices, settings, audit) and `staff` (calendar, own hours) |
| **Multi-tenancy** | Every query is scoped to the caller's organisation, and tests verify that one business cannot see or book against another's data |
| **Audit log** | Logins, lockouts, token theft detection, bookings, cancellations, invoice issue/pay/void, settings changes, exports and erasures, with actor, IP and time |
| **Privacy (GDPR / KVKK)** | Data export and account deletion for staff; export and erasure for customers that keeps only what tax law requires; per-organisation retention policy; deletion of the whole organisation |
| **API** | REST + **OpenAPI 3.1** generated from the same Zod schemas that validate requests. Swagger UI at `/docs`, spec in [`docs/openapi.json`](docs/openapi.json) |
| **Ops** | Dockerfile (non-root, healthcheck), docker-compose with PostgreSQL + Mailpit, `/health` and `/ready` probes, structured logs with secret redaction |

## Screenshots

| Public booking page | Choosing a time |
|---|---|
| ![Booking page](docs/screenshots/book-services.png) | ![Times](docs/screenshots/book-times.png) |

| Appointment | New booking (staff) | Confirmation email |
|---|---|---|
| ![Booking](docs/screenshots/booking.png) | ![New booking](docs/screenshots/new-booking.png) | ![Email](docs/screenshots/email.png) |

| Invoices | Invoice | Working hours | Settings | API docs |
|---|---|---|---|---|
| ![Invoices](docs/screenshots/invoices.png) | ![Invoice](docs/screenshots/invoice.png) | ![Hours](docs/screenshots/hours.png) | ![Settings](docs/screenshots/settings.png) | ![API docs](docs/screenshots/api-docs.png) |

## Architecture

```mermaid
flowchart LR
  C[Customer] -- booking page --> API
  S[Staff dashboard / API client] -- JWT --> API
  subgraph Slotwise
    API[Fastify REST API<br/>Zod validation · RBAC · rate limits] --> SL[Availability engine<br/>hours · time off · buffers · DST]
    API --> DB[(PostgreSQL<br/>exclusion constraint)]
    API -- enqueue in same transaction --> OB[(email_outbox)]
    W[Outbox worker<br/>retries + backoff] --> OB
    J[Scheduled jobs<br/>reminders · overdue · retention] --> DB
    J --> OB
  end
  W -- SMTP / Resend<br/>with .ics invites --> C
```

**Stack:** TypeScript · Node.js 22+ · Fastify 5 · Zod 4 · Drizzle ORM · PostgreSQL (or embedded PGlite for zero-install development) · Luxon · Nodemailer · Vitest · Playwright (screenshots) · GitHub Actions · Docker.

Design notes:
- **The database has the last word on overlaps.** The slot check gives customers a good experience; the exclusion constraint on `(staff_id, tstzrange(starts_at, blocked_until))` for active bookings makes overlaps impossible, even when two requests pass the check at the same moment. A violation (`23P01`) becomes a friendly `409`.
- **Money never touches floating point.** Amounts are integer minor units, quantities are scaled to thousandths, VAT is in basis points, and rounding is half-up per line.
- **Gap-free invoice numbers.** The counter lives on the organisation row and is incremented with `UPDATE … RETURNING` in the issuing transaction, so numbers are sequential, unique and never skipped; voided invoices keep theirs.
- **Transactional outbox.** An email is written in the same transaction as the change that triggers it and delivered by a worker (`FOR UPDATE SKIP LOCKED`, safe with several instances). A provider outage delays email; it never loses one and never fails a booking.
- **One schema, two drivers.** Production uses `node-postgres`; development and the test suite use PGlite (real Postgres compiled to WebAssembly, including `btree_gist`), so `npm test` needs no database server.

## Quick start

### Option A: no Docker, no database to install (about 1 minute)

```bash
git clone https://github.com/Abdulkadir-252/slotwise && cd slotwise
npm ci
cp .env.example .env          # set JWT_SECRET to a long random string
npm run seed                  # demo business: demo@slotwise.local / demo-password-123
npm run dev                   # http://localhost:3000  (API docs at /docs)
```

- Staff dashboard: http://localhost:3000
- Public booking page of the demo business: http://localhost:3000/book.html#cankaya-physio

Emails are printed to the console (`EMAIL_PROVIDER=log`) and data is stored in `.data/`.

### Option B: full stack with Docker (PostgreSQL + Mailpit)

```bash
docker compose up --build
```

- Dashboard: http://localhost:3000 (create a business on the sign-up page, then add a service and your working hours)
- API docs: http://localhost:3000/docs
- **Mailpit** (catches every outgoing email, with the calendar invites): http://localhost:8025

## API overview

All endpoints are under `/api/v1`. Authenticate with `Authorization: Bearer <accessToken>`. The full, typed reference is at `/docs`.

| Method & path | Role | Purpose |
|---|---|---|
| `POST /auth/signup` · `/login` · `/refresh` · `/logout` | public / user | Sessions (refresh-token rotation) |
| `POST /auth/forgot-password` · `/reset-password` · `/verify-email` · `/accept-invite` | public | Email-token flows |
| `GET /me` · `GET /me/export` · `DELETE /me` | user | Profile, data export, account deletion |
| `GET/PATCH/DELETE /org` | admin / owner | Business details, time zone, booking rules, VAT, invoice prefix, retention |
| `GET /users` · `POST /users/invite` · `PATCH /users/:id` | admin | Team, roles, who takes bookings |
| `GET /services` · `POST /services` · `PATCH /services/:id` | staff / admin | Services with duration, buffer and price |
| `GET/PUT /staff/:id/hours` · `GET/POST /time-off` · `DELETE /time-off/:id` | staff (own) / admin | Availability |
| `GET /slots` | staff | Free times for a service, date and staff member |
| `GET/POST /bookings` · `GET/PATCH /bookings/:id` · `POST /bookings/:id/move` · `/cancel` | staff | Calendar, walk-ins, outcomes, moving, cancellation |
| `POST /bookings/:id/invoice` | admin | Draft invoice from an appointment |
| `GET /customers` | staff | Customer list and search |
| `GET/POST /invoices` · `GET/PATCH /invoices/:id` · `POST /invoices/:id/issue` · `/mark-paid` · `/void` | admin | Invoicing |
| `GET /audit` | admin | Audit log with filters |
| `POST /privacy/customers/export` · `/erase` | admin | Customer data-subject requests |
| `GET /public/:slug` · `GET /public/:slug/availability` · `POST /public/:slug/bookings` | public | Booking page |
| `GET /public/bookings/:token` · `GET /public/bookings/:token/availability` · `POST /public/bookings/:token/move` · `/cancel` | public (private link) | Customer manages their booking |

Example: book through the public API, as the booking page does.

```bash
curl -s "localhost:3000/api/v1/public/cankaya-physio"            # services and staff
curl -s "localhost:3000/api/v1/public/cankaya-physio/availability?serviceId=<id>&date=2027-01-05"
curl -s localhost:3000/api/v1/public/cankaya-physio/bookings -H 'content-type: application/json' \
  -d '{"serviceId":"<id>","startsAt":"2027-01-05T07:00:00.000Z","name":"Ayşe","email":"ayse@example.com","consent":true}'
```

## Security

| Control | Implementation |
|---|---|
| Password storage | Argon2id (OWASP parameters), 12+ character policy, constant-time responses for unknown accounts |
| Brute force & abuse | Per-IP + per-account login rate limit; account lock after 10 failures; per-IP limits on public booking, availability and manage links; global rate limit; honeypot field |
| Sessions | 15-minute JWT (HS256, issuer-checked); refresh tokens are random 256-bit values stored only as SHA-256 hashes, rotated on every use; replaying an old token revokes the whole session family |
| Immediate revocation | Every request re-checks that the user is still active, so deactivating a user or changing their role takes effect at once |
| Customer links | The manage link carries a 256-bit random token; only its hash is stored. Erased customers' links stop working |
| Input validation | Zod schemas on every body, query and parameter, with size limits; IANA time-zone and currency validation; consistent error format that leaks no internals |
| Integrity | Exclusion constraint against overlapping bookings; check constraints on durations and prices; issued invoices are immutable |
| Tenant isolation | `org_id` scoping on every query, covered by tests |
| Headers | Helmet: strict CSP (`default-src 'self'`, no inline script or style attributes), `frame-ancestors 'none'`, `nosniff`, `no-referrer`, HSTS in production |
| Output encoding | All user content is HTML-escaped in emails and escaped in `.ics` files; the pages build DOM nodes and never use `innerHTML` with data |
| Logging | Authorization headers, cookies, passwords and tokens are redacted from logs; email bodies are never logged |
| Supply chain | `npm audit` of production dependencies runs in CI |

Found a vulnerability? See [SECURITY.md](SECURITY.md).

## Privacy (GDPR / KVKK)

- **Consent:** the booking page requires explicit consent to processing before a booking is created.
- **Right of access / portability:** `GET /me/export` (staff) and `POST /privacy/customers/export` (customers) return machine-readable JSON.
- **Right to erasure:** `DELETE /me` for staff, and `POST /privacy/customers/erase`, which cancels the customer's future bookings, removes notes and contact details, deletes draft invoices and pending emails, and records the erasure in the audit log. Issued and paid invoices keep the billing name and email captured when they were issued, because tax law requires businesses to retain them (GDPR Art. 17(3)(b)); the response tells the admin how many were retained.
- **Storage limitation:** set *retention days* per organisation; the scheduled job deletes customers with no recent appointments and no invoices. Delivered emails are purged after 30 days.

These features help a business meet its obligations; they do not make a deployment compliant on their own (it still needs a privacy notice, a legal basis, processor agreements and so on).

## Testing

```bash
npm test                 # 66 unit + API tests, no external services needed
npm run test:coverage
npm run typecheck
```

- **Unit:** slot computation (working hours, buffers, notice, booking window, staff merging, DST gaps), money rounding and VAT totals, `.ics` generation (escaping, line folding, cancellation), email templates (escaping), outbox retries and attachments, Resend provider, config validation, crypto, password policy.
- **API (in-process, real Postgres via PGlite):** the public booking flow with confirmation and staff emails, double-booking protection including concurrent requests, honeypot and consent, manage-link cancellation and its deadline, staff bookings outside hours, time off, invoice numbering, immutability, payment, voiding and per-organisation sequences, booking-to-invoice, reminders and overdue jobs, RBAC, tenant isolation, GDPR export and erasure, retention, signup/login/refresh rotation/password reset, rate limits, security headers, OpenAPI coverage.
- **CI end-to-end:** GitHub Actions also boots the compiled server against a **real PostgreSQL** and **Mailpit**, books through the public API, checks that the confirmation arrives with its calendar invite, proves the exclusion constraint rejects overlapping and concurrent bookings, issues an invoice and erases the customer ([`scripts/smoke.mjs`](scripts/smoke.mjs)). It also builds and health-checks the Docker image.

## Configuration

All settings are environment variables, validated at start-up (the app refuses to boot on invalid config). See [`.env.example`](.env.example) for the full list with comments.

## Deploying

Any platform that runs a Docker image and gives you PostgreSQL 14+ works (Render, Fly.io, Railway, a VPS with docker compose, Kubernetes). Required: `DATABASE_URL`, `JWT_SECRET` (32+ random characters), `APP_URL`, an email provider (`EMAIL_PROVIDER=smtp` or `resend`), and `TRUST_PROXY=true` behind a load balancer. Migrations run automatically on start-up; the first one enables the `btree_gist` extension, which managed databases (RDS, Cloud SQL, Supabase, Neon) allow. Reminders and other scheduled jobs run inside the server; if you scale to zero, run `node dist/jobs/jobs-cli.js` from cron instead.

### Deploying to Render

The repository includes a [`render.yaml`](render.yaml) Blueprint for one free web service: in the Render dashboard choose **New → Blueprint**, connect this repository and enter a PostgreSQL link (for example a free Neon database) as `DATABASE_URL`. On start, [`scripts/render-start.mjs`](scripts/render-start.mjs) creates this app's own `slotwise` database on that server, so several apps can share one PostgreSQL account without sharing tables, then runs the migrations, loads the demo account and starts the server. `JWT_SECRET` is generated for you.

- Emails go to the service logs until you set `EMAIL_PROVIDER=resend` with `RESEND_API_KEY` (or `smtp` with `SMTP_*`).
- On Render's free plan the service sleeps when idle, so the first request after a pause takes about a minute.

## Project layout

```
src/
  app.ts               Fastify setup: security middleware, OpenAPI, routes, workers
  config.ts            Validated environment configuration
  db/                  Drizzle schema, Postgres/PGlite client, migrations runner
  modules/             auth · account (me/org/audit/privacy) · users · services · availability · bookings · invoices · public
  email/               Providers (SMTP, Resend, log, memory), templates, outbox
  lib/                 Money, .ics, crypto, passwords, audit
  jobs/                Reminders, overdue invoices, retention
public/                Staff dashboard and customer booking page (vanilla JS, CSP-safe)
drizzle/               SQL migrations (incl. the exclusion constraint)
scripts/               Seed data, OpenAPI export, screenshots, CI smoke test
tests/                 unit/ and api/ suites
```

## License

[MIT](LICENSE) © 2026 Abdulkadir Mohamed Abdi
