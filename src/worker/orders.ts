import { route, readJson, type Ctx } from "./router";
import { json, HttpError } from "./http";
import { newId } from "./db";
import { isConsumable } from "./consumable";
import { addDays, addMonths, isDate } from "./dates";
import { loadSettings, qualifies, type Settings } from "./settings";
import { productsById, CATEGORIES, type Product } from "./catalog";

// The five steps, in order. Each is a date column so steps can be ticked one at a time or in bulk.
export const STEPS = [
  { key: "messaged", column: "messaged_at", label: "Messaged" },
  { key: "invoiced", column: "invoiced_at", label: "Invoiced in Square" },
  { key: "ordered", column: "ordered_senegence_at", label: "Ordered from SeneGence" },
  { key: "shipped", column: "shipped_at", label: "Shipped" },
  { key: "delivered", column: "delivered_at", label: "Delivered" },
] as const;
type StepKey = (typeof STEPS)[number]["key"];

const STEP_SQL = `CASE WHEN o.delivered_at IS NOT NULL THEN 'delivered' WHEN o.shipped_at IS NOT NULL THEN 'shipped'
                       WHEN o.ordered_senegence_at IS NOT NULL THEN 'ordered' WHEN o.invoiced_at IS NOT NULL THEN 'invoiced'
                       ELSE 'messaged' END`;
const ITEMS_SQL = `(SELECT group_concat(CASE WHEN oi.quantity > 1 THEN oi.name || ' x' || oi.quantity ELSE oi.name END, ', ')
                      FROM order_items oi WHERE oi.distributor_id = ?1 AND oi.order_id = o.id)`;

const text = (v: unknown, max = 200) => {
  if (typeof v !== "string") return null;
  const t = v.trim().slice(0, max);
  return t === "" ? null : t;
};
const stepIndex = (key: unknown) => STEPS.findIndex((s) => s.key === key);

// GET /api/order-setup  everything New Order needs in one trip
route("GET", "/api/order-setup", async (ctx) => {
  const s = await loadSettings(ctx);
  const [products, tiers, promos, sampleNames] = await Promise.all([
    ctx.db.all(
      `SELECT id, master_name, category, line, shade, price_cents, counts_toward_club, is_mini
         FROM products WHERE distributor_id = ?1 AND active = 1 ORDER BY lower(master_name) LIMIT 1000`,
    ),
    ctx.db.all("SELECT min_cents, gift FROM gift_tiers WHERE distributor_id = ?1 ORDER BY min_cents"),
    ctx.db.all<{ promo: string }>(
      `SELECT promo FROM orders WHERE distributor_id = ?1 AND promo IS NOT NULL
        GROUP BY promo ORDER BY MAX(sold_on) DESC LIMIT 12`,
    ),
    // Samples she hands out most, so the picker can offer them in one tap.
    ctx.db.all<{ name: string; product_id: string | null }>(
      `SELECT name, MAX(product_id) AS product_id FROM samples WHERE distributor_id = ?1
        GROUP BY lower(name) ORDER BY COUNT(*) DESC, MAX(given_on) DESC LIMIT 16`,
    ),
  ]);
  return json({
    today: s.today,
    followUpDays: [s.follow_up_1_days, s.follow_up_2_days, s.follow_up_3_days],
    club: { needed: s.club_items_needed, pct: s.club_discount_pct, maxItemDiscountPct: s.club_max_item_discount_pct,
            miniUnderCents: s.club_mini_under_cents, months: s.club_months },
    products, tiers, categories: CATEGORIES, promos: promos.map((p) => p.promo), sampleNames,
  });
});

// GET /api/orders?status=&q=&from=&to=  (from/to are sale dates, for the Week and Month calendars)
route("GET", "/api/orders", async (ctx) => {
  const status = ctx.url.searchParams.get("status") ?? "all";
  const q = (ctx.url.searchParams.get("q") ?? "").trim().toLowerCase();
  const from = ctx.url.searchParams.get("from") ?? "";
  const to = ctx.url.searchParams.get("to") ?? "";
  const ranged = isDate(from) && isDate(to);
  const where = ["o.distributor_id = ?1"];
  const params: unknown[] = [];
  if (ranged) {
    params.push(from, to);
    where.push(`o.sold_on BETWEEN ?${params.length} AND ?${params.length + 1}`);
  }
  if (stepIndex(status) >= 0) {
    params.push(status);
    where.push(`${STEP_SQL} = ?${params.length + 1}`);
  }
  if (q) {
    params.push(`%${q}%`);
    const n = params.length + 1;
    where.push(`(lower(c.first_name || ' ' || COALESCE(c.last_name, '')) LIKE ?${n} OR lower(COALESCE(${ITEMS_SQL}, '')) LIKE ?${n}
                 OR CAST(o.number AS TEXT) LIKE ?${n})`);
  }
  const [orders, counts] = await Promise.all([
    ctx.db.all(
      `SELECT o.id, o.number, o.sold_on, o.total_cents, o.paid_at, o.payment, o.messaged_at, o.invoiced_at,
              o.ordered_senegence_at, o.shipped_at, o.delivered_at, ${STEP_SQL} AS step,
              c.id AS customer_id, c.first_name, c.last_name, ${ITEMS_SQL} AS items
         FROM orders o LEFT JOIN customers c ON c.id = o.customer_id AND c.distributor_id = ?1
        WHERE ${where.join(" AND ")}
        ORDER BY o.sold_on DESC, o.number DESC LIMIT ${ranged ? 1000 : 300}`,
      ...params,
    ),
    ctx.db.all<{ step: string; n: number }>(
      `SELECT ${STEP_SQL} AS step, COUNT(*) AS n FROM orders o WHERE o.distributor_id = ?1 GROUP BY step`,
    ),
  ]);
  const byStep: Record<string, number> = { all: 0 };
  for (const r of counts) { byStep[r.step] = r.n; byStep.all += r.n; }
  return json({ orders, counts: byStep, steps: STEPS.map(({ key, label }) => ({ key, label })) });
});

// GET /api/orders/:id
route("GET", "/api/orders/:id", async (ctx) => {
  const s = await loadSettings(ctx);
  const order = await ctx.db.first<Record<string, unknown>>(
    `SELECT o.*, ${STEP_SQL} AS step FROM orders o WHERE o.distributor_id = ?1 AND o.id = ?2`, ctx.params.id,
  );
  if (!order) throw new HttpError(404, "We couldn't find that order.");
  const [customer, items, gift, usedReward, earnedReward, square] = await Promise.all([
    ctx.db.first(
      `SELECT id, first_name, last_name, phone, email, messenger_url, shipping_address FROM customers
        WHERE distributor_id = ?1 AND id = ?2`, order.customer_id,
    ),
    ctx.db.all(
      `SELECT id, product_id, name, quantity, unit_price_cents, discount_cents, is_free, club_qualifying
         FROM order_items WHERE distributor_id = ?1 AND order_id = ?2 ORDER BY rowid`, ctx.params.id,
    ),
    ctx.db.first("SELECT tier_cents, gift, sent_at FROM gift_awards WHERE distributor_id = ?1 AND order_id = ?2", ctx.params.id),
    order.club_reward_id
      ? ctx.db.first("SELECT id, earned_on, expires_on FROM club_rewards WHERE distributor_id = ?1 AND id = ?2", order.club_reward_id)
      : null,
    ctx.db.first("SELECT id, earned_on, expires_on, status FROM club_rewards WHERE distributor_id = ?1 AND earned_order_id = ?2", ctx.params.id),
    ctx.db.first("SELECT 1 AS yes FROM square_connections WHERE distributor_id = ?1"),
  ]);
  return json({
    order, customer, items, gift, usedReward, earnedReward,
    squareConnected: !!square, today: s.today, clubPct: s.club_discount_pct,
    steps: STEPS.map(({ key, column, label }) => ({ key, column, label })),
  });
});

export interface LineIn {
  product_id?: string | null;
  name?: string;
  quantity?: number;
  unit_price_cents?: number;
  /** Imports only: a discount already given on this line, and her own 30% Club tick from the old sheet. */
  discount_cents?: number;
  club_qualifying?: boolean;
}
export interface OrderIn {
  customer_id?: string;
  sold_on?: string;
  items?: LineIn[];
  use_reward?: boolean;
  gift_tier_cents?: number | null;
  promo?: string;
  delivery?: string;
  shipping_cents?: number;
  payment?: string;
  mark_invoiced?: boolean;
  notes?: string;
  samples?: { name?: string; product_id?: string | null }[];
}
export interface SaveOptions {
  /** app | square | csv | sheet_import */
  source?: string;
  /** Square transaction or sheet key, so the same order is never imported twice. */
  externalId?: string | null;
  /** Past sales: every step and Paid are set to the sale date. */
  historical?: boolean;
  /** Old sales: a line discounted by about the 30% Club percent used her open reward. */
  detectRewardUse?: boolean;
  products?: Map<string, Product>;
}

/**
 * Saves one order and everything that follows from it in a single batch:
 * the 30% Club rule per line, a reward earned or used, follow-ups, and the gift.
 */
export async function saveOrder(ctx: Ctx, s: Settings, body: OrderIn, opts: SaveOptions = {}) {
  const soldOn = isDate(body.sold_on) ? body.sold_on : s.today;
  if (soldOn > addDays(s.today, 1)) throw new HttpError(400, "The order date can't be in the future.");

  const customer = await ctx.db.first<{ id: string }>(
    "SELECT id FROM customers WHERE distributor_id = ?1 AND id = ?2", body.customer_id ?? "",
  );
  if (!customer) throw new HttpError(400, "Please choose who this order is for.");

  const rawItems = Array.isArray(body.items) ? body.items : [];
  if (!rawItems.length) throw new HttpError(400, "Add at least one product to the order.");
  if (rawItems.length > 60) throw new HttpError(400, "That's a lot of lines! Please keep an order under 60.");
  const products = opts.products ?? await productsById(ctx, rawItems.map((i) => i.product_id ?? ""));

  const delivery = ["shipped", "local", "pickup"].includes(body.delivery ?? "") ? body.delivery! : "shipped";
  const payment = ["square_invoice", "already_paid"].includes(body.payment ?? "") ? body.payment! : "square_invoice";

  const openReward = () => ctx.db.first<{ id: string }>(
    `SELECT id FROM club_rewards WHERE distributor_id = ?1 AND customer_id = ?2 AND status IN ('not_notified', 'notified')
        AND earned_on <= ?3 AND expires_on >= ?3 ORDER BY expires_on LIMIT 1`,
    customer.id, soldOn,
  );
  let reward: { id: string } | null = null;
  if (body.use_reward) {
    reward = await openReward();
    if (!reward) throw new HttpError(400, "Her 30% reward isn't available for that date.");
  }

  const lines = rawItems.map((raw) => {
    const product = raw.product_id ? products.get(raw.product_id) ?? null : null;
    if (raw.product_id && !product) throw new HttpError(400, "One of those products isn't in your catalog anymore.");
    const name = text(raw.name, 160) ?? product?.master_name;
    if (!name) throw new HttpError(400, "Each line needs a product name.");
    const quantity = Math.round(Number(raw.quantity ?? 1));
    if (!Number.isFinite(quantity) || quantity < 1 || quantity > 999) throw new HttpError(400, `Please check the quantity for ${name}.`);
    const unit = Math.round(Number(raw.unit_price_cents ?? product?.price_cents ?? 0));
    if (!Number.isFinite(unit) || unit < 0 || unit > 10_000_00) throw new HttpError(400, `Please check the price for ${name}.`);
    const given = Math.max(0, Math.min(unit * quantity, Math.round(Number(raw.discount_cents ?? 0)) || 0));
    const discount = given + (reward ? Math.round(((unit * quantity - given) * s.club_discount_pct) / 100) : 0);
    const line = { quantity, unit_price_cents: unit, discount_cents: discount, is_free: unit === 0 };
    const club = typeof raw.club_qualifying === "boolean" ? raw.club_qualifying && unit > 0 : qualifies(s, line, product);
    return { id: newId(), product, name, ...line, club };
  });

  // Old sales: a line discounted close to the 30% Club percent means she used her reward here.
  if (!reward && opts.detectRewardUse) {
    const pct = lines.reduce((best, l) => {
      const full = l.unit_price_cents * l.quantity;
      return full > 0 ? Math.max(best, (l.discount_cents * 100) / full) : best;
    }, 0);
    if (Math.abs(pct - s.club_discount_pct) <= 3) reward = await openReward();
  }

  const subtotal = lines.reduce((t, l) => t + l.unit_price_cents * l.quantity, 0);
  const discount = lines.reduce((t, l) => t + l.discount_cents, 0);
  const shipping = delivery === "shipped" ? Math.max(0, Math.min(Math.round(Number(body.shipping_cents ?? 0)) || 0, 1000_00)) : 0;
  const total = subtotal - discount + shipping;

  // 30% Club: qualifying items since her last reward, plus this order's.
  const progress = await ctx.db.first<{ last_earned: string | null; items: number }>(
    `SELECT (SELECT MAX(earned_on) FROM club_rewards WHERE distributor_id = ?1 AND customer_id = ?2) AS last_earned,
            COALESCE((SELECT SUM(oi.quantity) FROM order_items oi JOIN orders o ON o.id = oi.order_id
                       WHERE o.distributor_id = ?1 AND o.customer_id = ?2 AND oi.club_qualifying = 1
                         AND o.sold_on > COALESCE((SELECT MAX(earned_on) FROM club_rewards
                                                    WHERE distributor_id = ?1 AND customer_id = ?2), '0000-00-00')), 0) AS items`,
    customer.id,
  );
  const thisOrderItems = lines.reduce((t, l) => t + (l.club ? l.quantity : 0), 0);
  const counts = !progress?.last_earned || soldOn > progress.last_earned;
  const clubAfter = (progress?.items ?? 0) + (counts ? thisOrderItems : 0);
  const earns = counts && thisOrderItems > 0 && clubAfter >= s.club_items_needed;

  const orderId = newId();
  const past = opts.historical ? soldOn : null;
  const st: D1PreparedStatement[] = [];
  st.push(ctx.db.prepare(
    `INSERT INTO orders (distributor_id, id, number, customer_id, source, sold_on, messaged_at, invoiced_at, paid_at,
                         ordered_senegence_at, shipped_at, delivered_at,
                         subtotal_cents, discount_cents, shipping_cents, total_cents, club_reward_id, delivery, payment, promo, notes,
                         square_order_id)
     VALUES (?1, ?2, (SELECT COALESCE(MAX(number), 1000) + 1 FROM orders WHERE distributor_id = ?1), ?3, ?4, ?5, ?5, ?6, ?7,
             ?8, ?8, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18)`,
    orderId, customer.id, opts.source ?? "app", soldOn,
    past ?? (payment === "square_invoice" && body.mark_invoiced ? soldOn : null),
    past ?? (payment === "already_paid" ? soldOn : null),
    past,
    subtotal, discount, shipping, total, reward?.id ?? null, delivery, payment,
    text(body.promo, 80), text(body.notes, 2000), opts.externalId ?? null,
  ));
  for (const l of lines) {
    st.push(ctx.db.prepare(
      `INSERT INTO order_items (distributor_id, id, order_id, product_id, name, quantity, unit_price_cents, discount_cents, is_free, club_qualifying)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)`,
      l.id, orderId, l.product?.id ?? null, l.name, l.quantity, l.unit_price_cents, l.discount_cents, l.is_free ? 1 : 0, l.club ? 1 : 0,
    ));
  }

  // Follow-ups: the three check-ins, plus a run-out reminder for each product that has days to reorder.
  // Old orders entered late skip reminders that would already be more than two weeks past.
  const oldest = addDays(s.today, -14);
  // Gift cards, Advent boxes and fees never run out, so an order of only those gets no check-ins.
  const due: { kind: string; on: string; product: string | null }[] = lines.some((l) => isConsumable(l.name)) ? [
    { kind: "follow_up_1", on: addDays(soldOn, s.follow_up_1_days), product: null },
    { kind: "follow_up_2", on: addDays(soldOn, s.follow_up_2_days), product: null },
    { kind: "follow_up_3", on: addDays(soldOn, s.follow_up_3_days), product: null },
  ] : [];
  const seen = new Set<string>();
  for (const l of lines) {
    if (!l.product?.days_to_reorder || seen.has(l.product.id) || !isConsumable(l.name) || !isConsumable(l.product.master_name)) continue;
    seen.add(l.product.id);
    due.push({ kind: "run_out", on: addDays(soldOn, l.product.days_to_reorder), product: l.product.id });
  }
  for (const f of due.filter((f) => f.on >= oldest)) {
    st.push(ctx.db.prepare(
      `INSERT INTO follow_ups (distributor_id, id, customer_id, order_id, product_id, kind, due_on) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)`,
      newId(), customer.id, orderId, f.product, f.kind, f.on,
    ));
  }

  if (reward) {
    st.push(ctx.db.prepare(
      "UPDATE club_rewards SET status = 'used', used_on = ?3 WHERE distributor_id = ?1 AND id = ?2", reward.id, soldOn,
    ));
  }
  let earned: { expires_on: string } | null = null;
  if (earns) {
    earned = { expires_on: addMonths(soldOn, s.club_months) };
    st.push(ctx.db.prepare(
      `INSERT INTO club_rewards (distributor_id, id, customer_id, earned_order_id, earned_on, expires_on) VALUES (?1, ?2, ?3, ?4, ?5, ?6)`,
      newId(), customer.id, orderId, soldOn, earned.expires_on,
    ));
  }

  const tierCents = Number(body.gift_tier_cents);
  // New Order sends her choice (a tier, or null for "No gift this time"). Orders that arrive another way,
  // like a Square sale, get the gift their total qualifies for, so the Gifts page can track it.
  const autoGift = body.gift_tier_cents === undefined && !opts.historical && opts.source !== "senegence_web";
  if (autoGift || (body.gift_tier_cents !== null && body.gift_tier_cents !== undefined && Number.isFinite(tierCents))) {
    const tier = await ctx.db.first<{ min_cents: number; gift: string; cost_cents: number | null }>(
      autoGift
        ? "SELECT min_cents, gift, cost_cents FROM gift_tiers WHERE distributor_id = ?1 AND min_cents <= ?2 ORDER BY min_cents DESC LIMIT 1"
        : "SELECT min_cents, gift, cost_cents FROM gift_tiers WHERE distributor_id = ?1 AND min_cents = ?2",
      autoGift ? subtotal - discount : tierCents,
    );
    if (!tier && !autoGift) throw new HttpError(400, "That gift tier isn't set up.");
    if (tier) st.push(ctx.db.prepare(
      "INSERT INTO gift_awards (distributor_id, id, order_id, customer_id, tier_cents, gift, cost_cents) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
      newId(), orderId, customer.id, tier.min_cents, tier.gift, tier.cost_cents,
    ));
  }

  // Samples tucked into the order, so Power Hour can ask how she liked them.
  const sampleList = (body.samples ?? []).slice(0, 20)
    .map((x) => ({ name: typeof x.name === "string" ? x.name.trim().slice(0, 120) : "", product_id: typeof x.product_id === "string" ? x.product_id : null }))
    .filter((x) => x.name);
  if (sampleList.some((x) => x.product_id)) {
    const known = new Set((await ctx.db.all<{ id: string }>(
      `SELECT id FROM products WHERE distributor_id = ?1 AND id IN (${sampleList.map((_, i) => `?${i + 2}`).join(",")})`,
      ...sampleList.map((x) => x.product_id ?? ""),
    )).map((r) => r.id));
    for (const x of sampleList) if (x.product_id && !known.has(x.product_id)) x.product_id = null;
  }
  for (const x of sampleList) {
    st.push(ctx.db.prepare(
      "INSERT INTO samples (distributor_id, id, customer_id, product_id, name, given_on, order_id) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
      newId(), customer.id, x.product_id, x.name, soldOn, orderId,
    ));
  }

  await ctx.db.batch(st);
  return { id: orderId, clubItems: Math.min(clubAfter, s.club_items_needed), earned };
}

// POST /api/orders  saves a New Order
route("POST", "/api/orders", async (ctx) => {
  const body = await readJson<OrderIn>(ctx.request);
  const s = await loadSettings(ctx);
  // New Order never sends line discounts or 30% ticks; those are for imports only.
  for (const l of body.items ?? []) { delete l.discount_cents; delete l.club_qualifying; }
  return json(await saveOrder(ctx, s, body), 201);
});

/** Sets a step (and any earlier step still blank) to a date, or clears it and every later step. */
function stepUpdate(step: StepKey, undo: boolean) {
  const i = stepIndex(step);
  if (undo) {
    return STEPS.slice(i).map((s) => `${s.column} = NULL`).join(", ");
  }
  return STEPS.slice(0, i + 1).map((s) => `${s.column} = COALESCE(${s.column}, ?DATE)`).join(", ");
}

// POST /api/orders/:id/step  { step, undo?, on? }
route("POST", "/api/orders/:id/step", async (ctx) => {
  const body = await readJson<{ step?: string; undo?: boolean; on?: string }>(ctx.request);
  if (stepIndex(body.step) < 0) throw new HttpError(400, "Which step is this?");
  if (body.undo && body.step === "messaged") throw new HttpError(400, "Every order starts as Messaged.");
  const s = await loadSettings(ctx);
  const on = isDate(body.on) ? body.on : s.today;
  const set = stepUpdate(body.step as StepKey, !!body.undo).replaceAll("?DATE", "?3");
  const res = await ctx.db.run(
    `UPDATE orders SET ${set}, updated_at = datetime('now') WHERE distributor_id = ?1 AND id = ?2`,
    ...(body.undo ? [ctx.params.id] : [ctx.params.id, on]),
  );
  if (!res.meta.changes) throw new HttpError(404, "We couldn't find that order.");
  return json({ ok: true });
});

// POST /api/orders/steps  { ids, step }  ticks a step on many orders at once (like "Ordered from SeneGence")
route("POST", "/api/orders/steps", async (ctx) => {
  const body = await readJson<{ ids?: string[]; step?: string }>(ctx.request);
  if (stepIndex(body.step) < 1) throw new HttpError(400, "Which step is this?");
  const ids = [...new Set((body.ids ?? []).filter((x) => typeof x === "string"))];
  if (!ids.length) throw new HttpError(400, "Choose at least one order.");
  if (ids.length > 90) throw new HttpError(400, "Please choose 90 orders or fewer at a time.");
  const s = await loadSettings(ctx);
  const set = stepUpdate(body.step as StepKey, false).replaceAll("?DATE", "?2");
  const marks = ids.map((_, i) => `?${i + 3}`).join(", ");
  const res = await ctx.db.run(
    `UPDATE orders SET ${set}, updated_at = datetime('now') WHERE distributor_id = ?1 AND id IN (${marks})`,
    s.today, ...ids,
  );
  return json({ updated: res.meta.changes });
});

// POST /api/orders/:id/paid  { paid }  only by hand while Square isn't connected; after that Square sets it.
route("POST", "/api/orders/:id/paid", async (ctx) => {
  const square = await ctx.db.first("SELECT 1 AS yes FROM square_connections WHERE distributor_id = ?1");
  if (square) throw new HttpError(400, "Square marks this one for you once she pays.");
  const { paid } = await readJson<{ paid?: boolean }>(ctx.request);
  const s = await loadSettings(ctx);
  const res = await ctx.db.run(
    "UPDATE orders SET paid_at = ?3, updated_at = datetime('now') WHERE distributor_id = ?1 AND id = ?2",
    ctx.params.id, paid ? s.today : null,
  );
  if (!res.meta.changes) throw new HttpError(404, "We couldn't find that order.");
  return json({ ok: true });
});

// PUT /api/orders/:id/notes  { notes }
route("PUT", "/api/orders/:id/notes", async (ctx) => {
  const { notes } = await readJson<{ notes?: string }>(ctx.request);
  const res = await ctx.db.run(
    "UPDATE orders SET notes = ?3, updated_at = datetime('now') WHERE distributor_id = ?1 AND id = ?2",
    ctx.params.id, text(notes, 2000),
  );
  if (!res.meta.changes) throw new HttpError(404, "We couldn't find that order.");
  return json({ ok: true });
});

// DELETE /api/orders/:id  for an order saved by mistake. Gives back a 30% reward it used,
// and removes a reward it earned if that reward hasn't been used yet.
route("DELETE", "/api/orders/:id", async (ctx) => {
  const order = await ctx.db.first<{ id: string; club_reward_id: string | null }>(
    "SELECT id, club_reward_id FROM orders WHERE distributor_id = ?1 AND id = ?2", ctx.params.id,
  );
  if (!order) throw new HttpError(404, "We couldn't find that order.");
  const usedElsewhere = await ctx.db.first(
    `SELECT 1 AS yes FROM club_rewards WHERE distributor_id = ?1 AND earned_order_id = ?2 AND status = 'used'`, order.id,
  );
  if (usedElsewhere) throw new HttpError(400, "The 30% reward from this order was already used, so this order needs to stay.");
  const id = order.id;
  const st = [
    ctx.db.prepare("DELETE FROM club_rewards WHERE distributor_id = ?1 AND earned_order_id = ?2", id),
    ctx.db.prepare("DELETE FROM follow_ups WHERE distributor_id = ?1 AND order_id = ?2", id),
    ctx.db.prepare("DELETE FROM gift_awards WHERE distributor_id = ?1 AND order_id = ?2", id),
    ctx.db.prepare("DELETE FROM order_items WHERE distributor_id = ?1 AND order_id = ?2", id),
    ctx.db.prepare("DELETE FROM orders WHERE distributor_id = ?1 AND id = ?2", id),
  ];
  if (order.club_reward_id) {
    st.unshift(ctx.db.prepare(
      "UPDATE club_rewards SET status = CASE WHEN notified_at IS NULL THEN 'not_notified' ELSE 'notified' END, used_on = NULL WHERE distributor_id = ?1 AND id = ?2 AND status = 'used'",
      order.club_reward_id,
    ));
  }
  await ctx.db.batch(st);
  return json({ ok: true });
});
