// Tuesday Follow-Up Power Hour: one customer at a time, with everything she needs to write a warm note.
// Every check-in is logged, and orders within 14 days of a Messaged or Bought check-in count as
// "follow-ups brought in". SeneServe only reminds; she sends each message herself.
import { route, readJson, type Ctx } from "./router";
import { json, HttpError } from "./http";
import { newId } from "./db";
import { notConsumableSql } from "./consumable";
import { addDays } from "./dates";
import { loadSettings } from "./settings";
import { loadTemplates, fill } from "./messages";
import { lastDay } from "./pv";

export const BROUGHT_IN_DAYS = 14;
const QUEUE_MAX = 40;
const OUTCOMES = new Set(["messaged", "skipped", "bought"]);

/** Sales (not website orders) this month that came within 14 days after a Messaged or Bought check-in. */
export async function broughtIn(ctx: Ctx, month: string) {
  const r = await ctx.db.first<{ cents: number; orders: number }>(
    `SELECT COALESCE(SUM(o.total_cents - o.tax_cents), 0) AS cents, COUNT(*) AS orders FROM orders o
      WHERE o.distributor_id = ?1 AND o.source != 'senegence_web' AND o.sold_on BETWEEN ?2 AND ?3
        AND EXISTS (SELECT 1 FROM check_ins k WHERE k.distributor_id = ?1 AND k.customer_id = o.customer_id
                      AND k.outcome IN ('messaged', 'bought')
                      AND k.checked_on BETWEEN date(o.sold_on, '-${BROUGHT_IN_DAYS} days') AND o.sold_on)`,
    `${month}-01`, lastDay(month),
  );
  return { month, cents: r?.cents ?? 0, orders: r?.orders ?? 0 };
}

const WHY: Record<string, string> = {
  follow_up_1: "First check-in after her order", follow_up_2: "About a month with her order", follow_up_3: "A few months since her order",
  run_out: "May be running low", win_back: "A gentle hello", club: "Her 30% off", birthday: "Her birthday",
};

const inList = (n: number, from = 2) => Array.from({ length: n }, (_, i) => `?${i + from}`).join(",");

// GET /api/power-hour
route("GET", "/api/power-hour", async (ctx) => {
  const [s, templates] = await Promise.all([loadSettings(ctx), loadTemplates(ctx)]);
  const due = await ctx.db.all<Record<string, string | null>>(
    `SELECT f.id, f.kind, f.due_on, f.order_id, f.product_id,
            COALESCE((SELECT p.master_name FROM products p WHERE p.distributor_id = ?1 AND p.id = f.product_id),
                     (SELECT oi.name FROM order_items oi WHERE oi.distributor_id = ?1 AND oi.order_id = f.order_id
                       AND NOT ${notConsumableSql("oi.name")} ORDER BY oi.rowid LIMIT 1)) AS product,
            c.id AS customer_id, c.first_name, c.last_name, c.phone, c.email, c.messenger_url, c.photo_url, c.favorites, c.skin_type, c.notes
       FROM follow_ups f JOIN customers c ON c.id = f.customer_id AND c.distributor_id = ?1 AND c.archived_at IS NULL
      WHERE f.distributor_id = ?1 AND f.status = 'open' AND f.due_on <= ?2
      ORDER BY f.due_on ASC, lower(c.first_name) LIMIT 300`, s.today,
  );
  // One card per customer: her oldest reminder leads, the rest ride along.
  const byCustomer = new Map<string, { lead: Record<string, string | null>; ids: string[]; reasons: string[] }>();
  for (const f of due) {
    const id = f.customer_id!;
    const g = byCustomer.get(id);
    const reason = `${WHY[f.kind!] ?? "Check-in"}${f.product ? `: ${f.product}` : ""}`;
    if (g) { g.ids.push(f.id!); if (!g.reasons.includes(reason)) g.reasons.push(reason); }
    else if (byCustomer.size < QUEUE_MAX) byCustomer.set(id, { lead: f, ids: [f.id!], reasons: [reason] });
  }
  const ids = [...byCustomer.keys()];
  const [bought, samples, refills, lastCheck, done, brought] = await Promise.all([
    ids.length ? ctx.db.all<{ customer_id: string; sold_on: string; name: string; quantity: number }>(
      `SELECT o.customer_id, o.sold_on, oi.name, oi.quantity FROM order_items oi JOIN orders o ON o.id = oi.order_id AND o.distributor_id = ?1
        WHERE oi.distributor_id = ?1 AND o.customer_id IN (${inList(ids.length)}) AND o.sold_on >= ?${ids.length + 2}
        ORDER BY o.sold_on DESC LIMIT 600`, ...ids, addDays(s.today, -730),
    ) : [],
    ids.length ? ctx.db.all<{ customer_id: string; name: string; given_on: string }>(
      `SELECT customer_id, name, given_on FROM samples WHERE distributor_id = ?1 AND customer_id IN (${inList(ids.length)})
        ORDER BY given_on DESC LIMIT 300`, ...ids,
    ) : [],
    ids.length ? ctx.db.all<{ customer_id: string; due_on: string; product: string | null }>(
      `SELECT f.customer_id, f.due_on, p.master_name AS product FROM follow_ups f
         LEFT JOIN products p ON p.id = f.product_id AND p.distributor_id = ?1
        WHERE f.distributor_id = ?1 AND f.kind = 'run_out' AND f.status = 'open' AND f.customer_id IN (${inList(ids.length)})
        ORDER BY f.due_on LIMIT 300`, ...ids,
    ) : [],
    ids.length ? ctx.db.all<{ customer_id: string; outcome: string; checked_on: string; note: string | null }>(
      `SELECT customer_id, outcome, MAX(checked_on) AS checked_on, note FROM check_ins
        WHERE distributor_id = ?1 AND customer_id IN (${inList(ids.length)}) GROUP BY customer_id`, ...ids,
    ) : [],
    ctx.db.first<{ messaged: number; bought: number; skipped: number }>(
      `SELECT SUM(outcome = 'messaged') AS messaged, SUM(outcome = 'bought') AS bought, SUM(outcome = 'skipped') AS skipped
         FROM check_ins WHERE distributor_id = ?1 AND checked_on = ?2`, s.today,
    ),
    broughtIn(ctx, s.today.slice(0, 7)),
  ]);
  const group = <T extends { customer_id: string }>(rows: T[], max: number) => {
    const m = new Map<string, T[]>();
    for (const r of rows) { const a = m.get(r.customer_id) ?? []; if (a.length < max) a.push(r); m.set(r.customer_id, a); }
    return m;
  };
  const boughtBy = group(bought, 8), samplesBy = group(samples, 6), refillsBy = group(refills, 6);
  const lastBy = new Map(lastCheck.map((r) => [r.customer_id, r]));
  const queue = [...byCustomer.values()].map(({ lead, ids: fids, reasons }) => ({
    customer_id: lead.customer_id, first_name: lead.first_name, last_name: lead.last_name, phone: lead.phone, email: lead.email, photo_url: lead.photo_url, messenger_url: lead.messenger_url,
    favorites: lead.favorites, skin_type: lead.skin_type, notes: lead.notes,
    follow_up_ids: fids, reasons, due_on: lead.due_on,
    message: fill(templates[lead.kind!] ?? templates.follow_up_1, lead),
    bought: boughtBy.get(lead.customer_id!) ?? [], samples: samplesBy.get(lead.customer_id!) ?? [],
    refills: refillsBy.get(lead.customer_id!) ?? [], last_check_in: lastBy.get(lead.customer_id!) ?? null,
  }));
  return json({
    today: s.today, is_tuesday: new Date(`${s.today}T12:00:00Z`).getUTCDay() === 2,
    queue, more: byCustomer.size >= QUEUE_MAX, today_counts: { messaged: done?.messaged ?? 0, bought: done?.bought ?? 0, skipped: done?.skipped ?? 0 },
    brought_in: brought,
  });
});

// POST /api/power-hour/check-in  { customer_id, follow_up_ids, outcome, note? }
// Messaged or Bought closes her reminders that are due; Skip moves them a week out so she sees them next Tuesday.
route("POST", "/api/power-hour/check-in", async (ctx) => {
  const b = await readJson<{ customer_id?: string; follow_up_ids?: string[]; outcome?: string; note?: string }>(ctx.request);
  if (!OUTCOMES.has(String(b.outcome))) throw new HttpError(400, "Please choose Messaged, Skip or Bought.");
  const c = await ctx.db.first("SELECT id FROM customers WHERE distributor_id = ?1 AND id = ?2", b.customer_id ?? "");
  if (!c) throw new HttpError(404, "We couldn't find that customer.");
  const s = await loadSettings(ctx);
  const fids = [...new Set((b.follow_up_ids ?? []).filter((x) => typeof x === "string"))].slice(0, 50);
  const note = typeof b.note === "string" && b.note.trim() ? b.note.trim().slice(0, 1000) : null;
  const st: D1PreparedStatement[] = [ctx.db.prepare(
    "INSERT INTO check_ins (distributor_id, id, customer_id, follow_up_id, outcome, note, checked_on) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
    newId(), b.customer_id, fids[0] ?? null, b.outcome, note, s.today,
  )];
  if (fids.length) {
    const marks = inList(fids.length, 4);
    st.push(b.outcome === "skipped"
      ? ctx.db.prepare(`UPDATE follow_ups SET due_on = ?3 WHERE distributor_id = ?1 AND customer_id = ?2 AND status = 'open' AND id IN (${marks})`,
          b.customer_id, addDays(s.today, 7), ...fids)
      : ctx.db.prepare(`UPDATE follow_ups SET status = 'done', done_at = datetime('now'), note = COALESCE(?3, note)
                         WHERE distributor_id = ?1 AND customer_id = ?2 AND status = 'open' AND id IN (${marks})`,
          b.customer_id, note, ...fids));
  }
  await ctx.db.batch(st);
  return json({ ok: true });
});

// GET /api/follow-ups/brought-in?month=YYYY-MM
route("GET", "/api/follow-ups/brought-in", async (ctx) => {
  const s = await loadSettings(ctx);
  const m = ctx.url.searchParams.get("month");
  return json(await broughtIn(ctx, m && /^\d{4}-(0[1-9]|1[0-2])$/.test(m) ? m : s.today.slice(0, 7)));
});

/** Logs a check-in when a follow-up or win-back is marked done elsewhere in the app. */
export function logCheckIn(ctx: Ctx, customerId: string, followUpId: string | null, outcome: string, today: string, note: string | null = null) {
  return ctx.db.prepare(
    "INSERT INTO check_ins (distributor_id, id, customer_id, follow_up_id, outcome, note, checked_on) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
    newId(), customerId, followUpId, outcome, note, today,
  );
}
