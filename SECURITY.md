# Security policy

## Reporting a vulnerability

Please **do not open a public issue** for security problems. Use GitHub's private vulnerability reporting instead: open the repository's **Security** tab and choose **Report a vulnerability**.

Include the steps to reproduce, the affected endpoint or file, and the impact you expect. You should get an acknowledgement within 7 days.

## Scope

Slotwise is an open-source portfolio project offered as is, under the MIT license. It has not been independently audited, and its invoices are not certified for any country's e-invoicing scheme (for example Turkey's e-Fatura / e-Arşiv). If you deploy it, you are responsible for your own configuration: TLS termination, secret management, database backups, the email provider's DNS records (SPF, DKIM and DMARC) and any legal requirements such as GDPR, KVKK or tax-record retention.

## Hardening checklist for deployments

- Generate `JWT_SECRET` with a cryptographically secure random generator and keep it in your platform's secret store.
- Serve only over HTTPS, and set `TRUST_PROXY=true` only when the app runs behind a proxy you control; the per-IP rate limits on the public booking page depend on it.
- Use a dedicated PostgreSQL user with access only to the Slotwise database. The first migration runs `CREATE EXTENSION btree_gist`; on managed databases, enable that extension once as an administrator.
- Keep the scheduled jobs running (the server does this on an interval, or run `npm run jobs` from cron) so reminders, overdue notices and retention purges happen.
- Set a retention period for each organisation that matches your privacy notice.
