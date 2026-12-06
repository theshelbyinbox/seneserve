// PV Pulse (Today card) and the Goals page.
// PV comes only from SeneGence orders (pasted invoices) plus the weekly "website PV" quick add.
// Square and app sales never add PV; they show as "stock sold, worth X PV" so she sees her front load moving.
import { route, readJson, type Ctx } from "./router";
import { json, HttpError } from "./http";
import { newId } from "./db";
import { isDate } from "./dates";
import { loadSettings } from "./settings";
import {
  parseTiers, parseLevels, formatTiers, formatLevels, quarterOf, quarterDaysLeft, weekBuckets, weekOfDay, pace, levelFor,
  tripProgress, shiftMonth, lastDay, isFrontLoadDay,
} from "./pv";

interface PvSettings {
  pv_goal_month: number; pv_tiers: string; senesales_levels: string; rank_pv: number;
  maiden_first_line: number; royal_first_line: number; celebrate: number; front_load_day: number;
}

async function pvSettings(ctx: Ctx) {
  const r = await ctx.db.first<PvSettings>(
    `SELECT COALESCE(pv_goal_month, 3000) AS pv_goal_month, COALESCE(pv_tiers, '') AS pv_tiers,
            COALESCE(senesales_levels, '') AS senesales_levels, COALESCE(rank_pv, 300) AS rank_pv,
            COALESCE(maiden_first_line, 3) AS maiden_first_line, COALESCE(royal_first_line, 5) AS royal_first_line,
            COALESCE(celebrate, 1) AS celebrate, COALESCE(front_load_day, 1) AS front_load_day
       FROM distributors d LEFT JOIN settings s ON s.distributor_id = d.id WHERE d.id = ?1`,
  );
  const s = r ?? { pv_goal_month: 3000, pv_tiers: "", senesales_levels: "", rank_pv: 300, maiden_first_line: 3, royal_first_line: 5, celebrate: 1, front_load_day: 1 };
  return { ...s, tiers: parseTiers(s.pv_tiers), levels: parseLevels(s.senesales_levels) };
}

const isMonth = (s: unknown): s is string => typeof s === "string" && /^\d{4}-(0[1-9]|1[0-2])$/.test(s);

interface MonthPv { orders_x100: number; website_x100: number; computed_x100: number; official_x100: number | null; pv_x100: number }

/** PV per month between two months (inclusive): orders + website PV, or her official number when she typed one. */
async function monthPv(ctx: Ctx, from: string, to: string): Promise<Map<string, MonthPv>> {
  const [orders, weeks, official] = await Promise.all([
    ctx.db.all<{ m: string; pv: number }>(
      `SELECT substr(ordered_on, 1, 7) AS m, SUM(total_pv_x100) AS pv FROM senegence_orders
        WHERE distributor_id = ?1 AND status = 'placed' AND ordered_on BETWEEN ?2 AND ?3 GROUP BY m`,
      `${from}-01`, lastDay(to),
    ),
    ctx.db.all<{ m: string; pv: number }>(
      `SELECT substr(week_start, 1, 7) AS m, SUM(website_pv_x100) AS pv FROM pv_weeks
        WHERE distributor_id = ?1 AND week_start BETWEEN ?2 AND ?3 GROUP BY m`,
      `${from}-01`, lastDay(to),
    ),
    ctx.db.all<{ month: string; official_pv_x100: number | null; hist_pv_x100: number | null }>(
      "SELECT month, official_pv_x100, hist_pv_x100 FROM months WHERE distributor_id = ?1 AND month BETWEEN ?2 AND ?3", from, to,
    ),
  ]);
  const out = new Map<string, MonthPv>();
  const get = (m: string) => {
    let r = out.get(m);
    if (!r) { r = { orders_x100: 0, website_x100: 0, computed_x100: 0, official_x100: null, pv_x100: 0 }; out.set(m, r); }
    return r;
  };
  for (const r of orders) get(r.m).orders_x100 = r.pv ?? 0;
  for (const r of weeks) get(r.m).website_x100 = r.pv ?? 0;
  const hist = new Map<string, number>();
  for (const r of official) {
    get(r.month).official_x100 = r.official_pv_x100;
    if (r.hist_pv_x100) hist.set(r.month, r.hist_pv_x100);
  }
  for (const r of out.values()) {
    r.computed_x100 = r.orders_x100 + r.website_x100;
    r.pv_x100 = r.official_x100 ?? r.computed_x100;
  }
  // Old months from her spreadsheets, when nothing here covers them.
  for (const [m, pv] of hist) { const r = get(m); if (r.official_x100 === null && r.computed_x100 === 0) r.pv_x100 = pv; }
  return out;
}
const pvOf = (map: Map<string, MonthPv>, m: string) => map.get(m)?.pv_x100 ?? 0;

/** Everything the Today card shows, for the current month. */
async function pulse(ctx: Ctx) {
  const [s, ps] = await Promise.all([loadSettings(ctx), pvSettings(ctx)]);
  const month = s.today.slice(0, 7);
  const q = quarterOf(s.today);
  const lastYear = shiftMonth(month, -12);
  const [map, lastYearMap, biggest, stockSold] = await Promise.all([
    monthPv(ctx, q.months[0] < month ? q.months[0] : month, month),
    monthPv(ctx, lastYear, lastYear),
    ctx.db.first<{ pv: number | null }>(
      `SELECT MAX(total_pv_x100) AS pv FROM senegence_orders
        WHERE distributor_id = ?1 AND status = 'placed' AND kind = 'stock' AND substr(ordered_on, 1, 7) = ?2`, month,
    ),
    ctx.db.first<{ pv: number | null }>(
      `SELECT SUM(oi.quantity * p.pv_x100) AS pv FROM order_items oi
         JOIN orders o ON o.id = oi.order_id AND o.distributor_id = ?1
         JOIN products p ON p.id = oi.product_id AND p.distributor_id = ?1
        WHERE oi.distributor_id = ?1 AND o.source != 'senegence_web' AND substr(o.sold_on, 1, 7) = ?2`, month,
    ),
  ]);
  const pv = pvOf(map, month);
  const qPv = q.months.reduce((t, m) => t + (m <= month ? pvOf(map, m) : 0), 0);
  const top = ps.tiers[ps.tiers.length - 1];
  const big = biggest?.pv ?? 0;
  const ly = lastYearMap.get(lastYear);
  return {
    today: s.today, month, goal: ps.pv_goal_month, celebrate: !!ps.celebrate,
    pv_x100: pv, official: map.get(month)?.official_x100 != null,
    pace: pace(pv, ps.pv_goal_month, month, s.today),
    tier: { pct: top.pct, min_pv: top.minPv, biggest_x100: big, to_go: Math.max(0, Math.ceil(top.minPv - big / 100)) },
    quarter: { label: q.label, pv_x100: qPv, days_left: quarterDaysLeft(q, s.today), ...levelFor(ps.levels, qPv) },
    last_year: ly && ly.pv_x100 > 0 ? { month: lastYear, pv_x100: ly.pv_x100 } : null,
    stock_sold_x100: stockSold?.pv ?? 0,
    front_load_day: isFrontLoadDay(s.today, ps.front_load_day),
  };
}

// GET /api/pv/pulse  the Today card
route("GET", "/api/pv/pulse", async (ctx) => json(await pulse(ctx)));

// GET /api/pv/goals?month=YYYY-MM  the Goals page
route("GET", "/api/pv/goals", async (ctx) => {
  const [s, ps, card] = await Promise.all([loadSettings(ctx), pvSettings(ctx), pulse(ctx)]);
  const month = isMonth(ctx.url.searchParams.get("month")) ? ctx.url.searchParams.get("month")! : s.today.slice(0, 7);
  const year = Number(month.slice(0, 4));
  const q = quarterOf(`${month}-01`);
  const from = `${year - 1}-01` < q.months[0] ? `${year - 1}-01` : q.months[0];
  const to = `${year}-12` > q.months[2] ? `${year}-12` : q.months[2];

  const [map, days, weeks, sales, firstLine, trips] = await Promise.all([
    monthPv(ctx, from, to),
    ctx.db.all<{ ordered_on: string; pv: number }>(
      `SELECT ordered_on, SUM(total_pv_x100) AS pv FROM senegence_orders
        WHERE distributor_id = ?1 AND status = 'placed' AND substr(ordered_on, 1, 7) = ?2 GROUP BY ordered_on`, month,
    ),
    ctx.db.all<{ week_start: string; website_pv_x100: number; note: string | null }>(
      "SELECT week_start, website_pv_x100, note FROM pv_weeks WHERE distributor_id = ?1 AND substr(week_start, 1, 7) = ?2", month,
    ),
    ctx.db.all<{ m: string; cents: number }>(
      `SELECT substr(sold_on, 1, 7) AS m, SUM(total_cents) AS cents FROM orders
        WHERE distributor_id = ?1 AND source != 'senegence_web' AND sold_on BETWEEN ?2 AND ?3 GROUP BY m`,
      `${year - 1}-01-01`, `${year}-12-31`,
    ),
    ctx.db.all<{ id: string; name: string; pv_x100: number }>(
      "SELECT id, name, pv_x100 FROM first_line_pv WHERE distributor_id = ?1 AND month = ?2 ORDER BY rowid", month,
    ),
    tripList(ctx),
  ]);

  // Month: W1-W5 bars.
  const buckets = weekBuckets(month).map((b) => {
    const w = weeks.find((x) => x.week_start === b.start);
    const orders = days.filter((d) => weekOfDay(d.ordered_on) === b.w).reduce((t, d) => t + d.pv, 0);
    return { ...b, orders_x100: orders, website_x100: w?.website_pv_x100 ?? 0, pv_x100: orders + (w?.website_pv_x100 ?? 0), note: w?.note ?? "" };
  });
  const m = map.get(month);
  const monthPvX100 = pvOf(map, month);

  // Quarter ladder.
  const qPv = q.months.reduce((t, x) => t + pvOf(map, x), 0);
  const qDaysLeft = quarterDaysLeft(q, s.today);
  const level = levelFor(ps.levels, qPv);

  // Year view: this year and last, month by month.
  const salesBy = new Map(sales.map((r) => [r.m, r.cents]));
  const yearRows = Array.from({ length: 12 }, (_, i) => {
    const mm = `${year}-${String(i + 1).padStart(2, "0")}`, ly = `${year - 1}-${String(i + 1).padStart(2, "0")}`;
    return { month: mm, pv_x100: pvOf(map, mm), sales_cents: salesBy.get(mm) ?? 0,
             last_pv_x100: pvOf(map, ly), last_sales_cents: salesBy.get(ly) ?? 0 };
  });

  // Rank check.
  const qualifying = firstLine.filter((f) => f.pv_x100 >= ps.rank_pv * 100).length;

  return json({
    today: s.today, month, card,
    settings: { pv_goal_month: ps.pv_goal_month, tiers: ps.tiers, levels: ps.levels, rank_pv: ps.rank_pv,
                maiden_first_line: ps.maiden_first_line, royal_first_line: ps.royal_first_line, celebrate: !!ps.celebrate },
    monthView: {
      pv_x100: monthPvX100, computed_x100: m?.computed_x100 ?? 0, official_x100: m?.official_x100 ?? null,
      goal: ps.pv_goal_month, pace: pace(monthPvX100, ps.pv_goal_month, month, s.today), weeks: buckets,
    },
    quarterView: {
      label: q.label, months: q.months.map((x) => ({ month: x, pv_x100: pvOf(map, x) })), pv_x100: qPv, days_left: qDaysLeft,
      weeks_left: Math.ceil(qDaysLeft / 7), ...level, levels: ps.levels,
    },
    yearView: { year, rows: yearRows },
    rank: { my_pv_x100: monthPvX100, rank_pv: ps.rank_pv, first_line: firstLine, qualifying,
            maiden: ps.maiden_first_line, royal: ps.royal_first_line },
    trips,
  });
});

// PUT /api/pv/weeks  { week_start, website_pv_x100, note }
route("PUT", "/api/pv/weeks", async (ctx) => {
  const b = await readJson<{ week_start?: string; website_pv_x100?: number; note?: string }>(ctx.request);
  if (!isDate(b.week_start) || ![1, 8, 15, 22, 29].includes(Number(b.week_start.slice(8)))) throw new HttpError(400, "Which week is this?");
  const pv = Math.round(Number(b.website_pv_x100 ?? 0));
  if (!Number.isFinite(pv) || pv < 0 || pv > 10_000_000) throw new HttpError(400, "Please check the website PV.");
  const note = typeof b.note === "string" ? b.note.trim().slice(0, 500) || null : null;
  await ctx.db.run(
    `INSERT INTO pv_weeks (distributor_id, week_start, website_pv_x100, note) VALUES (?1, ?2, ?3, ?4)
     ON CONFLICT (distributor_id, week_start) DO UPDATE SET website_pv_x100 = ?3, note = ?4`,
    b.week_start, pv, note,
  );
  return json({ ok: true });
});

// PUT /api/pv/months/:month  { official_pv_x100 }  (null clears it)
route("PUT", "/api/pv/months/:month", async (ctx) => {
  if (!isMonth(ctx.params.month)) throw new HttpError(400, "Which month is this?");
  const b = await readJson<{ official_pv_x100?: number | null }>(ctx.request);
  let v: number | null = null;
  if (b.official_pv_x100 !== null && b.official_pv_x100 !== undefined && String(b.official_pv_x100) !== "") {
    v = Math.round(Number(b.official_pv_x100));
    if (!Number.isFinite(v) || v < 0 || v > 100_000_000) throw new HttpError(400, "Please check your official PV.");
  }
  await ctx.db.run(
    `INSERT INTO months (distributor_id, month, official_pv_x100) VALUES (?1, ?2, ?3)
     ON CONFLICT (distributor_id, month) DO UPDATE SET official_pv_x100 = ?3`,
    ctx.params.month, v,
  );
  return json({ ok: true });
});

// First-line members for the rank check: POST adds, PUT updates, DELETE removes, copy brings last month's names.
const pvIn = (v: unknown) => {
  const n = Math.round(Number(v ?? 0));
  if (!Number.isFinite(n) || n < 0 || n > 100_000_000) throw new HttpError(400, "Please check the PV.");
  return n;
};
route("POST", "/api/pv/first-line", async (ctx) => {
  const b = await readJson<{ month?: string; name?: string; pv_x100?: number }>(ctx.request);
  if (!isMonth(b.month)) throw new HttpError(400, "Which month is this?");
  const name = typeof b.name === "string" ? b.name.trim().slice(0, 80) : "";
  if (!name) throw new HttpError(400, "Please add her name.");
  const id = newId();
  await ctx.db.run("INSERT INTO first_line_pv (distributor_id, id, month, name, pv_x100) VALUES (?1, ?2, ?3, ?4, ?5)",
    id, b.month, name, pvIn(b.pv_x100));
  return json({ id }, 201);
});
route("PUT", "/api/pv/first-line/:id", async (ctx) => {
  const b = await readJson<{ name?: string; pv_x100?: number }>(ctx.request);
  const name = typeof b.name === "string" ? b.name.trim().slice(0, 80) : "";
  if (!name) throw new HttpError(400, "Please add her name.");
  const r = await ctx.db.run("UPDATE first_line_pv SET name = ?3, pv_x100 = ?4 WHERE distributor_id = ?1 AND id = ?2",
    ctx.params.id, name, pvIn(b.pv_x100));
  if (!r.meta.changes) throw new HttpError(404, "We couldn't find that team member.");
  return json({ ok: true });
});
route("DELETE", "/api/pv/first-line/:id", async (ctx) => {
  await ctx.db.run("DELETE FROM first_line_pv WHERE distributor_id = ?1 AND id = ?2", ctx.params.id);
  return json({ ok: true });
});
route("POST", "/api/pv/first-line/copy", async (ctx) => {
  const b = await readJson<{ month?: string }>(ctx.request);
  if (!isMonth(b.month)) throw new HttpError(400, "Which month is this?");
  const last = await ctx.db.first<{ month: string }>(
    "SELECT MAX(month) AS month FROM first_line_pv WHERE distributor_id = ?1 AND month < ?2", b.month,
  );
  if (!last?.month) throw new HttpError(400, "There's no earlier month to copy names from yet.");
  const r = await ctx.db.run(
    `INSERT INTO first_line_pv (distributor_id, id, month, name, pv_x100)
     SELECT ?1, lower(hex(randomblob(16))), ?2, name, 0 FROM first_line_pv
      WHERE distributor_id = ?1 AND month = ?3
        AND name NOT IN (SELECT name FROM first_line_pv WHERE distributor_id = ?1 AND month = ?2)`,
    b.month, last.month,
  );
  return json({ added: r.meta.changes });
});

// Trips
async function tripList(ctx: Ctx) {
  const trips = await ctx.db.all<{ id: string; name: string; starts_on: string; ends_on: string; dpv_x100: number; dpv_as_of: string | null }>(
    "SELECT id, name, starts_on, ends_on, dpv_x100, dpv_as_of FROM trips WHERE distributor_id = ?1 AND archived_at IS NULL ORDER BY ends_on",
  );
  if (!trips.length) return [];
  const options = await ctx.db.all<{ id: string; trip_id: string; pv_needed: number; dpv_needed: number }>(
    "SELECT id, trip_id, pv_needed, dpv_needed FROM trip_options WHERE distributor_id = ?1 ORDER BY pv_needed",
  );
  return Promise.all(trips.map(async (t) => {
    const pv = await windowPv(ctx, t.starts_on, t.ends_on);
    return { ...t, pv_x100: pv, ...tripProgress(options.filter((o) => o.trip_id === t.id), pv, t.dpv_x100) };
  }));
}

/** Her PV inside a trip window. Whole months use her official number when she typed one. */
async function windowPv(ctx: Ctx, from: string, to: string) {
  const map = await monthPv(ctx, from.slice(0, 7), to.slice(0, 7));
  let total = 0;
  const partial: string[] = [];
  for (let m = from.slice(0, 7); m <= to.slice(0, 7); m = shiftMonth(m, 1)) {
    if (from <= `${m}-01` && to >= lastDay(m)) total += pvOf(map, m);
    else partial.push(m);
  }
  for (const m of partial) {
    const a = from > `${m}-01` ? from : `${m}-01`, b = to < lastDay(m) ? to : lastDay(m);
    const r = await ctx.db.first<{ pv: number }>(
      `SELECT COALESCE((SELECT SUM(total_pv_x100) FROM senegence_orders WHERE distributor_id = ?1 AND status = 'placed'
                         AND ordered_on BETWEEN ?2 AND ?3), 0)
            + COALESCE((SELECT SUM(website_pv_x100) FROM pv_weeks WHERE distributor_id = ?1 AND week_start BETWEEN ?2 AND ?3), 0) AS pv`,
      a, b,
    );
    total += r?.pv ?? 0;
  }
  return total;
}

interface TripIn { name?: string; starts_on?: string; ends_on?: string; dpv_x100?: number; dpv_as_of?: string; options?: { pv_needed?: number; dpv_needed?: number }[] }
function validTrip(b: TripIn) {
  const name = typeof b.name === "string" ? b.name.trim().slice(0, 80) : "";
  if (!name) throw new HttpError(400, "Please name the trip.");
  if (!isDate(b.starts_on) || !isDate(b.ends_on) || b.ends_on < b.starts_on) throw new HttpError(400, "Please check the trip's start and end dates.");
  const options = (Array.isArray(b.options) ? b.options : [])
    .map((o) => ({ pv: Math.round(Number(o.pv_needed ?? 0)), dpv: Math.round(Number(o.dpv_needed ?? 0)) }))
    .filter((o) => o.pv > 0 || o.dpv > 0);
  if (!options.length) throw new HttpError(400, "Add at least one way to earn it (PV and DPV).");
  if (options.length > 10 || options.some((o) => !Number.isFinite(o.pv) || !Number.isFinite(o.dpv) || o.pv < 0 || o.dpv < 0 || o.pv > 1_000_000 || o.dpv > 10_000_000)) {
    throw new HttpError(400, "Please check the PV and DPV numbers.");
  }
  return { name, starts_on: b.starts_on, ends_on: b.ends_on, options };
}
route("POST", "/api/trips", async (ctx) => {
  const t = validTrip(await readJson<TripIn>(ctx.request));
  const id = newId();
  await ctx.db.batch([
    ctx.db.prepare("INSERT INTO trips (distributor_id, id, name, starts_on, ends_on) VALUES (?1, ?2, ?3, ?4, ?5)", id, t.name, t.starts_on, t.ends_on),
    ...t.options.map((o) => ctx.db.prepare(
      "INSERT INTO trip_options (distributor_id, id, trip_id, pv_needed, dpv_needed) VALUES (?1, ?2, ?3, ?4, ?5)", newId(), id, o.pv, o.dpv)),
  ]);
  return json({ id }, 201);
});
route("PUT", "/api/trips/:id", async (ctx) => {
  const b = await readJson<TripIn>(ctx.request);
  const trip = await ctx.db.first("SELECT id FROM trips WHERE distributor_id = ?1 AND id = ?2 AND archived_at IS NULL", ctx.params.id);
  if (!trip) throw new HttpError(404, "We couldn't find that trip.");
  const s = await loadSettings(ctx);
  // Just the DPV, typed from the back office.
  if (b.dpv_x100 !== undefined && b.name === undefined) {
    const dpv = Math.round(Number(b.dpv_x100));
    if (!Number.isFinite(dpv) || dpv < 0 || dpv > 1_000_000_000) throw new HttpError(400, "Please check the DPV.");
    await ctx.db.run("UPDATE trips SET dpv_x100 = ?3, dpv_as_of = ?4 WHERE distributor_id = ?1 AND id = ?2", ctx.params.id, dpv, s.today);
    return json({ ok: true });
  }
  const t = validTrip(b);
  await ctx.db.batch([
    ctx.db.prepare("UPDATE trips SET name = ?3, starts_on = ?4, ends_on = ?5 WHERE distributor_id = ?1 AND id = ?2", ctx.params.id, t.name, t.starts_on, t.ends_on),
    ctx.db.prepare("DELETE FROM trip_options WHERE distributor_id = ?1 AND trip_id = ?2", ctx.params.id),
    ...t.options.map((o) => ctx.db.prepare(
      "INSERT INTO trip_options (distributor_id, id, trip_id, pv_needed, dpv_needed) VALUES (?1, ?2, ?3, ?4, ?5)", newId(), ctx.params.id, o.pv, o.dpv)),
  ]);
  return json({ ok: true });
});
route("DELETE", "/api/trips/:id", async (ctx) => {
  await ctx.db.run("UPDATE trips SET archived_at = datetime('now') WHERE distributor_id = ?1 AND id = ?2", ctx.params.id);
  return json({ ok: true });
});

// PUT /api/pv/settings  goal, tiers, SeneSales levels, rank rules, celebrations
route("PUT", "/api/pv/settings", async (ctx) => {
  const b = await readJson<{ pv_goal_month?: number; tiers?: { pct?: number; minPv?: number }[]; levels?: { name?: string; pv?: number }[];
                             rank_pv?: number; maiden_first_line?: number; royal_first_line?: number; celebrate?: boolean }>(ctx.request);
  const num = (v: unknown, min: number, max: number, what: string) => {
    const n = Math.round(Number(v));
    if (!Number.isFinite(n) || n < min || n > max) throw new HttpError(400, `Please check ${what}.`);
    return n;
  };
  const goal = num(b.pv_goal_month, 1, 1_000_000, "your monthly PV goal");
  const tiers = (b.tiers ?? []).map((t) => ({ pct: num(t.pct, 1, 90, "the discount percent"), minPv: num(t.minPv, 0, 100_000, "the tier PV") }));
  const levels = (b.levels ?? []).map((l) => ({ name: String(l.name ?? "").replace(/[,:]/g, " ").trim().slice(0, 30), pv: num(l.pv, 1, 10_000_000, "the level PV") }))
    .filter((l) => l.name);
  if (!tiers.length || !levels.length) throw new HttpError(400, "Keep at least one tier and one level.");
  const rank = num(b.rank_pv, 0, 100_000, "the rank PV");
  const maiden = num(b.maiden_first_line, 0, 100, "the Maiden first line count");
  const royal = num(b.royal_first_line, 0, 100, "the Royal in Waiting first line count");
  await ctx.db.run(
    `INSERT INTO settings (distributor_id, pv_goal_month, pv_tiers, senesales_levels, rank_pv, maiden_first_line, royal_first_line, celebrate)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
     ON CONFLICT (distributor_id) DO UPDATE SET pv_goal_month = ?2, pv_tiers = ?3, senesales_levels = ?4, rank_pv = ?5,
       maiden_first_line = ?6, royal_first_line = ?7, celebrate = ?8`,
    goal, formatTiers(parseTiers(formatTiers(tiers))), formatLevels(parseLevels(formatLevels(levels))), rank, maiden, royal, b.celebrate === false ? 0 : 1,
  );
  return json({ ok: true });
});
