export interface RenderedEmail {
  subject: string;
  html: string;
  text: string;
}

export function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

const paragraphs = (text: string) =>
  escapeHtml(text)
    .split(/\n{2,}/)
    .map((p) => `<p style="margin:0 0 14px">${p.replace(/\n/g, "<br>")}</p>`)
    .join("");

function layout(title: string, bodyHtml: string, footer: string): string {
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${escapeHtml(title)}</title></head>
<body style="margin:0;background:#f4f5f7;font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;color:#1f2933">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td align="center" style="padding:32px 12px">
<table role="presentation" width="560" cellpadding="0" cellspacing="0" style="max-width:560px;background:#ffffff;border-radius:10px;border:1px solid #e4e7eb">
<tr><td style="padding:20px 28px;border-bottom:1px solid #e4e7eb;font-weight:700;font-size:16px;color:#0f766e">Slotwise</td></tr>
<tr><td style="padding:28px;font-size:15px;line-height:1.55">${bodyHtml}</td></tr>
<tr><td style="padding:16px 28px;border-top:1px solid #e4e7eb;font-size:12px;color:#7b8794">${escapeHtml(footer)}</td></tr>
</table></td></tr></table></body></html>`;
}

const button = (href: string, label: string) =>
  `<p style="margin:22px 0"><a href="${escapeHtml(href)}" style="background:#0f766e;color:#fff;text-decoration:none;padding:11px 18px;border-radius:6px;display:inline-block;font-weight:600">${escapeHtml(label)}</a></p>`;

export function verifyEmailTemplate(p: { name: string; link: string }): RenderedEmail {
  const subject = "Confirm your email address";
  return {
    subject,
    html: layout(
      subject,
      `<p>Hi ${escapeHtml(p.name)},</p><p>Please confirm your email address to finish setting up your Slotwise workspace.</p>${button(p.link, "Confirm email")}<p style="color:#7b8794;font-size:13px">This link expires in 24 hours.</p>`,
      "You received this because someone signed up with this address. If it wasn't you, ignore this email.",
    ),
    text: `Hi ${p.name},\n\nConfirm your email address: ${p.link}\n\nThis link expires in 24 hours.`,
  };
}

export function passwordResetTemplate(p: { name: string; link: string }): RenderedEmail {
  const subject = "Reset your Slotwise password";
  return {
    subject,
    html: layout(
      subject,
      `<p>Hi ${escapeHtml(p.name)},</p><p>We received a request to reset your password.</p>${button(p.link, "Choose a new password")}<p style="color:#7b8794;font-size:13px">This link expires in 30 minutes and can be used once. All your active sessions will be signed out.</p>`,
      "If you did not request a password reset, you can safely ignore this email.",
    ),
    text: `Hi ${p.name},\n\nReset your password: ${p.link}\n\nThis link expires in 30 minutes. If you did not request this, ignore this email.`,
  };
}

export function inviteTemplate(p: { orgName: string; inviterName: string; role: string; link: string }): RenderedEmail {
  const subject = `${p.inviterName} invited you to ${p.orgName} on Slotwise`;
  return {
    subject,
    html: layout(
      subject,
      `<p>${escapeHtml(p.inviterName)} invited you to join <strong>${escapeHtml(p.orgName)}</strong> as <strong>${escapeHtml(p.role)}</strong>.</p>${button(p.link, "Accept invitation")}<p style="color:#7b8794;font-size:13px">This invitation expires in 7 days.</p>`,
      "If you weren't expecting this invitation, you can ignore this email.",
    ),
    text: `${p.inviterName} invited you to join ${p.orgName} as ${p.role}.\n\nAccept: ${p.link}\n\nThis invitation expires in 7 days.`,
  };
}

export interface BookingEmailData {
  orgName: string;
  customerName: string;
  serviceName: string;
  staffName: string;
  /** Already formatted in the organisation's time zone, e.g. "Mon 12 Jan 2026, 14:30 (Europe/Istanbul)". */
  when: string;
  price: string;
  manageLink: string;
  address?: string | null;
}

const detailsTable = (rows: Array<[string, string]>) =>
  `<table role="presentation" cellpadding="0" cellspacing="0" style="width:100%;margin:16px 0;border:1px solid #e4e7eb;border-radius:8px">${rows
    .map(([k, v]) => `<tr><td style="padding:9px 14px;color:#7b8794;width:120px;border-bottom:1px solid #f0f2f4">${escapeHtml(k)}</td><td style="padding:9px 14px;border-bottom:1px solid #f0f2f4;font-weight:600">${escapeHtml(v)}</td></tr>`)
    .join("")}</table>`;

const bookingRows = (p: BookingEmailData): Array<[string, string]> => [
  ["Service", p.serviceName],
  ["With", p.staffName],
  ["When", p.when],
  ["Price", p.price],
  ...(p.address ? ([["Where", p.address]] as Array<[string, string]>) : []),
];

export function bookingConfirmedTemplate(p: BookingEmailData): RenderedEmail {
  const subject = `Booking confirmed: ${p.serviceName}, ${p.when}`;
  return {
    subject,
    html: layout(
      subject,
      `<p>Hi ${escapeHtml(p.customerName)},</p><p>Your appointment with <strong>${escapeHtml(p.orgName)}</strong> is confirmed. A calendar invite is attached.</p>${detailsTable(bookingRows(p))}${button(p.manageLink, "View, move or cancel booking")}`,
      `You booked this appointment with ${p.orgName}. Keep this email: the link above lets you manage your booking.`,
    ),
    text: `Hi ${p.customerName},\n\nYour appointment with ${p.orgName} is confirmed.\n\nService: ${p.serviceName}\nWith: ${p.staffName}\nWhen: ${p.when}\nPrice: ${p.price}\n\nView, move or cancel: ${p.manageLink}`,
  };
}

export function bookingReminderTemplate(p: BookingEmailData): RenderedEmail {
  const subject = `Reminder: ${p.serviceName}, ${p.when}`;
  // Only a hash of the private manage link is stored, so reminders point back to the confirmation email.
  const hasLink = p.manageLink.includes("#manage=");
  const manageHtml = hasLink ? button(p.manageLink, "Manage booking") : `<p>To move or cancel, use the link in your confirmation email.</p>`;
  const manageText = hasLink ? `Manage: ${p.manageLink}` : "To move or cancel, use the link in your confirmation email.";
  return {
    subject,
    html: layout(subject, `<p>Hi ${escapeHtml(p.customerName)},</p><p>This is a reminder of your upcoming appointment with <strong>${escapeHtml(p.orgName)}</strong>.</p>${detailsTable(bookingRows(p))}${manageHtml}`, `Can't make it? Please move or cancel it so someone else can take the slot.`),
    text: `Hi ${p.customerName},\n\nReminder: ${p.serviceName} with ${p.staffName} at ${p.when}.\n\n${manageText}`,
  };
}

export function bookingCancelledTemplate(p: BookingEmailData & { byCustomer: boolean }): RenderedEmail {
  const subject = `Booking cancelled: ${p.serviceName}, ${p.when}`;
  const why = p.byCustomer ? "As requested, your appointment has been cancelled." : `${escapeHtml(p.orgName)} had to cancel your appointment. We're sorry for the inconvenience.`;
  return {
    subject,
    html: layout(subject, `<p>Hi ${escapeHtml(p.customerName)},</p><p>${why}</p>${detailsTable(bookingRows(p).slice(0, 3))}`, `Questions? Reply to this email.`),
    text: `Hi ${p.customerName},\n\nYour appointment (${p.serviceName}, ${p.when}) has been cancelled.`,
  };
}

export function bookingMovedTemplate(p: BookingEmailData & { previousWhen: string; byCustomer: boolean }): RenderedEmail {
  const subject = `Booking moved: ${p.serviceName}, ${p.when}`;
  const why = p.byCustomer ? "As requested, your appointment has been moved." : `${p.orgName} moved your appointment to a new time.`;
  const hasLink = p.manageLink.includes("#manage=");
  const manageHtml = hasLink ? button(p.manageLink, "View, move or cancel") : "<p>If the new time doesn't suit you, use the link in your confirmation email.</p>";
  const manageText = hasLink ? `View, move or cancel: ${p.manageLink}` : "If the new time doesn't suit you, use the link in your confirmation email.";
  const rows = bookingRows(p);
  rows.splice(3, 0, ["Before", p.previousWhen]);
  return {
    subject,
    html: layout(subject, `<p>Hi ${escapeHtml(p.customerName)},</p><p>${escapeHtml(why)} The attached invite updates your calendar.</p>${detailsTable(rows)}${manageHtml}`, "Questions? Reply to this email."),
    text: `Hi ${p.customerName},\n\n${why}\n\nService: ${p.serviceName}\nWith: ${p.staffName}\nWhen: ${p.when}\nBefore: ${p.previousWhen}\n\n${manageText}`,
  };
}

export function staffBookingMovedTemplate(p: BookingEmailData & { previousWhen: string }): RenderedEmail {
  const subject = `Booking moved: ${p.customerName}, ${p.when}`;
  return {
    subject,
    html: layout(subject, `<p>Hi ${escapeHtml(p.staffName)},</p><p>${escapeHtml(p.customerName)} moved their appointment.</p>${detailsTable([["Service", p.serviceName], ["When", p.when], ["Before", p.previousWhen]])}`, "You receive this because you are bookable on Slotwise."),
    text: `${p.customerName} moved ${p.serviceName} from ${p.previousWhen} to ${p.when}`,
  };
}

export function staffNewBookingTemplate(p: BookingEmailData & { customerEmail: string }): RenderedEmail {
  const subject = `New booking: ${p.customerName}, ${p.when}`;
  return {
    subject,
    html: layout(subject, `<p>Hi ${escapeHtml(p.staffName)},</p><p>A new appointment was booked online.</p>${detailsTable([["Customer", `${p.customerName} <${p.customerEmail}>`], ["Service", p.serviceName], ["When", p.when]])}`, "You receive this because you are bookable on Slotwise."),
    text: `New booking: ${p.customerName} <${p.customerEmail}> — ${p.serviceName} at ${p.when}`,
  };
}

export interface InvoiceEmailData {
  org: { name: string; legalName?: string | null; taxId?: string | null; address?: string | null };
  customerName: string;
  number: string;
  issueDate: string;
  dueDate: string;
  lines: Array<{ description: string; quantity: string; unitPrice: string; taxRate: string; net: string }>;
  subtotal: string;
  tax: string;
  total: string;
  notes?: string | null;
}

export function invoiceHtml(p: InvoiceEmailData, status: string): string {
  const th = (s: string, right = false) => `<th style="text-align:${right ? "right" : "left"};padding:8px 10px;font-size:12px;color:#7b8794;border-bottom:2px solid #e4e7eb">${s}</th>`;
  const td = (s: string, right = false) => `<td style="text-align:${right ? "right" : "left"};padding:8px 10px;border-bottom:1px solid #f0f2f4">${escapeHtml(s)}</td>`;
  const seller = [p.org.legalName ?? p.org.name, p.org.address, p.org.taxId ? `Tax ID: ${p.org.taxId}` : null].filter(Boolean).map((s) => escapeHtml(String(s))).join("<br>");
  return `<table role="presentation" width="100%"><tr><td style="vertical-align:top;font-size:13px;color:#52606d">${seller}</td><td style="text-align:right;vertical-align:top"><div style="font-size:20px;font-weight:700">Invoice ${escapeHtml(p.number)}</div><div style="font-size:13px;color:#52606d">Issued ${escapeHtml(p.issueDate)} · Due ${escapeHtml(p.dueDate)}</div><div style="margin-top:6px;font-size:12px;font-weight:700;color:${status === "paid" ? "#1e8449" : "#b9770e"};text-transform:uppercase">${escapeHtml(status)}</div></td></tr></table>
<p style="margin:18px 0 6px;font-size:13px;color:#7b8794">Billed to</p><p style="margin:0 0 16px;font-weight:600">${escapeHtml(p.customerName)}</p>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="font-size:14px;border-collapse:collapse"><tr>${th("Description")}${th("Qty", true)}${th("Unit price", true)}${th("VAT", true)}${th("Amount", true)}</tr>${p.lines
    .map((l) => `<tr>${td(l.description)}${td(l.quantity, true)}${td(l.unitPrice, true)}${td(l.taxRate, true)}${td(l.net, true)}</tr>`)
    .join("")}
<tr><td colspan="4" style="text-align:right;padding:8px 10px;color:#52606d">Subtotal</td><td style="text-align:right;padding:8px 10px">${escapeHtml(p.subtotal)}</td></tr>
<tr><td colspan="4" style="text-align:right;padding:8px 10px;color:#52606d">VAT</td><td style="text-align:right;padding:8px 10px">${escapeHtml(p.tax)}</td></tr>
<tr><td colspan="4" style="text-align:right;padding:10px;font-weight:700">Total</td><td style="text-align:right;padding:10px;font-weight:700;font-size:16px">${escapeHtml(p.total)}</td></tr></table>${p.notes ? `<p style="margin-top:16px;font-size:13px;color:#52606d">${escapeHtml(p.notes)}</p>` : ""}`;
}

export function invoiceIssuedTemplate(p: InvoiceEmailData): RenderedEmail {
  const subject = `Invoice ${p.number} from ${p.org.name} — ${p.total} due ${p.dueDate}`;
  return {
    subject,
    html: layout(subject, `<p>Hi ${escapeHtml(p.customerName)},</p><p>Please find your invoice below.</p>${invoiceHtml(p, "issued")}`, `Reply to this email if you have any questions about this invoice.`),
    text: `Hi ${p.customerName},\n\nInvoice ${p.number} from ${p.org.name}\nTotal: ${p.total}\nDue: ${p.dueDate}\n\n${p.lines.map((l) => `- ${l.description} x${l.quantity}: ${l.net}`).join("\n")}\n\nSubtotal ${p.subtotal}, VAT ${p.tax}, Total ${p.total}`,
  };
}

export function invoicePaidTemplate(p: InvoiceEmailData): RenderedEmail {
  const subject = `Receipt for invoice ${p.number} — thank you`;
  return {
    subject,
    html: layout(subject, `<p>Hi ${escapeHtml(p.customerName)},</p><p>We've received your payment of <strong>${escapeHtml(p.total)}</strong>. Thank you!</p>${invoiceHtml(p, "paid")}`, `This is your receipt. No action is needed.`),
    text: `Hi ${p.customerName},\n\nWe received your payment of ${p.total} for invoice ${p.number}. Thank you!`,
  };
}

export function invoiceOverdueTemplate(p: InvoiceEmailData): RenderedEmail {
  const subject = `Payment reminder: invoice ${p.number} was due ${p.dueDate}`;
  return {
    subject,
    html: layout(subject, `<p>Hi ${escapeHtml(p.customerName)},</p><p>A friendly reminder that invoice <strong>${escapeHtml(p.number)}</strong> for <strong>${escapeHtml(p.total)}</strong> was due on ${escapeHtml(p.dueDate)}. If you've already paid, please ignore this message.</p>${invoiceHtml(p, "overdue")}`, `Reply to this email if you have any questions.`),
    text: `Hi ${p.customerName},\n\nInvoice ${p.number} for ${p.total} was due on ${p.dueDate}. If you've already paid, please ignore this message.`,
  };
}
