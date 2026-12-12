import { route, readJson, type Ctx } from "./router";
import { json, HttpError } from "./http";
import { newId } from "./db";
import { todayIn, addDays } from "./dates";

interface CustomerInput {
  full_name?: string;
  phone?: string;
  email?: string;
  messenger_url?: string;
  birthday?: string;
  customer_since?: string;
  skin_type?: string;
  favorites?: string;
  box_notes?: string;
  notes?: string;
  shipping_address?: string;
}

const clean = (v: unknown, max = 500) => {
  if (typeof v !== "string") return null;
  const t = v.trim().slice(0, max);
  return t === "" ? null : t;
};

function splitName(full: string): [string, string | null] {
  const parts = full.trim().split(/\s+/);
  return [parts[0], parts.length > 1 ? parts.slice(1).join(" ") : null];
}

function validate(body: CustomerInput) {
  const full = clean(body.full_name, 120);
  if (!full) throw new HttpError(400, "Please add her name.");
  const birthday = clean(body.birthday, 5);
  if (birthday && !/^(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/.test(birthday)) {
    throw new HttpError(400, "Birthday should be a month and day.");
  }
  const email = clean(body.email, 200)?.toLowerCase() ?? null;
  if (email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new HttpError(400, "That email doesn't look quite right.");
  const since = clean(body.customer_since, 10);
  if (since && !/^\d{4}-\d{2}-\d{2}$/.test(since)) throw new HttpError(400, "Customer since should be a date.");
  const [first, last] = splitName(full);
  return {
    first, last, email, birthday, since,
    phone: clean(body.phone, 40),
    messenger: clean(body.messenger_url, 300),
    skin: clean(body.skin_type, 200),
    favorites: clean(body.favorites, 1000),
    box: clean(body.box_notes, 2000),
    notes: clean(body.notes, 4000),
    address: clean(body.shipping_address, 500),
  };
}

async function settingsAndToday(ctx: Ctx) {
  const row = await ctx.db.first<{ timezone: string; win_back_days: number; club_items_needed: number }>(
    `SELECT d.timezone, s.win_back_days, s.club_items_needed
       FROM distributors d LEFT JOIN settings s ON s.distributor_id = d.id
      WHERE d.id = ?1`,
  );
  const tz = row?.timezone ?? "America/Chicago";
  return { today: todayIn(tz), winBackDays: row?.win_back_days ?? 90, clubNeeded: row?.club_items_needed ?? 10 };
}

// Qualifying items bought since her most recent 30% reward (or ever, if none yet).
const CLUB_PROGRESS_SQL = `
  COALESCE((SELECT SUM(oi.quantity) FROM order_items oi JOIN orders o ON o.id = oi.order_id
             WHERE o.distributor_id = ?1 AND o.customer_id = c.id AND oi.club_qualifying = 1
               AND o.sold_on > COALESCE((SELECT MAX(r.earned_on) FROM club_rewards r
                                          WHERE r.distributor_id = ?1 AND r.customer_id = c.id), '0000-00-00')), 0)`;

// GET /api/customers?q=&filter=all|follow_up|club_ready|birthday|win_back
route("GET", "/api/customers", async (ctx) => {
  const { today, winBackDays, clubNeeded } = await settingsAndToday(ctx);
  const q = (ctx.url.searchParams.get("q") ?? "").trim().toLowerCase();
  const filter = ctx.url.searchParams.get("filter") ?? "all";

  const where = ["c.distributor_id = ?1", "c.archived_at IS NULL"];
  const params: unknown[] = [today];  // ?2
  if (q) {
    params.push(`%${q}%`); // ?3
    params.push(`%${q.replace(/\D/g, "") || "~~"}%`); // ?4, digits for phone search
    where.push(`(lower(c.first_name || ' ' || COALESCE(c.last_name, '')) LIKE ?3
                 OR lower(COALESCE(c.favorites, '')) LIKE ?3
                 OR lower(COALESCE(c.email, '')) LIKE ?3
                 OR replace(replace(replace(replace(COALESCE(c.phone, ''), '-', ''), ' ', ''), '(', ''), ')', '') LIKE ?4)`);
  }
  const p = (n: number) => `?${n}`;
  if (filter === "follow_up") {
    where.push(`EXISTS (SELECT 1 FROM follow_ups f WHERE f.distributor_id = ?1 AND f.customer_id = c.id
                         AND f.status = 'open' AND f.due_on <= ?2)`);
  } else if (filter === "club_ready") {
    where.push(`EXISTS (SELECT 1 FROM club_rewards r WHERE r.distributor_id = ?1 AND r.customer_id = c.id
                         AND r.status IN ('not_notified', 'notified') AND r.expires_on >= ?2)`);
  } else if (filter === "birthday") {
    where.push(`substr(c.birthday, 1, 2) = substr(?2, 6, 2)`);
  } else if (filter === "win_back") {
    params.push(addDays(today, -winBackDays));
    where.push(`(SELECT MAX(o.sold_on) FROM orders o WHERE o.distributor_id = ?1 AND o.customer_id = c.id) < ${p(params.length + 1)}`);
  }

  const rows = await ctx.db.all(
    `SELECT c.id, c.first_name, c.last_name, c.favorites, c.phone, c.email, c.photo_url, c.messenger_url, c.birthday,
            COALESCE(c.customer_since, substr(c.created_at, 1, 10)) AS customer_since,
            (SELECT MAX(o.sold_on) FROM orders o WHERE o.distributor_id = ?1 AND o.customer_id = c.id) AS last_order_on,
            (SELECT oi.name FROM order_items oi JOIN orders o ON o.id = oi.order_id
              WHERE o.distributor_id = ?1 AND o.customer_id = c.id
              ORDER BY o.sold_on DESC, oi.rowid LIMIT 1) AS last_item,
            ${CLUB_PROGRESS_SQL} AS club_items,
            EXISTS (SELECT 1 FROM club_rewards r WHERE r.distributor_id = ?1 AND r.customer_id = c.id
                     AND r.status IN ('not_notified', 'notified') AND r.expires_on >= ?2) AS club_ready,
            EXISTS (SELECT 1 FROM follow_ups f WHERE f.distributor_id = ?1 AND f.customer_id = c.id
                     AND f.status = 'open' AND f.due_on <= ?2) AS follow_up_due
       FROM customers c
      WHERE ${where.join(" AND ")}
      ORDER BY lower(c.first_name), lower(COALESCE(c.last_name, ''))
      LIMIT 500`,
    ...params,
  );
  const total = await ctx.db.first<{ n: number }>(
    "SELECT COUNT(*) AS n FROM customers WHERE distributor_id = ?1 AND archived_at IS NULL",
  );
  return json({ customers: rows, total: total?.n ?? 0, clubNeeded, quietSince: addDays(today, -winBackDays) });
});

// GET /api/customers/:id  (everything the Customer Card shows)
route("GET", "/api/customers/:id", async (ctx) => {
  const { today, clubNeeded } = await settingsAndToday(ctx);
  const id = ctx.params.id;
  const customer = await ctx.db.first<Record<string, unknown>>(
    `SELECT c.*, ${CLUB_PROGRESS_SQL} AS club_items FROM customers c WHERE c.distributor_id = ?1 AND c.id = ?2`,
    id,
  );
  if (!customer) throw new HttpError(404, "We couldn't find that customer.");

  const [orders, items, samples, followUps, reward] = await Promise.all([
    ctx.db.all(
      `SELECT id, sold_on, total_cents, paid_at, messaged_at, invoiced_at, ordered_senegence_at, shipped_at, delivered_at
         FROM orders WHERE distributor_id = ?1 AND customer_id = ?2 ORDER BY sold_on DESC LIMIT 50`,
      id,
    ),
    ctx.db.all<{ order_id: string; name: string; quantity: number }>(
      `SELECT oi.order_id, oi.name, oi.quantity FROM order_items oi JOIN orders o ON o.id = oi.order_id
        WHERE oi.distributor_id = ?1 AND o.customer_id = ?2 ORDER BY oi.rowid`,
      id,
    ),
    ctx.db.all(
      "SELECT id, name, given_on FROM samples WHERE distributor_id = ?1 AND customer_id = ?2 ORDER BY given_on DESC LIMIT 50",
      id,
    ),
    ctx.db.all(
      `SELECT id, kind, due_on, status, done_at, note FROM follow_ups
        WHERE distributor_id = ?1 AND customer_id = ?2
          AND (status = 'open' OR note IS NOT NULL)
        ORDER BY CASE WHEN status = 'open' THEN 0 ELSE 1 END, due_on ASC LIMIT 50`,
      id,
    ),
    ctx.db.first(
      `SELECT id, earned_on, expires_on, status FROM club_rewards
        WHERE distributor_id = ?1 AND customer_id = ?2 AND status IN ('not_notified', 'notified') AND expires_on >= ?3
        ORDER BY earned_on DESC LIMIT 1`,
      id, today,
    ),
  ]);

  const itemsByOrder: Record<string, string[]> = {};
  for (const it of items) (itemsByOrder[it.order_id] ??= []).push(it.quantity > 1 ? `${it.name} x${it.quantity}` : it.name);
  return json({
    customer,
    orders: (orders as { id: string }[]).map((o) => ({ ...o, items: itemsByOrder[o.id] ?? [] })),
    samples,
    followUps,
    reward,
    clubNeeded,
    today,
  });
});

// POST /api/customers
route("POST", "/api/customers", async (ctx) => {
  const v = validate(await readJson<CustomerInput>(ctx.request));
  const { today } = await settingsAndToday(ctx);
  const id = newId();
  await ctx.db.run(
    `INSERT INTO customers (distributor_id, id, first_name, last_name, phone, email, messenger_url, birthday,
                            customer_since, favorites, skin_type, box_notes, notes, shipping_address)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14)`,
    id, v.first, v.last, v.phone, v.email, v.messenger, v.birthday, v.since ?? today,
    v.favorites, v.skin, v.box, v.notes, v.address,
  );
  return json({ id }, 201);
});

// PUT /api/customers/:id
route("PUT", "/api/customers/:id", async (ctx) => {
  const v = validate(await readJson<CustomerInput>(ctx.request));
  const res = await ctx.db.run(
    `UPDATE customers SET first_name = ?3, last_name = ?4, phone = ?5, email = ?6, messenger_url = ?7,
            birthday = ?8, customer_since = COALESCE(?9, customer_since), favorites = ?10, skin_type = ?11,
            box_notes = ?12, notes = ?13, shipping_address = ?14, updated_at = datetime('now')
      WHERE distributor_id = ?1 AND id = ?2`,
    ctx.params.id, v.first, v.last, v.phone, v.email, v.messenger, v.birthday, v.since,
    v.favorites, v.skin, v.box, v.notes, v.address,
  );
  if (!res.meta.changes) throw new HttpError(404, "We couldn't find that customer.");
  return json({ id: ctx.params.id });
});

// POST /api/customers/:id/archive  and  /restore
for (const [action, value] of [["archive", "datetime('now')"], ["restore", "NULL"]] as const) {
  route("POST", `/api/customers/:id/${action}`, async (ctx) => {
    const res = await ctx.db.run(
      `UPDATE customers SET archived_at = ${value}, updated_at = datetime('now') WHERE distributor_id = ?1 AND id = ?2`,
      ctx.params.id,
    );
    if (!res.meta.changes) throw new HttpError(404, "We couldn't find that customer.");
    return json({ ok: true });
  });
}

async function mustOwnCustomer(ctx: Ctx) {
  const c = await ctx.db.first("SELECT id FROM customers WHERE distributor_id = ?1 AND id = ?2", ctx.params.id);
  if (!c) throw new HttpError(404, "We couldn't find that customer.");
}

// POST /api/customers/:id/notes  { note }  logs a check-in she already had
route("POST", "/api/customers/:id/notes", async (ctx) => {
  await mustOwnCustomer(ctx);
  const { note } = await readJson<{ note?: string }>(ctx.request);
  const text = clean(note, 1000);
  if (!text) throw new HttpError(400, "Add a few words about how it went.");
  const { today } = await settingsAndToday(ctx);
  await ctx.db.run(
    `INSERT INTO follow_ups (distributor_id, id, customer_id, kind, due_on, status, done_at, note)
     VALUES (?1, ?2, ?3, 'logged', ?4, 'done', datetime('now'), ?5)`,
    newId(), ctx.params.id, today, text,
  );
  return json({ ok: true }, 201);
});

// POST /api/customers/:id/samples  { name, given_on? }
route("POST", "/api/customers/:id/samples", async (ctx) => {
  await mustOwnCustomer(ctx);
  const body = await readJson<{ name?: string; given_on?: string }>(ctx.request);
  const name = clean(body.name, 200);
  if (!name) throw new HttpError(400, "Which sample did she get?");
  const { today } = await settingsAndToday(ctx);
  const given = clean(body.given_on, 10) ?? today;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(given)) throw new HttpError(400, "That date doesn't look right.");
  await ctx.db.run(
    "INSERT INTO samples (distributor_id, id, customer_id, name, given_on) VALUES (?1, ?2, ?3, ?4, ?5)",
    newId(), ctx.params.id, name, given,
  );
  return json({ ok: true }, 201);
});
