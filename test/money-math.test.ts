import { test } from "node:test";
import assert from "node:assert/strict";
import { totals, emptyParts, estimateFee, parseCsv, parsePayQuicker, looseDate, looseCents, bestMonth, toCsv, histTotals } from "../src/worker/money-math.ts";

test("totals follow income - cost of sales - operating", () => {
  const t = totals({ ...emptyParts(), sales: 100000, payouts: 20000, other_income: 5000, senegence_orders: 40000, square_fees: 3000, gifts: 2000, red_aspen: 1000, operating: 15000 });
  assert.equal(t.income, 125000);
  assert.equal(t.cost_of_sales, 46000);
  assert.equal(t.gross, 79000);
  assert.equal(t.net, 64000);
  assert.equal(t.margin_pct, 51.2);
  assert.equal(totals(emptyParts()).margin_pct, null);
});

test("spreadsheet months", () => {
  const t = histTotals(296600, null, 174400);
  assert.equal(t.income, 296600);
  assert.equal(t.net, 122200);
});

test("fee estimate", () => {
  assert.equal(estimateFee(18200, 300), 546);
  assert.equal(estimateFee(0, 300), 0);
});

test("csv with quotes and newlines", () => {
  assert.deepEqual(parseCsv('a,"b, c","say ""hi"""\r\n1,"two\nlines",3\n\n'), [["a", "b, c", 'say "hi"'], ["1", "two\nlines", "3"]]);
  assert.equal(toCsv([["a,b", 'q"'], [1]]), '"a,b","q"""\r\n1\r\n');
});

test("loose dates and amounts", () => {
  assert.equal(looseDate("12/05/2026 3:14 PM"), "2026-12-05");
  assert.equal(looseDate("2026-12-05T10:00:00Z"), "2026-12-05");
  assert.equal(looseDate("Dec 5, 2026"), "2026-12-05");
  assert.equal(looseDate("5 Dec 2026"), "2026-12-05");
  assert.equal(looseDate("1/2/26"), "2026-01-02");
  assert.equal(looseDate("nope"), null);
  assert.equal(looseCents("$1,234.56"), 123456);
  assert.equal(looseCents("(12.00)"), -1200);
  assert.equal(looseCents("-$5.10"), -510);
  assert.equal(looseCents(""), null);
});

test("PayQuicker file: money in only, failed skipped, ids kept", () => {
  const csv = [
    "Date,Transaction ID,Display Amount,Decimal Amount,Currency,Description,Memo,Status",
    '11/28/2026,TX100,"$412.50",412.50,USD,SeneGence International,Weekly commission,Completed',
    "11/29/2026,TX101,-$400.00,-400.00,USD,Transfer to bank,,Completed",
    "11/30/2026,TX102,$25.00,25.00,USD,SeneGence International,Bonus,Failed",
    "bad date,TX103,$1.00,1.00,USD,x,,Completed",
  ].join("\n");
  const r = parsePayQuicker(csv);
  assert.equal(r.rows.length, 1);
  assert.deepEqual(r.rows[0], { paid_on: "2026-11-28", amount_cents: 41250, transaction_id: "TX100", description: "SeneGence International", memo: "Weekly commission", status: "Completed" });
  assert.equal(r.skipped_out, 1);
  assert.equal(r.skipped_failed, 1);
  assert.equal(r.unreadable, 1);
  assert.throws(() => parsePayQuicker("Name,Thing\nx,y"));
});

test("best month ignores empty months", () => {
  assert.deepEqual(bestMonth([{ month: "2026-01", net: 0, income: 0 }, { month: "2026-02", net: -500, income: 100 }, { month: "2026-03", net: 900, income: 2000 }]), { month: "2026-03", net: 900 });
  assert.equal(bestMonth([{ month: "2026-01", net: 0, income: 0 }]), null);
});
