// Run: npm test
import { test } from "node:test";
import assert from "node:assert/strict";
import { parseTiers, parseLevels, quarterOf, weekBuckets, weekOfDay, pace, levelFor, quarterDaysLeft, tripProgress, shiftMonth } from "../src/worker/pv.ts";

test("seminar-year quarters", () => {
  assert.deepEqual(quarterOf("2026-12-06").months, ["2026-10", "2026-11", "2026-12"]);
  assert.equal(quarterOf("2026-12-06").q, 3);
  assert.equal(quarterOf("2027-02-10").q, 4);
  assert.equal(quarterOf("2027-02-10").start, "2027-01-01");
  assert.equal(quarterOf("2026-04-01").label, "Q1 (Apr to Jun)");
  assert.equal(quarterOf("2026-09-30").end, "2026-09-30");
  assert.equal(quarterDaysLeft(quarterOf("2026-12-06"), "2026-12-06"), 26);
});

test("weeks of the month", () => {
  assert.equal(weekBuckets("2026-12").length, 5);
  assert.equal(weekBuckets("2027-02").length, 4);
  assert.deepEqual(weekBuckets("2026-12")[4], { w: 5, start: "2026-12-29", end: "2026-12-31" });
  assert.equal(weekOfDay("2026-12-08"), 2);
  assert.equal(weekOfDay("2026-12-31"), 5);
});

test("pace wording", () => {
  assert.equal(pace(320000, 3000, "2026-12", "2026-12-20").status, "hit");
  const on = pace(150000, 3000, "2026-12", "2026-12-15");
  assert.equal(on.status, "on_pace");
  const behind = pace(50000, 3000, "2026-12", "2026-12-20");
  assert.equal(behind.status, "behind");
  assert.equal(behind.daysLeft, 12);
  assert.match(behind.message, /^About 209 PV a day reaches 3,000/);
  assert.equal(pace(0, 3000, "2026-12", "2026-12-01").status, "fresh");
  assert.equal(pace(280000, 3000, "2026-11", "2026-12-06").message, "Finished at 2,800 PV.");
});

test("levels, tiers and trips", () => {
  const lv = parseLevels("Ruby:5000,Sapphire:10000,Emerald:15000,Amethyst:20000");
  assert.deepEqual(levelFor(lv, 742000), { current: { name: "Ruby", pv: 5000 }, next: { name: "Sapphire", pv: 10000 }, toNext: 2580 });
  assert.equal(levelFor(lv, 2_100_000).next, null);
  assert.equal(parseTiers("50:750,20:0,30:100,40:300").at(-1)!.minPv, 750);
  assert.equal(parseTiers("junk").length, 4);
  const t = tripProgress([{ id: "a", pv_needed: 8000, dpv_needed: 20000 }, { id: "b", pv_needed: 12000, dpv_needed: 10000 }], 900000, 1_200_000);
  assert.equal(t.best!.id, "b");
  assert.equal(t.rows[0].pct, 71);
  assert.equal(shiftMonth("2026-01", -1), "2025-12");
});

test("front-load meter and day", async () => {
  const { orderTier, isFrontLoadDay, parseTiers: pt } = await import("../src/worker/pv.ts");
  const tiers = pt("20:0,30:100,40:300,50:750");
  assert.deepEqual(orderTier(0, tiers).next, { pct: 30, min_pv: 100, to_go: 100 });
  assert.equal(orderTier(31050, tiers).pct, 40);
  assert.equal(orderTier(31050, tiers).next?.to_go, 439.5);
  assert.equal(orderTier(80000, tiers).next, null);
  assert.equal(orderTier(37500, tiers).fill_pct, 50);
  assert.equal(isFrontLoadDay("2026-12-01", 1), true);
  assert.equal(isFrontLoadDay("2026-12-02", 1), false);
  assert.equal(isFrontLoadDay("2027-02-28", 31), true);
});
