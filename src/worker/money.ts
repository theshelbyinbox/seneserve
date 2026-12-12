// The Money page: monthly profit, the year, and a tax summary.
// Every number is worked out from dated records (orders, SeneGence orders, payouts, entries, gifts),
// except months she closed (a saved snapshot) and old months from her spreadsheets (hist_* on months).
import { route, readJson, type Ctx } from "./router";
import { json, HttpError } from "./http";
import { newId } from "./db";
import { isDate } from "./dates";
import { loadSettings } from "./settings";
import { shiftMonth, lastDay } from "./pv";
import { replacePhoto, removePhoto } from "./photos";
import {
  totals, histTotals, emptyParts, estimateFee, parsePayQuicker, bestMonth, toCsv, categoriesFor,
  INCOME_CATEGORIES, COST_CATEGORIES, EXPENSE_CATEGORIES, BUSINESSES, expenseFromCsv, type MoneyParts, type MoneyTotals,
} from "./money-math";

const isMonth = (s: unknown): s is string => typeof s === "string" && /^\d{4}-(0[1-9]|1[0-2])$/.test(s);
const RECEIPT_BYTES = 450_000;

interface MoneySettings { square_fee_bp: number; mileage_rate_tenths: number | null; profit_goal_cents: number | null }

async function moneySettings(ctx: Ctx): Promise<MoneySettings> {
  const r = await ctx.db.first<MoneySettings>(
    `SELECT COALESCE(s.square_fee_bp, 300) AS square_fee_bp, s.mileage_rate_tenths, s.profit_goal_cents
       FROM distributors d LEFT JOIN settings s ON s.distributor_id = d.id WHERE d.id = ?1`,
  );
  return r ?? { square_fee_bp: 300, mileage_rate_tenths: null, profit_goal_cents: null };
}

interface MonthRow {
  month: string; stock_on_hand_cents: number | null; notes: string | null; closed_at: string | null; closed_totals: string | null;
  hist_sales_cents: number | null; hist_cost_cents: number | null; hist_expenses_cents: number | null;
}
const monthRows = (ctx: Ctx, from: string, to: string) =>
  ctx.db.all<MonthRow>(
    `SELECT month, stock_on_hand_cents, notes, closed_at, closed_totals, hist_sales_cents, hist_cost_cents, hist_expenses_cents
       FROM months WHERE distributor_id = ?1 AND month BETWEEN ?2 AND ?3`, from, to,
  );

interface FeeInfo { known: number; estimated: number; estimated_on: number }

/** The raw pieces for every month between two months, from grouped queries (a handful of reads, whatever the range). */
async function partsByMonth(ctx: Ctx, from: string, to: string, feeBp: number) {
  const a = `${from}-01`, b = lastDay(to);
  const [sales, sg, gifts, payouts, entries] = await Promise.all([
    ctx.db.all<{ m: string; sales: number; known: number; unknown_base: number }>(
      `SELECT substr(sold_on, 1, 7) AS m, SUM(total_cents - tax_cents) AS sales,
              SUM(COALESCE(square_fee_cents, 0)) AS known,
              SUM(CASE WHEN square_fee_cents IS NULL THEN total_cents ELSE 0 END) AS unknown_base
         FROM orders WHERE distributor_id = ?1 AND source != 'senegence_web' AND sold_on BETWEEN ?2 AND ?3 GROUP BY m`, a, b,
    ),
    ctx.db.all<{ m: string; c: number }>(
      `SELECT substr(ordered_on, 1, 7) AS m, SUM(total_cost_cents + shipping_cents + tax_cents) AS c FROM senegence_orders
        WHERE distributor_id = ?1 AND kind = 'stock' AND status = 'placed' AND ordered_on BETWEEN ?2 AND ?3 GROUP BY m`, a, b,
    ),
    ctx.db.all<{ m: string; c: number }>(
      `SELECT substr(COALESCE(substr(ga.sent_at, 1, 10), o.sold_on), 1, 7) AS m, SUM(COALESCE(ga.cost_cents, gt.cost_cents, 0)) AS c
         FROM gift_awards ga JOIN orders o ON o.id = ga.order_id AND o.distributor_id = ga.distributor_id
         LEFT JOIN gift_tiers gt ON gt.distributor_id = ga.distributor_id AND gt.min_cents = ga.tier_cents
        WHERE ga.distributor_id = ?1 AND COALESCE(substr(ga.sent_at, 1, 10), o.sold_on) BETWEEN ?2 AND ?3 GROUP BY m`, a, b,
    ),
    ctx.db.all<{ m: string; c: number }>(
      `SELECT substr(paid_on, 1, 7) AS m, SUM(amount_cents) AS c FROM payouts
        WHERE distributor_id = ?1 AND paid_on BETWEEN ?2 AND ?3 GROUP BY m`, a, b,
    ),
    ctx.db.all<{ m: string; kind: string; c: number }>(
      `SELECT substr(on_date, 1, 7) AS m, kind, SUM(amount_cents) AS c FROM money_entries
        WHERE distributor_id = ?1 AND confirmed >= 0 AND on_date BETWEEN ?2 AND ?3 GROUP BY m, kind`, a, b,
    ),
  ]);
  const parts = new Map<string, MoneyParts>();
  const fees = new Map<string, FeeInfo>();
  const get = (m: string) => {
    let p = parts.get(m);
    if (!p) { p = emptyParts(); parts.set(m, p); }
    return p;
  };
  for (const r of sales) {
    const est = estimateFee(r.unknown_base ?? 0, feeBp);
    const p = get(r.m);
    p.sales = r.sales ?? 0;
    p.square_fees = (r.known ?? 0) + est;
    fees.set(r.m, { known: r.known ?? 0, estimated: est, estimated_on: r.unknown_base ?? 0 });
  }
  for (const r of sg) get(r.m).senegence_orders = r.c ?? 0;
  for (const r of gifts) get(r.m).gifts = r.c ?? 0;
  for (const r of payouts) get(r.m).payouts = r.c ?? 0;
  for (const r of entries) {
    const p = get(r.m);
    if (r.kind === "income") p.other_income += r.c ?? 0;
    else if (r.kind === "cost_of_sales") p.red_aspen += r.c ?? 0;
    else if (r.kind === "expense") p.operating += r.c ?? 0;
  }
  return { parts, fees };
}

type Source = "closed" | "sheet" | "records" | "empty";

/** Which numbers a month shows: a closed snapshot, then her spreadsheet totals, then live records. */
function monthTotals(live: MoneyParts | undefined, row: MonthRow | undefined): { totals: MoneyTotals; source: Source } {
  if (row?.closed_totals) {
    try { return { totals: totals(JSON.parse(row.closed_totals) as MoneyParts), source: "closed" }; } catch { /* fall through */ }
  }
  if (row && row.hist_sales_cents !== null) {
    return { totals: histTotals(row.hist_sales_cents, row.hist_cost_cents, row.hist_expenses_cents), source: "sheet" };
  }
  const t = totals(live ?? emptyParts());
  const empty = !live || Object.values(live).every((v) => v === 0);
  return { totals: t, source: empty ? "empty" : "records" };
}

async function assertOpen(ctx: Ctx, date: string) {
  const r = await ctx.db.first<{ closed_at: string | null }>(
    "SELECT closed_at FROM months WHERE distributor_id = ?1 AND month = ?2", date.slice(0, 7),
  );
  if (r?.closed_at) throw new HttpError(409, `${monthName(date.slice(0, 7))} is closed. Reopen it on the Money page to change it.`);
}
const MONTH_NAMES = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const monthName = (m: string) => `${MONTH_NAMES[Number(m.slice(5, 7)) - 1]} ${m.slice(0, 4)}`;

/** Subscriptions fill themselves in for each month she looks at (up to this month), once. */
async function fillRecurring(ctx: Ctx, month: string, today: string) {
  if (month > today.slice(0, 7)) return;
  const subs = await ctx.db.all<{ id: string; name: string; amount_cents: number; category: string; business: string; day_of_month: number }>(
    `SELECT id, name, amount_cents, category, business, day_of_month FROM recurring_expenses
      WHERE distributor_id = ?1 AND active = 1 AND substr(starts_on, 1, 7) <= ?2`, month,
  );
  if (!subs.length) return;
  const last = Number(lastDay(month).slice(8, 10));
  await ctx.db.batch(subs.map((s) => ctx.db.prepare(
    `INSERT OR IGNORE INTO money_entries (distributor_id, id, kind, on_date, category, amount_cents, vendor, business, recurring_id, confirmed)
     VALUES (?1, ?2, 'expense', ?3, ?4, ?5, ?6, ?7, ?8, 0)`,
    newId(), `${month}-${String(Math.min(Math.max(1, s.day_of_month), last)).padStart(2, "0")}`, s.category, s.amount_cents, s.name, s.business, s.id,
  )));
}

// GET /api/money/month?month=2026-12
route("GET", "/api/money/month", async (ctx) => {
  const [s, ms] = await Promise.all([loadSettings(ctx), moneySettings(ctx)]);
  const qm = ctx.url.searchParams.get("month");
  const month = isMonth(qm) ? qm : s.today.slice(0, 7);
  const rowList = await monthRows(ctx, month, month);
  const row = rowList[0];
  if (!row?.closed_at) await fillRecurring(ctx, month, s.today);
  const a = `${month}-01`, b = lastDay(month);
  const [{ parts, fees }, entries, payouts, miles, sgOrders, recurring, counts] = await Promise.all([
    partsByMonth(ctx, month, month, ms.square_fee_bp),
    ctx.db.all(
      `SELECT id, kind, on_date, category, amount_cents, vendor, business, note, receipt_photo_id, recurring_id, confirmed
         FROM money_entries WHERE distributor_id = ?1 AND on_date BETWEEN ?2 AND ?3 ORDER BY on_date DESC, created_at DESC`, a, b,
    ),
    ctx.db.all(
      `SELECT id, paid_on, amount_cents, source, transaction_id, description, memo, status FROM payouts
        WHERE distributor_id = ?1 AND paid_on BETWEEN ?2 AND ?3 ORDER BY paid_on DESC`, a, b,
    ),
    ctx.db.all(
      "SELECT id, driven_on, miles_x10, purpose FROM mileage WHERE distributor_id = ?1 AND driven_on BETWEEN ?2 AND ?3 ORDER BY driven_on DESC", a, b,
    ),
    ctx.db.all(
      `SELECT id, ordered_on, senegence_no, total_pv_x100, total_cost_cents + shipping_cents + tax_cents AS paid_cents FROM senegence_orders
        WHERE distributor_id = ?1 AND kind = 'stock' AND status = 'placed' AND ordered_on BETWEEN ?2 AND ?3 ORDER BY ordered_on`, a, b,
    ),
    ctx.db.all(
      `SELECT id, name, amount_cents, category, business, day_of_month, starts_on, active FROM recurring_expenses
        WHERE distributor_id = ?1 ORDER BY active DESC, name`,
    ),
    ctx.db.first<{ orders: number; gifts: number }>(
      `SELECT (SELECT COUNT(*) FROM orders WHERE distributor_id = ?1 AND source != 'senegence_web' AND sold_on BETWEEN ?2 AND ?3) AS orders,
              (SELECT COUNT(*) FROM gift_awards ga JOIN orders o ON o.id = ga.order_id
                WHERE ga.distributor_id = ?1 AND COALESCE(substr(ga.sent_at, 1, 10), o.sold_on) BETWEEN ?2 AND ?3) AS gifts`, a, b,
    ),
  ]);
  const live = totals(parts.get(month) ?? emptyParts());
  const shown = monthTotals(parts.get(month), row);
  const prev = shiftMonth(month, -1);
  return json({
    month, today: s.today,
    totals: shown.totals, source: shown.source, live,
    changed_since_close: shown.source === "closed" && shown.totals.net !== live.net,
    fees: fees.get(month) ?? { known: 0, estimated: 0, estimated_on: 0 },
    counts: counts ?? { orders: 0, gifts: 0 },
    closed_at: row?.closed_at ?? null, notes: row?.notes ?? "", stock_on_hand_cents: row?.stock_on_hand_cents ?? null,
    entries, payouts, mileage: miles, senegence_orders: sgOrders, recurring, prev_month: prev,
    settings: { ...ms, mileage_rate_cents: ms.mileage_rate_tenths === null ? null : ms.mileage_rate_tenths / 10 },
    labels: { income: INCOME_CATEGORIES, cost_of_sales: COST_CATEGORIES, expense: EXPENSE_CATEGORIES, business: BUSINESSES },
  });
});

// GET /api/money/year?year=2026
route("GET", "/api/money/year", async (ctx) => {
  const [s, ms] = await Promise.all([loadSettings(ctx), moneySettings(ctx)]);
  const qy = Number(ctx.url.searchParams.get("year"));
  const year = Number.isInteger(qy) && qy >= 2000 && qy <= 2100 ? qy : Number(s.today.slice(0, 4));
  const from = `${year - 1}-01`, to = `${year}-12`;
  const [{ parts }, rows] = await Promise.all([partsByMonth(ctx, from, to, ms.square_fee_bp), monthRows(ctx, from, to)]);
  const byMonth = new Map(rows.map((r) => [r.month, r]));
  const yearRows = (y: number) => Array.from({ length: 12 }, (_, i) => {
    const m = `${y}-${String(i + 1).padStart(2, "0")}`;
    const t = monthTotals(parts.get(m), byMonth.get(m));
    return {
      month: m, source: t.source, income: t.totals.income, cost_of_sales: t.totals.cost_of_sales, operating: t.totals.operating,
      expenses: t.totals.cost_of_sales + t.totals.operating, net: t.totals.net, margin_pct: t.totals.margin_pct,
      future: m > s.today.slice(0, 7),
    };
  });
  const thisYear = yearRows(year), lastYear = yearRows(year - 1);
  const sum = (rs: typeof thisYear, k: "income" | "expenses" | "net") => rs.reduce((t, r) => t + r[k], 0);
  const ytdTo = year === Number(s.today.slice(0, 4)) ? s.today.slice(0, 7) : `${year}-12`;
  const ytd = thisYear.filter((r) => r.month <= ytdTo);
  const lastYtd = lastYear.filter((r) => r.month.slice(5) <= ytdTo.slice(5));
  return json({
    year, today: s.today, months: thisYear, last_year: lastYear,
    totals: { income: sum(thisYear, "income"), expenses: sum(thisYear, "expenses"), net: sum(thisYear, "net") },
    last_year_totals: { income: sum(lastYear, "income"), expenses: sum(lastYear, "expenses"), net: sum(lastYear, "net") },
    ytd_net: sum(ytd, "net"), last_ytd_net: sum(lastYtd, "net"),
    best: bestMonth(thisYear), profit_goal_cents: ms.profit_goal_cents,
  });
});

interface TaxLine { section: string; label: string; cents: number; note?: string }

async function taxSummary(ctx: Ctx, year: number) {
  const ms = await moneySettings(ctx);
  const a = `${year}-01-01`, b = `${year}-12-31`;
  const rows = await monthRows(ctx, `${year}-01`, `${year}-12`);
  // Months that only have spreadsheet totals are listed as such; the rest come from records.
  const sheetMonths = rows.filter((r) => r.hist_sales_cents !== null).map((r) => r.month).sort();
  const notSheet = (col: string) => (sheetMonths.length ? ` AND substr(${col}, 1, 7) NOT IN (${sheetMonths.map((m) => `'${m}'`).join(",")})` : "");
  const [{ parts, fees }, entries, miles] = await Promise.all([
    partsByMonth(ctx, `${year}-01`, `${year}-12`, ms.square_fee_bp),
    ctx.db.all<{ kind: string; category: string; c: number }>(
      `SELECT kind, category, SUM(amount_cents) AS c FROM money_entries
        WHERE distributor_id = ?1 AND confirmed >= 0 AND on_date BETWEEN ?2 AND ?3${notSheet("on_date")} GROUP BY kind, category`, a, b,
    ),
    ctx.db.first<{ miles_x10: number; trips: number }>(
      `SELECT COALESCE(SUM(miles_x10), 0) AS miles_x10, COUNT(*) AS trips FROM mileage
        WHERE distributor_id = ?1 AND driven_on BETWEEN ?2 AND ?3`, a, b,
    ),
  ]);
  const p = emptyParts();
  let feeEst = 0;
  for (const [m, x] of parts) {
    if (sheetMonths.includes(m)) continue;
    for (const k of Object.keys(p) as (keyof MoneyParts)[]) p[k] += x[k];
    feeEst += fees.get(m)?.estimated ?? 0;
  }
  const lines: TaxLine[] = [];
  const add = (section: string, label: string, cents: number, note?: string) => { if (cents) lines.push({ section, label, cents, note }); };
  add("Income", "Square and app sales (after discounts, without sales tax)", p.sales);
  add("Income", "SeneGence payouts", p.payouts);
  for (const e of entries.filter((x) => x.kind === "income")) add("Income", INCOME_CATEGORIES[e.category] ?? e.category, e.c);
  add("Cost of sales", "SeneGence orders (with shipping and tax)", p.senegence_orders);
  add("Cost of sales", "Square fees", p.square_fees, feeEst ? `includes $${(feeEst / 100).toFixed(2)} estimated` : undefined);
  add("Cost of sales", "Gifts with purchase", p.gifts);
  for (const e of entries.filter((x) => x.kind === "cost_of_sales")) add("Cost of sales", COST_CATEGORIES[e.category] ?? e.category, e.c);
  for (const e of entries.filter((x) => x.kind === "expense")) add("Expenses", EXPENSE_CATEGORIES[e.category] ?? e.category, e.c);
  for (const r of rows.filter((x) => sheetMonths.includes(x.month))) {
    add("From your spreadsheet", `${monthName(r.month)} income`, r.hist_sales_cents ?? 0);
    add("From your spreadsheet", `${monthName(r.month)} cost of sales`, r.hist_cost_cents ?? 0);
    add("From your spreadsheet", `${monthName(r.month)} expenses`, r.hist_expenses_cents ?? 0);
  }
  const t = totals(p);
  const sheet = rows.filter((x) => sheetMonths.includes(x.month)).map((r) => histTotals(r.hist_sales_cents ?? 0, r.hist_cost_cents, r.hist_expenses_cents));
  const all = {
    income: t.income + sheet.reduce((s, x) => s + x.income, 0),
    cost_of_sales: t.cost_of_sales + sheet.reduce((s, x) => s + x.cost_of_sales, 0),
    operating: t.operating + sheet.reduce((s, x) => s + x.operating, 0),
    net: t.net + sheet.reduce((s, x) => s + x.net, 0),
  };
  const m = miles ?? { miles_x10: 0, trips: 0 };
  const mileageCents = ms.mileage_rate_tenths === null ? null : Math.round((m.miles_x10 * ms.mileage_rate_tenths) / 100);
  return {
    year, lines, totals: all, sheet_months: sheetMonths,
    mileage: { miles: m.miles_x10 / 10, trips: m.trips, rate_cents: ms.mileage_rate_tenths === null ? null : ms.mileage_rate_tenths / 10, deduction_cents: mileageCents },
  };
}

// GET /api/money/tax?year=2026  (add &format=csv for a file)
route("GET", "/api/money/tax", async (ctx) => {
  const s = await loadSettings(ctx);
  const qy = Number(ctx.url.searchParams.get("year"));
  const year = Number.isInteger(qy) && qy >= 2000 && qy <= 2100 ? qy : Number(s.today.slice(0, 4));
  const sum = await taxSummary(ctx, year);
  if (ctx.url.searchParams.get("format") !== "csv") return json(sum);
  const d = (c: number) => (c / 100).toFixed(2);
  const rows: unknown[][] = [
    [`SeneServe tax summary ${year}. For your tax preparer to confirm.`], [],
    ["Section", "Category", "Amount", "Note"],
    ...sum.lines.map((l) => [l.section, l.label, d(l.cents), l.note ?? ""]),
    [],
    ["Totals", "Income", d(sum.totals.income)],
    ["Totals", "Cost of sales", d(sum.totals.cost_of_sales)],
    ["Totals", "Expenses", d(sum.totals.operating)],
    ["Totals", "Net profit", d(sum.totals.net)],
    [],
    ["Mileage", "Business miles", sum.mileage.miles.toFixed(1), `${sum.mileage.trips} trips`],
    ...(sum.mileage.deduction_cents !== null
      ? [["Mileage", `At ${sum.mileage.rate_cents} cents a mile`, d(sum.mileage.deduction_cents), "standard mileage rate from your Settings"]] : []),
  ];
  return new Response(toCsv(rows), {
    headers: {
      "content-type": "text/csv; charset=utf-8", "cache-control": "no-store",
      "content-disposition": `attachment; filename="seneserve-tax-summary-${year}.csv"`,
    },
  });
});

// GET /api/money/mileage.csv?year=2026  (the mileage log itself, for her records)
route("GET", "/api/money/mileage.csv", async (ctx) => {
  const s = await loadSettings(ctx);
  const qy = Number(ctx.url.searchParams.get("year"));
  const year = Number.isInteger(qy) && qy >= 2000 && qy <= 2100 ? qy : Number(s.today.slice(0, 4));
  const rows = await ctx.db.all<{ driven_on: string; miles_x10: number; purpose: string }>(
    "SELECT driven_on, miles_x10, purpose FROM mileage WHERE distributor_id = ?1 AND driven_on BETWEEN ?2 AND ?3 ORDER BY driven_on",
    `${year}-01-01`, `${year}-12-31`,
  );
  return new Response(toCsv([["Date", "Miles", "Purpose"], ...rows.map((r) => [r.driven_on, (r.miles_x10 / 10).toFixed(1), r.purpose])]), {
    headers: { "content-type": "text/csv; charset=utf-8", "content-disposition": `attachment; filename="seneserve-mileage-${year}.csv"` },
  });
});

// ---- Checks for typed values ----
const cents = (v: unknown, what: string, allowZero = false) => {
  const n = Math.round(Number(v));
  if (!Number.isFinite(n) || n < (allowZero ? 0 : 1) || n > 100_000_000) throw new HttpError(400, `Please check the amount for ${what}.`);
  return n;
};
const date = (v: unknown) => {
  if (!isDate(v)) throw new HttpError(400, "Please pick a date.");
  return v;
};
const text = (v: unknown, max: number) => {
  const s = typeof v === "string" ? v.trim().slice(0, max) : "";
  return s || null;
};

interface EntryBody { kind?: string; on_date?: string; category?: string; amount_cents?: number; vendor?: string; business?: string; note?: string }

function checkEntry(b: EntryBody) {
  const cats = categoriesFor(String(b.kind));
  if (!cats) throw new HttpError(400, "Please choose income, product cost or expense.");
  const category = String(b.category ?? "");
  if (!cats[category]) throw new HttpError(400, "Please choose a category.");
  const business = BUSINESSES[String(b.business)] ? String(b.business) : "senegence";
  return {
    kind: String(b.kind), on_date: date(b.on_date), category, amount_cents: cents(b.amount_cents, cats[category]),
    vendor: text(b.vendor, 80), business, note: text(b.note, 500),
  };
}

// POST /api/money/entries/import  { rows: [{ date, description, amount, category, business, note }] }
// Bank-statement expenses from a CSV. Leaves out Personal rows, rows in closed months, and ones already saved
// (same day, amount and description), so uploading the same file twice is harmless.
route("POST", "/api/money/entries/import", async (ctx) => {
  const b = await readJson<{ rows?: Record<string, string>[] }>(ctx.request);
  const rows = Array.isArray(b.rows) ? b.rows.slice(0, 400) : [];
  if (!rows.length) throw new HttpError(400, "That file didn't have any rows we could read.");
  const out = { added: 0, personal: 0, duplicates: 0, closed: 0, unreadable: 0 };
  const items: NonNullable<Exclude<ReturnType<typeof expenseFromCsv>, "personal">>[] = [];
  for (const r of rows) {
    const e = expenseFromCsv(r);
    if (e === "personal") out.personal++;
    else if (!e) out.unreadable++;
    else items.push(e);
  }
  if (items.length) {
    const from = items.reduce((a, e) => (e.on_date < a ? e.on_date : a), items[0].on_date);
    const to = items.reduce((a, e) => (e.on_date > a ? e.on_date : a), items[0].on_date);
    const [existing, closedMonths] = await Promise.all([
      ctx.db.all<{ on_date: string; amount_cents: number; vendor: string | null }>(
        "SELECT on_date, amount_cents, vendor FROM money_entries WHERE distributor_id = ?1 AND kind = 'expense' AND on_date BETWEEN ?2 AND ?3",
        from, to,
      ),
      ctx.db.all<{ month: string }>("SELECT month FROM months WHERE distributor_id = ?1 AND closed_at IS NOT NULL"),
    ]);
    const key = (d: string, c: number, v: string | null) => `${d}|${c}|${(v ?? "").trim().toLowerCase()}`;
    const seen = new Set(existing.map((e) => key(e.on_date, e.amount_cents, e.vendor)));
    const closed = new Set(closedMonths.map((m) => m.month));
    const statements: D1PreparedStatement[] = [];
    for (const e of items) {
      if (closed.has(e.on_date.slice(0, 7))) { out.closed++; continue; }
      const k = key(e.on_date, e.amount_cents, e.vendor);
      if (seen.has(k)) { out.duplicates++; continue; }
      seen.add(k);
      statements.push(ctx.db.prepare(
        `INSERT INTO money_entries (distributor_id, id, kind, on_date, category, amount_cents, vendor, business, note)
         VALUES (?1, ?2, 'expense', ?3, ?4, ?5, ?6, ?7, ?8)`,
        newId(), e.on_date, e.category, e.amount_cents, e.vendor || null, e.business, e.note || "From a bank statement",
      ));
    }
    if (statements.length) await ctx.db.batch(statements);
    out.added = statements.length;
  }
  return json(out);
});

// POST /api/money/entries
route("POST", "/api/money/entries", async (ctx) => {
  const e = checkEntry(await readJson<EntryBody>(ctx.request));
  await assertOpen(ctx, e.on_date);
  const id = newId();
  await ctx.db.run(
    `INSERT INTO money_entries (distributor_id, id, kind, on_date, category, amount_cents, vendor, business, note)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)`,
    id, e.kind, e.on_date, e.category, e.amount_cents, e.vendor, e.business, e.note,
  );
  return json({ id });
});

const findEntry = async (ctx: Ctx) => {
  const e = await ctx.db.first<{ on_date: string; receipt_photo_id: string | null; recurring_id: string | null }>(
    "SELECT on_date, receipt_photo_id, recurring_id FROM money_entries WHERE distributor_id = ?1 AND id = ?2", ctx.params.id,
  );
  if (!e) throw new HttpError(404, "We couldn't find that entry.");
  await assertOpen(ctx, e.on_date);
  return e;
};

// PUT /api/money/entries/:id   (also confirms an entry that came from a subscription)
route("PUT", "/api/money/entries/:id", async (ctx) => {
  await findEntry(ctx);
  const e = checkEntry(await readJson<EntryBody>(ctx.request));
  await assertOpen(ctx, e.on_date);
  await ctx.db.run(
    `UPDATE money_entries SET kind = ?3, on_date = ?4, category = ?5, amount_cents = ?6, vendor = ?7, business = ?8, note = ?9, confirmed = 1
      WHERE distributor_id = ?1 AND id = ?2`,
    ctx.params.id, e.kind, e.on_date, e.category, e.amount_cents, e.vendor, e.business, e.note,
  );
  return json({ ok: true });
});

// POST /api/money/entries/:id/confirm  { skip?: true }  (subscriptions: "yes, I paid it" or "not this month")
route("POST", "/api/money/entries/:id/confirm", async (ctx) => {
  await findEntry(ctx);
  const { skip } = await readJson<{ skip?: boolean }>(ctx.request);
  await ctx.db.run("UPDATE money_entries SET confirmed = ?3 WHERE distributor_id = ?1 AND id = ?2", ctx.params.id, skip ? -1 : 1);
  return json({ ok: true });
});

// DELETE /api/money/entries/:id   (a subscription's entry is marked skipped instead, so it doesn't come back)
route("DELETE", "/api/money/entries/:id", async (ctx) => {
  const e = await findEntry(ctx);
  if (e.recurring_id) {
    await ctx.db.run("UPDATE money_entries SET confirmed = -1 WHERE distributor_id = ?1 AND id = ?2", ctx.params.id);
  } else {
    const st = [ctx.db.prepare("DELETE FROM money_entries WHERE distributor_id = ?1 AND id = ?2", ctx.params.id)];
    if (e.receipt_photo_id) st.push(ctx.db.prepare("DELETE FROM photos WHERE distributor_id = ?1 AND id = ?2", e.receipt_photo_id));
    await ctx.db.batch(st);
  }
  return json({ ok: true });
});

// PUT /api/money/entries/:id/receipt  { data }   and  DELETE
route("PUT", "/api/money/entries/:id/receipt", async (ctx) => {
  const e = await findEntry(ctx);
  const { data } = await readJson<{ data?: string }>(ctx.request);
  const url = await replacePhoto(ctx, e.receipt_photo_id ? `/api/photos/${e.receipt_photo_id}` : null, data, (u) =>
    ctx.db.prepare("UPDATE money_entries SET receipt_photo_id = ?3 WHERE distributor_id = ?1 AND id = ?2", ctx.params.id, u.split("/").pop()),
  RECEIPT_BYTES);
  return json({ receipt_url: url });
});
route("DELETE", "/api/money/entries/:id/receipt", async (ctx) => {
  const e = await findEntry(ctx);
  await removePhoto(ctx, e.receipt_photo_id ? `/api/photos/${e.receipt_photo_id}` : null,
    ctx.db.prepare("UPDATE money_entries SET receipt_photo_id = NULL WHERE distributor_id = ?1 AND id = ?2", ctx.params.id));
  return json({ ok: true });
});

// ---- Payouts ----
// POST /api/money/payouts  { paid_on, amount_cents, description? }
route("POST", "/api/money/payouts", async (ctx) => {
  const b = await readJson<{ paid_on?: string; amount_cents?: number; description?: string }>(ctx.request);
  const paidOn = date(b.paid_on);
  await assertOpen(ctx, paidOn);
  const id = newId();
  await ctx.db.run(
    "INSERT INTO payouts (distributor_id, id, paid_on, amount_cents, source, description) VALUES (?1, ?2, ?3, ?4, 'typed', ?5)",
    id, paidOn, cents(b.amount_cents, "the payout"), text(b.description, 120),
  );
  return json({ id });
});

const findPayout = async (ctx: Ctx) => {
  const p = await ctx.db.first<{ paid_on: string }>("SELECT paid_on FROM payouts WHERE distributor_id = ?1 AND id = ?2", ctx.params.id);
  if (!p) throw new HttpError(404, "We couldn't find that payout.");
  await assertOpen(ctx, p.paid_on);
  return p;
};

// PUT /api/money/payouts/:id  { paid_on, amount_cents, description? }   (fix a payout typed or imported by mistake)
route("PUT", "/api/money/payouts/:id", async (ctx) => {
  await findPayout(ctx);
  const b = await readJson<{ paid_on?: string; amount_cents?: number; description?: string }>(ctx.request);
  const paidOn = date(b.paid_on);
  await assertOpen(ctx, paidOn);
  await ctx.db.run(
    "UPDATE payouts SET paid_on = ?3, amount_cents = ?4, description = ?5 WHERE distributor_id = ?1 AND id = ?2",
    ctx.params.id, paidOn, cents(b.amount_cents, "the payout"), text(b.description, 120),
  );
  return json({ ok: true });
});

// DELETE /api/money/payouts/:id
route("DELETE", "/api/money/payouts/:id", async (ctx) => {
  await findPayout(ctx);
  await ctx.db.run("DELETE FROM payouts WHERE distributor_id = ?1 AND id = ?2", ctx.params.id);
  return json({ ok: true });
});

// POST /api/money/payouts/import  { csv, dry_run? }   (PayQuicker transactions file)
route("POST", "/api/money/payouts/import", async (ctx) => {
  const b = await readJson<{ csv?: string; dry_run?: boolean }>(ctx.request);
  if (typeof b.csv !== "string" || !b.csv.trim()) throw new HttpError(400, "Please choose your PayQuicker file.");
  if (b.csv.length > 2_000_000) throw new HttpError(400, "That file is too big. Please export a shorter date range.");
  let parsed;
  try { parsed = parsePayQuicker(b.csv); } catch (e) { throw new HttpError(400, (e as Error).message); }
  const closed = new Set((await ctx.db.all<{ month: string }>(
    "SELECT month FROM months WHERE distributor_id = ?1 AND closed_at IS NOT NULL",
  )).map((r) => r.month));
  const ids = parsed.rows.map((r) => r.transaction_id);
  const known = new Set<string>();
  for (let i = 0; i < ids.length; i += 90) {
    const chunk = ids.slice(i, i + 90);
    const found = await ctx.db.all<{ transaction_id: string }>(
      `SELECT transaction_id FROM payouts WHERE distributor_id = ?1 AND transaction_id IN (${chunk.map((_, j) => `?${j + 2}`).join(",")})`, ...chunk,
    );
    found.forEach((f) => known.add(f.transaction_id));
  }
  const fresh = parsed.rows.filter((r) => !known.has(r.transaction_id) && !closed.has(r.paid_on.slice(0, 7)));
  const inClosed = parsed.rows.filter((r) => !known.has(r.transaction_id) && closed.has(r.paid_on.slice(0, 7))).length;
  if (!b.dry_run && fresh.length) {
    const st = fresh.map((r) => ctx.db.prepare(
      `INSERT OR IGNORE INTO payouts (distributor_id, id, paid_on, amount_cents, source, transaction_id, description, memo, status)
       VALUES (?1, ?2, ?3, ?4, 'payquicker', ?5, ?6, ?7, ?8)`,
      newId(), r.paid_on, r.amount_cents, r.transaction_id, r.description || null, r.memo || null, r.status || null,
    ));
    for (let i = 0; i < st.length; i += 50) await ctx.db.batch(st.slice(i, i + 50));
  }
  return json({
    added: b.dry_run ? 0 : fresh.length, would_add: fresh.length, total_cents: fresh.reduce((t, r) => t + r.amount_cents, 0),
    already_had: parsed.rows.length - fresh.length - inClosed, in_closed_months: inClosed,
    transfers_out: parsed.skipped_out, not_completed: parsed.skipped_failed, unreadable: parsed.unreadable,
    preview: fresh.slice(0, 8),
  });
});

// ---- Subscriptions ----
interface RecurringBody { name?: string; amount_cents?: number; category?: string; business?: string; day_of_month?: number; starts_on?: string; active?: boolean }
function checkRecurring(b: RecurringBody, today: string) {
  const name = text(b.name, 60);
  if (!name) throw new HttpError(400, "Please give the subscription a name.");
  const day = Math.round(Number(b.day_of_month ?? 1));
  if (!Number.isInteger(day) || day < 1 || day > 31) throw new HttpError(400, "Please pick the day of the month it charges.");
  return {
    name, amount_cents: cents(b.amount_cents, name), category: EXPENSE_CATEGORIES[String(b.category)] ? String(b.category) : "subscriptions",
    business: BUSINESSES[String(b.business)] ? String(b.business) : "shared", day, starts_on: isDate(b.starts_on) ? b.starts_on : today,
    active: b.active === false ? 0 : 1,
  };
}

// POST /api/money/recurring
route("POST", "/api/money/recurring", async (ctx) => {
  const s = await loadSettings(ctx);
  const r = checkRecurring(await readJson<RecurringBody>(ctx.request), s.today);
  const id = newId();
  await ctx.db.run(
    `INSERT INTO recurring_expenses (distributor_id, id, name, amount_cents, category, business, day_of_month, starts_on, active)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)`, id, r.name, r.amount_cents, r.category, r.business, r.day, r.starts_on, r.active,
  );
  return json({ id });
});

// PUT /api/money/recurring/:id   (changes future months; months already filled in keep their amount)
route("PUT", "/api/money/recurring/:id", async (ctx) => {
  const s = await loadSettings(ctx);
  const r = checkRecurring(await readJson<RecurringBody>(ctx.request), s.today);
  const res = await ctx.db.run(
    `UPDATE recurring_expenses SET name = ?3, amount_cents = ?4, category = ?5, business = ?6, day_of_month = ?7, starts_on = ?8, active = ?9
      WHERE distributor_id = ?1 AND id = ?2`, ctx.params.id, r.name, r.amount_cents, r.category, r.business, r.day, r.starts_on, r.active,
  );
  if (!res.meta.changes) throw new HttpError(404, "We couldn't find that subscription.");
  return json({ ok: true });
});

// DELETE /api/money/recurring/:id   (past months keep their entries)
route("DELETE", "/api/money/recurring/:id", async (ctx) => {
  await ctx.db.run("DELETE FROM recurring_expenses WHERE distributor_id = ?1 AND id = ?2", ctx.params.id);
  return json({ ok: true });
});

// ---- Mileage ----
async function checkTrip(ctx: Ctx) {
  const b = await readJson<{ driven_on?: string; miles?: number; purpose?: string }>(ctx.request);
  const drivenOn = date(b.driven_on);
  await assertOpen(ctx, drivenOn);
  const miles = Math.round(Number(b.miles) * 10);
  if (!Number.isFinite(miles) || miles < 1 || miles > 100_000) throw new HttpError(400, "Please check the miles.");
  const purpose = text(b.purpose, 160);
  if (!purpose) throw new HttpError(400, "Please add where you went and why. Your tax preparer will want it.");
  return { drivenOn, miles, purpose };
}
const findTrip = async (ctx: Ctx) => {
  const m = await ctx.db.first<{ driven_on: string }>("SELECT driven_on FROM mileage WHERE distributor_id = ?1 AND id = ?2", ctx.params.id);
  if (!m) throw new HttpError(404, "We couldn't find that trip.");
  await assertOpen(ctx, m.driven_on);
};
route("POST", "/api/money/mileage", async (ctx) => {
  const t = await checkTrip(ctx);
  const id = newId();
  await ctx.db.run("INSERT INTO mileage (distributor_id, id, driven_on, miles_x10, purpose) VALUES (?1, ?2, ?3, ?4, ?5)", id, t.drivenOn, t.miles, t.purpose);
  return json({ id });
});
route("PUT", "/api/money/mileage/:id", async (ctx) => {
  await findTrip(ctx);
  const t = await checkTrip(ctx);
  await ctx.db.run(
    "UPDATE mileage SET driven_on = ?3, miles_x10 = ?4, purpose = ?5 WHERE distributor_id = ?1 AND id = ?2", ctx.params.id, t.drivenOn, t.miles, t.purpose,
  );
  return json({ ok: true });
});
route("DELETE", "/api/money/mileage/:id", async (ctx) => {
  await findTrip(ctx);
  await ctx.db.run("DELETE FROM mileage WHERE distributor_id = ?1 AND id = ?2", ctx.params.id);
  return json({ ok: true });
});

// ---- The month itself: notes, stock on hand, Close Month ----
// PUT /api/money/months/:month  { notes?, stock_on_hand_cents? }
route("PUT", "/api/money/months/:month", async (ctx) => {
  const m = ctx.params.month;
  if (!isMonth(m)) throw new HttpError(400, "Please pick a month.");
  const b = await readJson<{ notes?: string; stock_on_hand_cents?: number | null }>(ctx.request);
  const stock = b.stock_on_hand_cents === null || b.stock_on_hand_cents === undefined || String(b.stock_on_hand_cents) === ""
    ? null : cents(b.stock_on_hand_cents, "stock on hand", true);
  await ctx.db.run(
    `INSERT INTO months (distributor_id, month, notes, stock_on_hand_cents) VALUES (?1, ?2, ?3, ?4)
     ON CONFLICT (distributor_id, month) DO UPDATE SET notes = ?3, stock_on_hand_cents = ?4`,
    m, text(b.notes, 4000), stock,
  );
  return json({ ok: true });
});

// POST /api/money/months/:month/close   and  /reopen
route("POST", "/api/money/months/:month/close", async (ctx) => {
  const m = ctx.params.month;
  if (!isMonth(m)) throw new HttpError(400, "Please pick a month.");
  const [s, ms] = await Promise.all([loadSettings(ctx), moneySettings(ctx)]);
  if (m > s.today.slice(0, 7)) throw new HttpError(400, "That month hasn't started yet.");
  const { parts } = await partsByMonth(ctx, m, m, ms.square_fee_bp);
  const snap = parts.get(m) ?? emptyParts();
  await ctx.db.run(
    `INSERT INTO months (distributor_id, month, closed_at, closed_totals) VALUES (?1, ?2, datetime('now'), ?3)
     ON CONFLICT (distributor_id, month) DO UPDATE SET closed_at = datetime('now'), closed_totals = ?3`,
    m, JSON.stringify(snap),
  );
  return json({ ok: true, totals: totals(snap) });
});
route("POST", "/api/money/months/:month/reopen", async (ctx) => {
  const m = ctx.params.month;
  if (!isMonth(m)) throw new HttpError(400, "Please pick a month.");
  await ctx.db.run("UPDATE months SET closed_at = NULL, closed_totals = NULL WHERE distributor_id = ?1 AND month = ?2", m);
  return json({ ok: true });
});

// ---- Settings ----
// PUT /api/money/settings  { square_fee_pct, mileage_rate_cents, profit_goal_cents }
route("PUT", "/api/money/settings", async (ctx) => {
  const b = await readJson<{ square_fee_pct?: number | string; mileage_rate_cents?: number | string | null; profit_goal_cents?: number | null }>(ctx.request);
  const fee = Math.round(Number(b.square_fee_pct) * 100);
  if (!Number.isFinite(fee) || fee < 0 || fee > 1500) throw new HttpError(400, "Please check the Square fee percent.");
  const rateRaw = b.mileage_rate_cents === null || b.mileage_rate_cents === undefined || String(b.mileage_rate_cents) === "" ? null : Number(b.mileage_rate_cents);
  const rate = rateRaw === null ? null : Math.round(rateRaw * 10);
  if (rate !== null && (!Number.isFinite(rate) || rate < 0 || rate > 5000)) throw new HttpError(400, "Please check the mileage rate.");
  const goal = b.profit_goal_cents === null || b.profit_goal_cents === undefined || String(b.profit_goal_cents) === ""
    ? null : cents(b.profit_goal_cents, "your profit goal");
  await ctx.db.run(
    `INSERT INTO settings (distributor_id, square_fee_bp, mileage_rate_tenths, profit_goal_cents) VALUES (?1, ?2, ?3, ?4)
     ON CONFLICT (distributor_id) DO UPDATE SET square_fee_bp = ?2, mileage_rate_tenths = ?3, profit_goal_cents = ?4`,
    fee, rate, goal,
  );
  return json({ ok: true });
});

// ---- History from her old spreadsheets (tools/import_history.py) ----
// POST /api/money/history  { rows: [{ month, income_cents, cost_cents?, expenses_cents?, pv_x100? }] }
route("POST", "/api/money/history", async (ctx) => {
  const { rows } = await readJson<{ rows?: { month?: string; income_cents?: number; cost_cents?: number | null; expenses_cents?: number | null; pv_x100?: number | null }[] }>(ctx.request);
  if (!Array.isArray(rows) || !rows.length || rows.length > 120) throw new HttpError(400, "Send between 1 and 120 months.");
  const n = (v: unknown) => (v === null || v === undefined || v === "" ? null : Math.round(Number(v)));
  const st = rows.map((r) => {
    if (!isMonth(r.month)) throw new HttpError(400, `Please check the month ${String(r.month)}.`);
    const inc = n(r.income_cents);
    if (inc === null || !Number.isFinite(inc)) throw new HttpError(400, `Please check the income for ${r.month}.`);
    return ctx.db.prepare(
      `INSERT INTO months (distributor_id, month, hist_sales_cents, hist_cost_cents, hist_expenses_cents, hist_pv_x100) VALUES (?1, ?2, ?3, ?4, ?5, ?6)
       ON CONFLICT (distributor_id, month) DO UPDATE SET hist_sales_cents = ?3, hist_cost_cents = ?4, hist_expenses_cents = ?5, hist_pv_x100 = ?6`,
      r.month, inc, n(r.cost_cents), n(r.expenses_cents), n(r.pv_x100),
    );
  });
  await ctx.db.batch(st);
  return json({ saved: st.length });
});
