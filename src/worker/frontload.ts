// Front-Load Day: one page for the start of the month.
// Who has an unused 30% reward, who is due for a refill, a restock note to copy, and a planner
// for her big SeneGence order with a PV meter toward the top discount tier.
// SeneServe only reminds and prepares words; she sends every message herself.
import { route, readJson, type Ctx } from "./router";
import { json, HttpError } from "./http";
import { newId } from "./db";
import { addDays } from "./dates";
import { loadSettings } from "./settings";
import { loadTemplates, fill } from "./messages";
import { parseTiers, orderTier, isFrontLoadDay, lastDay } from "./pv";

const REFILL_AHEAD_DAYS = 21;   // refills coming up in the next three weeks
const REFILL_BEHIND_DAYS = 45;  // and ones that slipped by recently

async function frontLoadSettings(ctx: Ctx) {
  const r = await ctx.db.first<{ front_load_day: number; pv_tiers: string }>(
    `SELECT COALESCE(s.front_load_day, 1) AS front_load_day, COALESCE(s.pv_tiers, '') AS pv_tiers
       FROM distributors d LEFT JOIN settings s ON s.distributor_id = d.id WHERE d.id = ?1`,
  );
  return { day: r?.front_load_day ?? 1, tiers: parseTiers(r?.pv_tiers) };
}

interface DraftLine { id: string; product_id: string | null; item_id: string; description: string; quantity: number; pv_x100: number; price_cents: number; total_pv_x100: number }

async function loadDraft(ctx: Ctx) {
  const d = await ctx.db.first<{ id: string; total_pv_x100: number; retail_cents: number; ordered_on: string }>(
    `SELECT id, total_pv_x100, retail_cents, ordered_on FROM senegence_orders
      WHERE distributor_id = ?1 AND status = 'draft' ORDER BY created_at DESC LIMIT 1`,
  );
  if (!d) return null;
  const lines = await ctx.db.all<DraftLine>(
    `SELECT id, product_id, item_id, description, quantity, pv_x100, price_cents, total_pv_x100 FROM senegence_order_lines
      WHERE distributor_id = ?1 AND senegence_order_id = ?2 ORDER BY description`, d.id,
  );
  return { ...d, lines };
}

// GET /api/front-load
route("GET", "/api/front-load", async (ctx) => {
  const [s, fl, templates] = await Promise.all([loadSettings(ctx), frontLoadSettings(ctx), loadTemplates(ctx)]);
  const month = s.today.slice(0, 7);
  const [rewards, refills, draft, monthPv] = await Promise.all([
    ctx.db.all<Record<string, string | null>>(
      `SELECT r.id, r.earned_on, r.expires_on, r.status, c.id AS customer_id, c.first_name, c.last_name, c.phone, c.messenger_url
         FROM club_rewards r JOIN customers c ON c.id = r.customer_id AND c.distributor_id = ?1
        WHERE r.distributor_id = ?1 AND r.status IN ('not_notified', 'notified') AND r.expires_on >= ?2 AND c.archived_at IS NULL
        ORDER BY r.expires_on ASC LIMIT 100`, s.today,
    ),
    ctx.db.all<Record<string, string | null>>(
      `SELECT f.id, f.due_on, f.product_id, COALESCE(p.master_name, 'favorite') AS product, p.pv_x100, p.sku,
              c.id AS customer_id, c.first_name, c.last_name, c.phone, c.messenger_url
         FROM follow_ups f JOIN customers c ON c.id = f.customer_id AND c.distributor_id = ?1
         LEFT JOIN products p ON p.id = f.product_id AND p.distributor_id = ?1
        WHERE f.distributor_id = ?1 AND f.kind = 'run_out' AND f.status = 'open' AND f.due_on BETWEEN ?2 AND ?3 AND c.archived_at IS NULL
        ORDER BY f.due_on ASC LIMIT 100`, addDays(s.today, -REFILL_BEHIND_DAYS), addDays(s.today, REFILL_AHEAD_DAYS),
    ),
    loadDraft(ctx),
    ctx.db.first<{ pv: number }>(
      `SELECT COALESCE(SUM(total_pv_x100), 0) AS pv FROM senegence_orders
        WHERE distributor_id = ?1 AND status = 'placed' AND ordered_on BETWEEN ?2 AND ?3`, `${month}-01`, lastDay(month),
    ),
  ]);
  // Products her refill customers will likely want, so she can add them to the order in one tap.
  const want = new Map<string, { product_id: string; name: string; pv_x100: number | null; customers: number }>();
  for (const r of refills) {
    if (!r.product_id) continue;
    const w = want.get(r.product_id) ?? { product_id: r.product_id, name: String(r.product), pv_x100: r.pv_x100 === null ? null : Number(r.pv_x100), customers: 0 };
    w.customers++;
    want.set(r.product_id, w);
  }
  const draftPv = draft?.total_pv_x100 ?? 0;
  return json({
    today: s.today, month, front_load_day: fl.day, is_day: isFrontLoadDay(s.today, fl.day),
    rewards: rewards.map((r) => ({
      ...r, days_left: Math.round((Date.parse(`${r.expires_on}T12:00:00Z`) - Date.parse(`${s.today}T12:00:00Z`)) / 86_400_000),
      message: fill(templates[r.status === "not_notified" ? "club_earned" : "club_expiring"], r),
    })),
    refills: refills.map((r) => ({ ...r, overdue: r.due_on! < s.today, message: fill(templates.run_out, r) })),
    restock: { body: templates.restock, message: fill(templates.restock, {}) },
    suggestions: [...want.values()].sort((a, b) => b.customers - a.customers),
    draft, meter: orderTier(draftPv, fl.tiers), tiers: fl.tiers, month_pv_x100: monthPv?.pv ?? 0,
  });
});

// PUT /api/front-load/draft  { lines: [{ product_id, quantity }] }  replaces her planned order
route("PUT", "/api/front-load/draft", async (ctx) => {
  const s = await loadSettings(ctx);
  const { lines } = await readJson<{ lines?: { product_id?: string; quantity?: number }[] }>(ctx.request);
  if (!Array.isArray(lines) || lines.length > 300) throw new HttpError(400, "Please check the order lines.");
  const qty = new Map<string, number>();
  for (const l of lines) {
    const q = Math.round(Number(l.quantity));
    if (typeof l.product_id !== "string" || !Number.isFinite(q) || q < 0 || q > 999) throw new HttpError(400, "Please check the quantities.");
    if (q > 0) qty.set(l.product_id, (qty.get(l.product_id) ?? 0) + q);
  }
  const ids = [...qty.keys()];
  const products: { id: string; master_name: string; sku: string | null; pv_x100: number | null; price_cents: number }[] = [];
  for (let i = 0; i < ids.length; i += 90) {
    const chunk = ids.slice(i, i + 90);
    products.push(...await ctx.db.all<typeof products[number]>(
      `SELECT id, master_name, sku, pv_x100, price_cents FROM products WHERE distributor_id = ?1 AND id IN (${chunk.map((_, j) => `?${j + 2}`).join(",")})`,
      ...chunk,
    ));
  }
  if (products.length !== ids.length) throw new HttpError(400, "One of those products isn't in your catalog anymore.");

  const old = await ctx.db.all<{ id: string }>("SELECT id FROM senegence_orders WHERE distributor_id = ?1 AND status = 'draft'");
  const st: D1PreparedStatement[] = [];
  for (const o of old) {
    st.push(ctx.db.prepare("DELETE FROM senegence_order_lines WHERE distributor_id = ?1 AND senegence_order_id = ?2", o.id));
    st.push(ctx.db.prepare("DELETE FROM senegence_orders WHERE distributor_id = ?1 AND id = ?2", o.id));
  }
  if (products.length) {
    const id = newId();
    const rows = products.map((p) => {
      const q = qty.get(p.id)!;
      const pv = p.pv_x100 ?? 0;
      return { p, q, pv, totalPv: pv * q, total: p.price_cents * q };
    });
    st.push(ctx.db.prepare(
      `INSERT INTO senegence_orders (distributor_id, id, kind, status, ordered_on, total_pv_x100, retail_cents, total_cost_cents)
       VALUES (?1, ?2, 'stock', 'draft', ?3, ?4, ?5, 0)`,
      id, s.today, rows.reduce((t, r) => t + r.totalPv, 0), rows.reduce((t, r) => t + r.total, 0),
    ));
    for (const r of rows) st.push(ctx.db.prepare(
      `INSERT INTO senegence_order_lines (distributor_id, id, senegence_order_id, product_id, item_id, description, quantity, pv_x100, price_cents, total_pv_x100, total_cost_cents)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)`,
      newId(), id, r.p.id, r.p.sku || r.p.id, r.p.master_name, r.q, r.pv, r.p.price_cents, r.totalPv, r.total,
    ));
  }
  if (st.length) await ctx.db.batch(st);
  return json({ ok: true });
});

// DELETE /api/front-load/draft
route("DELETE", "/api/front-load/draft", async (ctx) => {
  const old = await ctx.db.all<{ id: string }>("SELECT id FROM senegence_orders WHERE distributor_id = ?1 AND status = 'draft'");
  if (old.length) await ctx.db.batch(old.flatMap((o) => [
    ctx.db.prepare("DELETE FROM senegence_order_lines WHERE distributor_id = ?1 AND senegence_order_id = ?2", o.id),
    ctx.db.prepare("DELETE FROM senegence_orders WHERE distributor_id = ?1 AND id = ?2", o.id),
  ]));
  return json({ ok: true });
});

// PUT /api/front-load/settings  { front_load_day, restock? }
route("PUT", "/api/front-load/settings", async (ctx) => {
  const b = await readJson<{ front_load_day?: number; restock?: string }>(ctx.request);
  const day = Math.round(Number(b.front_load_day));
  if (!Number.isInteger(day) || day < 1 || day > 31) throw new HttpError(400, "Please pick a day from 1 to 31.");
  const st = [ctx.db.prepare(
    `INSERT INTO settings (distributor_id, front_load_day) VALUES (?1, ?2)
     ON CONFLICT (distributor_id) DO UPDATE SET front_load_day = ?2`, day,
  )];
  if (typeof b.restock === "string") {
    const body = b.restock.trim().slice(0, 1000);
    if (!body) throw new HttpError(400, "Please write a restock note, or keep the one that's there.");
    st.push(ctx.db.prepare(
      `INSERT INTO message_templates (distributor_id, id, kind, body) VALUES (?1, ?2, 'restock', ?3)
       ON CONFLICT (distributor_id, kind) DO UPDATE SET body = ?3`, newId(), body,
    ));
  }
  await ctx.db.batch(st);
  return json({ ok: true });
});
