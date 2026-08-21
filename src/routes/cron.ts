import { Hono } from 'hono';
import type { Context } from 'hono';
import type { AppEnv } from '../honoTypes';
import type { AuditAction } from '../lib/auditLog';
import { requireCronSecret } from '../middleware/auth';
import { TokenRepository, type ConnectionSummary } from '../lib/tokenRepository';
import { recordAuditEvent } from '../lib/auditLog';
import {
  runKanCareReminder, runMonthlyInvoices, runOverdueCheck, run30DayAlert, diagnoseOverdueDigest,
  diagnose30DayAlert, diagnoseMonthlyInvoices, diagnoseKanCareReminder, type ReportResult
} from '../lib/reports';

// Triggered by GitHub Actions on a schedule (see .github/workflows/*.yml),
// authenticated with a shared secret since there is no browser session here.
export const cronRoutes = new Hono<AppEnv>();
cronRoutes.use('*', requireCronSecret);

// A genuinely unexpected exception (not one of lib/reports.ts's own typed
// failure modes) — distinct from ReportResult's own 'gmail-error' status so
// it can never be confused with a real, categorized Gmail failure.
type JobOutcome = ReportResult | { status: 'unexpected-error' };

// Shared HTTP status mapping for a single job outcome — 'no-token'/
// 'token-error' (a QuickBooks problem) -> 503; 'gmail-error' with
// 'not_configured' -> 503 (a setup gap, same convention as
// /internal/gmail/test-send); every other Gmail category -> 502 (a real
// upstream failure); 'unexpected-error' -> 500; 'ok' -> 200.
function statusForOutcome(result: JobOutcome): number {
  if (result.status === 'unexpected-error') return 500;
  if (result.status === 'no-token' || result.status === 'token-error') return 503;
  if (result.status === 'gmail-error') return result.errorCategory === 'not_configured' ? 503 : 502;
  return 200;
}

function respondToOutcome(c: Context<AppEnv>, label: string, result: JobOutcome, dryRun: boolean) {
  if (result.status === 'unexpected-error') return c.json({ status: 'gmail-error', errorCategory: 'unknown' }, 500);
  if (result.status === 'no-token' || result.status === 'token-error') {
    return c.json({ status: result.status, reconnect: '/api/qbo/connect' }, 503);
  }
  if (result.status === 'gmail-error') {
    console.error(`[CRON ${label}] failed, runId=`, result.runId, 'status=failure', 'errorCategory=', result.errorCategory);
    return c.json({ status: result.status, errorCategory: result.errorCategory, runId: result.runId }, result.errorCategory === 'not_configured' ? 503 : 502);
  }
  console.log(`[CRON ${label}] runId=`, result.runId, 'reminderCount=', result.count, 'status=', dryRun ? 'dry-run' : 'success');
  return c.json(result);
}

// Defense-in-depth for kancare-reminder: the run* function already catches
// every failure mode it knows about — this only catches something genuinely
// unexpected, so a scheduled run can never again fail with nothing recorded
// anywhere (the bug the original Daily Overdue Check fix addressed). Never
// the raw exception message. A dry run never audits (nothing was attempted
// for real), matching every job's own dry-run discipline.
async function runScheduledJobRoute(c: Context<AppEnv>, label: string, failedAction: AuditAction, dryRun: boolean, run: () => Promise<ReportResult>) {
  try {
    const result = await run();
    return respondToOutcome(c, label, result, dryRun);
  } catch (e) {
    console.error(`[CRON ${label}] unexpected failure:`, e instanceof Error ? e.name : 'unknown');
    if (!dryRun) {
      await recordAuditEvent(c.env, { actor: null, action: failedAction, metadata: { errorCategory: 'unknown' } }).catch(auditErr => {
        console.error(`[CRON ${label}] failed to record failure audit event,`, auditErr instanceof Error ? auditErr.message : 'unknown');
      });
    }
    return respondToOutcome(c, label, { status: 'unexpected-error' }, dryRun);
  }
}

// Multi-company QuickBooks — Stage 3 (Strategy A, see docs/FINANCE_SCHEDULED_JOBS.md).
// overdue-check/30-day-alert/monthly-invoices previously resolved a single
// realm via TokenRepository.getActiveRealmId(), which silently picked
// "whichever connection was updated most recently" the instant a 2nd
// company connected — every OTHER connected company would then never run
// this job again, with nothing visibly wrong. Every one of these jobs is
// read + email only (no qbCreate/write call exists anywhere in
// lib/reports.ts), so looping over every connected company here carries
// zero risk of duplicate or erroneous real writes — Part 30's "be
// especially conservative with automated invoice creation" caution doesn't
// apply: this job only ever emails a "ready to invoice" summary, never
// creates a real invoice (that only ever happens via the human-confirmed
// /invoices/create route). One company's failure (QuickBooks error, Gmail
// error) is caught per-connection and never blocks the others from running.
async function forEachConnection(
  c: Context<AppEnv>,
  label: string,
  failedAction: AuditAction,
  dryRun: boolean,
  run: (realmId: string | null, connectionId: string | null) => Promise<ReportResult>
) {
  const connections = await new TokenRepository(c.env).listActiveConnections();
  // Zero connections is handled exactly as before this migration: the job
  // function itself already turns a null realmId into a 'no-token' result.
  const targets: (ConnectionSummary | null)[] = connections.length > 0 ? connections : [null];

  const runOne = async (conn: ConnectionSummary | null): Promise<{ connectionId: string | null; result: JobOutcome }> => {
    const connectionId = conn?.connectionId ?? null;
    try {
      return { connectionId, result: await run(conn?.realmId ?? null, connectionId) };
    } catch (e) {
      console.error(`[CRON ${label}] unexpected failure for connection`, connectionId, ':', e instanceof Error ? e.name : 'unknown');
      if (!dryRun) {
        await recordAuditEvent(c.env, { actor: null, action: failedAction, metadata: { connectionId, errorCategory: 'unknown' } }).catch(auditErr => {
          console.error(`[CRON ${label}] failed to record failure audit event,`, auditErr instanceof Error ? auditErr.message : 'unknown');
        });
      }
      return { connectionId, result: { status: 'unexpected-error' } };
    }
  };

  // The common, pre-Stage-3 case (0 or exactly 1 connection — everything
  // this route was ever tested against) keeps the exact flat response
  // shape and HTTP status it always returned: no caller of this route
  // (GitHub Actions, Integration Health's manual trigger) needs to change.
  // Only once a 2nd company is actually connected does the shape become
  // { perConnection: [...] }, each entry carrying its own status —
  // deliberately new, since nothing calling this route today can be
  // running against 2+ connections yet.
  if (targets.length === 1) {
    const { result } = await runOne(targets[0]!);
    return respondToOutcome(c, label, result, dryRun);
  }

  const results = await Promise.all(targets.map(runOne));
  for (const { connectionId, result } of results) {
    if ('runId' in result) {
      console.log(`[CRON ${label}] connectionId=`, connectionId, 'runId=', result.runId, 'status=', dryRun ? 'dry-run' : result.status);
    } else {
      console.error(`[CRON ${label}] connectionId=`, connectionId, 'status=', result.status);
    }
  }
  const perConnection = results.map(({ connectionId, result }) => ({ connectionId, httpStatus: statusForOutcome(result), ...result }));
  return c.json({ perConnection });
}

// Resolves which connection a `?diagnostic=true` invocation should inspect —
// an explicit `?connectionId=` query param (an operator investigating one
// specific company), or the sole connection when exactly one exists. Never
// guesses with 0 or 2+ connections and no explicit param — same "no
// fallback to the first active connection" discipline as
// src/routes/internal.ts's requireConnectedRealm.
async function resolveDiagnosticConnection(c: Context<AppEnv>, repo: TokenRepository): Promise<{ connectionId: string; realmId: string } | null> {
  const explicit = c.req.query('connectionId');
  const active = await repo.listActiveConnections();
  if (explicit) {
    const match = active.find(conn => conn.connectionId === explicit);
    return match ? { connectionId: match.connectionId, realmId: match.realmId } : null;
  }
  return active.length === 1 ? { connectionId: active[0]!.connectionId, realmId: active[0]!.realmId } : null;
}

// `?diagnostic=true` runs the REAL send path — real QuickBooks query, the
// real digest payload, real recipient validation, a real Gmail token
// refresh — and stops immediately before the network call that would
// actually deliver the email. Never sends anything under any outcome.
// Purely diagnostic (never audited, never affects the "last run" status
// Integration Health reads) — use this to investigate a failure without
// risking a duplicate real send. Checked before `dryRun` so the two never
// interact; `dryRun`'s existing contract/response shape is unchanged.
cronRoutes.post('/overdue-check', async c => {
  if (c.req.query('diagnostic') === 'true') {
    const connection = await resolveDiagnosticConnection(c, new TokenRepository(c.env));
    return c.json(await diagnoseOverdueDigest(c.env, connection?.realmId ?? null));
  }
  const dryRun = c.req.query('dryRun') === 'true';
  return forEachConnection(c, 'overdue-check', 'scheduled_overdue_check_failed', dryRun, realmId => runOverdueCheck(c.env, realmId, { dryRun }));
});

cronRoutes.post('/30-day-alert', async c => {
  if (c.req.query('diagnostic') === 'true') {
    const connection = await resolveDiagnosticConnection(c, new TokenRepository(c.env));
    return c.json(await diagnose30DayAlert(c.env, connection?.realmId ?? null));
  }
  const dryRun = c.req.query('dryRun') === 'true';
  return forEachConnection(c, '30-day-alert', 'scheduled_30_day_alert_failed', dryRun, realmId => run30DayAlert(c.env, realmId, { dryRun }));
});

cronRoutes.post('/monthly-invoices', async c => {
  if (c.req.query('diagnostic') === 'true') {
    const connection = await resolveDiagnosticConnection(c, new TokenRepository(c.env));
    return c.json(await diagnoseMonthlyInvoices(c.env, connection?.realmId ?? null));
  }
  const dryRun = c.req.query('dryRun') === 'true';
  return forEachConnection(c, 'monthly-invoices', 'scheduled_monthly_invoices_failed', dryRun, realmId => runMonthlyInvoices(c.env, realmId, { dryRun }));
});

// Never touches QuickBooks (a flat monthly nudge, not data-driven — see
// lib/reports.ts's runKanCareReminder) — no per-connection fan-out needed,
// unchanged from before Stage 3.
cronRoutes.post('/kancare-reminder', async c => {
  if (c.req.query('diagnostic') === 'true') {
    return c.json(await diagnoseKanCareReminder(c.env));
  }
  const dryRun = c.req.query('dryRun') === 'true';
  return runScheduledJobRoute(c, 'kancare-reminder', 'scheduled_kancare_reminder_failed', dryRun, async () => runKanCareReminder(c.env, { dryRun }));
});
