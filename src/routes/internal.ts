// Internal, machine-to-machine routes MiCasaCRM calls (formerly the Mi Casa
// Operations Hub, via its FINANCE Service Binding — see
// docs/UNIFIED_APP_MIGRATION.md for the migration history). Every route here
// is protected exclusively by requireServiceAssertion — no staff session
// cookie is ever accepted or expected. These routes never return QuickBooks
// access/refresh tokens, OAuth codes, or the Intuit client secret — only
// safe status/count summaries and the specific fields each screen needs.
import { Hono } from 'hono';
import type { AppEnv } from '../honoTypes';
import type { Env } from '../env';
import { requireServiceAssertion, requireServicePermission } from '../middleware/internalAuth';
import { getBaseUrl } from '../lib/baseUrl';
import { TokenRepository } from '../lib/tokenRepository';
import { qbQuery, qbCreate, disconnectRealm, disconnectConnectionById, getCompanyInfo, QboApiError } from '../lib/qboClient';
import { buildInvoiceQuery, InvalidQueryFilterError, type InvoiceQueryFilters } from '../lib/qbql';
import { buildAuthorizeUrl } from '../lib/intuitOAuth';
import { createOAuthState } from '../lib/oauthState';
import { recordAuditEvent, getLatestAuditEvent, type AuditAction } from '../lib/auditLog';
import { sha256Hex, randomToken } from '../lib/crypto';
import { groqChatCompletion, GroqError, getGroqModel, type ChatMessage } from '../lib/groq';
import { sendEmail, getGmailProfile, isGmailSendConfigured } from '../lib/gmail';
import { buildGmailAuthorizeUrl, revokeGmailToken } from '../lib/gmailOAuth';
import { GmailTokenRepository } from '../lib/gmailTokenRepository';
import { gmailCallbackUrl } from './gmailOAuthCallback';
import { dollarsToCents, centsToDollars, sumCents } from '../lib/money';
import { getActiveCustomerNames, getResidentRates } from './qboApi';
import { validateRecipients } from '../lib/reports';
import { calculateInvoiceLine, currentBillingPeriod, isValidDateOnly, type BillingMethod } from '../lib/billingCalculator';
import { getBillingProfile, getAllBillingProfiles, upsertBillingProfile, type BillingProfileInput, type StoredBillingProfile } from '../lib/billingProfiles';
import { analyzeCustomerBilling, mapQboInvoiceToInput, type BillingAnalysisResult, type InvoiceInput } from '../lib/billingAnalyzer';

export const internalRoutes = new Hono<AppEnv>();

// Unauthenticated on purpose, unlike every other route below — the caller's
// integration-health check needs to distinguish "Finance is unreachable"
// from "Finance is reachable but our assertion was rejected."
internalRoutes.get('/health', c => c.json({ status: 'ok' }));

internalRoutes.use('*', requireServiceAssertion);

interface QboCustomer {
  Id?: string;
  DisplayName?: string;
  FullyQualifiedName?: string;
  PrimaryEmailAddr?: { Address?: string };
  PrimaryPhone?: { FreeFormNumber?: string };
  Balance?: string | number;
  Active?: boolean;
}
interface QboInvoice {
  Id?: string;
  DocNumber?: string;
  CustomerRef?: { value?: string; name?: string };
  TxnDate?: string;
  DueDate?: string;
  TotalAmt?: string | number;
  Balance?: string | number;
}

// `context` is optional, additive, sanitized-only diagnostic detail (e.g.
// entity type / whether filters were present) — never a token, secret, or
// customer-identifying value. Every existing call site is unaffected;
// only the ones that pass a context object get the extra log detail.
function handleQboError(e: unknown, label: string, context?: Record<string, boolean | number | string>): { error: string } {
  const status = e instanceof QboApiError ? e.status : 500;
  const contextStr = context ? ` ${JSON.stringify(context)}` : '';
  console.error(`[internal ERROR] ${label}:`, e instanceof Error ? e.name : 'unknown', status, contextStr);
  return { error: 'QuickBooks request failed.' };
}

// Resolves which QuickBooks connection a request should use. Backward
// compatible with every one of this function's ~16 existing call sites
// below: with no explicit X-Connection-Id header — the legacy caller
// shape — this behaves byte-for-byte like the old single-connection
// getActiveRealmId() whenever exactly one connection is connected. The
// multi-company cases are new: an explicit X-Connection-Id is resolved
// strictly (unknown or disconnected -> null, never a guess), and
// zero-or-more-than-one connections with no explicit id also returns
// null rather than picking one — Part 22's "no fallback to the first
// active connection," enforced once here instead of at every call site.
//
// Returns both connectionId and realmId (not just realmId) — Stage 3
// added connectionId because a handful of call sites (billing profiles,
// invoice preparation, payment confirmation) need to bind their own D1
// state to the connection itself, not just to the QuickBooks realm, so
// that state can never be read or replayed under a different connection.
// Most call sites still only destructure realmId and are unaffected.
interface ConnectedScope {
  connectionId: string;
  realmId: string;
}

async function requireConnectedRealm(c: { env: Env; req: { header(name: string): string | undefined } }): Promise<ConnectedScope | null> {
  const repo = new TokenRepository(c.env);
  const explicitConnectionId = c.req.header('X-Connection-Id');
  if (explicitConnectionId) {
    const connection = await repo.getConnectionById(explicitConnectionId);
    return connection ? { connectionId: connection.connectionId, realmId: connection.realmId } : null;
  }
  const active = await repo.listActiveConnections();
  return active.length === 1 ? { connectionId: active[0]!.connectionId, realmId: active[0]!.realmId } : null;
}

internalRoutes.get('/connection-status', requireServicePermission('finance.connectionHealth.view'), async c => {
  const scope = await requireConnectedRealm(c);
  return c.json({ connected: !!scope, reconnectionRequired: !scope });
});

// Shared "what happened on the last real run of this scheduled job" lookup
// — used for all four scheduled financial email jobs below. Never a raw
// exception message; only whatever safe fields the job itself audited
// (a count and, on failure, a category).
async function lastScheduledRunSummary(env: Env, succeededAction: AuditAction, failedAction: AuditAction) {
  const event = await getLatestAuditEvent(env, [succeededAction, failedAction]);
  if (!event) return null;
  return {
    status: event.action === succeededAction ? ('success' as const) : ('failure' as const),
    at: event.createdAt,
    reminderCount: typeof event.metadata?.reminderCount === 'number' ? event.metadata.reminderCount : null,
    errorCategory: typeof event.metadata?.errorCategory === 'string' ? event.metadata.errorCategory : null
  };
}

// Backs the CRM's Admin -> Integration Health page. Presence-only checks
// (never a live network probe) for Gmail/Groq — same discipline as
// financeConfigured()'s own env-presence check elsewhere in this file;
// "configured" here means credentials are present, not that they're
// verified working, which this page's own labels make clear.
internalRoutes.get('/health/detailed', requireServicePermission('finance.connectionHealth.view'), async c => {
  const scope = await requireConnectedRealm(c);
  const realmId = scope?.realmId ?? null;
  // accessTokenExpiresAt doubles as an honest "last token refresh" proxy on
  // the CRM's Integration Health page: access tokens are short-lived
  // (~1hr) and refreshed automatically on demand (see qboClient.ts), so a
  // future expiry timestamp means a refresh genuinely happened recently —
  // never a token/refresh-token value itself, only the expiry instant.
  const connection = realmId ? await new TokenRepository(c.env).getConnection(realmId) : null;
  const gmailSenderEmail = await new GmailTokenRepository(c.env).getActiveSenderEmail();
  const gmailConnected = gmailSenderEmail !== null;
  // gmailConfigured stays true under the legacy static-secret path too
  // (Boolean(...REFRESH_TOKEN)) so the 4 scheduled jobs below don't regress
  // to "not configured" during the migration window before an Admin has
  // clicked Connect Gmail Sender — see isGmailSendConfigured() in gmail.ts.
  const gmailConfigured = Boolean(c.env.GMAIL_CLIENT_ID && c.env.GMAIL_CLIENT_SECRET) && (gmailConnected || Boolean(c.env.GMAIL_REFRESH_TOKEN));
  const [lastOverdueCheckRun, last30DayAlertRun, lastMonthlyInvoicesRun, lastKanCareReminderRun, { hasRecipients }] = await Promise.all([
    lastScheduledRunSummary(c.env, 'scheduled_overdue_check_succeeded', 'scheduled_overdue_check_failed'),
    lastScheduledRunSummary(c.env, 'scheduled_30_day_alert_succeeded', 'scheduled_30_day_alert_failed'),
    lastScheduledRunSummary(c.env, 'scheduled_monthly_invoices_succeeded', 'scheduled_monthly_invoices_failed'),
    lastScheduledRunSummary(c.env, 'scheduled_kancare_reminder_succeeded', 'scheduled_kancare_reminder_failed'),
    // Cheap presence check (one D1 read, no network call — same discipline
    // as groqConfigured below never spending real usage on page load) so
    // Integration Health can tell "genuinely not configured" apart from
    // "configured correctly, just hasn't reached its first scheduled run
    // yet" for the 4 jobs below, instead of collapsing both into
    // "not_configured." See scheduled-job status handling in
    // MiCasaCRM-workers/src/lib/integrationHealth.ts.
    validateRecipients(c.env)
  ]);
  // Every one of the 4 scheduled jobs shares the same two prerequisites
  // (a configured recipient list, Gmail credentials present) — no job has
  // its own separate config surface today, so one combined flag is
  // accurate for all four rather than four independent (currently
  // identical) checks.
  const scheduledJobsConfigured = hasRecipients && gmailConfigured;
  return c.json({
    oauthConnected: !!realmId,
    reconnectionRequired: !realmId,
    intuitConfigured: Boolean(c.env.INTUIT_CLIENT_ID && c.env.INTUIT_CLIENT_SECRET),
    gmailConfigured,
    gmailConnected,
    gmailSenderEmail,
    groqConfigured: Boolean(c.env.GROQ_API_KEY),
    // The resolved model id only (e.g. "openai/gpt-oss-120b") — never the
    // API key. Safe to expose: it's what Integration Health's Groq card
    // shows as "Current model", and how it flags "Action required" if
    // someone has GROQ_MODEL pointed at a deprecated model. `log: false`
    // — a routine Integration Health page load shouldn't add a log line
    // every time an Admin opens the page.
    groqModel: getGroqModel(c.env, false),
    accessTokenExpiresAt: connection?.bundle.access_token_expires_at ?? null,
    lastOverdueCheckRun,
    last30DayAlertRun,
    lastMonthlyInvoicesRun,
    lastKanCareReminderRun,
    overdueCheckConfigured: scheduledJobsConfigured,
    thirtyDayAlertConfigured: scheduledJobsConfigured,
    monthlyInvoicesConfigured: scheduledJobsConfigured,
    kancareReminderConfigured: scheduledJobsConfigured
  });
});

// Backs the CRM's Integration Health "Send test email" action (Admin-only,
// explicit confirmation required — enforced on the CRM side, which also
// owns recipient validation: default-to-self or another real admin email,
// never an arbitrary address). This route only ever sends the one fixed,
// clearly-labeled test message below — it is not a general-purpose send
// endpoint, takes no subject/body from the caller, and returns nothing
// more than success/failure plus the safe fields the CRM's Integration
// Health audit trail needs (never the access token, never the message
// body it just sent).
// Read-only identity check — verifies WHICH Gmail account
// GMAIL_CLIENT_ID/SECRET/REFRESH_TOKEN actually authenticates as, via
// users.getProfile only. Never calls SEND_URL, never sends an email,
// regardless of outcome — same "diagnose without a real side effect"
// discipline as verifyGmailAuth/diagnoseGmailSend in lib/gmail.ts, just
// exposed as its own route so a caller can confirm the authorized sender
// identity without needing to trigger (and receive) an actual message.
internalRoutes.get('/gmail/identity', requireServicePermission('finance.gmail.test'), async c => {
  if (!(await isGmailSendConfigured(c.env))) {
    return c.json({ configured: false, errorCategory: 'not_configured' }, 503);
  }
  try {
    const profile = await getGmailProfile(c.env);
    return c.json({ configured: true, emailAddress: profile.emailAddress });
  } catch (e) {
    const message = e instanceof Error ? e.message : '';
    const errorCategory = message.includes('access token') ? 'auth_failed' : 'profile_lookup_failed';
    console.error('[GMAIL IDENTITY] lookup failed, category=', errorCategory);
    return c.json({ configured: false, errorCategory }, 502);
  }
});

internalRoutes.post('/gmail/test-send', requireServicePermission('finance.gmail.test'), async c => {
  const body = (await c.req.json().catch(() => ({}))) as { recipientEmail?: unknown };
  const recipientEmail = typeof body.recipientEmail === 'string' ? body.recipientEmail.trim() : '';
  if (!recipientEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(recipientEmail)) {
    return c.json({ success: false, errorCategory: 'invalid_recipient' }, 400);
  }
  if (!(await isGmailSendConfigured(c.env))) {
    return c.json({ success: false, errorCategory: 'not_configured' }, 503);
  }
  try {
    const result = await sendEmail(
      c.env,
      recipientEmail,
      'Mi Casa CRM email test',
      '<p>This is a test message from Mi Casa CRM Integration Health. No action is required.</p>'
    );
    // Best-effort — never fails the test-send itself if the profile call
    // has a transient issue. authorizedEmail is Google's own non-secret
    // account identifier for whichever mailbox GMAIL_REFRESH_TOKEN is
    // actually authorized for, surfaced here so a test-send doubles as a
    // "which account are we really sending as" check without a second
    // diagnostic endpoint.
    let authorizedEmail: string | null = null;
    try {
      authorizedEmail = (await getGmailProfile(c.env)).emailAddress;
    } catch {
      // Leave null — the send itself already succeeded and is what matters here.
    }
    await recordAuditEvent(c.env, { actor: null, action: 'gmail_test_send_succeeded', metadata: { callerEmail: c.get('serviceAssertion')!.sub, authorizedEmail } });
    return c.json({ success: true, messageId: result.id, authorizedEmail });
  } catch (e) {
    // Never the raw exception message (could echo response bodies) — a
    // safe, small category only. getAccessToken() throws a distinct
    // message for "not configured" (already handled above) vs a real
    // token-refresh/send failure, so anything reaching here is a genuine
    // auth or send failure, not a config gap.
    const message = e instanceof Error ? e.message : '';
    const errorCategory = message.includes('access token') ? 'auth_failed' : 'send_failed';
    console.error('[GMAIL TEST SEND] failed, category=', errorCategory);
    await recordAuditEvent(c.env, { actor: null, action: 'gmail_test_send_failed', metadata: { callerEmail: c.get('serviceAssertion')!.sub, errorCategory } });
    return c.json({ success: false, errorCategory }, 502);
  }
});

// Sends a signing-link invitation for the CRM's SortaSign module. Same
// discipline as /gmail/test-send above — the email body is always built
// here from a fixed, safe template, never from caller-supplied HTML/subject.
// Only safe, non-sensitive fields are accepted (a display name, a document
// title, the signing URL itself, and a human-readable expiry label) — never
// resident/financial data, never the raw signing token (the URL already
// contains it; this route never logs or echoes the URL back).
internalRoutes.post('/gmail/signing-link', requireServicePermission('finance.gmail.signingLink'), async c => {
  const body = (await c.req.json().catch(() => ({}))) as {
    recipientEmail?: unknown; signerName?: unknown; documentTitle?: unknown; signingUrl?: unknown; expiresAtLabel?: unknown; reminder?: unknown;
  };
  const recipientEmail = typeof body.recipientEmail === 'string' ? body.recipientEmail.trim() : '';
  const signerName = typeof body.signerName === 'string' ? body.signerName.trim().slice(0, 200) : '';
  const documentTitle = typeof body.documentTitle === 'string' ? body.documentTitle.trim().slice(0, 200) : 'a document';
  const signingUrl = typeof body.signingUrl === 'string' ? body.signingUrl.trim() : '';
  const expiresAtLabel = typeof body.expiresAtLabel === 'string' ? body.expiresAtLabel.trim().slice(0, 100) : '';
  const isReminder = body.reminder === true;

  if (!recipientEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(recipientEmail)) {
    return c.json({ success: false, errorCategory: 'invalid_recipient' }, 400);
  }
  if (!signingUrl || !signingUrl.startsWith('https://')) {
    return c.json({ success: false, errorCategory: 'invalid_signing_url' }, 400);
  }
  if (!(await isGmailSendConfigured(c.env))) {
    return c.json({ success: false, errorCategory: 'not_configured' }, 503);
  }

  const subject = isReminder ? `Reminder: please sign "${documentTitle}"` : `Please sign "${documentTitle}"`;
  const html = [
    `<p>Hello${signerName ? ` ${signerName}` : ''},</p>`,
    `<p>Mi Casa Care Homes has requested your signature on "${documentTitle}".</p>`,
    `<p><a href="${signingUrl}">Click here to review and sign</a></p>`,
    expiresAtLabel ? `<p>This link expires ${expiresAtLabel}.</p>` : '',
    `<p>If you were not expecting this, you can safely ignore this email.</p>`
  ].filter(Boolean).join('\n');

  try {
    const result = await sendEmail(c.env, recipientEmail, subject, html);
    await recordAuditEvent(c.env, { actor: null, action: 'gmail_signing_link_sent', metadata: { callerEmail: c.get('serviceAssertion')!.sub, reminder: isReminder } });
    return c.json({ success: true, messageId: result.id });
  } catch (e) {
    const message = e instanceof Error ? e.message : '';
    const errorCategory = message.includes('access token') ? 'auth_failed' : 'send_failed';
    console.error('[GMAIL SIGNING LINK] failed, category=', errorCategory);
    await recordAuditEvent(c.env, { actor: null, action: 'gmail_signing_link_failed', metadata: { callerEmail: c.get('serviceAssertion')!.sub, errorCategory, reminder: isReminder } });
    return c.json({ success: false, errorCategory }, 502);
  }
});

// Sends Mi Casa CRM's user-invitation email — distinct from this app's own
// local admin-invite flow (lib/invitations.ts / routes/admin.ts), which is
// for qb-assistant's own users. Same discipline as /gmail/test-send and
// /gmail/signing-link above: the email subject/body is always built here
// from a fixed, safe template, never from caller-supplied HTML/subject.
// activationUrl necessarily carries the CRM's own raw invitation token (the
// same way signingUrl carries a signing token above) — this route never
// logs or echoes it back, and the template itself never discusses "tokens"
// or any other implementation detail in its own text.
const CRM_ROLE_LABELS: Record<string, string> = {
  admin: 'Admin',
  staff: 'Staff',
  read_only: 'Read Only',
  hiring: 'Hiring',
  recruiter: 'Recruiter',
  community_coordinator: 'Community Coordinator'
};

internalRoutes.post('/gmail/crm-invite', requireServicePermission('finance.gmail.crmInvite'), async c => {
  const body = (await c.req.json().catch(() => ({}))) as {
    recipientEmail?: unknown; name?: unknown; role?: unknown; activationUrl?: unknown; expiresAtLabel?: unknown;
  };
  const recipientEmail = typeof body.recipientEmail === 'string' ? body.recipientEmail.trim() : '';
  const name = typeof body.name === 'string' ? body.name.trim().slice(0, 200) : '';
  const role = typeof body.role === 'string' ? body.role : '';
  const roleLabel = CRM_ROLE_LABELS[role] || 'Staff';
  const activationUrl = typeof body.activationUrl === 'string' ? body.activationUrl.trim() : '';
  const expiresAtLabel = typeof body.expiresAtLabel === 'string' ? body.expiresAtLabel.trim().slice(0, 100) : 'in 48 hours';

  if (!recipientEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(recipientEmail)) {
    return c.json({ success: false, errorCategory: 'invalid_recipient' }, 400);
  }
  if (!activationUrl || !activationUrl.startsWith('https://')) {
    return c.json({ success: false, errorCategory: 'invalid_activation_url' }, 400);
  }
  if (!(await isGmailSendConfigured(c.env))) {
    return c.json({ success: false, errorCategory: 'not_configured' }, 503);
  }

  const subject = "You're invited to Mi Casa CRM";
  const html = [
    `<p>Hello${name ? ` ${name}` : ''},</p>`,
    `<p>You've been invited to join Mi Casa CRM as <strong>${roleLabel}</strong>.</p>`,
    `<p>As part of getting started, you'll be included in Mi Casa's initial CRM onboarding program, which helps our team make sure the system is working well for everyone using it.</p>`,
    `<p><a href="${activationUrl}">Activate your account</a></p>`,
    `<p>This invitation expires ${expiresAtLabel} and can only be used once.</p>`,
    `<p>After you activate, sign in with the same Google account this invitation was sent to, and you'll be ready to go.</p>`,
    `<p>If you were not expecting this invitation, you can safely ignore this email.</p>`
  ].join('\n');

  try {
    const result = await sendEmail(c.env, recipientEmail, subject, html);
    // Best-effort, same discipline as /gmail/test-send — never fails the
    // send itself. Surfaces which mailbox this went out as (a non-secret
    // Google account identifier), so any real invitation send doubles as
    // a way to verify the authorized sender identity.
    let authorizedEmail: string | null = null;
    try {
      authorizedEmail = (await getGmailProfile(c.env)).emailAddress;
    } catch {
      // Leave null — the send itself already succeeded.
    }
    await recordAuditEvent(c.env, { actor: null, action: 'gmail_crm_invite_sent', metadata: { callerEmail: c.get('serviceAssertion')!.sub, authorizedEmail } });
    return c.json({ success: true, messageId: result.id, authorizedEmail });
  } catch (e) {
    const message = e instanceof Error ? e.message : '';
    const errorCategory = message.includes('access token') ? 'auth_failed' : 'send_failed';
    console.error('[GMAIL CRM INVITE] failed, category=', errorCategory);
    await recordAuditEvent(c.env, { actor: null, action: 'gmail_crm_invite_failed', metadata: { callerEmail: c.get('serviceAssertion')!.sub, errorCategory } });
    return c.json({ success: false, errorCategory }, 502);
  }
});

internalRoutes.get('/follow-up-summary', requireServicePermission('finance.followUps.view'), async c => {
  const scope = await requireConnectedRealm(c);
  if (!scope) return c.json({ error: 'QuickBooks is not connected', reconnectionRequired: true }, 503);
  const { realmId } = scope;

  try {
    const today = new Date();
    const todayStr = today.toISOString().split('T')[0];
    const data = await qbQuery(
      c.env,
      realmId,
      `SELECT * FROM Invoice WHERE Balance > '0' AND DueDate < '${todayStr}' ORDER BY DueDate ASC MAXRESULTS 50`
    );
    const invoices = (data.QueryResponse?.Invoice ?? []) as QboInvoice[];
    const items = invoices.map(inv => ({
      invoiceRef: inv.DocNumber || null,
      customerLabel: inv.CustomerRef?.name || 'Unknown',
      daysOverdue: inv.DueDate ? Math.floor((today.getTime() - new Date(inv.DueDate).getTime()) / (1000 * 60 * 60 * 24)) : null
    }));
    return c.json({ overdueCount: items.length, items });
  } catch (e) {
    return c.json(handleQboError(e, 'follow-up-summary'), 502);
  }
});

internalRoutes.post('/billing-setup-request', requireServicePermission('finance.billingSetup.request'), async c => {
  const assertion = c.get('serviceAssertion')!;
  const body = await c.req.json().catch(() => ({}) as Record<string, unknown>);
  const crmRecordId = typeof body.crmRecordId === 'string' ? body.crmRecordId : null;

  await recordAuditEvent(c.env, {
    actor: null,
    action: 'finance_billing_setup_requested',
    target: crmRecordId ?? undefined,
    metadata: { callerEmail: assertion.sub, crmRecordId }
  });
  return c.json({ acknowledged: true });
});

internalRoutes.post('/task-resolution', requireServicePermission('finance.followUps.resolve'), async c => {
  const assertion = c.get('serviceAssertion')!;
  const body = await c.req.json().catch(() => ({}) as Record<string, unknown>);
  const crmTaskId = typeof body.crmTaskId === 'string' ? body.crmTaskId : null;

  await recordAuditEvent(c.env, {
    actor: null,
    action: 'finance_followup_resolved',
    target: crmTaskId ?? undefined,
    metadata: { callerEmail: assertion.sub, crmTaskId }
  });
  return c.json({ acknowledged: true });
});
// Alias under Finance-scoped naming for the new CRM UI — same behavior,
// kept as a distinct path (not a rename) so the Hub's rollback path above
// keeps working unchanged.
internalRoutes.post('/payments/:id/resolve-follow-up-task', requireServicePermission('finance.followUps.resolve'), async c => {
  const assertion = c.get('serviceAssertion')!;
  await recordAuditEvent(c.env, {
    actor: null,
    action: 'finance_followup_resolved',
    target: c.req.param('id'),
    metadata: { callerEmail: assertion.sub, crmTaskId: c.req.param('id') }
  });
  return c.json({ acknowledged: true });
});

// ---------------------------------------------------------------------------
// Customers
// ---------------------------------------------------------------------------

internalRoutes.get('/customers', requireServicePermission('finance.customers.view'), async c => {
  const scope = await requireConnectedRealm(c);
  if (!scope) return c.json({ error: 'QuickBooks is not connected', reconnectionRequired: true }, 503);
  const { realmId } = scope;
  try {
    const search = (c.req.query('search') || '').toLowerCase();
    const data = await qbQuery(c.env, realmId, 'SELECT * FROM Customer WHERE Active = true MAXRESULTS 100');
    let customers = (data.QueryResponse?.Customer ?? []) as QboCustomer[];
    if (search) {
      customers = customers.filter(cu => (cu.DisplayName || cu.FullyQualifiedName || '').toLowerCase().includes(search));
    }
    return c.json({
      customers: customers.map(cu => ({
        id: cu.Id,
        name: cu.DisplayName || cu.FullyQualifiedName,
        email: cu.PrimaryEmailAddr?.Address || null,
        phone: cu.PrimaryPhone?.FreeFormNumber || null,
        balance: Number(cu.Balance ?? 0)
      }))
    });
  } catch (e) {
    return c.json(handleQboError(e, 'customers'), 502);
  }
});

internalRoutes.get('/customers/:id', requireServicePermission('finance.customers.view'), async c => {
  const scope = await requireConnectedRealm(c);
  if (!scope) return c.json({ error: 'QuickBooks is not connected', reconnectionRequired: true }, 503);
  const { realmId } = scope;
  try {
    const id = c.req.param('id');
    const custData = await qbQuery(c.env, realmId, `SELECT * FROM Customer WHERE Id = '${id}'`);
    const customer = (custData.QueryResponse?.Customer ?? [])[0] as QboCustomer | undefined;
    if (!customer) return c.json({ error: 'Customer not found' }, 404);

    const invData = await qbQuery(c.env, realmId, `SELECT * FROM Invoice WHERE CustomerRef = '${id}' ORDER BY TxnDate DESC MAXRESULTS 20`);
    const invoices = (invData.QueryResponse?.Invoice ?? []) as QboInvoice[];

    return c.json({
      customer: {
        id: customer.Id,
        name: customer.DisplayName || customer.FullyQualifiedName,
        email: customer.PrimaryEmailAddr?.Address || null,
        phone: customer.PrimaryPhone?.FreeFormNumber || null,
        balance: Number(customer.Balance ?? 0)
      },
      recentInvoices: invoices.map(inv => ({
        id: inv.Id,
        docNumber: inv.DocNumber || null,
        txnDate: inv.TxnDate || null,
        dueDate: inv.DueDate || null,
        totalAmt: Number(inv.TotalAmt ?? 0),
        balance: Number(inv.Balance ?? 0)
      }))
    });
  } catch (e) {
    return c.json(handleQboError(e, 'customers/:id'), 502);
  }
});

internalRoutes.post('/customers/prepare', requireServicePermission('finance.customers.manage'), async c => {
  const scope = await requireConnectedRealm(c);
  if (!scope) return c.json({ error: 'QuickBooks is not connected', reconnectionRequired: true }, 503);
  const { realmId } = scope;
  try {
    const { name, paymentType, monthlyRate, moveInDate } = (await c.req.json()) as {
      name: string; paymentType: string; monthlyRate: number; moveInDate: string;
    };
    const custData = await qbQuery(c.env, realmId, 'SELECT * FROM Customer WHERE Active = true MAXRESULTS 100');
    const customers = (custData.QueryResponse?.Customer ?? []) as QboCustomer[];
    const duplicate = customers.find(cu => cu.DisplayName?.toLowerCase() === name.toLowerCase());
    return c.json({ name, paymentType, monthlyRate: Number(monthlyRate), moveInDate, isDuplicate: !!duplicate });
  } catch (e) {
    return c.json(handleQboError(e, 'customers/prepare'), 502);
  }
});

internalRoutes.post('/customers/confirm', requireServicePermission('finance.customers.manage'), async c => {
  const scope = await requireConnectedRealm(c);
  if (!scope) return c.json({ error: 'QuickBooks is not connected', reconnectionRequired: true }, 503);
  const { realmId } = scope;
  const assertion = c.get('serviceAssertion')!;
  try {
    const body = (await c.req.json()) as { name?: unknown; confirm?: unknown };
    if (typeof body.name !== 'string' || !body.name) return c.json({ error: 'name is required' }, 400);
    if (body.confirm !== true) return c.json({ error: 'confirm:true is required' }, 400);

    const { name, paymentType, monthlyRate, moveInDate } = body as { name: string; paymentType?: string; monthlyRate?: number; moveInDate?: string };
    const notes = `Payment type: ${paymentType || 'n/a'} | Monthly rate: $${Number(monthlyRate || 0).toLocaleString('en-US', { minimumFractionDigits: 2 })} | Move-in date: ${moveInDate || 'n/a'}`;

    const result = await qbCreate(c.env, realmId, 'customer', { DisplayName: name, PrintOnCheckName: name, Notes: notes });
    const customerId = result.Customer?.Id;

    await recordAuditEvent(c.env, {
      actor: null,
      action: 'finance_customer_created',
      target: customerId,
      metadata: { callerEmail: assertion.sub, name }
    });

    return c.json({ success: true, customerId, name, monthlyRate: Number(monthlyRate || 0), paymentType, moveInDate });
  } catch (e) {
    return c.json(handleQboError(e, 'customers/confirm'), 502);
  }
});

// ---------------------------------------------------------------------------
// Billing profiles — how each resident's monthly invoice amount is
// calculated. See lib/billingCalculator.ts (the calculation) and
// lib/billingProfiles.ts (the D1 access layer). A customer with no row here
// falls back to the legacy "copy last invoice amount" behavior in
// /invoices/prepare below, so existing residents' invoicing is completely
// unaffected until an Admin explicitly sets up a profile for them.
// ---------------------------------------------------------------------------

const BILLING_METHODS: BillingMethod[] = ['flat_monthly', 'daily_rate', 'manual'];

function isPositiveIntCents(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && Number.isInteger(value) && value > 0;
}

function validateBillingProfileInput(body: unknown): { ok: true; input: BillingProfileInput } | { ok: false; error: string } {
  if (typeof body !== 'object' || body === null) return { ok: false, error: 'Request body is required' };
  const b = body as Record<string, unknown>;

  if (typeof b.billingMethod !== 'string' || !BILLING_METHODS.includes(b.billingMethod as BillingMethod)) {
    return { ok: false, error: 'billingMethod must be one of flat_monthly, daily_rate, manual' };
  }
  const billingMethod = b.billingMethod as BillingMethod;

  const monthlyRateCents = b.monthlyRateCents === undefined || b.monthlyRateCents === null ? null : b.monthlyRateCents;
  const dailyRateCents = b.dailyRateCents === undefined || b.dailyRateCents === null ? null : b.dailyRateCents;
  const moveInDate = b.moveInDate === undefined || b.moveInDate === null ? null : b.moveInDate;
  const moveOutDate = b.moveOutDate === undefined || b.moveOutDate === null ? null : b.moveOutDate;
  const billingEffectiveDate = b.billingEffectiveDate === undefined || b.billingEffectiveDate === null ? null : b.billingEffectiveDate;

  if (billingMethod === 'flat_monthly') {
    if (!isPositiveIntCents(monthlyRateCents)) return { ok: false, error: 'monthlyRateCents must be a positive integer number of cents for flat_monthly' };
  }
  if (billingMethod === 'daily_rate') {
    if (!isPositiveIntCents(dailyRateCents)) return { ok: false, error: 'dailyRateCents must be a positive integer number of cents for daily_rate' };
    if (moveInDate !== null && !isValidDateOnly(moveInDate)) return { ok: false, error: 'moveInDate must be a valid YYYY-MM-DD date' };
    if (billingEffectiveDate !== null && !isValidDateOnly(billingEffectiveDate)) return { ok: false, error: 'billingEffectiveDate must be a valid YYYY-MM-DD date' };
  }
  if (moveOutDate !== null && !isValidDateOnly(moveOutDate)) return { ok: false, error: 'moveOutDate must be a valid YYYY-MM-DD date' };
  if (moveInDate !== null && typeof moveInDate !== 'string') return { ok: false, error: 'moveInDate must be a string' };

  return {
    ok: true,
    input: {
      billingMethod,
      monthlyRateCents: monthlyRateCents as number | null,
      dailyRateCents: dailyRateCents as number | null,
      moveInDate: moveInDate as string | null,
      moveOutDate: moveOutDate as string | null,
      billingEffectiveDate: billingEffectiveDate as string | null
    }
  };
}

internalRoutes.get('/customers/:id/billing-profile', requireServicePermission('finance.billingProfile.view'), async c => {
  const scope = await requireConnectedRealm(c);
  if (!scope) return c.json({ error: 'QuickBooks is not connected', reconnectionRequired: true }, 503);
  const id = c.req.param('id');
  const profile = await getBillingProfile(c.env, scope.connectionId, id);
  return c.json({ profile });
});

internalRoutes.put('/customers/:id/billing-profile', requireServicePermission('finance.billingProfile.manage'), async c => {
  const scope = await requireConnectedRealm(c);
  if (!scope) return c.json({ error: 'QuickBooks is not connected', reconnectionRequired: true }, 503);
  const id = c.req.param('id');
  const assertion = c.get('serviceAssertion')!;
  const body = await c.req.json().catch(() => null);
  const validated = validateBillingProfileInput(body);
  if (!validated.ok) return c.json({ error: validated.error }, 400);

  const before = await getBillingProfile(c.env, scope.connectionId, id);
  const after = await upsertBillingProfile(c.env, scope.connectionId, id, validated.input, assertion.sub);

  await recordAuditEvent(c.env, {
    actor: null,
    action: 'finance_billing_profile_updated',
    target: id,
    metadata: {
      callerEmail: assertion.sub,
      before: before
        ? { billingMethod: before.billingMethod, monthlyRateCents: before.monthlyRateCents, dailyRateCents: before.dailyRateCents, moveInDate: before.moveInDate, moveOutDate: before.moveOutDate, billingEffectiveDate: before.billingEffectiveDate }
        : null,
      after: { billingMethod: after.billingMethod, monthlyRateCents: after.monthlyRateCents, dailyRateCents: after.dailyRateCents, moveInDate: after.moveInDate, moveOutDate: after.moveOutDate, billingEffectiveDate: after.billingEffectiveDate }
    }
  });

  return c.json({ profile: after });
});

// ---------------------------------------------------------------------------
// Billing analysis — inspects historical QuickBooks invoices to SUGGEST
// billing profiles instead of requiring an Admin to configure every
// resident by hand. Entirely read-only itself; the only write path is the
// explicit bulk-apply action below, which only ever writes a fresh,
// server-recomputed High-confidence suggestion for a customer with NO
// existing profile row — an Admin-confirmed profile is never touched, and
// no invoice is ever created or modified here. See lib/billingAnalyzer.ts
// for the actual classification logic.
// ---------------------------------------------------------------------------

async function getInvoiceHistoryByCustomer(env: Env, realmId: string): Promise<Map<string, InvoiceInput[]>> {
  const data = await qbQuery(env, realmId, 'SELECT * FROM Invoice ORDER BY TxnDate DESC MAXRESULTS 500');
  const invoices = (data.QueryResponse?.Invoice ?? []) as (QboInvoice & { Line?: unknown })[];
  const byCustomer = new Map<string, InvoiceInput[]>();
  for (const raw of invoices) {
    const customerId = raw.CustomerRef?.value;
    if (!customerId) continue;
    const mapped = mapQboInvoiceToInput(raw);
    if (!mapped) continue;
    const list = byCustomer.get(customerId) ?? [];
    list.push(mapped);
    byCustomer.set(customerId, list);
  }
  return byCustomer;
}

interface ExistingProfileSummary {
  billingMethod: BillingMethod;
  monthlyRateCents: number | null;
  dailyRateCents: number | null;
  moveInDate: string | null;
  moveOutDate: string | null;
  billingEffectiveDate: string | null;
}

function toExistingProfileSummary(p: StoredBillingProfile): ExistingProfileSummary {
  return {
    billingMethod: p.billingMethod,
    monthlyRateCents: p.monthlyRateCents,
    dailyRateCents: p.dailyRateCents,
    moveInDate: p.moveInDate,
    moveOutDate: p.moveOutDate,
    billingEffectiveDate: p.billingEffectiveDate
  };
}

// A configured profile only ever "conflicts" when the analyzer reached a
// real suggestion (not review_needed) that disagrees with it — surfaced so
// an Admin can double check, never auto-corrected.
function detectConflict(existing: StoredBillingProfile | null, analysis: BillingAnalysisResult): boolean {
  if (!existing || analysis.suggestedMethod === 'review_needed') return false;
  if (existing.billingMethod !== analysis.suggestedMethod) return true;
  if (analysis.suggestedMethod === 'flat_monthly') return existing.monthlyRateCents !== analysis.suggestedMonthlyRateCents;
  return existing.dailyRateCents !== analysis.suggestedDailyRateCents;
}

interface BillingAnalysisRow {
  customerId: string;
  customerName: string;
  hasExistingProfile: boolean;
  existingProfile: ExistingProfileSummary | null;
  suggestedMethod: BillingAnalysisResult['suggestedMethod'];
  confidence: BillingAnalysisResult['confidence'];
  suggestedMonthlyRateCents: number | null;
  suggestedDailyRateCents: number | null;
  suggestedBillingEffectiveDate: string | null;
  invoicesAnalyzed: number;
  eraInvoiceCount: number;
  reasons: string[];
  evidence: string[];
  conflictsWithExisting: boolean;
}

async function analyzeBillingForCustomers(env: Env, connectionId: string, realmId: string, customers: QboCustomer[]): Promise<BillingAnalysisRow[]> {
  const [historyByCustomer, existingProfiles] = await Promise.all([getInvoiceHistoryByCustomer(env, realmId), getAllBillingProfiles(env, connectionId)]);
  const rows: BillingAnalysisRow[] = [];
  for (const cu of customers) {
    const customerId = cu.Id;
    const customerName = cu.DisplayName || cu.FullyQualifiedName;
    if (!customerId || !customerName) continue;
    const existing = existingProfiles.get(customerId) ?? null;
    const analysis = analyzeCustomerBilling(historyByCustomer.get(customerId) ?? []);
    rows.push({
      customerId,
      customerName,
      hasExistingProfile: Boolean(existing),
      existingProfile: existing ? toExistingProfileSummary(existing) : null,
      suggestedMethod: analysis.suggestedMethod,
      confidence: analysis.confidence,
      suggestedMonthlyRateCents: analysis.suggestedMonthlyRateCents,
      suggestedDailyRateCents: analysis.suggestedDailyRateCents,
      suggestedBillingEffectiveDate: analysis.suggestedBillingEffectiveDate,
      invoicesAnalyzed: analysis.invoicesAnalyzed,
      eraInvoiceCount: analysis.eraInvoiceCount,
      reasons: analysis.reasons,
      evidence: analysis.evidence,
      conflictsWithExisting: detectConflict(existing, analysis)
    });
  }
  return rows;
}

internalRoutes.post('/billing-analysis/run', requireServicePermission('finance.billingProfile.manage'), async c => {
  const scope = await requireConnectedRealm(c);
  if (!scope) return c.json({ error: 'QuickBooks is not connected', reconnectionRequired: true }, 503);
  const { realmId, connectionId } = scope;
  try {
    const custData = await qbQuery(c.env, realmId, 'SELECT * FROM Customer WHERE Active = true MAXRESULTS 100');
    const customers = (custData.QueryResponse?.Customer ?? []) as QboCustomer[];
    const results = await analyzeBillingForCustomers(c.env, connectionId, realmId, customers);
    const summary = {
      totalCustomers: results.length,
      flatMonthly: results.filter(r => r.suggestedMethod === 'flat_monthly').length,
      dailyRate: results.filter(r => r.suggestedMethod === 'daily_rate').length,
      reviewNeeded: results.filter(r => r.suggestedMethod === 'review_needed').length,
      alreadyConfigured: results.filter(r => r.hasExistingProfile).length
    };
    return c.json({ results, summary });
  } catch (e) {
    return c.json(handleQboError(e, 'billing-analysis/run'), 502);
  }
});

internalRoutes.post('/billing-analysis/bulk-apply', requireServicePermission('finance.billingProfile.manage'), async c => {
  const scope = await requireConnectedRealm(c);
  if (!scope) return c.json({ error: 'QuickBooks is not connected', reconnectionRequired: true }, 503);
  const { realmId, connectionId } = scope;
  const assertion = c.get('serviceAssertion')!;
  try {
    const body = (await c.req.json().catch(() => null)) as { customerIds?: unknown } | null;
    if (!body || !Array.isArray(body.customerIds)) return c.json({ error: 'customerIds must be an array' }, 400);
    const requestedIds = body.customerIds.filter((id): id is string => typeof id === 'string' && id.length > 0);
    if (requestedIds.length === 0 || requestedIds.length > 200) {
      return c.json({ error: 'customerIds must contain 1-200 string customer ids' }, 400);
    }

    const custData = await qbQuery(c.env, realmId, 'SELECT * FROM Customer WHERE Active = true MAXRESULTS 100');
    const customers = (custData.QueryResponse?.Customer ?? []) as QboCustomer[];
    const requestedSet = new Set(requestedIds);
    const relevantCustomers = customers.filter(cu => cu.Id && requestedSet.has(cu.Id));

    // Re-runs the full analysis fresh for exactly the requested customers —
    // never trusts a client-supplied confidence/method/rate, exactly like
    // /invoices/create never trusts a client-supplied "already invoiced"
    // flag. Only a suggestion this route itself just computed as High
    // confidence, for a customer with no existing profile, is ever written.
    const rows = await analyzeBillingForCustomers(c.env, connectionId, realmId, relevantCustomers);
    const rowById = new Map(rows.map(r => [r.customerId, r]));

    const applied: { customerId: string; customerName: string; billingMethod: BillingMethod; monthlyRateCents: number | null; dailyRateCents: number | null; billingEffectiveDate: string | null }[] = [];
    const skipped: { customerId: string; customerName: string; reason: string }[] = [];

    for (const id of requestedIds) {
      const row = rowById.get(id);
      if (!row) {
        skipped.push({ customerId: id, customerName: 'Unknown', reason: 'Customer not found or not active' });
        continue;
      }
      if (row.hasExistingProfile) {
        skipped.push({ customerId: id, customerName: row.customerName, reason: 'Already has a configured billing profile — not overwritten' });
        continue;
      }
      if (row.confidence !== 'high' || row.suggestedMethod === 'review_needed') {
        skipped.push({ customerId: id, customerName: row.customerName, reason: 'Suggestion is not High confidence' });
        continue;
      }

      const input: BillingProfileInput = {
        billingMethod: row.suggestedMethod,
        monthlyRateCents: row.suggestedMonthlyRateCents,
        dailyRateCents: row.suggestedDailyRateCents,
        moveInDate: null, // never fabricated — billingEffectiveDate carries the evidence-derived date instead
        moveOutDate: null,
        billingEffectiveDate: row.suggestedBillingEffectiveDate
      };
      const after = await upsertBillingProfile(c.env, connectionId, id, input, assertion.sub);
      await recordAuditEvent(c.env, {
        actor: null,
        action: 'finance_billing_profile_updated',
        target: id,
        metadata: {
          callerEmail: assertion.sub,
          source: 'bulk_analysis',
          before: null,
          after: {
            billingMethod: after.billingMethod,
            monthlyRateCents: after.monthlyRateCents,
            dailyRateCents: after.dailyRateCents,
            moveInDate: after.moveInDate,
            moveOutDate: after.moveOutDate,
            billingEffectiveDate: after.billingEffectiveDate
          }
        }
      });
      applied.push({
        customerId: id,
        customerName: row.customerName,
        billingMethod: after.billingMethod,
        monthlyRateCents: after.monthlyRateCents,
        dailyRateCents: after.dailyRateCents,
        billingEffectiveDate: after.billingEffectiveDate
      });
    }

    await recordAuditEvent(c.env, {
      actor: null,
      action: 'finance_billing_profile_bulk_applied',
      metadata: { callerEmail: assertion.sub, requested: requestedIds.length, applied: applied.length, skipped: skipped.length }
    });

    return c.json({ applied, skipped });
  } catch (e) {
    return c.json(handleQboError(e, 'billing-analysis/bulk-apply'), 502);
  }
});

// ---------------------------------------------------------------------------
// Invoices
// ---------------------------------------------------------------------------

internalRoutes.get('/invoices', requireServicePermission('finance.invoices.view'), async c => {
  const scope = await requireConnectedRealm(c);
  if (!scope) return c.json({ error: 'QuickBooks is not connected', reconnectionRequired: true }, 503);
  const { realmId } = scope;

  // Every filter is allowlisted/validated by buildInvoiceQuery() itself —
  // nothing here is concatenated into the query string directly. An
  // unrecognized/malformed filter is a 400, not a silently-ignored no-op or
  // (as it was before this fix) a `WHERE 1=1` placeholder that made even
  // the *unfiltered* case fail against Intuit's actual QBQL parser.
  const filters: InvoiceQueryFilters = {};
  const status = c.req.query('status');
  const customerId = c.req.query('customerId');
  if (customerId) filters.customerId = customerId;
  // Passed through as-is (including an invalid value) — buildInvoiceQuery
  // is the single source of truth for what counts as a valid status.
  if (status) filters.status = status as InvoiceQueryFilters['status'];
  const hadFilters = Object.keys(filters).length > 0;

  let query: string;
  try {
    query = buildInvoiceQuery(filters);
  } catch (err) {
    if (err instanceof InvalidQueryFilterError) return c.json({ error: err.message }, 400);
    throw err;
  }

  try {
    const data = await qbQuery(c.env, realmId, query);
    const invoices = (data.QueryResponse?.Invoice ?? []) as QboInvoice[];
    return c.json({
      invoices: invoices.map(inv => ({
        id: inv.Id,
        docNumber: inv.DocNumber || null,
        customerId: inv.CustomerRef?.value || null,
        customerName: inv.CustomerRef?.name || 'Unknown',
        txnDate: inv.TxnDate || null,
        dueDate: inv.DueDate || null,
        totalAmt: Number(inv.TotalAmt ?? 0),
        balance: Number(inv.Balance ?? 0)
      }))
    });
  } catch (e) {
    return c.json(handleQboError(e, 'invoices', { entity: 'Invoice', hadFilters }), 502);
  }
});

internalRoutes.get('/invoices/:id', requireServicePermission('finance.invoices.view'), async c => {
  const scope = await requireConnectedRealm(c);
  if (!scope) return c.json({ error: 'QuickBooks is not connected', reconnectionRequired: true }, 503);
  const { realmId } = scope;
  try {
    const id = c.req.param('id');
    const data = await qbQuery(c.env, realmId, `SELECT * FROM Invoice WHERE Id = '${id}'`);
    const invoice = (data.QueryResponse?.Invoice ?? [])[0] as QboInvoice | undefined;
    if (!invoice) return c.json({ error: 'Invoice not found' }, 404);
    return c.json({
      invoice: {
        id: invoice.Id,
        docNumber: invoice.DocNumber || null,
        customerId: invoice.CustomerRef?.value || null,
        customerName: invoice.CustomerRef?.name || 'Unknown',
        txnDate: invoice.TxnDate || null,
        dueDate: invoice.DueDate || null,
        totalAmt: Number(invoice.TotalAmt ?? 0),
        balance: Number(invoice.Balance ?? 0)
      }
    });
  } catch (e) {
    return c.json(handleQboError(e, 'invoices/:id'), 502);
  }
});

// Builds this month's rate lookup keyed by *customer ID*, not display name.
// The old implementation (still used for the chat assistant's "rate" line,
// see getResidentRates() in qboApi.ts) keys by name, which is fine for a
// human-readable chat summary but is the wrong key for anything that
// creates real invoices: two customers can share/collide on a display name
// in QuickBooks, and keying by name risks silently attaching one
// customer's most-recent-invoice amount to a different customer's proposed
// invoice. Keying by CustomerRef.value (the actual QuickBooks customer ID)
// removes that failure mode entirely for the money-moving path.
async function getResidentRatesByCustomerId(env: Env, realmId: string): Promise<Map<string, number>> {
  const data = await qbQuery(env, realmId, 'SELECT * FROM Invoice ORDER BY TxnDate DESC MAXRESULTS 200');
  const invoices = (data.QueryResponse?.Invoice ?? []) as QboInvoice[];
  const ratesCents = new Map<string, number>();
  for (const inv of invoices) {
    const customerId = inv.CustomerRef?.value;
    if (customerId && !ratesCents.has(customerId)) {
      ratesCents.set(customerId, dollarsToCents(Number(inv.TotalAmt ?? 0)));
    }
  }
  return ratesCents;
}

async function getInvoicedCustomerIdsThisMonth(env: Env, realmId: string): Promise<Set<string>> {
  const today = new Date();
  const firstDay = new Date(today.getFullYear(), today.getMonth(), 1).toISOString().split('T')[0];
  const lastDay = new Date(today.getFullYear(), today.getMonth() + 1, 0).toISOString().split('T')[0];
  const existingData = await qbQuery(env, realmId, `SELECT * FROM Invoice WHERE TxnDate >= '${firstDay}' AND TxnDate <= '${lastDay}' MAXRESULTS 100`);
  const existingInvoices = (existingData.QueryResponse?.Invoice ?? []) as QboInvoice[];
  return new Set(existingInvoices.map(inv => inv.CustomerRef?.value).filter((v): v is string => Boolean(v)));
}

// How long a prepared batch's preparationId stays valid for /invoices/create
// to confirm — long enough for an Admin to review the preview and click
// Confirm, short enough that a stale batch can't be replayed much later
// against QuickBooks state that's since changed.
const INVOICE_PREPARATION_TTL_MS = 10 * 60 * 1000; // 10 minutes

// Normalized preview schema — see MiCasaCRM-workers financeService.ts's
// normalizePreview(), which independently recomputes every total below
// rather than trusting this response as-is. This route's own `summary` and
// `verification` are a courtesy (and let this route's own regression tests
// assert on them directly); the CRM never treats them as authoritative.
internalRoutes.post('/invoices/prepare', requireServicePermission('finance.invoices.manage'), async c => {
  const scope = await requireConnectedRealm(c);
  if (!scope) return c.json({ error: 'QuickBooks is not connected', reconnectionRequired: true }, 503);
  const { realmId, connectionId } = scope;
  const assertion = c.get('serviceAssertion')!;
  try {
    const today = new Date();
    const billingPeriod = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}`;
    const invoiceDate = new Date(today.getFullYear(), today.getMonth(), 20).toISOString().split('T')[0]!;
    const dueDate = new Date(today.getFullYear(), today.getMonth() + 1, 1).toISOString().split('T')[0]!;
    const calculationPeriod = currentBillingPeriod(today);

    const [custData, invoicedCustomerIds, ratesCents, billingProfiles] = await Promise.all([
      qbQuery(c.env, realmId, 'SELECT * FROM Customer WHERE Active = true MAXRESULTS 100'),
      getInvoicedCustomerIdsThisMonth(c.env, realmId),
      getResidentRatesByCustomerId(c.env, realmId),
      getAllBillingProfiles(c.env, connectionId)
    ]);

    const customers = (custData.QueryResponse?.Customer ?? []) as QboCustomer[];

    const proposed: {
      customerId: string;
      customerName: string;
      amount: number;
      invoiceDate: string;
      dueDate: string;
      billingMethod: BillingMethod | 'legacy_flat';
      qty: number | null;
      unitPrice: number | null;
      description: string | null;
      billablePeriod: { start: string; end: string } | null;
      warning?: string;
    }[] = [];
    const skipped: { customerName: string; reason: string }[] = [];
    const errors: string[] = [];
    const seenCustomerIds = new Set<string>();

    for (const cu of customers) {
      const customerName = cu.DisplayName || cu.FullyQualifiedName;
      const customerId = cu.Id;
      if (!customerName || !customerId) continue; // not a resolvable billing record — not proposed, not skipped

      if (invoicedCustomerIds.has(customerId)) {
        skipped.push({ customerName, reason: 'Already invoiced this month' });
        continue;
      }
      if (seenCustomerIds.has(customerId)) {
        errors.push(`Duplicate customer ${customerName} returned by QuickBooks — duplicate-period detection is uncertain.`);
        continue;
      }

      const profile = billingProfiles.get(customerId) ?? null;

      if (profile) {
        // Explicitly configured billing profile — this is the only
        // calculation path that ever runs; the legacy last-invoice-amount
        // lookup below is never consulted once a customer has a profile.
        const outcome = calculateInvoiceLine(profile, calculationPeriod);
        if (outcome.status === 'ready') {
          seenCustomerIds.add(customerId);
          proposed.push({
            customerId,
            customerName,
            amount: centsToDollars(outcome.calculation.amountCents),
            invoiceDate,
            dueDate,
            billingMethod: outcome.calculation.billingMethod,
            qty: outcome.calculation.qty,
            unitPrice: outcome.calculation.unitPriceCents !== null ? centsToDollars(outcome.calculation.unitPriceCents) : null,
            description: outcome.calculation.description,
            billablePeriod: outcome.calculation.billablePeriod
          });
        } else if (outcome.status === 'excluded') {
          skipped.push({ customerName, reason: outcome.reason });
        } else {
          skipped.push({ customerName, reason: `Needs billing review: ${outcome.reason}` });
        }
        continue;
      }

      // No billing profile configured for this customer at all — fall back
      // to the pre-existing "copy the most recent invoice amount forward"
      // behavior exactly as before, so nothing changes for any resident an
      // Admin hasn't explicitly migrated to a billing profile yet.
      const rateCents = ratesCents.get(customerId);
      if (rateCents === undefined) {
        skipped.push({ customerName, reason: 'Needs billing review: No billing profile or invoice history found' });
        continue;
      }
      if (!Number.isFinite(rateCents) || rateCents <= 0) {
        skipped.push({ customerName, reason: 'Invalid billing amount' });
        continue;
      }
      seenCustomerIds.add(customerId);
      proposed.push({
        customerId,
        customerName,
        amount: centsToDollars(rateCents),
        invoiceDate,
        dueDate,
        billingMethod: 'legacy_flat',
        qty: null,
        unitPrice: null,
        description: null,
        billablePeriod: null,
        warning: 'No billing profile configured — using amount from most recent invoice'
      });
    }

    const proposedTotalCents = sumCents(proposed.map(p => dollarsToCents(p.amount)));
    const summary = { proposedCount: proposed.length, proposedTotal: centsToDollars(proposedTotalCents), skippedCount: skipped.length };
    const verification = { valid: errors.length === 0, errors };

    // Binds this batch to the exact connection + content it was computed
    // for, so /invoices/create can refuse a preview array that's been
    // resubmitted under a different company or edited outside this
    // response (Stage 3 — see migrations/0013_invoice_preparation.sql).
    // Never trust that a client-round-tripped connectionId/preview array
    // still matches what was actually prepared here.
    const preparationId = crypto.randomUUID();
    const now = Date.now();
    const verificationHash = await payloadHashFor({ connectionId, billingPeriod, proposed });
    await c.env.DB.prepare(
      `INSERT INTO invoice_preparation (preparation_id, connection_id, billing_period, created_by, created_at, expires_at, verification_hash) VALUES (?, ?, ?, ?, ?, ?, ?)`
    )
      .bind(preparationId, connectionId, billingPeriod, assertion.sub, now, now + INVOICE_PREPARATION_TTL_MS, verificationHash)
      .run();

    return c.json({ preparationId, billingPeriod, proposed, skipped, summary, verification });
  } catch (e) {
    return c.json(handleQboError(e, 'invoices/prepare'), 502);
  }
});

function isPositiveIntLike(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && Number.isInteger(value) && value > 0;
}

internalRoutes.post('/invoices/create', requireServicePermission('finance.invoices.manage'), async c => {
  const scope = await requireConnectedRealm(c);
  if (!scope) return c.json({ error: 'QuickBooks is not connected', reconnectionRequired: true }, 503);
  const { realmId, connectionId } = scope;
  const assertion = c.get('serviceAssertion')!;
  try {
    const body = (await c.req.json()) as {
      confirm?: unknown;
      idempotencyKey?: unknown;
      preparationId?: unknown;
      preview?: {
        customerId?: string;
        customerName?: string;
        amount?: number;
        invoiceDate?: string;
        dueDate?: string;
        billingMethod?: BillingMethod | 'legacy_flat';
        qty?: number | null;
        unitPrice?: number | null;
        description?: string | null;
      }[];
    };
    if (body.confirm !== true) return c.json({ error: 'confirm:true is required' }, 400);
    if (typeof body.idempotencyKey !== 'string' || !body.idempotencyKey) return c.json({ error: 'idempotencyKey is required' }, 400);
    if (typeof body.preparationId !== 'string' || !body.preparationId) return c.json({ error: 'preparationId is required' }, 400);
    const preview = Array.isArray(body.preview) ? body.preview : [];

    // Binds this confirmation back to the exact /invoices/prepare batch it
    // claims to come from (Stage 3 — see migrations/0013_invoice_preparation.sql).
    // Nothing here trusts the request's own connectionId/preview content
    // until it's been checked against what was actually prepared: a batch
    // prepared for one company can never be confirmed against another,
    // even if both happen to have a customer with the same QuickBooks id.
    const prep = await c.env.DB.prepare(`SELECT * FROM invoice_preparation WHERE preparation_id = ?`)
      .bind(body.preparationId)
      .first<{ connection_id: string; billing_period: string; expires_at: number; verification_hash: string; used_at: number | null }>();
    if (!prep) return c.json({ error: 'Invalid or expired invoice preparation. Please re-run Prepare Invoices.' }, 400);
    if (prep.used_at) return c.json({ error: 'This invoice batch has already been confirmed.' }, 400);
    if (prep.expires_at < Date.now()) return c.json({ error: 'This invoice batch has expired. Please re-run Prepare Invoices.' }, 400);
    if (prep.connection_id !== connectionId) {
      return c.json({ error: 'This invoice batch was prepared for a different QuickBooks company.' }, 400);
    }
    const expectedHash = await payloadHashFor({ connectionId: prep.connection_id, billingPeriod: prep.billing_period, proposed: preview });
    if (expectedHash !== prep.verification_hash) {
      return c.json({ error: 'The submitted invoices do not match the prepared batch. Please re-run Prepare Invoices.' }, 400);
    }
    const claim = await c.env.DB.prepare(`UPDATE invoice_preparation SET used_at = ? WHERE preparation_id = ? AND used_at IS NULL`)
      .bind(Date.now(), body.preparationId)
      .run();
    if ((claim.meta.changes ?? 0) === 0) return c.json({ error: 'This invoice batch has already been confirmed.' }, 400);

    // Re-verify against QuickBooks state fetched right now — never trust a
    // client-round-tripped "already invoiced" flag, which may be stale by
    // the time Confirm is clicked (a second staff member's batch, or simply
    // time passing between preview and confirm).
    const [invoicedCustomerIds, itemData] = await Promise.all([
      getInvoicedCustomerIdsThisMonth(c.env, realmId),
      qbQuery(c.env, realmId, "SELECT * FROM Item WHERE Type = 'Service' MAXRESULTS 50")
    ]);
    const items = (itemData.QueryResponse?.Item ?? []) as { Id: string; Name: string }[];
    const roomItem = items.find(i => /room|board|care|resident/i.test(i.Name)) || items[0];

    const results: { name: string; status: string; reason?: string; invoiceId?: string; amount?: number }[] = [];
    const seenInBatch = new Set<string>();
    for (const r of preview) {
      const name = r.customerName || 'Unknown';
      if (!r.customerId) { results.push({ name, status: 'skipped', reason: 'Customer not found in QuickBooks' }); continue; }
      if (invoicedCustomerIds.has(r.customerId)) { results.push({ name, status: 'skipped', reason: 'Already invoiced this month' }); continue; }
      if (seenInBatch.has(r.customerId)) { results.push({ name, status: 'skipped', reason: 'Duplicate entry in this batch' }); continue; }
      if (typeof r.amount !== 'number' || !Number.isFinite(r.amount) || r.amount <= 0) { results.push({ name, status: 'skipped', reason: 'Invalid amount' }); continue; }
      if (!r.invoiceDate || !r.dueDate) { results.push({ name, status: 'skipped', reason: 'Missing invoice or due date' }); continue; }

      const isDailyRate = r.billingMethod === 'daily_rate';
      let qty = 1;
      let unitPrice = r.amount;
      if (isDailyRate) {
        if (!isPositiveIntLike(r.qty) || typeof r.unitPrice !== 'number' || !Number.isFinite(r.unitPrice) || r.unitPrice <= 0) {
          results.push({ name, status: 'skipped', reason: 'Invalid daily-rate calculation (missing qty/unitPrice)' });
          continue;
        }
        // Amount = Qty x UnitPrice must hold exactly (checked in cents to
        // avoid any floating-point comparison surprises) — never send QBO
        // a lump sum whose Qty/UnitPrice don't actually derive it.
        if (dollarsToCents(r.qty! * r.unitPrice) !== dollarsToCents(r.amount)) {
          results.push({ name, status: 'skipped', reason: 'Invalid daily-rate calculation (amount does not equal qty × unitPrice)' });
          continue;
        }
        qty = r.qty!;
        unitPrice = r.unitPrice;
      }

      seenInBatch.add(r.customerId);
      try {
        const lineDetail: Record<string, unknown> = {
          Amount: r.amount,
          DetailType: 'SalesItemLineDetail',
          SalesItemLineDetail: { ItemRef: roomItem ? { value: roomItem.Id, name: roomItem.Name } : { value: '1', name: 'Services' }, Qty: qty, UnitPrice: unitPrice }
        };
        if (r.description) lineDetail.Description = r.description;
        const result = await qbCreate(c.env, realmId, 'invoice', {
          Line: [lineDetail],
          CustomerRef: { value: r.customerId },
          TxnDate: r.invoiceDate,
          DueDate: r.dueDate
        });
        results.push({ name, status: 'created', invoiceId: result.Invoice?.Id, amount: r.amount });
        invoicedCustomerIds.add(r.customerId);
      } catch (e) {
        results.push({ name, status: 'error', reason: e instanceof Error ? e.message : 'Unknown error' });
      }
    }

    const created = results.filter(r => r.status === 'created');
    const totalCents = sumCents(created.map(r => dollarsToCents(r.amount ?? 0)));
    const total = centsToDollars(totalCents);

    await recordAuditEvent(c.env, {
      actor: null,
      action: 'finance_invoice_created',
      target: body.idempotencyKey,
      metadata: { callerEmail: assertion.sub, created: created.length, total }
    });

    return c.json({ results, created: created.length, total });
  } catch (e) {
    return c.json(handleQboError(e, 'invoices/create'), 502);
  }
});

// Internal-task-only, by explicit decision — does not send a customer-facing
// email. Creates an audit trail; the CRM creates its own follow-up task for
// staff to act on from the response.
internalRoutes.post('/invoices/:id/remind', requireServicePermission('finance.invoices.remind'), async c => {
  const assertion = c.get('serviceAssertion')!;
  await recordAuditEvent(c.env, {
    actor: null,
    action: 'finance_invoice_reminder_requested',
    target: c.req.param('id'),
    metadata: { callerEmail: assertion.sub }
  });
  return c.json({ acknowledged: true });
});

// ---------------------------------------------------------------------------
// Payments — prepare -> confirm (mints a short-lived single-use token) ->
// record (consumes it). Prevents a retried network request from double-
// recording the same payment.
// ---------------------------------------------------------------------------

const ACTION_TOKEN_TTL_MS = 2 * 60 * 1000; // 2 minutes

async function payloadHashFor(payload: unknown): Promise<string> {
  return sha256Hex(JSON.stringify(payload));
}

internalRoutes.post('/payments/prepare', requireServicePermission('finance.payments.view'), async c => {
  const scope = await requireConnectedRealm(c);
  if (!scope) return c.json({ error: 'QuickBooks is not connected', reconnectionRequired: true }, 503);
  const { realmId } = scope;
  try {
    const { customerName, amount } = (await c.req.json()) as { customerName: string; amount?: number | null };
    const custData = await qbQuery(c.env, realmId, 'SELECT * FROM Customer WHERE Active = true MAXRESULTS 100');
    const customers = (custData.QueryResponse?.Customer ?? []) as QboCustomer[];
    const customer = customers.find(cu => {
      const name = (cu.DisplayName || cu.FullyQualifiedName || '').toLowerCase();
      return name.includes(customerName.toLowerCase()) || customerName.toLowerCase().includes(name);
    });
    if (!customer) return c.json({ found: false, message: `No customer found matching "${customerName}"` });

    const invData = await qbQuery(c.env, realmId, `SELECT * FROM Invoice WHERE CustomerRef = '${customer.Id}' AND Balance > '0' ORDER BY TxnDate DESC MAXRESULTS 1`);
    const invoices = (invData.QueryResponse?.Invoice ?? []) as QboInvoice[];
    if (invoices.length === 0) return c.json({ found: false, message: `No open invoice found for ${customer.DisplayName}` });

    const invoice = invoices[0]!;
    const today = new Date().toISOString().split('T')[0];
    return c.json({
      found: true,
      customerId: customer.Id,
      customerName: customer.DisplayName,
      invoiceId: invoice.Id,
      invoiceNumber: invoice.DocNumber,
      invoiceAmount: Number(invoice.TotalAmt),
      invoiceBalance: Number(invoice.Balance),
      paymentAmount: amount || Number(invoice.Balance),
      paymentDate: today
    });
  } catch (e) {
    return c.json(handleQboError(e, 'payments/prepare'), 502);
  }
});

internalRoutes.post('/payments/confirm', requireServicePermission('finance.payments.manage'), async c => {
  // Resolves and binds a connection at confirm time — previously this
  // route resolved no connection at all, so a token minted here carried no
  // record of which company it was for. Since customer/invoice ids are
  // small per-company integers (not globally unique — see
  // docs/CUSTOMER_MAPPING.md), that made a token confirmed under one
  // company replayable against another at /payments/record time whenever
  // both happen to have matching ids. See migrations/0012_action_tokens_scope.sql.
  const scope = await requireConnectedRealm(c);
  if (!scope) return c.json({ error: 'QuickBooks is not connected', reconnectionRequired: true }, 503);
  const assertion = c.get('serviceAssertion')!;
  const body = (await c.req.json()) as { customerId?: unknown; invoiceId?: unknown; paymentAmount?: unknown; paymentDate?: unknown };
  if (typeof body.customerId !== 'string' || typeof body.invoiceId !== 'string' || typeof body.paymentAmount !== 'number' || typeof body.paymentDate !== 'string') {
    return c.json({ error: 'customerId, invoiceId, paymentAmount, and paymentDate are required' }, 400);
  }
  const payload = { customerId: body.customerId, invoiceId: body.invoiceId, paymentAmount: body.paymentAmount, paymentDate: body.paymentDate };
  const token = randomToken(32);
  const tokenHash = await sha256Hex(token);
  const payloadHash = await payloadHashFor(payload);
  const now = Date.now();

  await c.env.DB.prepare(
    `INSERT INTO internal_action_tokens (token_hash, action, payload_hash, created_by, created_at, expires_at, connection_id) VALUES (?, 'record_payment', ?, ?, ?, ?, ?)`
  ).bind(tokenHash, payloadHash, assertion.sub, now, now + ACTION_TOKEN_TTL_MS, scope.connectionId).run();

  return c.json({ token, expiresInSeconds: ACTION_TOKEN_TTL_MS / 1000, ...payload });
});

internalRoutes.post('/payments/record', requireServicePermission('finance.payments.manage'), async c => {
  const scope = await requireConnectedRealm(c);
  if (!scope) return c.json({ error: 'QuickBooks is not connected', reconnectionRequired: true }, 503);
  const { realmId, connectionId } = scope;
  const assertion = c.get('serviceAssertion')!;

  const body = (await c.req.json()) as { token?: unknown; customerId?: unknown; invoiceId?: unknown; paymentAmount?: unknown; paymentDate?: unknown };
  if (typeof body.token !== 'string' || !body.token) return c.json({ error: 'token is required' }, 400);
  if (typeof body.customerId !== 'string' || typeof body.invoiceId !== 'string' || typeof body.paymentAmount !== 'number' || typeof body.paymentDate !== 'string') {
    return c.json({ error: 'customerId, invoiceId, paymentAmount, and paymentDate are required' }, 400);
  }
  const payload = { customerId: body.customerId, invoiceId: body.invoiceId, paymentAmount: body.paymentAmount, paymentDate: body.paymentDate };

  const tokenHash = await sha256Hex(body.token);
  const row = await c.env.DB.prepare(`SELECT * FROM internal_action_tokens WHERE token_hash = ?`).bind(tokenHash).first<{
    action: string; payload_hash: string; expires_at: number; used_at: number | null; connection_id: string | null;
  }>();
  if (!row) return c.json({ error: 'Invalid or expired confirmation token' }, 404);
  if (row.action !== 'record_payment') return c.json({ error: 'Invalid or expired confirmation token' }, 404);
  if (row.used_at) return c.json({ error: 'Invalid or expired confirmation token' }, 404);
  if (row.expires_at < Date.now()) return c.json({ error: 'Invalid or expired confirmation token' }, 404);
  // The connection resolved for THIS record request must be the exact one
  // the token was confirmed under — never a different company, even one
  // that happens to have a customer/invoice with matching ids. Left
  // unenforced only for tokens confirmed before migration 0012 shipped
  // (connection_id is null on those legacy rows, which can only exist
  // during the single-connection era this null represents).
  if (row.connection_id !== null && row.connection_id !== connectionId) {
    return c.json({ error: 'Confirmation token was issued for a different QuickBooks company' }, 400);
  }
  const expectedHash = await payloadHashFor(payload);
  if (expectedHash !== row.payload_hash) return c.json({ error: 'Confirmation token does not match the submitted payment' }, 400);

  const claim = await c.env.DB.prepare(`UPDATE internal_action_tokens SET used_at = ? WHERE token_hash = ? AND used_at IS NULL`)
    .bind(Date.now(), tokenHash).run();
  if ((claim.meta.changes ?? 0) === 0) return c.json({ error: 'Confirmation token was already used' }, 404);

  try {
    const result = await qbCreate(c.env, realmId, 'payment', {
      CustomerRef: { value: payload.customerId },
      TotalAmt: payload.paymentAmount,
      TxnDate: payload.paymentDate,
      Line: [{ Amount: payload.paymentAmount, LinkedTxn: [{ TxnId: payload.invoiceId, TxnType: 'Invoice' }] }]
    });

    await recordAuditEvent(c.env, {
      actor: null,
      action: 'finance_payment_recorded',
      target: result.Payment?.Id,
      metadata: { callerEmail: assertion.sub, customerId: payload.customerId, invoiceId: payload.invoiceId, amount: payload.paymentAmount }
    });

    return c.json({ success: true, paymentId: result.Payment?.Id, amount: payload.paymentAmount });
  } catch (e) {
    return c.json(handleQboError(e, 'payments/record'), 502);
  }
});

// ---------------------------------------------------------------------------
// OAuth — the CRM-initiated branch. QuickBooks Companion's own standalone
// /api/qbo/connect|callback (src/routes/qbo.ts) is unchanged; this only adds
// a second, service-assertion-gated way to MINT the state that callback
// already knows how to recognize (the 'svc:' prefix branch there).
// ---------------------------------------------------------------------------

// connectionId/accountingEntityId are optional so this route keeps working
// unchanged for any caller that doesn't send them (none exist today, but
// this mirrors the same additive-not-breaking discipline as
// requireConnectedRealm above). When present, they're carried through the
// opaque, server-side oauth_state row (never trusted back off the client)
// so the callback in src/routes/qbo.ts knows which CRM accounting entity
// this connection attempt belongs to and can detect a duplicate-realm
// connect (Part 10) before ever touching qbo_connections.
internalRoutes.post('/oauth/authorize-url', requireServicePermission('finance.oauth.connect'), async c => {
  if (!c.env.INTUIT_CLIENT_ID || !c.env.INTUIT_CLIENT_SECRET) {
    return c.json({ status: 'not_configured' });
  }
  const assertion = c.get('serviceAssertion')!;
  const body = await c.req.json().catch(() => ({})) as { connectionId?: unknown; accountingEntityId?: unknown; returnUrl?: unknown };
  const connectionId = typeof body.connectionId === 'string' && body.connectionId ? body.connectionId : undefined;
  const externalConnectionKey = typeof body.accountingEntityId === 'string' && body.accountingEntityId ? body.accountingEntityId : undefined;
  const returnUrl = typeof body.returnUrl === 'string' && body.returnUrl ? body.returnUrl : undefined;

  const state = await createOAuthState(c.env, `svc:${assertion.sub}`, { connectionId, externalConnectionKey, returnUrl });
  const redirectUri = `${getBaseUrl(c)}/api/qbo/callback`;
  const url = buildAuthorizeUrl(c.env, redirectUri, state);
  // Flat { status, url } — unchanged shape. MiCasaCRM's existing
  // financeClient.ts/finance.js Settings-tab "Connect QuickBooks" button
  // already relays this exact response today (res.data.url); nesting it
  // under a new `data` key here would silently break that live code path.
  return c.json({ status: 'ok', url });
});

// connectionId is optional for the same reason: omitted, this falls back
// to the old single-connection behavior (disconnect "the" connection, if
// exactly one exists) via requireConnectedRealm's own backward-compatible
// resolution — no existing caller breaks. When present, it disconnects
// exactly that connection and nothing else, per Part 22 (no cross-company
// fallback).
internalRoutes.post('/oauth/disconnect', requireServicePermission('finance.oauth.disconnect'), async c => {
  const assertion = c.get('serviceAssertion')!;
  const body = await c.req.json().catch(() => ({})) as { connectionId?: unknown };
  const connectionId = typeof body.connectionId === 'string' && body.connectionId ? body.connectionId : undefined;

  if (connectionId) {
    const disconnected = await disconnectConnectionById(c.env, connectionId);
    if (!disconnected) return c.json({ error: 'Connection not found' }, 404);
    await recordAuditEvent(c.env, { actor: null, action: 'qbo_disconnected', target: connectionId, metadata: { callerEmail: assertion.sub, connectionId } });
    return c.json({ success: true });
  }

  // Stage 3 fix: this previously called TokenRepository.getActiveRealmId()
  // directly, which picks "whichever connection was updated most recently"
  // even with 2+ connections — silently disconnecting the wrong company
  // on an ambiguous no-connectionId request, despite this route's own
  // comment above claiming it already deferred to requireConnectedRealm's
  // fail-closed resolution. It didn't; now it genuinely does.
  const scope = await requireConnectedRealm(c);
  if (!scope) return c.json({ success: true, message: 'Already disconnected.' });

  await disconnectRealm(c.env, scope.realmId);
  await recordAuditEvent(c.env, { actor: null, action: 'qbo_disconnected', target: scope.realmId, metadata: { callerEmail: assertion.sub } });
  return c.json({ success: true });
});

// --- Multi-company connection management (Admin Integrations Center) ---
// Admin-only on the CRM side (integrations.view/quickbooks.test), embedded
// here as finance.integrations.manage in the signed service assertion —
// see MiCasaCRM-workers/src/lib/permissions.ts. Never returns a token.
internalRoutes.get('/connections', requireServicePermission('finance.integrations.manage'), async c => {
  const repo = new TokenRepository(c.env);
  const connections = await repo.listConnections();
  const data = await Promise.all(
    connections.map(async conn => ({
      ...conn,
      companyName: conn.status === 'connected' ? await getCompanyInfo(c.env, conn.realmId).then(r => r.companyName).catch(() => null) : null
    }))
  );
  return c.json({ status: 'ok', data });
});

internalRoutes.get('/connections/:connectionId', requireServicePermission('finance.integrations.manage'), async c => {
  const repo = new TokenRepository(c.env);
  const summary = (await repo.listConnections()).find(conn => conn.connectionId === c.req.param('connectionId'));
  if (!summary) return c.json({ error: 'Connection not found' }, 404);
  const companyName = summary.status === 'connected' ? await getCompanyInfo(c.env, summary.realmId).then(r => r.companyName).catch(() => null) : null;
  return c.json({ status: 'ok', data: { ...summary, companyName } });
});

// Read-only CompanyInfo call — never creates/updates/deletes QuickBooks
// data (Part 19). Records a safe last_failure_at marker on the connection
// row when the call fails, so Integration Health can show "last failure"
// without ever storing the failure detail itself.
internalRoutes.post('/connections/:connectionId/test', requireServicePermission('finance.integrations.manage'), async c => {
  const connectionId = c.req.param('connectionId');
  const repo = new TokenRepository(c.env);
  const connection = await repo.getConnectionById(connectionId);
  if (!connection) return c.json({ error: 'Connection not found' }, 404);

  try {
    const { companyName } = await getCompanyInfo(c.env, connection.realmId);
    return c.json({ status: 'ok', data: { companyName, testedAt: Date.now() } });
  } catch (e) {
    await repo.recordFailure(connectionId);
    console.error('[internal ERROR] connection test failed:', e instanceof Error ? e.name : 'unknown');
    return c.json({ errorCategory: 'test_failed' }, 502);
  }
});

// ---------------------------------------------------------------------------
// Gmail OAuth — "Connect Gmail Sender". Mints the state that
// src/routes/gmailOAuthCallback.ts's public /api/gmail/oauth/callback
// recognizes (same 'svc:' prefix convention as the QBO branch above); the
// callback itself does the code exchange and token storage since it's the
// route Google's redirect actually reaches.
// ---------------------------------------------------------------------------

internalRoutes.post('/gmail/oauth/authorize-url', requireServicePermission('finance.gmail.oauth.connect'), async c => {
  if (!c.env.GMAIL_CLIENT_ID || !c.env.GMAIL_CLIENT_SECRET) {
    return c.json({ status: 'not_configured' });
  }
  const assertion = c.get('serviceAssertion')!;
  const state = await createOAuthState(c.env, `svc:${assertion.sub}`);
  const url = buildGmailAuthorizeUrl(c.env, gmailCallbackUrl(getBaseUrl(c)), state);
  return c.json({ status: 'ok', url });
});

internalRoutes.post('/gmail/oauth/disconnect', requireServicePermission('finance.gmail.oauth.disconnect'), async c => {
  const assertion = c.get('serviceAssertion')!;
  const repo = new GmailTokenRepository(c.env);
  const senderEmail = await repo.getActiveSenderEmail();
  if (!senderEmail) return c.json({ success: true, message: 'Already disconnected.' });

  const connection = await repo.getConnection(senderEmail).catch(() => null);
  if (connection) await revokeGmailToken(connection.bundle.refresh_token);
  await repo.deleteConnection(senderEmail);
  await recordAuditEvent(c.env, { actor: null, action: 'gmail_sender_disconnected', target: senderEmail, metadata: { callerEmail: assertion.sub, senderEmail } });
  return c.json({ success: true });
});

// ---------------------------------------------------------------------------
// Finance Assistant (Groq chat) — ported from src/routes/chat.ts. Unlike the
// staff-facing version, the system prompt is never accepted from the caller
// (only a closed `promptVariant` enum) — the actual prompt text is built
// server-side, since this now crosses a service-assertion trust boundary
// rather than staying inside one same-origin session.
// ---------------------------------------------------------------------------

const FINANCE_ASSISTANT_PROMPT = [
  'You are the Mi Casa Finance Assistant, embedded in the Mi Casa CRM.',
  'You help staff understand resident billing, invoices, and payments in QuickBooks.',
  'Be concise and factual. Never invent dollar amounts, dates, or customer names not present in the data below.',
  'If asked to take an action (create an invoice, record a payment, add a resident), say the staff member should use the Finance pages\' own prepare/confirm flow — you cannot perform actions directly.'
].join(' ');

const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];
const INVOICE_KEYWORDS = ['create invoice', 'make invoice', 'invoices for', 'monthly invoices', 'bill residents'];
const PAYMENT_KEYWORDS = ['record payment', 'record a payment', 'received payment', 'payment from', 'payment for', 'log payment'];
const RESIDENT_KEYWORDS = ['add resident', 'new resident', 'add client', 'move in'];
const OVERDUE_KEYWORDS = ['overdue', 'unpaid', 'who owes', 'outstanding'];
const MAX_MESSAGE_LENGTH = 4000;
const MAX_MESSAGES = 50;
const VALID_ROLES = new Set(['user', 'assistant']); // never 'system' — the caller can't inject one

function validateChatRequest(body: unknown): { ok: true; messages: ChatMessage[] } | { ok: false; error: string } {
  if (typeof body !== 'object' || body === null) return { ok: false, error: 'Request body must be a JSON object.' };
  const { messages, promptVariant } = body as Record<string, unknown>;
  if (promptVariant !== 'finance-assistant') return { ok: false, error: 'Invalid or missing "promptVariant".' };
  if (!Array.isArray(messages) || messages.length === 0) return { ok: false, error: 'Missing or empty "messages" array.' };
  if (messages.length > MAX_MESSAGES) return { ok: false, error: `Too many messages (max ${MAX_MESSAGES}).` };
  for (const m of messages) {
    if (typeof m !== 'object' || m === null) return { ok: false, error: 'Each message must be an object.' };
    const { role, content } = m as Record<string, unknown>;
    if (typeof role !== 'string' || !VALID_ROLES.has(role)) return { ok: false, error: 'Each message must have role "user" or "assistant".' };
    if (typeof content !== 'string' || content.length === 0 || content.length > MAX_MESSAGE_LENGTH) {
      return { ok: false, error: `Each message needs non-empty content under ${MAX_MESSAGE_LENGTH} characters.` };
    }
  }
  return { ok: true, messages: messages as ChatMessage[] };
}

internalRoutes.post('/chat', requireServicePermission('finance.assistant.chat'), async c => {
  const validation = validateChatRequest(await c.req.json().catch(() => null));
  if (!validation.ok) return c.json({ error: validation.error }, 400);

  const { messages } = validation;
  const userContent = messages[messages.length - 1]?.content || '';
  const userMsgLower = userContent.toLowerCase();

  const scope = await requireConnectedRealm(c);
  const realmId = scope?.realmId ?? null;
  let customerNames: string[] = [];
  let customerRates: Record<string, number> = {};
  let customerSection: string;
  if (realmId) {
    try {
      const [names, rates] = await Promise.all([getActiveCustomerNames(c.env, realmId), getResidentRates(c.env, realmId)]);
      customerNames = names;
      customerRates = rates;
      const lines = names.map(name => {
        const rate = rates[name];
        return rate ? `- ${name}: $${Number(rate).toLocaleString('en-US', { minimumFractionDigits: 2 })}` : `- ${name}: rate unknown`;
      });
      customerSection = `## Active Residents and Current Monthly Rates (pulled live from QuickBooks)\n${lines.join('\n')}`;
    } catch {
      customerSection = '## Active Residents\nCustomer list unavailable — QB token may need refresh.';
    }
  } else {
    customerSection = '## Active Residents\nQuickBooks is not connected yet.';
  }

  let intent: string | null = null;
  let paymentData: { customerName: string | null; amount: number | null } | null = null;
  const hasInvoiceWord = userMsgLower.includes('invoice') || userMsgLower.includes('invoices');
  const hasMonth = MONTHS.some(m => userMsgLower.includes(m));
  const hasPaid = userMsgLower.includes('paid') && !userMsgLower.includes('unpaid');

  if (INVOICE_KEYWORDS.some(kw => userMsgLower.includes(kw)) || (hasInvoiceWord && hasMonth)) {
    intent = 'create-invoices';
  } else if (PAYMENT_KEYWORDS.some(kw => userMsgLower.includes(kw)) || hasPaid) {
    intent = 'record-payment';
    const amountMatch = userContent.match(/\$?([\d,]+(?:\.\d{2})?)/);
    const extractedAmount = amountMatch ? parseFloat(amountMatch[1]!.replace(/,/g, '')) : null;
    const extractedName = customerNames.find(name => userMsgLower.includes(name.toLowerCase())) || null;
    const rateAmount = extractedName ? customerRates[extractedName] ?? null : null;
    paymentData = { customerName: extractedName, amount: extractedAmount || rateAmount };
  } else if (RESIDENT_KEYWORDS.some(kw => userMsgLower.includes(kw))) {
    intent = 'add-resident';
  } else if (OVERDUE_KEYWORDS.some(kw => userMsgLower.includes(kw))) {
    intent = 'overdue-summary';
  }

  if (intent) return c.json({ text: null, intent, paymentData });

  try {
    const augmentedSystem = FINANCE_ASSISTANT_PROMPT + '\n\n' + customerSection;
    const text = await groqChatCompletion(c.env, [{ role: 'system', content: augmentedSystem }, ...messages]);
    return c.json({ text, intent: null, paymentData: null });
  } catch (e) {
    // errorCategory is GroqError's own closed-set category (never a raw
    // exception message) — same "safe category, never a raw error" shape
    // as the Gmail test-send/signing-link/crm-invite routes above. Lets
    // the CRM's Integration Health "Test" action (testGroqAssistant) show
    // *why* a test failed (timeout/network/http_error/invalid_response)
    // instead of only "failed".
    const errorCategory = e instanceof GroqError ? e.category : 'unknown';
    if (e instanceof GroqError && e.category === 'missing_key') {
      return c.json({ error: 'The assistant is not configured yet. Please contact an administrator.', errorCategory }, 503);
    }
    console.error('[internal/chat]', e instanceof Error ? e.name : 'unknown');
    return c.json({ error: 'The assistant is temporarily unavailable. Please try again.', errorCategory }, 502);
  }
});
