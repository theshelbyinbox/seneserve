// Bringing Square's customers, items, sales and invoice payments in, one small page per request.
// The free plan allows 50 database queries and 10 ms of CPU per request, so every step stays small,
// and the page (or the nightly catch-up) keeps calling until each part says it's done.
import { route, readJson, type Ctx } from "../router";
import { json, HttpError } from "../http";
import { newId } from "../db";
import { addDays } from "../dates";
import { loadSettings, type Settings } from "../settings";
import { saveOrder, type LineIn } from "../orders";
import { guessCategory } from "../catalog";
import { Square, cents } from "./client";

export const RESOURCES = ["customers", "catalog", "orders", "invoices", "fees"] as const;
export type Resource = (typeof RESOURCES)[number];

const CUSTOMERS_PER_STEP = 40;
const ITEMS_PER_STEP = 8;
const ORDERS_PER_STEP = 3;
const INVOICES_PER_STEP = 10;
const PAYMENTS_PER_STEP = 40;
const FEE_LOOKBACK_MS = 3 * 86_400_000;  // Square fills in a fee about 2 hours after the payment

interface RunState { c: string | null; since: string | null; started: string }
interface StepResult { resource: Resource; done: boolean; count: number; skipped: number }

const clean = (v: unknown, max = 200) => {
  if (typeof v !== "string") return null;
  const t = v.trim().replace(/\s+/g, " ").slice(0, max);
  return t === "" ? null : t;
};
const nameKey = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
/** A Square timestamp as a date in her own time zone. */
export const localDate = (iso: string, tz: string) =>
  new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(iso));

async function loadRun(ctx: Ctx, resource: Resource): Promise<RunState> {
  const row = await ctx.db.first<{ cursor: string | null; synced_through: string | null }>(
    "SELECT cursor, synced_through FROM sync_state WHERE distributor_id = ?1 AND resource = ?2", resource,
  );
  if (row?.cursor) {
    try { return JSON.parse(row.cursor) as RunState; } catch { /* start over */ }
  }
  // Square's search can take a little while to see brand new changes, so each run looks back a bit
  // past the last one. Anything seen twice is recognized and left alone.
  const since = row?.synced_through ? new Date(Date.parse(row.synced_through) - OVERLAP_MS).toISOString() : null;
  return { c: null, since, started: new Date().toISOString() };
}
const OVERLAP_MS = 30 * 60_000;

async function saveRun(ctx: Ctx, resource: Resource, run: RunState, next: string | null, error: string | null = null) {
  const cursor = next ? JSON.stringify({ ...run, c: next }) : null;
  await ctx.db.run(
    `INSERT INTO sync_state (distributor_id, resource, cursor, synced_through, last_error) VALUES (?1, ?2, ?3, ?4, ?5)
     ON CONFLICT (distributor_id, resource) DO UPDATE SET cursor = ?3, synced_through = ?4, last_error = ?5`,
    resource, cursor, next ? run.since : run.started, error,
  );
}

// ---------- customers ----------

interface SqCustomer {
  id: string; given_name?: string; family_name?: string; company_name?: string; nickname?: string;
  email_address?: string; phone_number?: string; birthday?: string; created_at?: string;
  address?: { address_line_1?: string; address_line_2?: string; locality?: string; administrative_district_level_1?: string; postal_code?: string };
}

function customerFields(c: SqCustomer) {
  let first = clean(c.given_name, 60), last = clean(c.family_name, 60);
  if (!first) {
    const fallback = clean(c.nickname, 60) ?? clean(c.company_name, 60) ?? clean(c.email_address?.split("@")[0], 60);
    if (!fallback) return null;
    first = fallback;
  }
  const a = c.address;
  const address = a
    ? clean([a.address_line_1, a.address_line_2, [a.locality, a.administrative_district_level_1].filter(Boolean).join(", "), a.postal_code]
        .filter(Boolean).join("\n"), 400)
    : null;
  const bday = c.birthday && /^\d{4}-\d{2}-\d{2}/.test(c.birthday) ? c.birthday.slice(5, 10) : null;
  return { first, last, email: clean(c.email_address, 200), phone: clean(c.phone_number, 40), birthday: bday, address };
}

type CustomerIndex = { bySquare: Map<string, string>; byName: Map<string, string> };

async function customerIndex(ctx: Ctx): Promise<CustomerIndex> {
  const rows = await ctx.db.all<{ id: string; first_name: string; last_name: string | null; square_customer_id: string | null }>(
    "SELECT id, first_name, last_name, square_customer_id FROM customers WHERE distributor_id = ?1",
  );
  const idx: CustomerIndex = { bySquare: new Map(), byName: new Map() };
  for (const r of rows) {
    if (r.square_customer_id) idx.bySquare.set(r.square_customer_id, r.id);
    else idx.byName.set(nameKey(`${r.first_name} ${r.last_name ?? ""}`), r.id);
  }
  return idx;
}

/**
 * One statement that links or adds a Square customer. Details she already typed in SeneServe win;
 * Square only fills in what's blank.
 */
function customerStatement(ctx: Ctx, idx: CustomerIndex, c: SqCustomer, tz: string): { st: D1PreparedStatement; id: string } | null {
  const f = customerFields(c);
  if (!f) return null;
  const existing = idx.bySquare.get(c.id) ?? idx.byName.get(nameKey(`${f.first} ${f.last ?? ""}`));
  if (existing) {
    idx.byName.delete(nameKey(`${f.first} ${f.last ?? ""}`));
    idx.bySquare.set(c.id, existing);
    return {
      id: existing,
      st: ctx.db.prepare(
        `UPDATE customers SET square_customer_id = ?3, last_name = COALESCE(last_name, ?4), email = COALESCE(email, ?5),
                phone = COALESCE(phone, ?6), birthday = COALESCE(birthday, ?7), shipping_address = COALESCE(shipping_address, ?8),
                updated_at = datetime('now')
          WHERE distributor_id = ?1 AND id = ?2`,
        existing, c.id, f.last, f.email, f.phone, f.birthday, f.address,
      ),
    };
  }
  const id = newId();
  idx.bySquare.set(c.id, id);
  return {
    id,
    st: ctx.db.prepare(
      `INSERT INTO customers (distributor_id, id, square_customer_id, first_name, last_name, email, phone, birthday, shipping_address, customer_since)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)`,
      id, c.id, f.first, f.last, f.email, f.phone, f.birthday, f.address, c.created_at ? localDate(c.created_at, tz) : null,
    ),
  };
}

async function stepCustomers(ctx: Ctx, sq: Square, s: Settings, run: RunState) {
  const body: Record<string, unknown> = { limit: CUSTOMERS_PER_STEP, query: { sort: { field: "CREATED_AT", order: "ASC" } } };
  if (run.since) (body.query as Record<string, unknown>).filter = { updated_at: { start_at: run.since } };
  if (run.c) body.cursor = run.c;
  const page = await sq.call<{ customers?: SqCustomer[]; cursor?: string }>("POST", "/v2/customers/search", body);
  const idx = await customerIndex(ctx);
  const st = (page.customers ?? []).map((c) => customerStatement(ctx, idx, c, s.timezone)).filter((x) => !!x).map((x) => x!.st);
  if (st.length) await ctx.db.batch(st);
  return { next: page.cursor ?? null, count: st.length, skipped: (page.customers?.length ?? 0) - st.length };
}

// ---------- catalog ----------

interface SqObject {
  id: string; type: string; is_deleted?: boolean;
  item_data?: { name?: string; variations?: SqObject[] };
  item_variation_data?: { name?: string; sku?: string; price_money?: { amount?: number } };
}

async function stepCatalog(ctx: Ctx, sq: Square, _s: Settings, run: RunState) {
  const body: Record<string, unknown> = { object_types: ["ITEM"], limit: ITEMS_PER_STEP, include_deleted_objects: false };
  if (run.since) body.begin_time = run.since;
  if (run.c) body.cursor = run.c;
  const page = await sq.call<{ objects?: SqObject[]; cursor?: string }>("POST", "/v2/catalog/search", body);

  const rows = await ctx.db.all<{ id: string; master_name: string; square_name: string | null; sku: string | null; square_variation_id: string | null;
                                  line: string | null; shade: string | null }>(
    "SELECT id, master_name, square_name, sku, square_variation_id, line, shade FROM products WHERE distributor_id = ?1",
  );
  const byVar = new Map<string, string>(), bySku = new Map<string, string>(), byName = new Map<string, string>();
  for (const p of rows) {
    if (p.square_variation_id) byVar.set(p.square_variation_id, p.id);
    if (p.sku) bySku.set(p.sku.toLowerCase(), p.id);
    for (const n of [p.master_name, p.square_name, p.line && p.shade ? `${p.line} ${p.shade}` : null]) if (n) byName.set(nameKey(n), p.id);
  }

  const st: D1PreparedStatement[] = [];
  for (const item of page.objects ?? []) {
    const itemName = clean(item.item_data?.name, 160);
    if (!itemName || item.is_deleted) continue;
    for (const v of item.item_data?.variations ?? []) {
      const vd = v.item_variation_data ?? {};
      const shade = clean(vd.name, 80);
      const single = !shade || /^regular$/i.test(shade);
      const name = single ? itemName : `${itemName} ${shade}`;
      const sku = clean(vd.sku, 60);
      const price = Number(vd.price_money?.amount ?? 0);
      const existing = byVar.get(v.id) ?? (sku && bySku.get(sku.toLowerCase())) ?? byName.get(nameKey(name));
      if (existing) {
        st.push(ctx.db.prepare(
          `UPDATE products SET square_variation_id = ?3, square_name = ?4, sku = COALESCE(sku, ?5),
                  price_cents = CASE WHEN price_cents = 0 THEN ?6 ELSE price_cents END
            WHERE distributor_id = ?1 AND id = ?2`,
          existing, v.id, name, sku, price,
        ));
      } else {
        const id = newId();
        st.push(ctx.db.prepare(
          `INSERT INTO products (distributor_id, id, master_name, square_name, square_variation_id, sku, price_cents, category, line, shade)
           VALUES (?1, ?2, ?3, ?3, ?4, ?5, ?6, ?7, ?8, ?9)`,
          id, name, v.id, sku, price, guessCategory(name), single ? null : itemName, single ? null : shade,
        ));
        byVar.set(v.id, id);
      }
      if (st.length >= 44) break;
    }
  }
  if (st.length) await ctx.db.batch(st);
  return { next: page.cursor ?? null, count: st.length, skipped: 0 };
}

// ---------- orders ----------

export interface SqOrder {
  id: string; state?: string; version?: number; customer_id?: string; created_at?: string; closed_at?: string; updated_at?: string;
  reference_id?: string;
  line_items?: { name?: string; variation_name?: string; quantity?: string; catalog_object_id?: string; item_type?: string;
                 base_price_money?: { amount?: number }; total_discount_money?: { amount?: number } }[];
  service_charges?: { name?: string; total_money?: { amount?: number } }[];
  tenders?: { customer_id?: string }[];
  net_amount_due_money?: { amount?: number };
  total_money?: { amount?: number };
}

/** Adds one Square sale to SeneServe, or updates Paid on one it already has. Returns "added", "updated" or "skipped". */
export async function applySquareOrder(ctx: Ctx, sq: Square, s: Settings, o: SqOrder, idx?: CustomerIndex): Promise<string> {
  const paid = o.state === "COMPLETED" || (cents(o.net_amount_due_money) === 0 && cents(o.total_money) > 0 && (o.tenders?.length ?? 0) > 0);
  const soldOn = localDate(o.closed_at ?? o.created_at ?? new Date().toISOString(), s.timezone);

  const mine = await ctx.db.first<{ id: string; paid_at: string | null; square_version: number | null }>(
    `SELECT id, paid_at, square_version FROM orders WHERE distributor_id = ?1 AND square_order_id IN (?2, ?3)`, o.id, `square:${o.id}`,
  );
  if (mine) {
    if (paid && !mine.paid_at) {
      await ctx.db.run(
        `UPDATE orders SET paid_at = ?3, square_version = ?4, updated_at = datetime('now') WHERE distributor_id = ?1 AND id = ?2`,
        mine.id, soldOn, o.version ?? null,
      );
      return "updated";
    }
    return "skipped";
  }
  if (o.state !== "COMPLETED" && o.state !== "OPEN") return "skipped";

  // Who bought it?
  const squareCustomer = o.customer_id ?? o.tenders?.find((t) => t.customer_id)?.customer_id;
  if (!squareCustomer) return "skipped";
  idx ??= await customerIndex(ctx);
  let customerId = idx.bySquare.get(squareCustomer);
  if (!customerId) {
    const r = await sq.call<{ customer?: SqCustomer }>("GET", `/v2/customers/${encodeURIComponent(squareCustomer)}`).catch(() => ({ customer: undefined }));
    const made = r.customer ? customerStatement(ctx, idx, r.customer, s.timezone) : null;
    if (!made) return "skipped";
    await made.st.run();
    customerId = made.id;
  }

  // What did she buy?
  const varIds = (o.line_items ?? []).map((l) => l.catalog_object_id).filter((x): x is string => !!x);
  const products = new Map<string, string>();
  if (varIds.length) {
    const marks = varIds.map((_, i) => `?${i + 2}`).join(", ");
    const rows = await ctx.db.all<{ id: string; square_variation_id: string }>(
      `SELECT id, square_variation_id FROM products WHERE distributor_id = ?1 AND square_variation_id IN (${marks})`, ...varIds,
    );
    for (const r of rows) products.set(r.square_variation_id, r.id);
  }
  const items: LineIn[] = [];
  let shipping = 0;
  for (const l of o.line_items ?? []) {
    if (l.item_type === "GIFT_CARD") continue;
    const base = clean(l.name, 160) ?? "Item";
    const shade = clean(l.variation_name, 80);
    const name = shade && !/^regular$/i.test(shade) ? `${base} ${shade}` : base;
    const quantity = Math.max(1, Math.round(Number(l.quantity ?? "1")));
    if (/shipping|postage/i.test(name) && !l.catalog_object_id) { shipping += cents(l.base_price_money) * quantity; continue; }
    items.push({
      product_id: (l.catalog_object_id && products.get(l.catalog_object_id)) || null,
      name, quantity, unit_price_cents: cents(l.base_price_money), discount_cents: cents(l.total_discount_money),
    });
  }
  for (const c of o.service_charges ?? []) shipping += cents(c.total_money);
  if (!items.length) return "skipped";

  const old = soldOn < addDays(s.today, -14);
  await saveOrder(ctx, s, {
    customer_id: customerId, sold_on: soldOn, items, shipping_cents: shipping,
    payment: paid ? "already_paid" : "square_invoice", mark_invoiced: !paid,
  }, { source: "square", externalId: o.id, historical: old && paid, detectRewardUse: true });
  return "added";
}

/** Where the first orders sync starts: after the newest spreadsheet or CSV sale, so nothing is counted twice. */
async function firstOrderDate(ctx: Ctx, s: Settings) {
  const row = await ctx.db.first<{ last: string | null }>(
    "SELECT MAX(sold_on) AS last FROM orders WHERE distributor_id = ?1 AND source IN ('sheet_import', 'csv')",
  );
  return `${row?.last ? addDays(row.last, 1) : addDays(s.today, -365)}T00:00:00Z`;
}

async function stepOrders(ctx: Ctx, sq: Square, s: Settings, run: RunState) {
  if (!sq.locationId) throw new HttpError(409, "Square didn't share a location, so sales can't be read yet.");
  run.since ??= await firstOrderDate(ctx, s);
  const body: Record<string, unknown> = {
    location_ids: [sq.locationId], limit: ORDERS_PER_STEP,
    query: {
      filter: { state_filter: { states: ["OPEN", "COMPLETED"] }, date_time_filter: { updated_at: { start_at: run.since } } },
      sort: { sort_field: "UPDATED_AT", sort_order: "ASC" },
    },
  };
  if (run.c) body.cursor = run.c;
  const page = await sq.call<{ orders?: SqOrder[]; cursor?: string }>("POST", "/v2/orders/search", body);
  const idx = await customerIndex(ctx);
  let count = 0, skipped = 0;
  for (const o of page.orders ?? []) {
    try {
      const r = await applySquareOrder(ctx, sq, s, o, idx);
      if (r === "skipped") skipped++; else count++;
    } catch (err) {
      skipped++;
      console.error("square order", o.id, err);
    }
  }
  return { next: page.cursor ?? null, count, skipped };
}

// ---------- invoices: is anything she's waiting on paid now? ----------

export async function markInvoicePaid(ctx: Ctx, s: Settings, invoiceId: string, paidAtIso?: string) {
  const on = paidAtIso ? localDate(paidAtIso, s.timezone) : s.today;
  const r = await ctx.db.run(
    `UPDATE orders SET paid_at = ?3, invoiced_at = COALESCE(invoiced_at, ?3), messaged_at = COALESCE(messaged_at, ?3),
            updated_at = datetime('now')
      WHERE distributor_id = ?1 AND square_invoice_id = ?2 AND paid_at IS NULL`,
    invoiceId, on,
  );
  return r.meta.changes > 0;
}

async function stepInvoices(ctx: Ctx, sq: Square, s: Settings, run: RunState) {
  const after = run.c ?? "";
  const open = await ctx.db.all<{ id: string; square_invoice_id: string }>(
    `SELECT id, square_invoice_id FROM orders
      WHERE distributor_id = ?1 AND square_invoice_id IS NOT NULL AND paid_at IS NULL AND id > ?2
      ORDER BY id LIMIT ${INVOICES_PER_STEP}`, after,
  );
  let count = 0;
  for (const o of open) {
    const r = await sq.call<{ invoice?: { status?: string; updated_at?: string } }>("GET", `/v2/invoices/${encodeURIComponent(o.square_invoice_id)}`)
      .catch(() => ({ invoice: undefined }));
    if (r.invoice?.status === "PAID" && (await markInvoicePaid(ctx, s, o.square_invoice_id, r.invoice.updated_at))) count++;
  }
  return { next: open.length === INVOICES_PER_STEP ? open[open.length - 1].id : null, count, skipped: 0 };
}

// ---------- fees: what Square kept from each payment, for the Money page ----------
// Square lists the fee on the payment (never on the order) as processing_fee: [{ amount_money, type, effective_at }],
// one INITIAL entry plus any later ADJUSTMENT entries, so they're added up.

interface SqPayment { id: string; order_id?: string; status?: string; processing_fee?: { amount_money?: { amount?: number } }[] }

async function stepFees(ctx: Ctx, sq: Square, s: Settings, run: RunState) {
  // ListPayments filters on when the payment was made, so look back a few days for fees filled in since.
  if (!run.c) {
    run.since = run.since ? new Date(Date.parse(run.since) + OVERLAP_MS - FEE_LOOKBACK_MS).toISOString()
                          : `${addDays(s.today, -365)}T00:00:00Z`;
  }
  const q = new URLSearchParams({ sort_order: "ASC", limit: String(PAYMENTS_PER_STEP) });
  if (run.since) q.set("begin_time", run.since);
  if (sq.locationId) q.set("location_id", sq.locationId);
  if (run.c) q.set("cursor", run.c);
  const page = await sq.call<{ payments?: SqPayment[]; cursor?: string }>("GET", `/v2/payments?${q}`);
  const fees = new Map<string, number>();
  for (const p of page.payments ?? []) {
    if (!p.order_id || p.status !== "COMPLETED" || !p.processing_fee?.length) continue;
    const fee = p.processing_fee.reduce((t, f) => t + (Number(f.amount_money?.amount) || 0), 0);
    fees.set(p.order_id, (fees.get(p.order_id) ?? 0) + fee);
  }
  if (fees.size) {
    await ctx.db.batch([...fees].map(([orderId, fee]) => ctx.db.prepare(
      "UPDATE orders SET square_fee_cents = ?3 WHERE distributor_id = ?1 AND square_order_id = ?2", orderId, fee,
    )));
  }
  return { next: page.cursor ?? null, count: fees.size, skipped: 0 };
}

const STEPS = { customers: stepCustomers, catalog: stepCatalog, orders: stepOrders, invoices: stepInvoices, fees: stepFees };

/** Runs one page of one part of the sync and remembers where it got to. */
export async function syncStep(ctx: Ctx, resource: Resource): Promise<StepResult> {
  const sq = await Square.for(ctx.env, ctx.db);
  if (!sq) throw new HttpError(409, "Square isn't connected yet.");
  const [s, run] = await Promise.all([loadSettings(ctx), loadRun(ctx, resource)]);
  try {
    const r = await STEPS[resource](ctx, sq, s, run);
    await saveRun(ctx, resource, run, r.next);
    return { resource, done: !r.next, count: r.count, skipped: r.skipped };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    await ctx.db.run(
      `INSERT INTO sync_state (distributor_id, resource, last_error) VALUES (?1, ?2, ?3)
       ON CONFLICT (distributor_id, resource) DO UPDATE SET last_error = ?3`, resource, msg.slice(0, 300),
    );
    throw err;
  }
}

// POST /api/square/sync  { resource }  one page; the Square page keeps calling until done
route("POST", "/api/square/sync", async (ctx) => {
  const { resource } = await readJson<{ resource?: string }>(ctx.request);
  if (!RESOURCES.includes(resource as Resource)) throw new HttpError(400, "Which part should we sync?");
  return json(await syncStep(ctx, resource as Resource));
});
