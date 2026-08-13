import { describe, expect, it } from 'vitest';
import { analyzeCustomerBilling, mapQboInvoiceToInput, type InvoiceInput, type InvoiceLineInput } from '../src/lib/billingAnalyzer';

function careLine(qty: number, unitPriceCents: number, overrides: Partial<InvoiceLineInput> = {}): InvoiceLineInput {
  return {
    itemId: 'item-care',
    itemName: 'Residential Care',
    description: null,
    qty,
    unitPriceCents,
    amountCents: qty * unitPriceCents,
    ...overrides
  };
}

function inv(invoiceId: string, txnDate: string, lines: InvoiceLineInput[]): InvoiceInput {
  return { invoiceId, txnDate, lines };
}

describe('analyzeCustomerBilling — flat monthly', () => {
  it('classifies a clear flat-monthly history (Feb/Mar/Apr) as High confidence', () => {
    const result = analyzeCustomerBilling([
      inv('1', '2026-02-20', [careLine(1, 600000)]),
      inv('2', '2026-03-20', [careLine(1, 600000)]),
      inv('3', '2026-04-20', [careLine(1, 600000)])
    ]);
    expect(result.suggestedMethod).toBe('flat_monthly');
    expect(result.confidence).toBe('high');
    expect(result.suggestedMonthlyRateCents).toBe(600000);
    expect(result.suggestedDailyRateCents).toBeNull();
    expect(result.suggestedBillingEffectiveDate).toBeNull();
  });

  it('ignores a one-time fee that appears on only a single invoice', () => {
    const result = analyzeCustomerBilling([
      inv('1', '2026-02-20', [careLine(1, 600000)]),
      inv('2', '2026-03-20', [careLine(1, 600000), { itemId: 'item-transport', itemName: 'Transportation Fee', description: null, qty: 1, unitPriceCents: 5000, amountCents: 5000 }]),
      inv('3', '2026-04-20', [careLine(1, 600000)])
    ]);
    expect(result.suggestedMethod).toBe('flat_monthly');
    expect(result.suggestedMonthlyRateCents).toBe(600000);
    expect(result.evidence.some((e) => e.includes('other (non-recurring) line item'))).toBe(true);
  });

  it('breaks a tie between two fully-recurring lines by preferring the one that looks like a care charge', () => {
    const communityFee: InvoiceLineInput = { itemId: 'item-fee', itemName: 'Community Fee', description: null, qty: 1, unitPriceCents: 20000, amountCents: 20000 };
    const result = analyzeCustomerBilling([
      inv('1', '2026-02-20', [careLine(1, 600000), communityFee]),
      inv('2', '2026-03-20', [careLine(1, 600000), communityFee]),
      inv('3', '2026-04-20', [careLine(1, 600000), communityFee])
    ]);
    expect(result.suggestedMethod).toBe('flat_monthly');
    expect(result.suggestedMonthlyRateCents).toBe(600000);
  });
});

describe('analyzeCustomerBilling — daily rate', () => {
  it('classifies a clear daily-rate history across 28/30/31-day months as High confidence', () => {
    const result = analyzeCustomerBilling([
      inv('1', '2026-02-20', [careLine(28, 22000)]), // Feb 2026 (non-leap) = 28 days
      inv('2', '2026-03-20', [careLine(31, 22000)]),
      inv('3', '2026-04-20', [careLine(30, 22000)])
    ]);
    expect(result.suggestedMethod).toBe('daily_rate');
    expect(result.confidence).toBe('high');
    expect(result.suggestedDailyRateCents).toBe(22000);
    expect(result.suggestedMonthlyRateCents).toBeNull();
    expect(result.suggestedBillingEffectiveDate).toBe('2026-02-01');
  });

  it('correctly matches a 29-day February in a leap year', () => {
    const result = analyzeCustomerBilling([
      inv('1', '2024-01-20', [careLine(31, 20000)]),
      inv('2', '2024-02-20', [careLine(29, 20000)]), // 2024 is a leap year
      inv('3', '2024-03-20', [careLine(31, 20000)])
    ]);
    expect(result.suggestedMethod).toBe('daily_rate');
    expect(result.confidence).toBe('high');
    expect(result.suggestedDailyRateCents).toBe(20000);
  });

  it('accepts a partial-quantity invoice at the chronological start as a legitimate partial first month', () => {
    const result = analyzeCustomerBilling([
      inv('1', '2026-06-20', [careLine(15, 22000)]), // moved in mid-June
      inv('2', '2026-07-20', [careLine(31, 22000)]),
      inv('3', '2026-08-20', [careLine(31, 22000)])
    ]);
    expect(result.suggestedMethod).toBe('daily_rate');
    expect(result.suggestedDailyRateCents).toBe(22000);
    expect(result.confidence).toBe('high');
  });

  it('flags review_needed when a partial quantity appears in the middle of the history, not at either edge', () => {
    const result = analyzeCustomerBilling([
      inv('1', '2026-06-20', [careLine(30, 22000)]),
      inv('2', '2026-07-20', [careLine(15, 22000)]), // unexplained mid-history partial
      inv('3', '2026-08-20', [careLine(31, 22000)])
    ]);
    expect(result.suggestedMethod).toBe('review_needed');
  });
});

describe('analyzeCustomerBilling — rate changes', () => {
  it('identifies a rate-change boundary and suggests only the latest stable rate', () => {
    const result = analyzeCustomerBilling([
      inv('1', '2026-01-20', [careLine(31, 20000)]),
      inv('2', '2026-02-20', [careLine(28, 20000)]),
      inv('3', '2026-03-20', [careLine(31, 20000)]),
      inv('4', '2026-04-20', [careLine(30, 20000)]),
      inv('5', '2026-05-20', [careLine(31, 20000)]),
      inv('6', '2026-06-20', [careLine(30, 22000)]),
      inv('7', '2026-07-20', [careLine(31, 22000)]),
      inv('8', '2026-08-20', [careLine(31, 22000)])
    ]);
    expect(result.suggestedMethod).toBe('daily_rate');
    expect(result.suggestedDailyRateCents).toBe(22000);
    expect(result.eraInvoiceCount).toBe(3);
    expect(result.confidence).toBe('high');
    expect(result.evidence.some((e) => /older invoice/.test(e))).toBe(true);
    expect(result.suggestedBillingEffectiveDate).toBe('2026-06-01');
  });

  it('flags review_needed when the most recent rate differs from history but has not yet formed a stable run', () => {
    const result = analyzeCustomerBilling([
      inv('1', '2026-01-20', [careLine(31, 20000)]),
      inv('2', '2026-02-20', [careLine(28, 20000)]),
      inv('3', '2026-03-20', [careLine(31, 20000)]),
      inv('4', '2026-04-20', [careLine(30, 22000)]) // only one invoice at the new rate so far
    ]);
    expect(result.suggestedMethod).toBe('review_needed');
  });
});

describe('analyzeCustomerBilling — confidence tiers', () => {
  it('rates confidence as Medium when only two invoices support the current rate', () => {
    const result = analyzeCustomerBilling([
      inv('1', '2026-06-20', [careLine(30, 22000)]), // June has 30 days
      inv('2', '2026-07-20', [careLine(31, 22000)])
    ]);
    expect(result.suggestedMethod).toBe('daily_rate');
    expect(result.confidence).toBe('medium');
  });

  it('rates confidence as Medium when three consecutive invoices share a rate but all fall in same-length months', () => {
    const result = analyzeCustomerBilling([
      inv('1', '2026-04-20', [careLine(30, 20000)]),
      inv('2', '2026-06-20', [careLine(30, 20000)]),
      inv('3', '2026-09-20', [careLine(30, 20000)])
    ]);
    expect(result.suggestedMethod).toBe('daily_rate');
    expect(result.confidence).toBe('medium');
  });
});

describe('analyzeCustomerBilling — ambiguous / review needed cases', () => {
  it('flags review_needed with zero invoices', () => {
    const result = analyzeCustomerBilling([]);
    expect(result.suggestedMethod).toBe('review_needed');
    expect(result.confidence).toBe('low');
    expect(result.reasons[0]).toMatch(/no invoice history/i);
  });

  it('flags review_needed with exactly one invoice ("one invoice only")', () => {
    const result = analyzeCustomerBilling([inv('1', '2026-04-20', [careLine(1, 600000)])]);
    expect(result.suggestedMethod).toBe('review_needed');
    expect(result.reasons[0]).toMatch(/only one invoice/i);
  });

  it('flags review_needed when quantities mix flat-style and daily-style patterns with no explanation ("conflicting history")', () => {
    const result = analyzeCustomerBilling([
      inv('1', '2026-02-20', [careLine(1, 600000)]),
      inv('2', '2026-03-20', [careLine(31, 20000)]),
      inv('3', '2026-04-20', [careLine(1, 600000)])
    ]);
    expect(result.suggestedMethod).toBe('review_needed');
  });

  it('flags review_needed when multiple equally-recurring lines cannot be disambiguated ("multiple invoice lines")', () => {
    const chargeA: InvoiceLineInput = { itemId: 'item-a', itemName: 'Charge A', description: null, qty: 1, unitPriceCents: 300000, amountCents: 300000 };
    const chargeB: InvoiceLineInput = { itemId: 'item-b', itemName: 'Charge B', description: null, qty: 1, unitPriceCents: 300000, amountCents: 300000 };
    const result = analyzeCustomerBilling([
      inv('1', '2026-02-20', [chargeA, chargeB]),
      inv('2', '2026-03-20', [chargeA, chargeB]),
      inv('3', '2026-04-20', [chargeA, chargeB])
    ]);
    expect(result.suggestedMethod).toBe('review_needed');
    expect(result.reasons.join(' ')).toMatch(/isolate|competing/i);
  });

  it('flags review_needed when descriptions explicitly conflict with the detected quantity pattern', () => {
    const result = analyzeCustomerBilling([
      inv('1', '2026-06-20', [careLine(30, 20000, { description: 'Monthly flat rate' })]),
      inv('2', '2026-07-20', [careLine(31, 20000, { description: 'Monthly flat rate' })]),
      inv('3', '2026-08-20', [careLine(31, 20000, { description: 'Monthly flat rate' })])
    ]);
    expect(result.suggestedMethod).toBe('review_needed');
  });

  it('flags review_needed when a base-care line amount does not equal qty x unit price ("credit"-style corruption)', () => {
    const result = analyzeCustomerBilling([
      inv('1', '2026-06-20', [careLine(30, 22000)]),
      inv('2', '2026-07-20', [{ ...careLine(31, 22000), amountCents: 999999 }]),
      inv('3', '2026-08-20', [careLine(31, 22000)])
    ]);
    expect(result.suggestedMethod).toBe('review_needed');
  });

  it('flags review_needed when quantities do not correspond to any explainable pattern', () => {
    const result = analyzeCustomerBilling([
      inv('1', '2026-06-20', [careLine(45, 20000)]), // more days than the month has — anomalous
      inv('2', '2026-07-20', [careLine(31, 20000)])
    ]);
    expect(result.suggestedMethod).toBe('review_needed');
  });
});

describe('mapQboInvoiceToInput', () => {
  it('extracts a SalesItemLineDetail line with dollars converted to cents', () => {
    const result = mapQboInvoiceToInput({
      Id: 'inv-1',
      TxnDate: '2026-08-20',
      Line: [{ Amount: 6820, Description: 'Care', DetailType: 'SalesItemLineDetail', SalesItemLineDetail: { ItemRef: { value: '5', name: 'Residential Care' }, Qty: 31, UnitPrice: 220 } }]
    });
    expect(result).not.toBeNull();
    expect(result!.lines[0]).toMatchObject({ itemId: '5', itemName: 'Residential Care', qty: 31, unitPriceCents: 22000, amountCents: 682000 });
  });

  it('excludes a negative-amount line (credit/adjustment) from the mapped lines', () => {
    const result = mapQboInvoiceToInput({
      Id: 'inv-1',
      TxnDate: '2026-08-20',
      Line: [
        { Amount: 6820, DetailType: 'SalesItemLineDetail', SalesItemLineDetail: { ItemRef: { value: '5', name: 'Residential Care' }, Qty: 31, UnitPrice: 220 } },
        { Amount: -100, DetailType: 'SalesItemLineDetail', SalesItemLineDetail: { ItemRef: { value: '9', name: 'Adjustment' }, Qty: 1, UnitPrice: -100 } }
      ]
    });
    expect(result!.lines).toHaveLength(1);
    expect(result!.lines[0]!.itemId).toBe('5');
  });

  it('excludes non-SalesItemLineDetail lines such as discounts and subtotals', () => {
    const result = mapQboInvoiceToInput({
      Id: 'inv-1',
      TxnDate: '2026-08-20',
      Line: [
        { Amount: 6820, DetailType: 'SalesItemLineDetail', SalesItemLineDetail: { ItemRef: { value: '5', name: 'Residential Care' }, Qty: 31, UnitPrice: 220 } },
        { Amount: 50, DetailType: 'DiscountLineDetail' },
        { Amount: 6870, DetailType: 'SubTotalLineDetail' }
      ]
    });
    expect(result!.lines).toHaveLength(1);
  });

  it('returns null for an invoice with no usable lines', () => {
    expect(mapQboInvoiceToInput({ Id: 'inv-1', TxnDate: '2026-08-20', Line: [] })).toBeNull();
  });

  it('returns null for a missing or invalid TxnDate', () => {
    expect(
      mapQboInvoiceToInput({ Id: 'inv-1', TxnDate: 'not-a-date', Line: [{ Amount: 100, DetailType: 'SalesItemLineDetail', SalesItemLineDetail: {} }] })
    ).toBeNull();
  });

  it('returns null for a missing invoice Id', () => {
    expect(mapQboInvoiceToInput({ TxnDate: '2026-08-20', Line: [{ Amount: 100, DetailType: 'SalesItemLineDetail', SalesItemLineDetail: {} }] })).toBeNull();
  });
});
