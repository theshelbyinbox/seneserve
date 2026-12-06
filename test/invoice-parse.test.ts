// Run: node --experimental-strip-types --test test/invoice-parse.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { parseInvoice, parseLines, toIsoDate, discountForPv } from "../src/worker/invoice-parse.ts";

const TAB = [
  "Order #: 40012345",
  "Order Date: 12/01/2026",
  "Ship To: Jane Sample",
  "jane@example.com",
  "Quantity\tItem ID\tDescription\tPV\tPrice\tTotal PV\tTotal Cost",
  "1\t3279D\tLight MakeSense Color Correcting Tinted Moisturizer\t24.00\t$48\t24.00\t$48",
  "2\t2658A\tLight Translucent Loose Powder\t27.50\t$55\t55.00\t$110",
  "1\tMKS3371B\tC-Bright Dark Spot Corrector Individual Sample\t0.00\t$0\t0.00\t$0",
  "Subtotal: $158.00",
  "Shipping: $6.95",
  "Tax: $12.40",
  "Order Total: $177.35",
].join("\n");

test("tab separated invoice", () => {
  const p = parseInvoice(TAB);
  assert.equal(p.lines.length, 3);
  assert.deepEqual(p.lines[1], {
    quantity: 2, item_id: "2658A", description: "Light Translucent Loose Powder", pv_x100: 2750, price_cents: 5500,
    total_pv_x100: 5500, total_cost_cents: 11000, is_sample: false, check: null,
  });
  assert.equal(p.lines[2].is_sample, true);
  assert.equal(p.senegence_no, "40012345");
  assert.equal(p.ordered_on, "2026-12-01");
  assert.equal(p.shipping_cents, 695);
  assert.equal(p.tax_cents, 1240);
  assert.equal(p.order_total_cents, 17735);
  assert.equal(p.name, "Jane Sample");
  assert.equal(p.email, "jane@example.com");
  assert.equal(p.total_pv_x100, 7900);
  assert.equal(p.retail_cents, 15800);
});

test("space separated rows", () => {
  const lines = parseLines("1 3145B Almond MakeSense 26.00 $52.00 26.00 $52.00\n3 1386 Legacy Lips LipSense (0.20 fl oz) 8.00 $16.00 24.00 $48.00");
  assert.equal(lines.length, 2);
  assert.equal(lines[1].description, "Legacy Lips LipSense (0.20 fl oz)");
  assert.equal(lines[1].quantity, 3);
  assert.equal(lines[1].total_cost_cents, 4800);
});

test("one cell per line, with a wrapped description", () => {
  const text = "Quantity\nItem ID\nDescription\nPV\nPrice\nTotal PV\nTotal Cost\n1\n2343\nDeep Brown BrowSense Long Lasting Brow Building Cream\nw/ Applicator Brush & Pouch\n15.50\n$31\n15.50\n$31\n1\n3274C\nToasted Rose BlushSense\n17.50\n$35\n17.50\n$35\n";
  const lines = parseLines(text);
  assert.equal(lines.length, 2);
  assert.equal(lines[0].description, "Deep Brown BrowSense Long Lasting Brow Building Cream w/ Applicator Brush & Pouch");
  assert.equal(lines[1].item_id, "3274C");
});

test("flags rows whose math is off", () => {
  const [l] = parseLines("2\t3274C\tToasted Rose BlushSense\t17.50\t$35\t17.50\t$70");
  assert.match(l.check ?? "", /Total PV/);
});

test("dates and tiers", () => {
  assert.equal(toIsoDate("Dec 4, 2026"), "2026-12-04");
  assert.equal(toIsoDate("December 14 2026"), "2026-12-14");
  assert.equal(toIsoDate("1/9/26"), "2026-01-09");
  assert.equal(toIsoDate("2026-02-30x"), "2026-02-30");
  assert.equal(discountForPv(76000), 50);
  assert.equal(discountForPv(30000), 40);
  assert.equal(discountForPv(9999), 20);
});

test("nothing found", () => {
  const p = parseInvoice("hello there\nno table here");
  assert.equal(p.lines.length, 0);
  assert.equal(p.ordered_on, null);
});
