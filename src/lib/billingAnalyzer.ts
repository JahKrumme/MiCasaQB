// Billing-profile analyzer — inspects a customer's historical QuickBooks
// invoices and suggests a billing_profiles row (method + rate) instead of
// requiring an Admin to configure every resident by hand. Pure, read-only,
// no D1/QBO access of its own (the route layer fetches invoice history and
// hands it to analyzeCustomerBilling()) — this file never creates or
// modifies an invoice, and never writes a billing profile itself; it only
// produces a suggestion plus the evidence behind it for a human to review
// and explicitly apply (see src/routes/internal.ts's
// /billing-analysis/run and /billing-analysis/bulk-apply).
//
// Explainable by design: every suggestion traces back to a short list of
// plain-language evidence bullets (invoice counts, dollar amounts, day
// counts, calendar dates) — never an opaque score. Whenever the evidence
// is incomplete, inconsistent, or contradictory, this returns
// 'review_needed' rather than guessing — see the ambiguous-case handling
// throughout.
import { isValidDateOnly, parseDateOnlyParts } from './billingCalculator';
import { dollarsToCents } from './money';

export type SuggestedMethod = 'flat_monthly' | 'daily_rate' | 'review_needed';
export type Confidence = 'high' | 'medium' | 'low';

export interface InvoiceLineInput {
  itemId: string | null;
  itemName: string | null;
  description: string | null;
  qty: number | null;
  unitPriceCents: number | null;
  amountCents: number;
}

export interface InvoiceInput {
  invoiceId: string;
  txnDate: string; // YYYY-MM-DD
  lines: InvoiceLineInput[];
}

export interface BillingAnalysisResult {
  suggestedMethod: SuggestedMethod;
  confidence: Confidence;
  suggestedMonthlyRateCents: number | null;
  suggestedDailyRateCents: number | null;
  // First-of-month of the earliest invoice supporting the current rate —
  // never a fabricated exact move-in day. Only set for daily_rate
  // suggestions. See billingCalculator.ts's billingEffectiveDate fallback.
  suggestedBillingEffectiveDate: string | null;
  invoicesAnalyzed: number;
  eraInvoiceCount: number;
  reasons: string[]; // populated only for review_needed
  evidence: string[]; // human-readable, safe: counts/dollars/dates/quantities only
}

function daysInMonth(y: number, m: number): number {
  return new Date(Date.UTC(y, m, 0)).getUTCDate();
}

function monthStartOf(dateOnly: string): string {
  const parts = parseDateOnlyParts(dateOnly)!;
  return `${parts.y}-${String(parts.m).padStart(2, '0')}-01`;
}

function reviewNeeded(reasons: string[], invoicesAnalyzed: number, eraInvoiceCount: number, evidence: string[] = []): BillingAnalysisResult {
  return {
    suggestedMethod: 'review_needed',
    confidence: 'low',
    suggestedMonthlyRateCents: null,
    suggestedDailyRateCents: null,
    suggestedBillingEffectiveDate: null,
    invoicesAnalyzed,
    eraInvoiceCount,
    reasons,
    evidence: evidence.length > 0 ? evidence : [`${invoicesAnalyzed} invoice(s) analyzed`]
  };
}

// ---------------------------------------------------------------------------
// Mapping raw QBO Invoice JSON -> InvoiceInput. Only SalesItemLineDetail
// lines with a positive amount are ever considered — this is what
// naturally excludes discounts/credits (a separate DetailType in QBO) and
// zero/negative adjustment lines from ever being mistaken for the
// recurring base-care charge.
// ---------------------------------------------------------------------------

interface RawQboLineDetail {
  ItemRef?: { value?: unknown; name?: unknown };
  Qty?: unknown;
  UnitPrice?: unknown;
}
interface RawQboLine {
  Amount?: unknown;
  Description?: unknown;
  DetailType?: unknown;
  SalesItemLineDetail?: RawQboLineDetail;
}
export interface RawQboInvoice {
  Id?: unknown;
  TxnDate?: unknown;
  Line?: unknown;
}

function toFiniteNumberOrNull(value: unknown): number | null {
  if (value === undefined || value === null) return null;
  const num = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(num) ? num : null;
}

export function mapQboInvoiceToInput(raw: RawQboInvoice): InvoiceInput | null {
  if (typeof raw.Id !== 'string' || !raw.Id) return null;
  if (typeof raw.TxnDate !== 'string' || !isValidDateOnly(raw.TxnDate)) return null;

  const rawLines = Array.isArray(raw.Line) ? (raw.Line as RawQboLine[]) : [];
  const lines: InvoiceLineInput[] = [];
  for (const l of rawLines) {
    if (l.DetailType !== 'SalesItemLineDetail') continue;
    const amount = toFiniteNumberOrNull(l.Amount);
    if (amount === null || amount <= 0) continue;
    const detail = l.SalesItemLineDetail ?? {};
    const itemId = typeof detail.ItemRef?.value === 'string' ? detail.ItemRef.value : null;
    const itemName = typeof detail.ItemRef?.name === 'string' ? detail.ItemRef.name : null;
    const qty = toFiniteNumberOrNull(detail.Qty);
    const unitPrice = toFiniteNumberOrNull(detail.UnitPrice);
    const description = typeof l.Description === 'string' ? l.Description : null;
    lines.push({
      itemId,
      itemName,
      description,
      qty,
      unitPriceCents: unitPrice !== null ? dollarsToCents(unitPrice) : null,
      amountCents: dollarsToCents(amount)
    });
  }
  if (lines.length === 0) return null;
  return { invoiceId: raw.Id, txnDate: raw.TxnDate, lines };
}

// ---------------------------------------------------------------------------
// Isolating the recurring base-care line from add-ons/one-time charges.
// ---------------------------------------------------------------------------

function identityOf(line: InvoiceLineInput): string {
  if (line.itemId) return `item:${line.itemId}`;
  const desc = (line.description || '').trim().toLowerCase().replace(/\s+/g, ' ');
  return desc ? `desc:${desc}` : 'unknown';
}

const CARE_NAME_RE = /room|board|care|resident/i;

interface BaseLineIdentity {
  identity: string;
  fullCoverage: boolean;
}

// Finds the single line-item identity that recurs across (nearly) every
// analyzed invoice — the recurring base-care charge, as distinct from
// community fees, supplies, transportation, deposits, or other one-time
// line items, which by definition do not recur with the same identity on
// (almost) every invoice. Returns null when no single identity can be
// reliably isolated (multiple equally-recurring candidates, or nothing
// recurs consistently enough).
function findBaseLineIdentity(invoices: InvoiceInput[]): BaseLineIdentity | null {
  const presence = new Map<string, Set<string>>();
  const disqualified = new Set<string>();
  const nameByIdentity = new Map<string, string | null>();

  for (const inv of invoices) {
    const seenInThisInvoice = new Set<string>();
    for (const line of inv.lines) {
      const id = identityOf(line);
      if (seenInThisInvoice.has(id)) {
        // The same identity appears twice on one invoice — too ambiguous
        // to treat as a single clean per-invoice rate source.
        disqualified.add(id);
        continue;
      }
      seenInThisInvoice.add(id);
      if (!presence.has(id)) presence.set(id, new Set());
      presence.get(id)!.add(inv.invoiceId);
      if (!nameByIdentity.has(id)) nameByIdentity.set(id, line.itemName);
    }
  }

  const total = invoices.length;
  const entries = Array.from(presence.entries()).filter(([id]) => !disqualified.has(id));

  const tier1 = entries.filter(([, ids]) => ids.size === total);
  if (tier1.length === 1) return { identity: tier1[0]![0], fullCoverage: true };
  if (tier1.length > 1) {
    const careMatches = tier1.filter(([id]) => CARE_NAME_RE.test(nameByIdentity.get(id) || ''));
    if (careMatches.length === 1) return { identity: careMatches[0]![0], fullCoverage: true };
    return null; // multiple competing recurring lines, genuinely ambiguous
  }

  if (total >= 2) {
    const threshold = Math.ceil(total * 0.8);
    const tier2 = entries.filter(([, ids]) => ids.size >= threshold);
    if (tier2.length === 1) return { identity: tier2[0]![0], fullCoverage: false };
    if (tier2.length > 1) {
      const careMatches = tier2.filter(([id]) => CARE_NAME_RE.test(nameByIdentity.get(id) || ''));
      if (careMatches.length === 1) return { identity: careMatches[0]![0], fullCoverage: false };
    }
  }

  return null;
}

interface BaseLineEntry {
  txnDate: string;
  qty: number;
  unitPriceCents: number;
  amountCents: number;
  description: string | null;
  otherLineCount: number;
}

/**
 * The single analysis entry point. Invoices should be passed with no
 * particular order — sorted internally by TxnDate. Never creates or
 * modifies anything; this is a pure read of the data it's given.
 */
export function analyzeCustomerBilling(invoicesInput: InvoiceInput[]): BillingAnalysisResult {
  const invoices = [...invoicesInput].sort((a, b) => (a.txnDate < b.txnDate ? -1 : a.txnDate > b.txnDate ? 1 : 0));
  const invoicesAnalyzed = invoices.length;

  if (invoicesAnalyzed === 0) return reviewNeeded(['No invoice history found'], 0, 0);
  if (invoicesAnalyzed === 1) return reviewNeeded(['Only one invoice available — insufficient history to confirm a pattern'], 1, 0);

  const baseLine = findBaseLineIdentity(invoices);
  if (!baseLine) {
    return reviewNeeded(
      ['Could not reliably isolate a single recurring base-care charge across the analyzed invoices — multiple or inconsistent line items'],
      invoicesAnalyzed,
      0
    );
  }

  const entries: BaseLineEntry[] = [];
  for (const inv of invoices) {
    const line = inv.lines.find((l) => identityOf(l) === baseLine.identity);
    if (!line) continue;
    // QBO's own implicit default for an item line with no Qty specified is
    // 1 — not a guess this analyzer is introducing.
    const qty = line.qty !== null && line.qty > 0 ? line.qty : 1;
    const unitPriceCents = line.unitPriceCents !== null ? line.unitPriceCents : Math.round(line.amountCents / qty);
    entries.push({
      txnDate: inv.txnDate,
      qty,
      unitPriceCents,
      amountCents: line.amountCents,
      description: line.description,
      otherLineCount: inv.lines.length - 1
    });
  }

  if (entries.length < 2) {
    return reviewNeeded(['Insufficient invoice history for the recurring base-care charge'], invoicesAnalyzed, entries.length);
  }

  // Amount must equal Qty x UnitPrice for every entry (in cents) — QBO
  // guarantees this per line normally; if it doesn't hold, something
  // unusual is happening on that line and a human should look at it
  // rather than this analyzer picking a number to trust.
  const integrityFailures = entries.filter((e) => e.qty * e.unitPriceCents !== e.amountCents);
  if (integrityFailures.length > 0) {
    return reviewNeeded(
      [`${integrityFailures.length} invoice(s) had a base-care line whose amount did not equal qty × unit price`],
      invoicesAnalyzed,
      entries.length
    );
  }

  type QtyShape = 'one' | 'fullMonth' | 'partial' | 'anomalous';
  const shapes: QtyShape[] = entries.map((e) => {
    const parts = parseDateOnlyParts(e.txnDate)!;
    const dim = daysInMonth(parts.y, parts.m);
    if (e.qty === 1) return 'one';
    if (e.qty === dim) return 'fullMonth';
    if (e.qty > 0 && e.qty < dim) return 'partial';
    return 'anomalous';
  });

  if (shapes.some((s) => s === 'anomalous')) {
    return reviewNeeded(
      ['One or more invoices had a quantity that does not correspond to any explainable billing pattern'],
      invoicesAnalyzed,
      entries.length
    );
  }

  const allOne = shapes.every((s) => s === 'one');
  const allDayLike = shapes.every((s) => s === 'fullMonth' || s === 'partial');
  // A partial-quantity invoice is only explainable at the very first or
  // very last chronological invoice in the analyzed set (a real partial
  // first/final month) — anywhere in the middle it's unexplained (e.g. an
  // LOA adjustment this system has no evidence for) and forces a review
  // rather than a guess.
  const partialIndexes = shapes.map((s, i) => (s === 'partial' ? i : -1)).filter((i) => i >= 0);
  const partialAtEdgeOnly = partialIndexes.every((i) => i === 0 || i === shapes.length - 1);

  let hypothesis: 'flat_monthly' | 'daily_rate' | null = null;
  if (allOne) hypothesis = 'flat_monthly';
  else if (allDayLike && partialAtEdgeOnly) hypothesis = 'daily_rate';

  if (!hypothesis) {
    return reviewNeeded(
      ['Invoice quantities do not consistently match either a flat-monthly (qty always 1) or daily-rate (qty matching calendar days) pattern'],
      invoicesAnalyzed,
      entries.length
    );
  }

  const allDescriptions = entries.map((e) => (e.description || '').toLowerCase()).join(' ');
  const mentionsDaily = /\bdaily\b|per\s*diem|\/\s*day\b/i.test(allDescriptions);
  const mentionsFlat = /\bmonthly\b|\bflat\s*rate\b/i.test(allDescriptions);
  if (hypothesis === 'flat_monthly' && mentionsDaily) {
    return reviewNeeded(
      ['Invoice line descriptions reference daily/per-diem billing, but the quantity pattern looks like flat monthly billing'],
      invoicesAnalyzed,
      entries.length
    );
  }
  if (hypothesis === 'daily_rate' && mentionsFlat) {
    return reviewNeeded(
      ['Invoice line descriptions reference monthly/flat billing, but the quantity pattern looks like daily-rate billing'],
      invoicesAnalyzed,
      entries.length
    );
  }

  // Rate-change / era detection: walk backward from the most recent
  // invoice, grouping the contiguous run that shares the exact same rate
  // value. Older invoices at a different rate are excluded from the
  // suggestion (not averaged, not blended) — see module header.
  const rateValueOf = (e: BaseLineEntry) => (hypothesis === 'flat_monthly' ? e.amountCents : e.unitPriceCents);
  const latestRate = rateValueOf(entries[entries.length - 1]!);
  let eraStart = entries.length - 1;
  while (eraStart > 0 && rateValueOf(entries[eraStart - 1]!) === latestRate) eraStart--;
  const era = entries.slice(eraStart);

  if (era.length < 2) {
    return reviewNeeded(
      ['The most recent rate differs from the invoice immediately before it, and there are not enough consecutive invoices at the current rate to confirm it is stable'],
      invoicesAnalyzed,
      era.length
    );
  }

  const distinctMonthLengths = new Set(
    era.map((e) => {
      const parts = parseDateOnlyParts(e.txnDate)!;
      return daysInMonth(parts.y, parts.m);
    })
  ).size;
  const hadOlderEra = eraStart > 0;

  const confidence: Confidence = era.length >= 3 && distinctMonthLengths >= 2 ? 'high' : 'medium';

  const evidence: string[] = [`${invoicesAnalyzed} invoice(s) analyzed; ${era.length} used for the current rate`];
  if (hypothesis === 'flat_monthly') {
    evidence.push(`Recurring base-care amount was $${(latestRate / 100).toFixed(2)} on all ${era.length} invoice(s) in the current rate era`);
    evidence.push(`Quantity was 1 on all ${era.length} invoice(s)`);
  } else {
    evidence.push(`Unit price was $${(latestRate / 100).toFixed(2)} on all ${era.length} invoice(s) in the current rate era`);
    evidence.push('Quantities matched the number of calendar days in each invoice’s billing month');
    evidence.push('Invoice amount equaled qty × unit price on every invoice analyzed');
  }
  evidence.push(`${distinctMonthLengths} distinct month length(s) observed in the current rate era`);
  if (hadOlderEra) evidence.push(`${eraStart} older invoice(s) at a different rate were excluded — a rate change was detected`);
  const totalOtherLines = entries.reduce((sum, e) => sum + e.otherLineCount, 0);
  if (totalOtherLines > 0) evidence.push(`${totalOtherLines} other (non-recurring) line item(s) across the analyzed invoices were ignored for this classification`);
  if (!baseLine.fullCoverage) evidence.push('The recurring base-care charge was not present on every analyzed invoice');

  const suggestedBillingEffectiveDate = hypothesis === 'daily_rate' ? monthStartOf(era[0]!.txnDate) : null;

  return {
    suggestedMethod: hypothesis,
    confidence,
    suggestedMonthlyRateCents: hypothesis === 'flat_monthly' ? latestRate : null,
    suggestedDailyRateCents: hypothesis === 'daily_rate' ? latestRate : null,
    suggestedBillingEffectiveDate,
    invoicesAnalyzed,
    eraInvoiceCount: era.length,
    reasons: [],
    evidence
  };
}
