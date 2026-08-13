// Centralized billing calculation — the ONE place billing_method logic
// lives. src/routes/internal.ts's /invoices/prepare (preview, never
// writes) and /invoices/create (the real thing) both call
// calculateInvoiceLine() for every customer; neither route recomputes or
// duplicates this logic itself. Pure functions only (no D1/QBO access) —
// fully deterministic and unit-testable without mocking anything.
//
// Billing policy encoded here (confirmed with Mi Casa for this feature,
// never assumed):
//   - Both the move-in day and the move-out day are billable (per-diem
//     convention — the resident occupied a bed and received care that
//     day). billableDays = billable-end - billable-start + 1.
//   - Leave-of-absence / hospital-day exclusions are explicitly OUT OF
//     SCOPE for V1 — no date source for them exists anywhere in the CRM
//     today. The `excludedRanges` parameter on calculateBillableDays
//     exists so that can be added later without reshaping this function's
//     contract or either caller.
//
// Date-only handling mirrors MiCasaCRM-workers' src/lib/dateOnly.ts: a
// YYYY-MM-DD value is never fed into `new Date(value)` for comparison
// (that parses as UTC midnight, which is the exact "off by a calendar
// day" bug class this app has been burned by before) — always parsed into
// y/m/d parts and anchored via Date.UTC for arithmetic only.

export type BillingMethod = 'flat_monthly' | 'daily_rate' | 'manual';

export interface BillingProfile {
  billingMethod: BillingMethod;
  monthlyRateCents: number | null;
  dailyRateCents: number | null;
  moveInDate: string | null;
  moveOutDate: string | null;
  // "Known active since" — evidence-derived (see billingAnalyzer.ts), NOT
  // necessarily the true historical move-in day. Lets an established
  // daily-rate resident be billed a full upcoming month without anyone
  // fabricating an exact move-in date. Only ever used as a fallback when
  // moveInDate is absent, and only when it proves the resident was already
  // active before the period being billed even starts — see
  // calculateBillableDays() below. Never substitutes for moveInDate when a
  // period would actually require partial-month proration.
  billingEffectiveDate: string | null;
}

export interface DateRange {
  start: string; // YYYY-MM-DD, inclusive
  end: string; // YYYY-MM-DD, inclusive
}

const DATE_ONLY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

// Exported for billingAnalyzer.ts's calendar-day-count reasoning (e.g. "is
// this Qty consistent with the number of days in the invoice's month") —
// kept here rather than duplicated so there is exactly one date-only
// parser in this codebase.
export function parseDateOnlyParts(value: string): { y: number; m: number; d: number } | null {
  const match = DATE_ONLY_RE.exec(value);
  if (!match) return null;
  return { y: Number(match[1]), m: Number(match[2]), d: Number(match[3]) };
}

export function isValidDateOnly(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const parts = parseDateOnlyParts(value);
  if (!parts) return false;
  const { y, m, d } = parts;
  // Rejects e.g. 2026-02-30 — Date.UTC normalizes an out-of-range day
  // into the next month rather than erroring, so round-tripping through
  // it and checking the parts survived catches that.
  const check = new Date(Date.UTC(y, m - 1, d));
  return check.getUTCFullYear() === y && check.getUTCMonth() === m - 1 && check.getUTCDate() === d;
}

function toUtcEpochDay(value: string): number {
  const { y, m, d } = parseDateOnlyParts(value)!;
  return Math.floor(Date.UTC(y, m - 1, d) / 86400000);
}

// Inclusive day count between two already-validated date-only values.
function inclusiveDaySpan(a: string, b: string): number {
  return toUtcEpochDay(b) - toUtcEpochDay(a) + 1;
}

// Safe on zero-padded YYYY-MM-DD strings — lexicographic order matches
// calendar order for this exact fixed-width format.
function maxDateOnly(a: string, b: string): string {
  return a > b ? a : b;
}
function minDateOnly(a: string, b: string): string {
  return a < b ? a : b;
}

export interface BillableRangeOk {
  ok: true;
  range: DateRange;
  billableDays: number;
}
export interface BillableRangeProblem {
  ok: false;
  reason: 'missing_move_in_date' | 'invalid_dates' | 'no_overlap';
}
export type BillableRangeResult = BillableRangeOk | BillableRangeProblem;

/**
 * Determines the billable date range/day count for a daily-rate resident
 * within a billing period, given their move-in/move-out dates. Never
 * guesses: a missing move-in date or an unparseable date-only string is
 * reported as a distinct failure reason rather than silently defaulting to
 * 0 or the full period.
 *
 * `billingEffectiveDate` is a fallback used only when `moveInDate` is
 * absent: if it proves the resident was already active before `period`
 * starts, the full period is billed without ever fabricating an exact
 * move-in day. If it would instead land partway through `period` — i.e.
 * this would be a genuinely partial month — this still resolves to
 * `missing_move_in_date`, exactly as if no date had been provided at all.
 */
export function calculateBillableDays(
  period: DateRange,
  moveInDate: string | null,
  moveOutDate: string | null,
  billingEffectiveDate: string | null = null,
  excludedRanges: DateRange[] = []
): BillableRangeResult {
  if (!isValidDateOnly(period.start) || !isValidDateOnly(period.end)) {
    return { ok: false, reason: 'invalid_dates' };
  }
  if (moveOutDate !== null && !isValidDateOnly(moveOutDate)) {
    return { ok: false, reason: 'invalid_dates' };
  }

  let rangeStart: string;
  if (moveInDate !== null) {
    if (!isValidDateOnly(moveInDate)) return { ok: false, reason: 'invalid_dates' };
    rangeStart = maxDateOnly(period.start, moveInDate);
  } else if (billingEffectiveDate !== null) {
    if (!isValidDateOnly(billingEffectiveDate)) return { ok: false, reason: 'invalid_dates' };
    if (billingEffectiveDate > period.start) {
      // Evidence only proves activity starting partway into (or after)
      // this period — a genuine partial month, which requires the real
      // move-in date, not this fallback.
      return { ok: false, reason: 'missing_move_in_date' };
    }
    rangeStart = period.start;
  } else {
    return { ok: false, reason: 'missing_move_in_date' };
  }

  const rangeEnd = moveOutDate ? minDateOnly(period.end, moveOutDate) : period.end;
  if (rangeStart > rangeEnd) return { ok: false, reason: 'no_overlap' };

  let billableDays = inclusiveDaySpan(rangeStart, rangeEnd);
  // Not exercised in V1 (every caller passes []) — kept so a future LOA/
  // hospital-day exclusion pass can subtract overlapping spans without
  // changing this function's signature or return shape.
  for (const excluded of excludedRanges) {
    if (!isValidDateOnly(excluded.start) || !isValidDateOnly(excluded.end)) continue;
    const overlapStart = maxDateOnly(rangeStart, excluded.start);
    const overlapEnd = minDateOnly(rangeEnd, excluded.end);
    if (overlapStart <= overlapEnd) billableDays -= inclusiveDaySpan(overlapStart, overlapEnd);
  }
  billableDays = Math.max(billableDays, 0);
  if (billableDays === 0) return { ok: false, reason: 'no_overlap' };

  return { ok: true, range: { start: rangeStart, end: rangeEnd }, billableDays };
}

export interface LineItemCalculation {
  billingMethod: BillingMethod;
  amountCents: number;
  qty: number | null; // billable days for daily_rate; null for flat_monthly (Qty stays 1 at the QBO-payload layer)
  unitPriceCents: number | null; // daily rate for daily_rate; null for flat_monthly
  description: string;
  billablePeriod: DateRange | null;
}

export type InvoiceCalculationOutcome =
  | { status: 'ready'; calculation: LineItemCalculation }
  | { status: 'needs_review'; reason: string }
  | { status: 'excluded'; reason: string };

function isPositiveFiniteInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && Number.isInteger(value) && value > 0;
}

const MONTH_ABBR = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function formatDateShort(value: string): string {
  const { m, d } = parseDateOnlyParts(value)!;
  return `${MONTH_ABBR[m - 1]} ${d}`;
}
function formatDateLong(value: string): string {
  const { y, m, d } = parseDateOnlyParts(value)!;
  return `${MONTH_ABBR[m - 1]} ${d}, ${y}`;
}

// "Residential Care\nAug 10–Aug 31, 2026\n22 days × $195.00/day" — a
// human reads this on the invoice line itself, so the calculation is
// never a bare lump sum with no derivation shown.
function buildDailyRateDescription(range: DateRange, billableDays: number, dailyRateCents: number): string {
  const rateLabel = (dailyRateCents / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const periodLabel = `${formatDateShort(range.start)}–${formatDateLong(range.end)}`;
  return `Residential Care\n${periodLabel}\n${billableDays} day${billableDays === 1 ? '' : 's'} × $${rateLabel}/day`;
}

/**
 * The single calculation entry point both /invoices/prepare and
 * /invoices/create call. A `null` profile (no billing_profiles row for
 * this customer at all) is reported as needs_review — callers that want
 * the legacy last-invoice-amount fallback for unmigrated customers apply
 * that themselves, outside this function, so the fallback stays visibly
 * separate from the real configured-billing-profile path.
 */
export function calculateInvoiceLine(profile: BillingProfile | null, period: DateRange): InvoiceCalculationOutcome {
  if (!profile) return { status: 'needs_review', reason: 'No billing profile configured' };

  if (profile.billingMethod === 'manual') {
    return { status: 'excluded', reason: 'Manual billing — excluded from automatic invoicing' };
  }

  if (profile.billingMethod === 'flat_monthly') {
    if (!isPositiveFiniteInt(profile.monthlyRateCents)) {
      return { status: 'needs_review', reason: 'Monthly rate is missing or invalid' };
    }
    return {
      status: 'ready',
      calculation: {
        billingMethod: 'flat_monthly',
        amountCents: profile.monthlyRateCents,
        qty: null,
        unitPriceCents: null,
        description: 'Residential Care — Monthly',
        billablePeriod: null
      }
    };
  }

  // daily_rate
  if (!isPositiveFiniteInt(profile.dailyRateCents)) {
    return { status: 'needs_review', reason: 'Daily rate is missing or invalid' };
  }
  const rangeResult = calculateBillableDays(period, profile.moveInDate, profile.moveOutDate, profile.billingEffectiveDate);
  if (!rangeResult.ok) {
    if (rangeResult.reason === 'missing_move_in_date') return { status: 'needs_review', reason: 'Move-in date is required for daily-rate billing' };
    if (rangeResult.reason === 'invalid_dates') return { status: 'needs_review', reason: 'Move-in/move-out dates are invalid' };
    return { status: 'excluded', reason: 'No billable days in this period' };
  }

  // Integer days x integer cents is always exact — no floating-point
  // rounding is possible here, unlike a rate derived by dividing a
  // monthly amount by days-in-month (which this app deliberately does
  // NOT do; the daily rate is always a directly-configured $/day value).
  const amountCents = rangeResult.billableDays * profile.dailyRateCents;
  return {
    status: 'ready',
    calculation: {
      billingMethod: 'daily_rate',
      amountCents,
      qty: rangeResult.billableDays,
      unitPriceCents: profile.dailyRateCents,
      description: buildDailyRateDescription(rangeResult.range, rangeResult.billableDays, profile.dailyRateCents),
      billablePeriod: rangeResult.range
    }
  };
}

// The calendar-month period a Generate Monthly Invoices run bills for —
// unchanged in spirit from the existing flat-rate flow (still one
// invoice per resident per calendar month); only HOW the amount within
// this period is calculated is new. Explicitly UTC-based (never
// `now.getFullYear()`/`getMonth()`, whose result depends on the host
// machine's local timezone in a test runner, even though it happens to
// coincide with UTC in the deployed Workers runtime) so this is
// deterministic across every environment it runs in.
export function currentBillingPeriod(now: Date): DateRange {
  const y = now.getUTCFullYear();
  const m = now.getUTCMonth();
  const pad = (n: number) => String(n).padStart(2, '0');
  const lastDay = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
  return { start: `${y}-${pad(m + 1)}-01`, end: `${y}-${pad(m + 1)}-${pad(lastDay)}` };
}
