// SeneGence orders: she pastes an invoice, we read it, she checks the preview, and it's saved.
// Stock orders (her own) add PV and cost. Website orders (a customer ordered on her SeneGence site) add PV
// and the customer's order history, but never count as her own sales or toward the 30% Club.
import { route, readJson, type Ctx } from "./router";
import { json, HttpError } from "./http";
import { newId } from "./db";
import { isDate, addDays } from "./dates";
import { loadSettings } from "./settings";
import { guessCategory } from "./catalog";
import { saveOrder } from "./orders";
import { parseInvoice, discountForPv } from "./invoice-parse";

interface LineIn {
  item_id?: string;
  description?: string;
  quantity?: number;
  pv_x100?: number;
  price_cents?: number;
  total_pv_x100?: number;
  total_cost_cents?: number;
  product_id?: string | null;
  add_to_catalog?: boolean;
}
interface SaveIn {
  kind?: string;
  ordered_on?: string;
  senegence_no?: string;
  discount_pct?: number;
  total_cost_cents?: number | null;
  shipping_cents?: number;
  tax_cents?: number;
  note?: string;
  raw_text?: string;
  customer_id?: string | null;
  new_customer?: { full_name?: string; email?: string } | null;
  allow_duplicate?: boolean;
  lines?: LineIn[];
}

const text = (v: unknown, max = 200) => {
  if (typeof v !== "string" && typeof v !== "number") return null;
  const t = String(v).trim().slice(0, max);
  return t === "" ? null : t;
};
const whole = (v: unknown, min: number, max: number, what: string) => {
  const n = Math.round(Number(v ?? 0));
  if (!Number.isFinite(n) || n < min || n > max) throw new HttpError(400, `Please check the ${what}.`);
  return n;
};
/** SeneGence item IDs carry a version letter (3279C, 3279D). "3279" is the base, for a softer match. */
const baseItem = (id: string) => id.toUpperCase().replace(/^MKS/, "").replace(/[A-Z]+$/, "");

interface Match { id: string; master_name: string; how: "sku" | "linked" | "similar" }

/** Finds the catalog product for each Item ID: same SKU, a line she linked before, or the same item with another version letter. */
async function matchProducts(ctx: Ctx, itemIds: string[]) {
  const products = await ctx.db.all<{ id: string; master_name: string; sku: string | null }>(
    "SELECT id, master_name, sku FROM products WHERE distributor_id = ?1 AND sku IS NOT NULL",
  );
  const linked = await ctx.db.all<{ item_id: string; product_id: string; master_name: string }>(
    `SELECT l.item_id, l.product_id, p.master_name FROM senegence_order_lines l
       JOIN products p ON p.id = l.product_id AND p.distributor_id = ?1
      WHERE l.distributor_id = ?1 AND l.product_id IS NOT NULL GROUP BY l.item_id`,
  );
  const bySku = new Map(products.map((p) => [p.sku!.trim().toUpperCase(), p]));
  const byLink = new Map(linked.map((l) => [l.item_id.toUpperCase(), l]));
  const byBase = new Map<string, { id: string; master_name: string }>();
  for (const p of products) { const b = baseItem(p.sku!); if (b && !byBase.has(b)) byBase.set(b, p); }
  return itemIds.map((raw): Match | null => {
    const id = raw.toUpperCase();
    const sku = bySku.get(id);
    if (sku) return { id: sku.id, master_name: sku.master_name, how: "sku" };
    const link = byLink.get(id);
    if (link) return { id: link.product_id, master_name: link.master_name, how: "linked" };
    const similar = !id.startsWith("MKS") && byBase.get(baseItem(id));
    return similar ? { id: similar.id, master_name: similar.master_name, how: "similar" } : null;
  });
}

const niceDate = (iso: string) =>
  new Date(`${iso}T12:00:00Z`).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });

async function findDuplicate(ctx: Ctx, no: string | null, orderedOn: string | null, retail: number) {
  if (no) {
    return ctx.db.first<{ id: string; ordered_on: string }>(
      "SELECT id, ordered_on FROM senegence_orders WHERE distributor_id = ?1 AND senegence_no = ?2", no,
    );
  }
  if (!orderedOn) return null;
  return ctx.db.first<{ id: string; ordered_on: string }>(
    "SELECT id, ordered_on FROM senegence_orders WHERE distributor_id = ?1 AND status = 'placed' AND ordered_on = ?2 AND retail_cents = ?3", orderedOn, retail,
  );
}

// POST /api/senegence/parse  { text }  reads a paste and returns a preview; nothing is saved
route("POST", "/api/senegence/parse", async (ctx) => {
  const { text: raw } = await readJson<{ text?: string }>(ctx.request);
  if (typeof raw !== "string" || !raw.trim()) throw new HttpError(400, "Paste the invoice first.");
  if (raw.length > 60_000) throw new HttpError(400, "That paste is very long. Please paste one invoice at a time.");
  const s = await loadSettings(ctx);
  const p = parseInvoice(raw);
  if (!p.lines.length) {
    throw new HttpError(400, "We couldn't find the order table in that paste. Copy from the Quantity heading down through the last item, then try again.");
  }
  const [matches, duplicate] = await Promise.all([
    matchProducts(ctx, p.lines.map((l) => l.item_id)),
    findDuplicate(ctx, p.senegence_no, p.ordered_on, p.retail_cents),
  ]);

  // A website order's customer: same email first, then same name.
  let customers: { id: string; first_name: string; last_name: string | null; email: string | null }[] = [];
  if (p.email) {
    customers = await ctx.db.all(
      "SELECT id, first_name, last_name, email FROM customers WHERE distributor_id = ?1 AND archived_at IS NULL AND lower(email) = ?2 LIMIT 3",
      p.email,
    );
  }
  if (!customers.length && p.name) {
    const [first, ...rest] = p.name.split(/\s+/);
    customers = await ctx.db.all(
      `SELECT id, first_name, last_name, email FROM customers WHERE distributor_id = ?1 AND archived_at IS NULL
          AND lower(first_name) = lower(?2) AND (?3 = '' OR lower(COALESCE(last_name, '')) LIKE lower(?3) || '%') LIMIT 5`,
      first, rest.join(" "),
    );
  }

  // Mandy's own email on her stock order isn't a customer.
  const ownEmail = ctx.member.email.toLowerCase() === p.email;
  const discount = p.discount_cents && p.retail_cents
    ? Math.round((p.discount_cents * 100) / p.retail_cents)
    : discountForPv(p.total_pv_x100);
  return json({
    today: s.today,
    parsed: { ...p, lines: undefined, email: ownEmail ? null : p.email },
    lines: p.lines.map((l, i) => ({ ...l, match: matches[i] })),
    duplicate,
    customers: ownEmail ? [] : customers,
    suggested: { discount_pct: Math.min(50, Math.max(0, discount)), kind: customers.length || (p.email && !ownEmail) ? "website" : "stock" },
  });
});

// POST /api/senegence/orders  saves a checked preview
route("POST", "/api/senegence/orders", async (ctx) => {
  const body = await readJson<SaveIn>(ctx.request);
  const s = await loadSettings(ctx);
  const kind = body.kind === "website" ? "website" : body.kind === "stock" ? "stock" : null;
  if (!kind) throw new HttpError(400, "Is this your stock order or a website order?");
  const orderedOn = isDate(body.ordered_on) ? body.ordered_on : null;
  if (!orderedOn) throw new HttpError(400, "Please add the order date.");
  if (orderedOn > addDays(s.today, 1)) throw new HttpError(400, "The order date can't be in the future.");

  const raw = Array.isArray(body.lines) ? body.lines : [];
  if (!raw.length) throw new HttpError(400, "There are no items to save.");
  if (raw.length > 120) throw new HttpError(400, "Please save 120 items or fewer at a time.");
  const lines = raw.map((l) => {
    const item_id = text(l.item_id, 30)?.toUpperCase();
    const description = text(l.description, 200);
    if (!item_id || !description) throw new HttpError(400, "Each item needs its Item ID and description.");
    const quantity = whole(l.quantity, 1, 999, `quantity for ${description}`);
    const pv = whole(l.pv_x100, 0, 1_000_000, `PV for ${description}`);
    const price = whole(l.price_cents, 0, 1_000_000, `price for ${description}`);
    return {
      id: newId(), item_id, description, quantity, pv_x100: pv, price_cents: price,
      total_pv_x100: whole(l.total_pv_x100 ?? pv * quantity, 0, 100_000_000, `Total PV for ${description}`),
      total_cost_cents: whole(l.total_cost_cents ?? price * quantity, 0, 100_000_000, `Total Cost for ${description}`),
      product_id: text(l.product_id, 60), add: !!l.add_to_catalog && !l.product_id,
    };
  });

  // Products must be hers; new ones are made from the invoice line.
  const ids = [...new Set(lines.map((l) => l.product_id).filter(Boolean))] as string[];
  if (ids.length) {
    const marks = ids.map((_, i) => `?${i + 2}`).join(", ");
    const found = await ctx.db.all<{ id: string }>(`SELECT id FROM products WHERE distributor_id = ?1 AND id IN (${marks})`, ...ids);
    if (found.length !== ids.length) throw new HttpError(400, "One of those products isn't in your catalog anymore.");
  }

  const no = text(body.senegence_no, 30)?.toUpperCase() ?? null;
  const totalPv = lines.reduce((t, l) => t + l.total_pv_x100, 0);
  const retail = lines.reduce((t, l) => t + l.total_cost_cents, 0);
  const dup = await findDuplicate(ctx, no, orderedOn, retail);
  if (dup && (no || !body.allow_duplicate)) {
    throw new HttpError(409, no
      ? `You already saved SeneGence order ${no}. It's in your list from ${niceDate(dup.ordered_on)}.`
      : "This looks like an order you already saved (same date and total). Tap Save anyway if it's a different order.");
  }

  const discountPct = kind === "stock" ? whole(body.discount_pct, 0, 90, "discount") : 0;
  const cost = kind === "website" ? 0
    : body.total_cost_cents !== null && body.total_cost_cents !== undefined && String(body.total_cost_cents) !== ""
      ? whole(body.total_cost_cents, 0, 100_000_000, "amount you paid")
      : Math.round((retail * (100 - discountPct)) / 100);
  const shipping = kind === "stock" ? whole(body.shipping_cents, 0, 1_000_000, "shipping") : 0;
  const tax = kind === "stock" ? whole(body.tax_cents, 0, 1_000_000, "tax") : 0;

  const st: D1PreparedStatement[] = [];
  // New catalog products, one per Item ID.
  const made = new Map<string, string>();
  for (const l of lines.filter((x) => x.add)) {
    let pid = made.get(l.item_id);
    if (!pid) {
      pid = newId();
      made.set(l.item_id, pid);
      st.push(ctx.db.prepare(
        `INSERT INTO products (distributor_id, id, master_name, senegence_name, sku, price_cents, category, pv_x100)
         VALUES (?1, ?2, ?3, ?3, ?4, ?5, ?6, ?7)`,
        pid, l.description, l.item_id, l.price_cents, guessCategory(l.description), l.pv_x100 || null,
      ));
    }
    l.product_id = pid;
  }

  // Website order: the customer (found or new) and her order history.
  let customerId: string | null = null;
  let historyOrderId: string | null = null;
  if (kind === "website") {
    if (body.customer_id) {
      const c = await ctx.db.first<{ id: string }>("SELECT id FROM customers WHERE distributor_id = ?1 AND id = ?2", body.customer_id);
      if (!c) throw new HttpError(400, "We couldn't find that customer.");
      customerId = c.id;
    } else {
      const full = text(body.new_customer?.full_name, 120);
      if (!full) throw new HttpError(400, "Who placed this website order? Pick a customer or add her name.");
      const email = text(body.new_customer?.email, 200)?.toLowerCase() ?? null;
      if (email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new HttpError(400, "That email doesn't look quite right.");
      const [first, ...rest] = full.split(/\s+/);
      customerId = newId();
      await ctx.db.run(
        `INSERT INTO customers (distributor_id, id, first_name, last_name, email, customer_since, notes)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'Added from a SeneGence website order.')`,
        customerId, first, rest.join(" ") || null, email, orderedOn,
      );
    }
    if (st.length) { await ctx.db.batch(st); st.length = 0; }  // new products first, so the order can use them
    const items = lines.filter((l) => l.price_cents > 0).map((l) => ({
      product_id: l.product_id, name: l.description, quantity: l.quantity, unit_price_cents: l.price_cents, club_qualifying: false,
    }));
    if (items.length) {
      const saved = await saveOrder(ctx, s, {
        customer_id: customerId, sold_on: orderedOn, items, delivery: "shipped", payment: "already_paid",
        notes: `SeneGence website order${no ? ` ${no}` : ""}. Paid to SeneGence, so it isn't counted in your sales or the 30% Club.`,
      }, { source: "senegence_web", historical: true });
      historyOrderId = saved.id;
    }
  }

  const orderId = newId();
  st.push(ctx.db.prepare(
    `INSERT INTO senegence_orders (distributor_id, id, kind, ordered_on, senegence_no, customer_id, order_id, total_pv_x100,
                                   retail_cents, discount_pct, total_cost_cents, shipping_cents, tax_cents, raw_text, note)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15)`,
    orderId, kind, orderedOn, no, customerId, historyOrderId, totalPv, retail, discountPct, cost, shipping, tax,
    text(body.raw_text, 60_000), text(body.note, 1000),
  ));
  for (const l of lines) {
    st.push(ctx.db.prepare(
      `INSERT INTO senegence_order_lines (distributor_id, id, senegence_order_id, product_id, item_id, description, quantity,
                                          pv_x100, price_cents, total_pv_x100, total_cost_cents)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)`,
      l.id, orderId, l.product_id, l.item_id, l.description, l.quantity, l.pv_x100, l.price_cents, l.total_pv_x100, l.total_cost_cents,
    ));
    if (l.product_id) st.push(...catalogUpdate(ctx, l, kind, discountPct, orderedOn));
  }
  // Her real stock order is in, so the Front-Load plan for it is done.
  if (kind === "stock") {
    st.push(ctx.db.prepare(
      "DELETE FROM senegence_order_lines WHERE distributor_id = ?1 AND senegence_order_id IN (SELECT id FROM senegence_orders WHERE distributor_id = ?1 AND status = 'draft')"));
    st.push(ctx.db.prepare("DELETE FROM senegence_orders WHERE distributor_id = ?1 AND status = 'draft'"));
  }
  try {
    await ctx.db.batch(st);
  } catch (err) {
    if (historyOrderId) await removeHistoryOrder(ctx, historyOrderId);
    throw err;
  }
  return json({ id: orderId, total_pv_x100: totalPv, customer_id: customerId, order_id: historyOrderId }, 201);
});

/** Fills the catalog from an invoice line: PV, the SKU if it was blank, and her cost from a stock order. */
function catalogUpdate(
  ctx: Ctx, l: { product_id: string | null; item_id: string; description: string; pv_x100: number; price_cents: number },
  kind: string, discountPct: number, orderedOn: string,
) {
  const out = [ctx.db.prepare(
    `UPDATE products SET pv_x100 = CASE WHEN ?3 > 0 THEN ?3 ELSE pv_x100 END, sku = COALESCE(sku, ?4),
            senegence_name = COALESCE(senegence_name, ?5)
      WHERE distributor_id = ?1 AND id = ?2`,
    l.product_id, l.pv_x100, l.item_id, l.description,
  )];
  if (kind === "stock" && l.price_cents > 0) {
    out.push(ctx.db.prepare(
      `UPDATE products SET wholesale_cents = ?3, wholesale_on = ?4
        WHERE distributor_id = ?1 AND id = ?2 AND COALESCE(wholesale_on, '') <= ?4`,
      l.product_id, Math.round((l.price_cents * (100 - discountPct)) / 100), orderedOn,
    ));
  }
  return out;
}

async function removeHistoryOrder(ctx: Ctx, orderId: string) {
  await ctx.db.batch([
    ctx.db.prepare("DELETE FROM follow_ups WHERE distributor_id = ?1 AND order_id = ?2", orderId),
    ctx.db.prepare("DELETE FROM order_items WHERE distributor_id = ?1 AND order_id = ?2", orderId),
    ctx.db.prepare("DELETE FROM orders WHERE distributor_id = ?1 AND id = ?2 AND source = 'senegence_web'", orderId),
  ]);
}

// GET /api/senegence/orders
route("GET", "/api/senegence/orders", async (ctx) => {
  const s = await loadSettings(ctx);
  const month = s.today.slice(0, 7);
  const [orders, thisMonth] = await Promise.all([
    ctx.db.all(
      `SELECT g.id, g.kind, g.ordered_on, g.senegence_no, g.total_pv_x100, g.retail_cents, g.total_cost_cents,
              g.shipping_cents, g.tax_cents, c.id AS customer_id, c.first_name, c.last_name,
              (SELECT COUNT(*) FROM senegence_order_lines l WHERE l.distributor_id = ?1 AND l.senegence_order_id = g.id) AS lines,
              (SELECT COUNT(*) FROM senegence_order_lines l WHERE l.distributor_id = ?1 AND l.senegence_order_id = g.id
                  AND l.product_id IS NULL AND l.price_cents > 0) AS unlinked
         FROM senegence_orders g LEFT JOIN customers c ON c.id = g.customer_id AND c.distributor_id = ?1
        WHERE g.distributor_id = ?1 AND g.status = 'placed'
        ORDER BY g.ordered_on DESC, g.created_at DESC LIMIT 200`,
    ),
    ctx.db.first<{ pv: number; n: number }>(
      `SELECT COALESCE(SUM(total_pv_x100), 0) AS pv, COUNT(*) AS n FROM senegence_orders
        WHERE distributor_id = ?1 AND status = 'placed' AND substr(ordered_on, 1, 7) = ?2`, month,
    ),
  ]);
  return json({ today: s.today, orders, thisMonth: { month, pv_x100: thisMonth?.pv ?? 0, orders: thisMonth?.n ?? 0 } });
});

// GET /api/senegence/orders/:id
route("GET", "/api/senegence/orders/:id", async (ctx) => {
  const order = await ctx.db.first<Record<string, unknown>>(
    `SELECT g.id, g.kind, g.ordered_on, g.senegence_no, g.total_pv_x100, g.retail_cents, g.discount_pct, g.total_cost_cents,
            g.shipping_cents, g.tax_cents, g.note, g.order_id, c.id AS customer_id, c.first_name, c.last_name
       FROM senegence_orders g LEFT JOIN customers c ON c.id = g.customer_id AND c.distributor_id = ?1
      WHERE g.distributor_id = ?1 AND g.id = ?2`, ctx.params.id,
  );
  if (!order) throw new HttpError(404, "We couldn't find that SeneGence order.");
  const lines = await ctx.db.all(
    `SELECT l.id, l.item_id, l.description, l.quantity, l.pv_x100, l.price_cents, l.total_pv_x100, l.total_cost_cents,
            l.product_id, p.master_name
       FROM senegence_order_lines l LEFT JOIN products p ON p.id = l.product_id AND p.distributor_id = ?1
      WHERE l.distributor_id = ?1 AND l.senegence_order_id = ?2 ORDER BY l.rowid`, ctx.params.id,
  );
  return json({ order, lines });
});

// POST /api/senegence/lines/:id/link  { product_id } or { add_to_catalog: true }
route("POST", "/api/senegence/lines/:id/link", async (ctx) => {
  const body = await readJson<{ product_id?: string; add_to_catalog?: boolean }>(ctx.request);
  const line = await ctx.db.first<{ id: string; item_id: string; description: string; pv_x100: number; price_cents: number;
                                    kind: string; discount_pct: number; ordered_on: string; order_id: string | null }>(
    `SELECT l.id, l.item_id, l.description, l.pv_x100, l.price_cents, g.kind, g.discount_pct, g.ordered_on, g.order_id
       FROM senegence_order_lines l JOIN senegence_orders g ON g.id = l.senegence_order_id AND g.distributor_id = ?1
      WHERE l.distributor_id = ?1 AND l.id = ?2`, ctx.params.id,
  );
  if (!line) throw new HttpError(404, "We couldn't find that item.");
  const st: D1PreparedStatement[] = [];
  let productId = text(body.product_id, 60);
  if (productId) {
    const p = await ctx.db.first("SELECT id FROM products WHERE distributor_id = ?1 AND id = ?2", productId);
    if (!p) throw new HttpError(400, "That product isn't in your catalog.");
  } else if (body.add_to_catalog) {
    productId = newId();
    st.push(ctx.db.prepare(
      `INSERT INTO products (distributor_id, id, master_name, senegence_name, sku, price_cents, category, pv_x100)
       VALUES (?1, ?2, ?3, ?3, ?4, ?5, ?6, ?7)`,
      productId, line.description, line.item_id, line.price_cents, guessCategory(line.description), line.pv_x100 || null,
    ));
  } else throw new HttpError(400, "Choose a product to link.");
  // Link every line with this Item ID that isn't linked yet, so she only does it once.
  st.push(ctx.db.prepare(
    "UPDATE senegence_order_lines SET product_id = ?3 WHERE distributor_id = ?1 AND (id = ?2 OR (item_id = ?4 AND product_id IS NULL))",
    line.id, productId, line.item_id,
  ));
  st.push(...catalogUpdate(ctx, { ...line, product_id: productId }, line.kind, line.discount_pct, line.ordered_on));
  if (line.order_id) {
    st.push(ctx.db.prepare(
      "UPDATE order_items SET product_id = ?3 WHERE distributor_id = ?1 AND order_id = ?2 AND product_id IS NULL AND name = ?4",
      line.order_id, productId, line.description,
    ));
  }
  await ctx.db.batch(st);
  return json({ product_id: productId });
});

// DELETE /api/senegence/orders/:id  for a paste saved by mistake (its website history order goes too)
route("DELETE", "/api/senegence/orders/:id", async (ctx) => {
  const g = await ctx.db.first<{ id: string; order_id: string | null }>(
    "SELECT id, order_id FROM senegence_orders WHERE distributor_id = ?1 AND id = ?2", ctx.params.id,
  );
  if (!g) throw new HttpError(404, "We couldn't find that SeneGence order.");
  await ctx.db.batch([
    ctx.db.prepare("DELETE FROM senegence_order_lines WHERE distributor_id = ?1 AND senegence_order_id = ?2", g.id),
    ctx.db.prepare("DELETE FROM senegence_orders WHERE distributor_id = ?1 AND id = ?2", g.id),
  ]);
  if (g.order_id) await removeHistoryOrder(ctx, g.order_id);
  return json({ ok: true });
});

interface CsvRowIn {
  senegence_no?: string;
  ordered_on?: string;
  pv_x100?: number;
  total_cents?: number;
  kind?: string;            // stock | website | skip
  customer_id?: string | null;
  new_customer_name?: string | null;
}

// POST /api/senegence/import  { rows }  saves orders from SeneGence's invoice CSV download.
// The CSV has one line per order (Order ID, Name, Order Date & Time, Total PV, Order Total, Shipping Status),
// so these orders carry PV and totals but no item lines. Orders already saved (same Order ID) are skipped.
route("POST", "/api/senegence/import", async (ctx) => {
  const body = await readJson<{ rows?: CsvRowIn[] }>(ctx.request);
  const s = await loadSettings(ctx);
  const rows = Array.isArray(body.rows) ? body.rows : [];
  if (!rows.length) throw new HttpError(400, "There are no orders to add.");
  if (rows.length > 300) throw new HttpError(400, "Please upload 300 orders or fewer at a time.");

  const clean = rows.filter((r) => r.kind !== "skip").map((r) => {
    const no = text(r.senegence_no, 30)?.toUpperCase();
    if (!no) throw new HttpError(400, "Each order needs its Order ID.");
    const orderedOn = isDate(r.ordered_on) ? r.ordered_on : null;
    if (!orderedOn || orderedOn > addDays(s.today, 1)) throw new HttpError(400, `Please check the date on order ${no}.`);
    const kind = r.kind === "website" ? "website" : "stock";
    return {
      no, orderedOn, kind,
      pv: whole(r.pv_x100, 0, 100_000_000, `PV on order ${no}`),
      total: whole(r.total_cents, 0, 100_000_000, `total on order ${no}`),
      customerId: kind === "website" ? text(r.customer_id, 60) : null,
      newName: kind === "website" && !r.customer_id ? text(r.new_customer_name, 120) : null,
    };
  });
  const skipped = rows.length - clean.length;

  // Order IDs she already has, and repeats inside the file.
  const have = new Set((await ctx.db.all<{ senegence_no: string }>(
    "SELECT senegence_no FROM senegence_orders WHERE distributor_id = ?1 AND senegence_no IS NOT NULL",
  )).map((r) => r.senegence_no.toUpperCase()));
  const fresh = clean.filter((r) => (have.has(r.no) ? false : (have.add(r.no), true)));
  const duplicates = clean.length - fresh.length;

  // Customers she picked must be hers.
  const picked = [...new Set(fresh.map((r) => r.customerId).filter(Boolean))] as string[];
  if (picked.length) {
    const marks = picked.map((_, i) => `?${i + 2}`).join(", ");
    const found = await ctx.db.all<{ id: string }>(`SELECT id FROM customers WHERE distributor_id = ?1 AND id IN (${marks})`, ...picked);
    if (found.length !== picked.length) throw new HttpError(400, "One of those customers isn't in your list anymore.");
  }

  let added = 0, newCustomers = 0;
  const made = new Map<string, string>(); // new names in this file, so one person is added once
  for (const r of fresh) {
    let customerId = r.customerId;
    let historyId: string | null = null;
    if (r.kind === "website") {
      if (!customerId && r.newName) {
        const key = r.newName.toLowerCase();
        customerId = made.get(key) ?? null;
        // Someone added by an earlier upload (or an earlier batch of this one) with the same name.
        if (!customerId) {
          const same = await ctx.db.first<{ id: string }>(
            `SELECT id FROM customers WHERE distributor_id = ?1 AND archived_at IS NULL
                AND lower(trim(first_name || ' ' || COALESCE(last_name, ''))) = ?2 ORDER BY created_at LIMIT 1`, key,
          );
          if (same) { customerId = same.id; made.set(key, same.id); }
        }
        if (!customerId) {
          const [first, ...rest] = r.newName.split(/\s+/);
          customerId = newId();
          await ctx.db.run(
            `INSERT INTO customers (distributor_id, id, first_name, last_name, customer_since, notes)
             VALUES (?1, ?2, ?3, ?4, ?5, 'Added from a SeneGence website order.')`,
            customerId, first, rest.join(" ") || null, r.orderedOn,
          );
          made.set(key, customerId);
          newCustomers++;
        }
      }
      if (customerId && r.total > 0) {
        const saved = await saveOrder(ctx, s, {
          customer_id: customerId, sold_on: r.orderedOn, delivery: "shipped", payment: "already_paid",
          items: [{ product_id: null, name: `SeneGence website order #${r.no}`, quantity: 1, unit_price_cents: r.total, club_qualifying: false }],
          notes: `SeneGence website order ${r.no}. Paid to SeneGence, so it isn't counted in your sales or the 30% Club.`,
        }, { source: "senegence_web", historical: true });
        historyId = saved.id;
      }
    }
    try {
      await ctx.db.run(
        `INSERT INTO senegence_orders (distributor_id, id, kind, ordered_on, senegence_no, customer_id, order_id, total_pv_x100,
                                       retail_cents, discount_pct, total_cost_cents, note)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, 'From the SeneGence invoice download.')`,
        newId(), r.kind, r.orderedOn, r.no, customerId, historyId, r.pv,
        r.kind === "website" ? r.total : 0, r.kind === "stock" ? discountForPv(r.pv) : 0, r.kind === "stock" ? r.total : 0,
      );
    } catch (err) {
      if (historyId) await removeHistoryOrder(ctx, historyId);
      throw err;
    }
    added++;
  }
  // A real stock order is in, so the Front-Load plan is done.
  if (fresh.some((r) => r.kind === "stock")) {
    await ctx.db.batch([
      ctx.db.prepare("DELETE FROM senegence_order_lines WHERE distributor_id = ?1 AND senegence_order_id IN (SELECT id FROM senegence_orders WHERE distributor_id = ?1 AND status = 'draft')"),
      ctx.db.prepare("DELETE FROM senegence_orders WHERE distributor_id = ?1 AND status = 'draft'"),
    ]);
  }
  return json({ added, duplicates, skipped, new_customers: newCustomers });
});
