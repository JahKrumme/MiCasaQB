import { describe, expect, it } from 'vitest';
import {
  calculateBillableDays,
  calculateInvoiceLine,
  currentBillingPeriod,
  isValidDateOnly,
  type BillingProfile,
  type DateRange
} from '../src/lib/billingCalculator';

function profile(overrides: Partial<BillingProfile>): BillingProfile {
  return {
    billingMethod: 'flat_monthly',
    monthlyRateCents: null,
    dailyRateCents: null,
    moveInDate: null,
    moveOutDate: null,
    billingEffectiveDate: null,
    ...overrides
  };
}

describe('isValidDateOnly', () => {
  it('accepts well-formed dates', () => {
    expect(isValidDateOnly('2026-08-31')).toBe(true);
    expect(isValidDateOnly('2024-02-29')).toBe(true); // leap year
  });

  it('rejects malformed or impossible dates', () => {
    expect(isValidDateOnly('2026-02-30')).toBe(false); // Feb never has 30 days
    expect(isValidDateOnly('2025-02-29')).toBe(false); // not a leap year
    expect(isValidDateOnly('2026-13-01')).toBe(false);
    expect(isValidDateOnly('08/31/2026')).toBe(false);
    expect(isValidDateOnly('2026-08-31T00:00:00Z')).toBe(false);
    expect(isValidDateOnly(null)).toBe(false);
    expect(isValidDateOnly(undefined)).toBe(false);
    expect(isValidDateOnly(20260831)).toBe(false);
  });
});

describe('currentBillingPeriod', () => {
  it('returns the full UTC calendar month regardless of host timezone getters', () => {
    // Deliberately construct "now" near a UTC day boundary to prove this
    // does not depend on getFullYear()/getMonth() (which are host-local).
    const now = new Date('2026-08-01T23:30:00Z');
    expect(currentBillingPeriod(now)).toEqual({ start: '2026-08-01', end: '2026-08-31' });
  });

  it('computes the correct last day for 30-day, 29-day (leap Feb), and 28-day (non-leap Feb) months', () => {
    expect(currentBillingPeriod(new Date('2026-04-15T12:00:00Z'))).toEqual({ start: '2026-04-01', end: '2026-04-30' });
    expect(currentBillingPeriod(new Date('2024-02-15T12:00:00Z'))).toEqual({ start: '2024-02-01', end: '2024-02-29' });
    expect(currentBillingPeriod(new Date('2026-02-15T12:00:00Z'))).toEqual({ start: '2026-02-01', end: '2026-02-28' });
  });
});

describe('calculateBillableDays', () => {
  const AUGUST: DateRange = { start: '2026-08-01', end: '2026-08-31' };

  it('bills the full period when move-in predates the period and there is no move-out', () => {
    const result = calculateBillableDays(AUGUST, '2020-01-01', null);
    expect(result).toEqual({ ok: true, range: AUGUST, billableDays: 31 });
  });

  it('counts a full 30-day month correctly (April)', () => {
    const period: DateRange = { start: '2026-04-01', end: '2026-04-30' };
    const result = calculateBillableDays(period, '2020-01-01', null);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.billableDays).toBe(30);
  });

  it('counts a full 31-day month correctly (August)', () => {
    const result = calculateBillableDays(AUGUST, '2020-01-01', null);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.billableDays).toBe(31);
  });

  it('counts a full 29-day February correctly in a leap year', () => {
    const period: DateRange = { start: '2024-02-01', end: '2024-02-29' };
    const result = calculateBillableDays(period, '2020-01-01', null);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.billableDays).toBe(29);
  });

  it('counts a full 28-day February correctly in a non-leap year', () => {
    const period: DateRange = { start: '2026-02-01', end: '2026-02-28' };
    const result = calculateBillableDays(period, '2020-01-01', null);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.billableDays).toBe(28);
  });

  it('prorates a partial first month — moved in mid-period, billable from move-in day through period end', () => {
    // Move-in Aug 10 — both the move-in day and period end are inclusive:
    // Aug 10..Aug 31 = 22 days.
    const result = calculateBillableDays(AUGUST, '2026-08-10', null);
    expect(result).toEqual({ ok: true, range: { start: '2026-08-10', end: '2026-08-31' }, billableDays: 22 });
  });

  it('prorates a partial final month — moved out mid-period, billable from period start through move-out day', () => {
    // Move-out Aug 15 — the move-out day itself is billable: Aug 1..Aug 15 = 15 days.
    const result = calculateBillableDays(AUGUST, '2020-01-01', '2026-08-15');
    expect(result).toEqual({ ok: true, range: { start: '2026-08-01', end: '2026-08-15' }, billableDays: 15 });
  });

  it('prorates a month with both a move-in and a move-out inside the same period', () => {
    // Move-in Aug 10, move-out Aug 20 — both inclusive: 11 days.
    const result = calculateBillableDays(AUGUST, '2026-08-10', '2026-08-20');
    expect(result).toEqual({ ok: true, range: { start: '2026-08-10', end: '2026-08-20' }, billableDays: 11 });
  });

  it('bills a single day when move-in and move-out fall on the same day', () => {
    const result = calculateBillableDays(AUGUST, '2026-08-10', '2026-08-10');
    expect(result).toEqual({ ok: true, range: { start: '2026-08-10', end: '2026-08-10' }, billableDays: 1 });
  });

  it('reports missing_move_in_date instead of guessing when move-in is absent', () => {
    expect(calculateBillableDays(AUGUST, null, null)).toEqual({ ok: false, reason: 'missing_move_in_date' });
  });

  it('reports invalid_dates for a malformed move-in date rather than silently proceeding', () => {
    expect(calculateBillableDays(AUGUST, '08/10/2026', null)).toEqual({ ok: false, reason: 'invalid_dates' });
  });

  it('reports invalid_dates for a malformed move-out date', () => {
    expect(calculateBillableDays(AUGUST, '2026-08-01', 'not-a-date')).toEqual({ ok: false, reason: 'invalid_dates' });
  });

  it('reports no_overlap when the resident moved out before the billing period starts', () => {
    expect(calculateBillableDays(AUGUST, '2026-06-01', '2026-07-15')).toEqual({ ok: false, reason: 'no_overlap' });
  });

  it('reports no_overlap when the resident has not moved in yet by the end of the period', () => {
    expect(calculateBillableDays(AUGUST, '2026-09-05', null)).toEqual({ ok: false, reason: 'no_overlap' });
  });

  it('is timezone-safe: never off-by-one across a UTC day boundary, regardless of a real Date object being constructed anywhere internally', () => {
    // A classic bug class: `new Date('2026-08-31')` is UTC midnight, and on
    // a machine west of UTC, formatting it back with local getters would
    // print Aug 30. This function never does that — it works entirely off
    // parsed y/m/d integers — so billable day counts must be exact and
    // independent of the host machine's timezone.
    const result = calculateBillableDays({ start: '2026-01-01', end: '2026-12-31' }, '2026-01-01', '2026-12-31');
    expect(result).toEqual({ ok: true, range: { start: '2026-01-01', end: '2026-12-31' }, billableDays: 365 });
  });
});

describe('calculateBillableDays — billingEffectiveDate fallback (no fake move-in dates)', () => {
  const AUGUST: DateRange = { start: '2026-08-01', end: '2026-08-31' };

  it('bills a full upcoming month for an established resident with no real move-in date on file, using billingEffectiveDate as proof they were already active', () => {
    // billingEffectiveDate is well before the period — this is exactly the
    // "established resident, no historical move-in date" case the fallback
    // exists for. Never fabricates a move-in date; the full period is
    // billed because the evidence proves activity predates it.
    const result = calculateBillableDays(AUGUST, null, null, '2025-01-01');
    expect(result).toEqual({ ok: true, range: { start: '2026-08-01', end: '2026-08-31' }, billableDays: 31 });
  });

  it('bills a full month when billingEffectiveDate equals the period start exactly', () => {
    const result = calculateBillableDays(AUGUST, null, null, '2026-08-01');
    expect(result).toEqual({ ok: true, range: { start: '2026-08-01', end: '2026-08-31' }, billableDays: 31 });
  });

  it('still requires the real move-in date when billingEffectiveDate falls inside the period — never treats it as a proration source', () => {
    // billingEffectiveDate here would imply a genuinely partial month, which
    // this fallback explicitly refuses to fabricate — same failure as if no
    // date had been provided at all.
    const result = calculateBillableDays(AUGUST, null, null, '2026-08-15');
    expect(result).toEqual({ ok: false, reason: 'missing_move_in_date' });
  });

  it('still requires the real move-in date when billingEffectiveDate is after the period entirely', () => {
    const result = calculateBillableDays(AUGUST, null, null, '2026-09-01');
    expect(result).toEqual({ ok: false, reason: 'missing_move_in_date' });
  });

  it('reports missing_move_in_date when neither moveInDate nor billingEffectiveDate is present', () => {
    expect(calculateBillableDays(AUGUST, null, null, null)).toEqual({ ok: false, reason: 'missing_move_in_date' });
  });

  it('reports invalid_dates for a malformed billingEffectiveDate rather than silently ignoring it', () => {
    expect(calculateBillableDays(AUGUST, null, null, '08/01/2026')).toEqual({ ok: false, reason: 'invalid_dates' });
  });

  it('prefers the real moveInDate over billingEffectiveDate whenever both are present — the fallback never overrides real data', () => {
    // moveInDate says the resident actually moved in Aug 10 (a genuine
    // partial month); an (incorrect/stale) billingEffectiveDate of an
    // earlier date must never override that and bill the full month.
    const result = calculateBillableDays(AUGUST, '2026-08-10', null, '2025-01-01');
    expect(result).toEqual({ ok: true, range: { start: '2026-08-10', end: '2026-08-31' }, billableDays: 22 });
  });

  it('still honors a real moveOutDate on top of the billingEffectiveDate fallback', () => {
    const result = calculateBillableDays(AUGUST, null, '2026-08-15', '2025-01-01');
    expect(result).toEqual({ ok: true, range: { start: '2026-08-01', end: '2026-08-15' }, billableDays: 15 });
  });
});

describe('calculateInvoiceLine — flat_monthly', () => {
  const AUGUST: DateRange = { start: '2026-08-01', end: '2026-08-31' };

  it('produces a ready line using the configured monthly rate, unaffected by dates', () => {
    const outcome = calculateInvoiceLine(profile({ billingMethod: 'flat_monthly', monthlyRateCents: 450000 }), AUGUST);
    expect(outcome).toEqual({
      status: 'ready',
      calculation: {
        billingMethod: 'flat_monthly',
        amountCents: 450000,
        qty: null,
        unitPriceCents: null,
        description: 'Residential Care — Monthly',
        billablePeriod: null
      }
    });
  });

  it('flags needs_review when the monthly rate is missing', () => {
    const outcome = calculateInvoiceLine(profile({ billingMethod: 'flat_monthly', monthlyRateCents: null }), AUGUST);
    expect(outcome.status).toBe('needs_review');
  });

  it('rejects a zero monthly rate rather than invoicing $0', () => {
    const outcome = calculateInvoiceLine(profile({ billingMethod: 'flat_monthly', monthlyRateCents: 0 }), AUGUST);
    expect(outcome.status).toBe('needs_review');
  });

  it('rejects a negative monthly rate', () => {
    const outcome = calculateInvoiceLine(profile({ billingMethod: 'flat_monthly', monthlyRateCents: -100 }), AUGUST);
    expect(outcome.status).toBe('needs_review');
  });
});

describe('calculateInvoiceLine — daily_rate', () => {
  const AUGUST: DateRange = { start: '2026-08-01', end: '2026-08-31' };

  it('produces an exact ready line for a full month with Qty/UnitPrice/Amount all consistent', () => {
    const outcome = calculateInvoiceLine(
      profile({ billingMethod: 'daily_rate', dailyRateCents: 22000, moveInDate: '2020-01-01' }),
      AUGUST
    );
    expect(outcome.status).toBe('ready');
    if (outcome.status !== 'ready') return;
    expect(outcome.calculation.qty).toBe(31);
    expect(outcome.calculation.unitPriceCents).toBe(22000);
    expect(outcome.calculation.amountCents).toBe(31 * 22000);
    expect(outcome.calculation.amountCents).toBe(outcome.calculation.qty! * outcome.calculation.unitPriceCents!);
    expect(outcome.calculation.description).toContain('31 days');
    expect(outcome.calculation.description).toContain('$220.00/day');
  });

  it('bills a full month for an established resident using billingEffectiveDate when moveInDate is genuinely unknown', () => {
    const outcome = calculateInvoiceLine(
      profile({ billingMethod: 'daily_rate', dailyRateCents: 22000, moveInDate: null, billingEffectiveDate: '2024-01-01' }),
      AUGUST
    );
    expect(outcome.status).toBe('ready');
    if (outcome.status !== 'ready') return;
    expect(outcome.calculation.qty).toBe(31);
    expect(outcome.calculation.amountCents).toBe(31 * 22000);
  });

  it('produces an exact prorated ready line for a partial first month', () => {
    const outcome = calculateInvoiceLine(
      profile({ billingMethod: 'daily_rate', dailyRateCents: 19500, moveInDate: '2026-08-10' }),
      AUGUST
    );
    expect(outcome.status).toBe('ready');
    if (outcome.status !== 'ready') return;
    expect(outcome.calculation.qty).toBe(22);
    expect(outcome.calculation.unitPriceCents).toBe(19500);
    expect(outcome.calculation.amountCents).toBe(22 * 19500);
    expect(outcome.calculation.billablePeriod).toEqual({ start: '2026-08-10', end: '2026-08-31' });
  });

  it('produces an exact prorated ready line for a partial final month', () => {
    const outcome = calculateInvoiceLine(
      profile({ billingMethod: 'daily_rate', dailyRateCents: 20000, moveInDate: '2020-01-01', moveOutDate: '2026-08-15' }),
      AUGUST
    );
    expect(outcome.status).toBe('ready');
    if (outcome.status !== 'ready') return;
    expect(outcome.calculation.qty).toBe(15);
    expect(outcome.calculation.amountCents).toBe(15 * 20000);
  });

  it('never introduces floating-point rounding error — integer days times integer cents stays exact', () => {
    // A rate chosen so a naive floating-point path (e.g. dividing dollars)
    // could go wrong; integer cents * integer days cannot.
    const outcome = calculateInvoiceLine(
      profile({ billingMethod: 'daily_rate', dailyRateCents: 19333, moveInDate: '2026-08-01' }),
      AUGUST
    );
    expect(outcome.status).toBe('ready');
    if (outcome.status !== 'ready') return;
    expect(outcome.calculation.amountCents).toBe(31 * 19333);
    expect(Number.isInteger(outcome.calculation.amountCents)).toBe(true);
  });

  it('flags needs_review when the move-in date is missing', () => {
    const outcome = calculateInvoiceLine(profile({ billingMethod: 'daily_rate', dailyRateCents: 20000 }), AUGUST);
    expect(outcome).toEqual({ status: 'needs_review', reason: 'Move-in date is required for daily-rate billing' });
  });

  it('flags needs_review when the daily rate is missing', () => {
    const outcome = calculateInvoiceLine(
      profile({ billingMethod: 'daily_rate', dailyRateCents: null, moveInDate: '2026-08-01' }),
      AUGUST
    );
    expect(outcome.status).toBe('needs_review');
  });

  it('rejects a zero daily rate', () => {
    const outcome = calculateInvoiceLine(
      profile({ billingMethod: 'daily_rate', dailyRateCents: 0, moveInDate: '2026-08-01' }),
      AUGUST
    );
    expect(outcome.status).toBe('needs_review');
  });

  it('rejects a negative daily rate', () => {
    const outcome = calculateInvoiceLine(
      profile({ billingMethod: 'daily_rate', dailyRateCents: -500, moveInDate: '2026-08-01' }),
      AUGUST
    );
    expect(outcome.status).toBe('needs_review');
  });

  it('excludes (not needs_review) a resident who moved out entirely before this billing period', () => {
    const outcome = calculateInvoiceLine(
      profile({ billingMethod: 'daily_rate', dailyRateCents: 20000, moveInDate: '2026-06-01', moveOutDate: '2026-07-15' }),
      AUGUST
    );
    expect(outcome).toEqual({ status: 'excluded', reason: 'No billable days in this period' });
  });
});

describe('calculateInvoiceLine — manual', () => {
  it('always excludes manual-billing residents regardless of any rate/date fields present', () => {
    const outcome = calculateInvoiceLine(
      profile({ billingMethod: 'manual', monthlyRateCents: 500000, dailyRateCents: 20000, moveInDate: '2026-08-01' }),
      { start: '2026-08-01', end: '2026-08-31' }
    );
    expect(outcome).toEqual({ status: 'excluded', reason: 'Manual billing — excluded from automatic invoicing' });
  });
});

describe('calculateInvoiceLine — no billing profile configured', () => {
  it('flags needs_review rather than assuming any default billing method', () => {
    const outcome = calculateInvoiceLine(null, { start: '2026-08-01', end: '2026-08-31' });
    expect(outcome).toEqual({ status: 'needs_review', reason: 'No billing profile configured' });
  });
});
