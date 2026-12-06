// 30% Club, Gifts & Boxes, and Settings.
import { route, readJson, type Ctx } from "./router";
import { json, HttpError } from "./http";
import { newId } from "./db";
import { addDays } from "./dates";
import { loadSettings } from "./settings";
import { loadTemplates, fill, TEMPLATE_KINDS } from "./messages";

const text = (v: unknown, max = 500) => {
  if (typeof v !== "string") return null;
  const t = v.trim().slice(0, max);
  return t === "" ? null : t;
};

/** One card per customer: her first row leads (soonest to expire, or latest past), and the rest are counted. */
function byCustomer<T extends Record<string, unknown>>(rows: T[]) {
  const m = new Map<string, T & { ids: string[]; count: number }>();
  for (const r of rows) {
    const g = m.get(String(r.customer_id));
    if (g) { g.ids.push(String(r.id)); g.count++; }
    else m.set(String(r.customer_id), { ...r, ids: [String(r.id)], count: 1 });
  }
  return [...m.values()];
}

/**
 * Live rewards, one card per customer across all the lists: she shows up once, in her most urgent list
 * (lists are given most urgent first), and her other live rewards are counted on that card.
 */
function oneCardEach<K extends string>(lists: Record<K, Record<string, unknown>[]>) {
  const out = {} as Record<K, ReturnType<typeof byCustomer>>;
  const cardOf = new Map<string, { ids: string[]; count: number }>();
  for (const key of Object.keys(lists) as K[]) {
    const mine = lists[key].filter((r) => {
      const card = cardOf.get(String(r.customer_id));
      if (!card) return true;
      card.ids.push(String(r.id)); card.count++;
      return false;
    });
    out[key] = byCustomer(mine);
    for (const c of out[key]) cardOf.set(String(c.customer_id), c);
  }
  return out;
}

// GET /api/club
route("GET", "/api/club", async (ctx) => {
  const s = await loadSettings(ctx);
  const templates = await loadTemplates(ctx);
  const soon = addDays(s.today, 14);
  const rows = await ctx.db.all<Record<string, string | null>>(
    `SELECT r.id, r.earned_on, r.expires_on, r.status, r.notified_at, r.used_on,
            c.id AS customer_id, c.first_name, c.last_name, c.phone, c.messenger_url
       FROM club_rewards r JOIN customers c ON c.id = r.customer_id AND c.distributor_id = ?1
      WHERE r.distributor_id = ?1 AND (r.status IN ('not_notified', 'notified') OR r.earned_on >= ?2)
      ORDER BY r.expires_on ASC LIMIT 300`,
    addDays(s.today, -365),
  );
  type Row = Record<string, string | null>;
  // Most urgent first: rewards about to run out, then ones earned in the last two weeks, then the rest.
  const fresh = addDays(s.today, -14);
  const ready: Row[] = [], fresh_: Row[] = [], notified: Row[] = [], expiring: Row[] = [], past: Row[] = [];
  for (const r of rows) {
    const live = (r.status === "not_notified" || r.status === "notified") && r.expires_on! >= s.today;
    const withMsg = (kind: string) => ({ ...r, message: fill(templates[kind], r) });
    if (!live) past.push({ ...r, status: r.status === "used" ? "used" : "archive" });
    else if (r.expires_on! <= soon) expiring.push(withMsg(r.status === "not_notified" ? "club_earned" : "club_expiring"));
    else if (r.status === "not_notified") (r.earned_on! >= fresh ? fresh_ : ready).push(withMsg("club_earned"));
    else notified.push(withMsg("club_expiring"));
  }
  past.sort((a, b) => String(b.used_on ?? b.expires_on).localeCompare(String(a.used_on ?? a.expires_on)));
  return json({
    ...oneCardEach({ expiring, fresh: fresh_, ready, notified }), past: byCustomer(past).slice(0, 40), today: s.today,
    rule: { needed: s.club_items_needed, pct: s.club_discount_pct, months: s.club_months },
  });
});

async function setReward(ctx: Ctx, sql: string, ...params: unknown[]) {
  const res = await ctx.db.run(`UPDATE club_rewards SET ${sql} WHERE distributor_id = ?1 AND id = ?2`, ctx.params.id, ...params);
  if (!res.meta.changes) throw new HttpError(404, "We couldn't find that reward.");
  return json({ ok: true });
}
// POST /api/club/:id/notified
route("POST", "/api/club/:id/notified", (ctx) =>
  setReward(ctx, "status = CASE WHEN status = 'not_notified' THEN 'notified' ELSE status END, notified_at = COALESCE(notified_at, datetime('now'))"));
// POST /api/club/:id/archive  (she decided not to offer it, or it was handled outside SeneServe)
route("POST", "/api/club/:id/archive", (ctx) => setReward(ctx, "status = 'archive'"));
// POST /api/club/:id/restore
route("POST", "/api/club/:id/restore", (ctx) =>
  setReward(ctx, "status = CASE WHEN notified_at IS NULL THEN 'not_notified' ELSE 'notified' END"));

// POST /api/club/bulk  { ids, action: notified|archive }  a card can hold more than one reward
route("POST", "/api/club/bulk", async (ctx) => {
  const b = await readJson<{ ids?: unknown[]; action?: string }>(ctx.request);
  const ids = [...new Set((b.ids ?? []).filter((x): x is string => typeof x === "string"))].slice(0, 20);
  if (!ids.length) throw new HttpError(400, "Which rewards?");
  const set = b.action === "notified"
    ? "status = CASE WHEN status = 'not_notified' THEN 'notified' ELSE status END, notified_at = COALESCE(notified_at, datetime('now'))"
    : b.action === "archive" ? "status = 'archive'" : null;
  if (!set) throw new HttpError(400, "Please choose notified or archive.");
  await ctx.db.run(`UPDATE club_rewards SET ${set} WHERE distributor_id = ?1 AND id IN (${ids.map((_, i) => `?${i + 2}`).join(",")})`, ...ids);
  return json({ ok: true });
});

// GET /api/gifts?month=YYYY-MM
route("GET", "/api/gifts", async (ctx) => {
  const s = await loadSettings(ctx);
  const m = ctx.url.searchParams.get("month");
  const month = m && /^\d{4}-\d{2}$/.test(m) ? m : s.today.slice(0, 7);
  const [tiers, awards, ideas] = await Promise.all([
    ctx.db.all("SELECT min_cents, gift FROM gift_tiers WHERE distributor_id = ?1 ORDER BY min_cents"),
    ctx.db.all(
      `SELECT g.id, g.tier_cents, g.gift, g.sent_at, o.id AS order_id, o.sold_on, o.total_cents,
              c.id AS customer_id, c.first_name, c.last_name
         FROM gift_awards g JOIN orders o ON o.id = g.order_id AND o.distributor_id = ?1
         JOIN customers c ON c.id = g.customer_id AND c.distributor_id = ?1
        WHERE g.distributor_id = ?1 AND substr(o.sold_on, 1, 7) = ?2
        ORDER BY g.sent_at IS NOT NULL, o.sold_on DESC`,
      month,
    ),
    ctx.db.all(
      `SELECT b.id, b.idea, b.status, b.created_at, c.id AS customer_id, c.first_name, c.last_name, c.favorites
         FROM box_ideas b LEFT JOIN customers c ON c.id = b.customer_id AND c.distributor_id = ?1
        WHERE b.distributor_id = ?1 AND (b.status <> 'given' OR b.created_at >= ?2)
        ORDER BY CASE b.status WHEN 'ready' THEN 0 WHEN 'planning' THEN 1 ELSE 2 END, b.created_at DESC LIMIT 100`,
      addDays(s.today, -60),
    ),
  ]);
  // Orders this month big enough for a gift that has no gift logged yet, so she can add it in one tap.
  const qualifying = tiers.length ? await ctx.db.all(
    `SELECT o.id AS order_id, o.number, o.sold_on, o.subtotal_cents - o.discount_cents AS merch_cents, o.total_cents,
            c.id AS customer_id, c.first_name, c.last_name,
            (SELECT MAX(t.min_cents) FROM gift_tiers t WHERE t.distributor_id = ?1 AND t.min_cents <= o.subtotal_cents - o.discount_cents) AS tier_cents
       FROM orders o JOIN customers c ON c.id = o.customer_id AND c.distributor_id = ?1
      WHERE o.distributor_id = ?1 AND substr(o.sold_on, 1, 7) = ?2 AND o.source != 'senegence_web'
        AND NOT EXISTS (SELECT 1 FROM gift_awards g WHERE g.distributor_id = ?1 AND g.order_id = o.id)
        AND o.subtotal_cents - o.discount_cents >= (SELECT MIN(min_cents) FROM gift_tiers WHERE distributor_id = ?1)
      ORDER BY o.sold_on DESC LIMIT 50`,
    month,
  ) : [];
  return json({ month, tiers, awards, ideas, qualifying });
});

// POST /api/gifts/award  { order_id }  logs the gift this order qualifies for
route("POST", "/api/gifts/award", async (ctx) => {
  const { order_id } = await readJson<{ order_id?: string }>(ctx.request);
  const o = await ctx.db.first<{ id: string; customer_id: string; merch: number }>(
    "SELECT id, customer_id, subtotal_cents - discount_cents AS merch FROM orders WHERE distributor_id = ?1 AND id = ?2", order_id ?? "",
  );
  if (!o) throw new HttpError(404, "We couldn't find that order.");
  const tier = await ctx.db.first<{ min_cents: number; gift: string; cost_cents: number | null }>(
    "SELECT min_cents, gift, cost_cents FROM gift_tiers WHERE distributor_id = ?1 AND min_cents <= ?2 ORDER BY min_cents DESC LIMIT 1", o.merch,
  );
  if (!tier) throw new HttpError(400, "This order is below your first gift tier.");
  const id = newId();
  await ctx.db.run(
    `INSERT INTO gift_awards (distributor_id, id, order_id, customer_id, tier_cents, gift, cost_cents)
     SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7 WHERE NOT EXISTS (SELECT 1 FROM gift_awards WHERE distributor_id = ?1 AND order_id = ?3)`,
    id, o.id, o.customer_id, tier.min_cents, tier.gift, tier.cost_cents,
  );
  return json({ id }, 201);
});

// POST /api/gifts/:id/sent  { sent }
route("POST", "/api/gifts/:id/sent", async (ctx) => {
  const { sent } = await readJson<{ sent?: boolean }>(ctx.request);
  const res = await ctx.db.run(
    `UPDATE gift_awards SET sent_at = ${sent ? "datetime('now')" : "NULL"} WHERE distributor_id = ?1 AND id = ?2`, ctx.params.id,
  );
  if (!res.meta.changes) throw new HttpError(404, "We couldn't find that gift.");
  return json({ ok: true });
});

const BOX_STATUSES = ["planning", "ready", "given"];
async function boxCustomer(ctx: Ctx, id: unknown) {
  if (!id) return null;
  const c = await ctx.db.first<{ id: string }>("SELECT id FROM customers WHERE distributor_id = ?1 AND id = ?2", String(id));
  if (!c) throw new HttpError(400, "We couldn't find that customer.");
  return c.id;
}
// POST /api/box-ideas  { customer_id?, idea }
route("POST", "/api/box-ideas", async (ctx) => {
  const body = await readJson<{ customer_id?: string; idea?: string }>(ctx.request);
  const idea = text(body.idea, 500);
  if (!idea) throw new HttpError(400, "What's the box idea?");
  const id = newId();
  await ctx.db.run(
    "INSERT INTO box_ideas (distributor_id, id, customer_id, idea) VALUES (?1, ?2, ?3, ?4)",
    id, await boxCustomer(ctx, body.customer_id), idea,
  );
  return json({ id }, 201);
});
// PUT /api/box-ideas/:id  { idea?, status? }
route("PUT", "/api/box-ideas/:id", async (ctx) => {
  const body = await readJson<{ idea?: string; status?: string }>(ctx.request);
  if (body.status && !BOX_STATUSES.includes(body.status)) throw new HttpError(400, "Which status is that?");
  const res = await ctx.db.run(
    "UPDATE box_ideas SET idea = COALESCE(?3, idea), status = COALESCE(?4, status) WHERE distributor_id = ?1 AND id = ?2",
    ctx.params.id, text(body.idea, 500), body.status ?? null,
  );
  if (!res.meta.changes) throw new HttpError(404, "We couldn't find that idea.");
  return json({ ok: true });
});
// DELETE /api/box-ideas/:id
route("DELETE", "/api/box-ideas/:id", async (ctx) => {
  await ctx.db.run("DELETE FROM box_ideas WHERE distributor_id = ?1 AND id = ?2", ctx.params.id);
  return json({ ok: true });
});

// GET /api/settings
route("GET", "/api/settings", async (ctx) => {
  const s = await loadSettings(ctx);
  const [profile, tiers, templates, square] = await Promise.all([
    ctx.db.first("SELECT display_name, business_name, timezone FROM distributors WHERE id = ?1"),
    ctx.db.all("SELECT min_cents, gift, cost_cents FROM gift_tiers WHERE distributor_id = ?1 ORDER BY min_cents"),
    loadTemplates(ctx),
    ctx.db.first("SELECT 1 AS yes FROM square_connections WHERE distributor_id = ?1"),
  ]);
  const { today, timezone, ...rules } = s;
  return json({ email: ctx.member.email, profile, rules, tiers, templates, squareConnected: !!square });
});

const RULES: [keyof RulesIn, number, number][] = [
  ["follow_up_1_days", 1, 365], ["follow_up_2_days", 1, 365], ["follow_up_3_days", 1, 730], ["win_back_days", 14, 730],
  ["club_items_needed", 1, 100], ["club_discount_pct", 1, 100], ["club_months", 1, 24],
  ["club_max_item_discount_pct", 0, 100], ["club_mini_under_cents", 0, 100_00],
];
type RulesIn = {
  follow_up_1_days: number; follow_up_2_days: number; follow_up_3_days: number; win_back_days: number;
  club_items_needed: number; club_discount_pct: number; club_months: number;
  club_max_item_discount_pct: number; club_mini_under_cents: number;
};

// PUT /api/settings  { profile, rules, tiers, templates }
route("PUT", "/api/settings", async (ctx) => {
  const body = await readJson<{
    profile?: { display_name?: string; business_name?: string; timezone?: string };
    rules?: Partial<RulesIn>; tiers?: { min_cents?: number; gift?: string; cost_cents?: number | null }[]; templates?: Record<string, string>;
  }>(ctx.request);
  const st: D1PreparedStatement[] = [];

  if (body.profile) {
    const name = text(body.profile.display_name, 80);
    if (!name) throw new HttpError(400, "Please add your name.");
    const tz = text(body.profile.timezone, 60) ?? "America/Chicago";
    try { new Intl.DateTimeFormat("en-US", { timeZone: tz }); } catch { throw new HttpError(400, "That time zone isn't one we know."); }
    st.push(ctx.db.prepare("UPDATE distributors SET display_name = ?2, business_name = ?3, timezone = ?4 WHERE id = ?1",
      name, text(body.profile.business_name, 120), tz));
  }

  if (body.rules) {
    const v: number[] = [];
    for (const [key, min, max] of RULES) {
      const n = Math.round(Number(body.rules[key]));
      if (!Number.isFinite(n) || n < min || n > max) throw new HttpError(400, `Please check ${labelFor(key)}.`);
      v.push(n);
    }
    if (!(v[0] < v[1] && v[1] < v[2])) throw new HttpError(400, "Each check-in should come after the one before it.");
    st.push(ctx.db.prepare(
      `INSERT INTO settings (distributor_id, follow_up_1_days, follow_up_2_days, follow_up_3_days, win_back_days, club_items_needed,
                             club_discount_pct, club_months, club_max_item_discount_pct, club_mini_under_cents)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)
       ON CONFLICT (distributor_id) DO UPDATE SET follow_up_1_days = ?2, follow_up_2_days = ?3, follow_up_3_days = ?4,
         win_back_days = ?5, club_items_needed = ?6, club_discount_pct = ?7, club_months = ?8,
         club_max_item_discount_pct = ?9, club_mini_under_cents = ?10`,
      ...v,
    ));
  }

  if (body.tiers) {
    const tiers = body.tiers
      .map((t) => ({ cents: Math.round(Number(t.min_cents)), gift: text(t.gift, 200),
                     cost: t.cost_cents === null || t.cost_cents === undefined || String(t.cost_cents) === "" ? null : Math.round(Number(t.cost_cents)) }))
      .filter((t) => t.gift || t.cents);
    if (tiers.length > 8) throw new HttpError(400, "Please keep it to 8 gift tiers.");
    const seen = new Set<number>();
    for (const t of tiers) {
      if (!Number.isFinite(t.cents) || t.cents <= 0 || t.cents > 10_000_00) throw new HttpError(400, "Each gift tier needs an amount.");
      if (!t.gift) throw new HttpError(400, "Each gift tier needs a gift.");
      if (seen.has(t.cents)) throw new HttpError(400, "Two gift tiers have the same amount.");
      if (t.cost !== null && (!Number.isFinite(t.cost) || t.cost < 0 || t.cost > 10_000_00)) throw new HttpError(400, "Please check what each gift costs you.");
      seen.add(t.cents);
    }
    st.push(ctx.db.prepare("DELETE FROM gift_tiers WHERE distributor_id = ?1"));
    for (const t of tiers) {
      st.push(ctx.db.prepare("INSERT INTO gift_tiers (distributor_id, id, min_cents, gift, cost_cents) VALUES (?1, ?2, ?3, ?4, ?5)", newId(), t.cents, t.gift, t.cost));
    }
  }

  if (body.templates) {
    for (const kind of TEMPLATE_KINDS) {
      const b = text(body.templates[kind], 1000);
      if (!b) continue;
      st.push(ctx.db.prepare(
        `INSERT INTO message_templates (distributor_id, id, kind, body) VALUES (?1, ?2, ?3, ?4)
         ON CONFLICT (distributor_id, kind) DO UPDATE SET body = ?4`,
        newId(), kind, b,
      ));
    }
  }

  if (st.length) await ctx.db.batch(st);
  return json({ ok: true });
});

function labelFor(key: string) {
  return ({
    follow_up_1_days: "the first check-in", follow_up_2_days: "the second check-in", follow_up_3_days: "the third check-in",
    win_back_days: "the win-back days", club_items_needed: "items needed", club_discount_pct: "the reward percent",
    club_months: "how many months the reward lasts", club_max_item_discount_pct: "the discount limit",
    club_mini_under_cents: "the mini price",
  } as Record<string, string>)[key] ?? key;
}
