/**
 * Regenerates the README screenshots. Uses your installed Chrome (no browser download):
 *   npm run seed && npm run screenshots
 */
import { mkdirSync } from "node:fs";
import { chromium } from "playwright-core";
import { buildApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { bookingConfirmedTemplate } from "../src/email/templates.js";

const PORT = 3457;
const cfg = loadConfig({
  ...process.env,
  NODE_ENV: "development",
  LOG_LEVEL: "silent",
  PORT: String(PORT),
  APP_URL: `http://localhost:${PORT}`,
  JWT_SECRET: "screenshot-secret-screenshot-secret-0",
  EMAIL_PROVIDER: "log",
});
const app = await buildApp(cfg);
await app.listen({ port: PORT, host: "127.0.0.1" });
mkdirSync("docs/screenshots", { recursive: true });

const browser = await chromium.launch({ channel: process.env.PW_CHANNEL ?? "chrome" });
const page = await browser.newPage({ viewport: { width: 1440, height: 860 }, deviceScaleFactor: 1 });
const errors: string[] = [];
page.on("console", (m) => m.type() === "error" && errors.push(m.text()));
page.on("pageerror", (e) => errors.push(e.message));
const shot = (name: string) => page.screenshot({ path: `docs/screenshots/${name}.png` });
const base = `http://localhost:${PORT}`;

await page.goto(`${base}/#/login`);
await page.fill("input[name=email]", "demo@slotwise.local");
await page.fill("input[name=password]", "demo-password-123");
await page.click("button[type=submit]");
await page.waitForSelector(".week");
await shot("calendar");

await page.click(".appt >> nth=1");
await page.waitForSelector(".kv");
await shot("booking");

await page.goto(`${base}/#/new-booking`);
await page.waitForSelector("select[name=serviceId]");
await page.waitForTimeout(400);
await shot("new-booking");

await page.goto(`${base}/#/invoices`);
await page.waitForSelector("table");
await shot("invoices");
await page.click("tr.click >> nth=0");
await page.waitForSelector(".invoice");
await shot("invoice");

await page.goto(`${base}/#/hours`);
await page.waitForSelector(".hours-row");
await shot("hours");
await page.goto(`${base}/#/settings`);
await page.waitForSelector("input[name=retentionDays]");
await shot("settings");

// Public booking page, as a customer sees it.
const pub = await browser.newPage({ viewport: { width: 900, height: 860 } });
pub.on("console", (m) => m.type() === "error" && errors.push(m.text()));
pub.on("pageerror", (e) => errors.push(e.message));
await pub.goto(`${base}/book.html#cankaya-physio`);
await pub.waitForSelector(".svc");
await pub.screenshot({ path: "docs/screenshots/book-services.png" });
await pub.click(".svc >> nth=1");
await pub.click(".day-btn >> nth=2");
await pub.waitForSelector(".slot, .slots p");
await pub.screenshot({ path: "docs/screenshots/book-times.png" });

// Swagger UI injects its own inline styles; only our pages must be CSP-clean.
const appErrors = [...errors];
await page.goto(`${base}/docs`);
await page.waitForSelector(".opblock-tag", { timeout: 15_000 });
await shot("api-docs");

const email = bookingConfirmedTemplate({
  orgName: "Çankaya Physio & Massage",
  customerName: "Ayşe",
  serviceName: "Physiotherapy session",
  staffName: "Elif Demir",
  when: "Tue 5 Jan 2027, 10:00 (Europe/Istanbul)",
  price: "₺1,500.00",
  manageLink: `${base}/book.html#manage=example`,
  address: "Tunalı Hilmi Cd. 12, Çankaya, Ankara",
});
await page.setViewportSize({ width: 760, height: 640 });
await page.goto("about:blank");
await page.setContent(email.html);
await shot("email");

await browser.close();
await app.close();
if (appErrors.length) {
  console.error("Console errors:\n" + appErrors.join("\n"));
  process.exit(1);
}
console.log("screenshots written to docs/screenshots/");
