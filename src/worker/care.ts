// Today, Follow-Ups and Win-Back: who would love to hear from her, and what she might say.
import { route, readJson, type Ctx } from "./router";
import { json, HttpError } from "./http";
import { newId } from "./db";
import { notConsumableSql } from "./consumable";
import { addDays } from "./dates";
import { loadSettings } from "./settings";
import { loadTemplates, fill } from "./messages";
import { logCheckIn } from "./power-hour";

const text = (v: unknown, max = 1000) => {
  if (typeof v !== "string") return null;
  const t = v.trim().slice(0, max);
  return t === "" ? null : t;
};

// The product a follow-up is about: the run-out product, or the first item of the order.
const PRODUCT_SQL = `COALESCE(
  (SELECT p.master_name FROM products p WHERE p.distributor_id = ?1 AND p.id = f.product_id),
  (SELECT oi.name FROM order_items oi WHERE oi.distributor_id = ?1 AND oi.order_id = f.order_id
     AND NOT ${notConsumableSql("oi.name")} ORDER BY oi.rowid LIMIT 1))`;

const FOLLOW_UP_COLUMNS = `f.id, f.kind, f.due_on, f.status, f.done_at, f.note, f.order_id,
  c.id AS customer_id, c.first_name, c.last_name, c.phone, c.email, c.messenger_url, c.photo_url, ${PRODUCT_SQL} AS product`;

function tabWhere(tab: string) {
  switch (tab) {
    case "week": return "f.status = 'open' AND f.due_on > ?2 AND f.due_on <= ?3";
    case "later": return "f.status = 'open' AND f.due_on > ?3 AND ?2 IS NOT NULL";
    case "done": return "f.status IN ('done', 'skipped') AND f.kind <> 'logged'";
    default: return "f.status = 'open' AND f.due_on <= ?2";
  }
}

// When one customer has several reminders due, the most useful one leads the card and the rest ride along.
const LEAD_ORDER = ["run_out", "follow_up_1", "follow_up_2", "follow_up_3", "win_back"];
const rank = (kind: string | null) => { const i = LEAD_ORDER.indexOf(kind ?? ""); return i < 0 ? 99 : i; };

type FollowUpRow = Record<string, string | null>;

async function followUps(ctx: Ctx, tab: string, limit: number, today: string) {
  const templates = await loadTemplates(ctx);
  const order = tab === "done" ? "COALESCE(f.done_at, f.due_on) DESC" : "f.due_on ASC, lower(c.first_name)";
  const rows = await ctx.db.all<FollowUpRow>(
    `SELECT ${FOLLOW_UP_COLUMNS} FROM follow_ups f
       JOIN customers c ON c.id = f.customer_id AND c.distributor_id = ?1 AND c.archived_at IS NULL
      WHERE f.distributor_id = ?1 AND ${tabWhere(tab)}
      ORDER BY ${order} LIMIT ${tab === "done" ? limit : 500}`,
    // D1 wants exactly the parameters a query uses: "done" uses none, "today" only ?2.
    ...(tab === "done" ? [] : tab === "week" || tab === "later" ? [today, addDays(today, 7)] : [today]),
  );
  const reason = (r: FollowUpRow) => ({ kind: r.kind!, product: r.product, due_on: r.due_on! });
  if (tab === "done") {
    return rows.map((r) => ({ ...r, ids: [r.id!], reasons: [reason(r)], message: fill(templates[r.kind!] ?? templates.follow_up_1, r) }));
  }
  // One card per customer, in the order her first reminder came due.
  const groups = new Map<string, FollowUpRow[]>();
  for (const r of rows) {
    const g = groups.get(r.customer_id!);
    if (g) g.push(r); else groups.set(r.customer_id!, [r]);
  }
  return [...groups.values()].slice(0, limit).map((g) => {
    const lead = [...g].sort((a, b) => rank(a.kind) - rank(b.kind) || a.due_on!.localeCompare(b.due_on!))[0];
    const seen = new Set<string>();
    const reasons = g.map(reason).sort((a, b) => rank(a.kind) - rank(b.kind))
      .filter((x) => { const k = `${x.kind}|${x.product ?? ""}`; if (seen.has(k)) return false; seen.add(k); return true; });
    return { ...lead, due_on: g[0].due_on, ids: g.map((r) => r.id!), reasons, message: fill(templates[lead.kind!] ?? templates.follow_up_1, lead) };
  });
}

// Counts are customers, not reminders, so they match the cards she sees.
async function followUpCounts(ctx: Ctx, today: string) {
  const r = await ctx.db.first<Record<string, number>>(
    `SELECT COUNT(DISTINCT CASE WHEN f.due_on <= ?2 THEN f.customer_id END) AS today,
            COUNT(DISTINCT CASE WHEN f.due_on > ?2 AND f.due_on <= ?3 THEN f.customer_id END) AS week,
            COUNT(DISTINCT CASE WHEN f.due_on > ?3 THEN f.customer_id END) AS later
       FROM follow_ups f JOIN customers c ON c.id = f.customer_id AND c.distributor_id = ?1 AND c.archived_at IS NULL
      WHERE f.distributor_id = ?1 AND f.status = 'open'`,
    today, addDays(today, 7),
  );
  return { today: r?.today ?? 0, week: r?.week ?? 0, later: r?.later ?? 0 };
}

// GET /api/follow-ups?tab=today|week|later|done
route("GET", "/api/follow-ups", async (ctx) => {
  const s = await loadSettings(ctx);
  const tab = ctx.url.searchParams.get("tab") ?? "today";
  const [items, counts] = await Promise.all([followUps(ctx, tab, tab === "done" ? 60 : 200, s.today), followUpCounts(ctx, s.today)]);
  return json({ items, counts, today: s.today });
});

async function updateFollowUp(ctx: Ctx, sql: string, ...params: unknown[]) {
  const res = await ctx.db.run(`UPDATE follow_ups SET ${sql} WHERE distributor_id = ?1 AND id = ?2`, ctx.params.id, ...params);
  if (!res.meta.changes) throw new HttpError(404, "We couldn't find that follow-up.");
  return json({ ok: true });
}

// POST /api/follow-ups/:id/done  { note? }
route("POST", "/api/follow-ups/:id/done", async (ctx) => {
  const { note } = await readJson<{ note?: string }>(ctx.request);
  const s = await loadSettings(ctx);
  const res = await updateFollowUp(ctx, "status = 'done', done_at = datetime('now'), note = COALESCE(?3, note)", text(note));
  // Every check-in is logged, so "follow-ups brought in" can count the orders that come after.
  await ctx.db.run(
    `INSERT INTO check_ins (distributor_id, id, customer_id, follow_up_id, outcome, note, checked_on)
     SELECT ?1, ?3, customer_id, id, 'messaged', ?4, ?5 FROM follow_ups WHERE distributor_id = ?1 AND id = ?2`,
    ctx.params.id, newId(), text(note), s.today,
  );
  return res;
});
// POST /api/follow-ups/:id/snooze  { days }
route("POST", "/api/follow-ups/:id/snooze", async (ctx) => {
  const { days } = await readJson<{ days?: number }>(ctx.request);
  const n = Math.max(1, Math.min(60, Math.round(Number(days ?? 3)) || 3));
  const s = await loadSettings(ctx);
  return updateFollowUp(ctx, "status = 'open', due_on = ?3", addDays(s.today, n));
});
// POST /api/follow-ups/:id/skip
route("POST", "/api/follow-ups/:id/skip", async (ctx) => updateFollowUp(ctx, "status = 'skipped', done_at = datetime('now')"));
// POST /api/follow-ups/:id/reopen
route("POST", "/api/follow-ups/:id/reopen", async (ctx) => updateFollowUp(ctx, "status = 'open', done_at = NULL"));

// POST /api/follow-ups/bulk  { ids, action: done|snooze|skip, days?, note? }  one card can hold several reminders
route("POST", "/api/follow-ups/bulk", async (ctx) => {
  const b = await readJson<{ ids?: unknown[]; action?: string; days?: number; note?: string }>(ctx.request);
  const ids = [...new Set((b.ids ?? []).filter((x): x is string => typeof x === "string"))].slice(0, 50);
  if (!ids.length) throw new HttpError(400, "Which follow-ups?");
  const s = await loadSettings(ctx);
  const marks = ids.map((_, i) => `?${i + 3}`).join(",");
  const st: D1PreparedStatement[] = [];
  if (b.action === "done") {
    st.push(ctx.db.prepare(
      `UPDATE follow_ups SET status = 'done', done_at = datetime('now'), note = COALESCE(?2, note)
        WHERE distributor_id = ?1 AND status = 'open' AND id IN (${marks})`, text(b.note), ...ids,
    ));
    // One check-in per customer, so "follow-ups brought in" can count the orders that come after.
    st.push(ctx.db.prepare(
      `INSERT INTO check_ins (distributor_id, id, customer_id, follow_up_id, outcome, note, checked_on)
       SELECT ?1, lower(hex(randomblob(8))), customer_id, MIN(id), 'messaged', ?2, '${s.today}'
         FROM follow_ups WHERE distributor_id = ?1 AND id IN (${marks}) GROUP BY customer_id`, text(b.note), ...ids,
    ));
  } else if (b.action === "snooze") {
    const n = Math.max(1, Math.min(60, Math.round(Number(b.days ?? 3)) || 3));
    st.push(ctx.db.prepare(
      `UPDATE follow_ups SET status = 'open', due_on = ?2 WHERE distributor_id = ?1 AND id IN (${marks})`, addDays(s.today, n), ...ids,
    ));
  } else if (b.action === "skip") {
    st.push(ctx.db.prepare(
      `UPDATE follow_ups SET status = 'skipped', done_at = datetime('now'), note = COALESCE(?2, note)
        WHERE distributor_id = ?1 AND status = 'open' AND id IN (${marks})`, text(b.note), ...ids,
    ));
  } else throw new HttpError(400, "Please choose done, snooze or skip.");
  await ctx.db.batch(st);
  return json({ ok: true });
});

// Customers who haven't ordered in win_back_days, and haven't had a gentle check-in since.
async function winBackList(ctx: Ctx, today: string, winBackDays: number, limit: number) {
  const templates = await loadTemplates(ctx);
  const cutoff = addDays(today, -winBackDays);
  const rows = await ctx.db.all<Record<string, string | number | null>>(
    `SELECT c.id, c.first_name, c.last_name, c.phone, c.email, c.messenger_url, c.photo_url, x.last_order_on,
            (SELECT group_concat(name, ' + ') FROM (SELECT oi.name FROM order_items oi JOIN orders o ON o.id = oi.order_id
               WHERE o.distributor_id = ?1 AND o.customer_id = c.id AND o.sold_on = x.last_order_on ORDER BY oi.rowid LIMIT 3)) AS last_items
       FROM customers c
       JOIN (SELECT customer_id, MAX(sold_on) AS last_order_on FROM orders WHERE distributor_id = ?1 GROUP BY customer_id) x
         ON x.customer_id = c.id
      WHERE c.distributor_id = ?1 AND c.archived_at IS NULL AND x.last_order_on < ?2
        AND NOT EXISTS (SELECT 1 FROM follow_ups f WHERE f.distributor_id = ?1 AND f.customer_id = c.id
                         AND f.kind = 'win_back' AND f.status IN ('done', 'skipped') AND f.due_on >= ?2)
      ORDER BY x.last_order_on ASC LIMIT ${limit}`,
    cutoff,
  );
  const dayMs = 86_400_000;
  return rows.map((r) => ({
    ...r,
    days: Math.round((Date.parse(today) - Date.parse(String(r.last_order_on))) / dayMs),
    message: fill(templates.win_back, { first_name: String(r.first_name), product: String(r.last_items ?? "").split(" + ")[0] }),
  }));
}

// GET /api/win-back
route("GET", "/api/win-back", async (ctx) => {
  const s = await loadSettings(ctx);
  return json({ items: await winBackList(ctx, s.today, s.win_back_days, 200), winBackDays: s.win_back_days });
});

// POST /api/win-back/:id/done  { skip? }  she reached out (or chose not to); quiet until the next 90 days pass
route("POST", "/api/win-back/:id/done", async (ctx) => {
  const { skip } = await readJson<{ skip?: boolean }>(ctx.request);
  const c = await ctx.db.first("SELECT id FROM customers WHERE distributor_id = ?1 AND id = ?2", ctx.params.id);
  if (!c) throw new HttpError(404, "We couldn't find that customer.");
  const s = await loadSettings(ctx);
  const fid = newId();
  await ctx.db.batch([
    ctx.db.prepare(
      `INSERT INTO follow_ups (distributor_id, id, customer_id, kind, due_on, status, done_at) VALUES (?1, ?2, ?3, 'win_back', ?4, ?5, datetime('now'))`,
      fid, ctx.params.id, s.today, skip ? "skipped" : "done",
    ),
    logCheckIn(ctx, ctx.params.id, fid, skip ? "skipped" : "messaged", s.today),
  ]);
  return json({ ok: true });
});

// GET /api/today  everything the Today screen shows, in one trip
route("GET", "/api/today", async (ctx) => {
  const s = await loadSettings(ctx);
  const month = s.today.slice(0, 7);
  const weekEnd = addDays(s.today, 7);
  // The same stretch of last month: the 1st through today's date (or its last day, if shorter).
  const [y, m, d] = s.today.split("-").map(Number);
  const prev = new Date(Date.UTC(y, m - 2, 1));
  const prevDays = new Date(Date.UTC(y, m - 1, 0)).getUTCDate();
  const pm = prev.toISOString().slice(0, 7);
  const lastMonth = { from: `${pm}-01`, to: `${pm}-${String(Math.min(d, prevDays)).padStart(2, "0")}` };
  const [counts, top, rewards, glance, topSellers, birthdays, recent] = await Promise.all([
    followUpCounts(ctx, s.today),
    followUps(ctx, "today", 3, s.today),
    ctx.db.all(
      `SELECT MIN(r.id) AS id, MAX(r.earned_on) AS earned_on, MIN(r.expires_on) AS expires_on, 'not_notified' AS status, COUNT(*) AS count,
              c.id AS customer_id, c.first_name, c.last_name
         FROM club_rewards r JOIN customers c ON c.id = r.customer_id AND c.distributor_id = ?1 AND c.archived_at IS NULL
        WHERE r.distributor_id = ?1 AND r.status = 'not_notified' AND r.expires_on >= ?2
        GROUP BY c.id ORDER BY MAX(r.earned_on) DESC LIMIT 50`,
      s.today,
    ),
    ctx.db.first<{ orders: number; sales: number; new_faces: number; last_sales_to_date: number; to_invoice: number }>(
      `SELECT (SELECT COUNT(*) FROM orders WHERE distributor_id = ?1 AND substr(sold_on, 1, 7) = ?2 AND source != 'senegence_web') AS orders,
              (SELECT COALESCE(SUM(total_cents), 0) FROM orders WHERE distributor_id = ?1 AND substr(sold_on, 1, 7) = ?2 AND source != 'senegence_web') AS sales,
              (SELECT COUNT(*) FROM customers WHERE distributor_id = ?1 AND archived_at IS NULL AND substr(COALESCE(customer_since, created_at), 1, 7) = ?2) AS new_faces,
              (SELECT COALESCE(SUM(total_cents), 0) FROM orders WHERE distributor_id = ?1 AND sold_on BETWEEN ?3 AND ?4 AND source != 'senegence_web') AS last_sales_to_date,
              (SELECT COUNT(*) FROM orders WHERE distributor_id = ?1 AND source != 'senegence_web' AND paid_at IS NULL AND invoiced_at IS NULL
                  AND ordered_senegence_at IS NULL AND shipped_at IS NULL AND delivered_at IS NULL) AS to_invoice`,
      month, lastMonth.from, lastMonth.to,
    ),
    // What sold most this month (names as sold, gift cards and fees left out).
    ctx.db.all<{ name: string; qty: number }>(
      `SELECT oi.name, SUM(oi.quantity) AS qty FROM order_items oi JOIN orders o ON o.id = oi.order_id AND o.distributor_id = ?1
        WHERE oi.distributor_id = ?1 AND substr(o.sold_on, 1, 7) = ?2 AND o.source != 'senegence_web' AND NOT ${notConsumableSql("oi.name")}
        GROUP BY lower(oi.name) ORDER BY qty DESC, oi.name LIMIT 3`,
      month,
    ),
    ctx.db.all<{ id: string; first_name: string; last_name: string | null; birthday: string; photo_url: string | null }>(
      `SELECT id, first_name, last_name, birthday, photo_url FROM customers
        WHERE distributor_id = ?1 AND archived_at IS NULL AND birthday IS NOT NULL
          AND (birthday BETWEEN substr(?2, 6, 5) AND substr(?3, 6, 5)
               OR (substr(?3, 6, 5) < substr(?2, 6, 5) AND (birthday >= substr(?2, 6, 5) OR birthday <= substr(?3, 6, 5))))
        ORDER BY CASE WHEN birthday >= substr(?2, 6, 5) THEN 0 ELSE 1 END, birthday LIMIT 10`,
      s.today, weekEnd,
    ),
    ctx.db.all(
      `SELECT o.id, o.total_cents, o.sold_on, o.invoiced_at, o.ordered_senegence_at, o.shipped_at, o.delivered_at,
              c.id AS customer_id, c.first_name, c.last_name, c.photo_url,
              (SELECT group_concat(oi.name, ' + ') FROM order_items oi WHERE oi.distributor_id = ?1 AND oi.order_id = o.id) AS items
         FROM orders o LEFT JOIN customers c ON c.id = o.customer_id AND c.distributor_id = ?1
        WHERE o.distributor_id = ?1 ORDER BY o.sold_on DESC, o.number DESC LIMIT 5`,
    ),
  ]);
  return json({ today: s.today, counts, followUps: top, rewards, glance, top: topSellers, birthdays, recent });
});

// The day `months` calendar months before `day`, kept inside that month (Mar 31 less 1 month = Feb 28).
function monthsBack(day: string, months: number): string {
  const [y, m, d] = day.split("-").map(Number);
  const first = new Date(Date.UTC(y, m - 1 - months, 1));
  const last = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 0)).getUTCDate();
  return `${first.toISOString().slice(0, 7)}-${String(Math.min(d, last)).padStart(2, "0")}`;
}

// GET /api/glance?months=1|3|6|12  how the last few months went, for the Today page.
// months=1 is this month so far; 3 is this month plus the two before it, and so on.
// Each is compared with the same stretch just before it.
route("GET", "/api/glance", async (ctx) => {
  const s = await loadSettings(ctx);
  const months = [1, 3, 6, 12].includes(Number(ctx.url.searchParams.get("months"))) ? Number(ctx.url.searchParams.get("months")) : 1;
  const from = monthsBack(s.today, months - 1).slice(0, 7) + "-01";
  const to = s.today;
  const prevFrom = monthsBack(from, months);
  const prevTo = monthsBack(to, months);
  const sale = "o.distributor_id = ?1 AND o.source != 'senegence_web' AND o.sold_on BETWEEN ?2 AND ?3";
  const [sums, prev, biggest, topProducts, topCustomers] = await Promise.all([
    ctx.db.first<{ orders: number; sales: number; buyers: number; came_back: number; new_faces: number }>(
      `SELECT COUNT(*) AS orders, COALESCE(SUM(o.total_cents), 0) AS sales, COUNT(DISTINCT o.customer_id) AS buyers,
              (SELECT COUNT(DISTINCT o2.customer_id) FROM orders o2 WHERE o2.distributor_id = ?1 AND o2.source != 'senegence_web'
                  AND o2.sold_on BETWEEN ?2 AND ?3 AND EXISTS (SELECT 1 FROM orders o3 WHERE o3.distributor_id = ?1
                  AND o3.customer_id = o2.customer_id AND o3.sold_on < ?2)) AS came_back,
              (SELECT COUNT(*) FROM customers WHERE distributor_id = ?1 AND archived_at IS NULL
                  AND substr(COALESCE(customer_since, created_at), 1, 10) BETWEEN ?2 AND ?3) AS new_faces
         FROM orders o WHERE ${sale}`,
      from, to,
    ),
    ctx.db.first<{ sales: number; orders: number }>(
      `SELECT COALESCE(SUM(o.total_cents), 0) AS sales, COUNT(*) AS orders FROM orders o WHERE ${sale}`, prevFrom, prevTo,
    ),
    ctx.db.first(
      `SELECT o.id, o.number, o.total_cents, o.sold_on, c.id AS customer_id, c.first_name, c.last_name, c.photo_url
         FROM orders o LEFT JOIN customers c ON c.id = o.customer_id AND c.distributor_id = ?1
        WHERE ${sale} ORDER BY o.total_cents DESC, o.sold_on DESC LIMIT 1`,
      from, to,
    ),
    ctx.db.all<{ name: string; qty: number; cents: number }>(
      `SELECT oi.name, SUM(oi.quantity) AS qty, SUM(oi.quantity * oi.unit_price_cents - oi.discount_cents) AS cents
         FROM order_items oi JOIN orders o ON o.id = oi.order_id AND o.distributor_id = ?1
        WHERE oi.distributor_id = ?1 AND ${sale} AND NOT ${notConsumableSql("oi.name")}
        GROUP BY lower(oi.name) ORDER BY qty DESC, cents DESC, oi.name LIMIT 5`,
      from, to,
    ),
    months > 1
      ? ctx.db.all(
          `SELECT c.id, c.first_name, c.last_name, c.photo_url, COUNT(*) AS orders, SUM(o.total_cents) AS cents
             FROM orders o JOIN customers c ON c.id = o.customer_id AND c.distributor_id = ?1
            WHERE ${sale} GROUP BY c.id ORDER BY cents DESC, orders DESC LIMIT 3`,
          from, to,
        )
      : Promise.resolve([]),
  ]);
  return json({ months, from, to, prevFrom, prevTo, ...(sums ?? { orders: 0, sales: 0, buyers: 0, came_back: 0, new_faces: 0 }),
    prev_sales: prev?.sales ?? 0, prev_orders: prev?.orders ?? 0, biggest: biggest ?? null, products: topProducts, customers: topCustomers });
});
