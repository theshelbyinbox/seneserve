// Bringing past sales in: the Square CSV screen and the one-time spreadsheet script both use this.
// D1's free plan allows 50 queries per request, so the page sends a handful of orders at a time.
import { guessCategory } from "./catalog";
import { route, readJson, type Ctx } from "./router";
import { json, HttpError } from "./http";
import { newId } from "./db";
import { isDate } from "./dates";
import { loadSettings } from "./settings";
import { saveOrder, type LineIn } from "./orders";
import type { Product } from "./catalog";

export const IMPORT_BATCH = 6;

interface ImportLine extends LineIn { sku?: string }
interface ImportOrder {
  key?: string;
  customer_name?: string;
  square_customer_id?: string;
  sold_on?: string;
  items?: ImportLine[];
  notes?: string;
}

const text = (v: unknown, max = 200) => {
  if (typeof v !== "string" && typeof v !== "number") return null;
  const t = String(v).trim().replace(/\s+/g, " ").slice(0, max);
  return t === "" ? null : t;
};
const nameKey = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

interface CatalogRow extends Product { sku: string | null; square_name: string | null; senegence_name: string | null }

async function lookups(ctx: Ctx) {
  const [customers, products] = await Promise.all([
    ctx.db.all<{ id: string; first_name: string; last_name: string | null; square_customer_id: string | null }>(
      "SELECT id, first_name, last_name, square_customer_id FROM customers WHERE distributor_id = ?1",
    ),
    ctx.db.all<CatalogRow>(
      `SELECT id, master_name, square_name, senegence_name, sku, price_cents, days_to_reorder, counts_toward_club, is_mini
         FROM products WHERE distributor_id = ?1`,
    ),
  ]);
  const byName = new Map<string, string>(), bySquare = new Map<string, string>();
  for (const c of customers) {
    byName.set(nameKey(`${c.first_name} ${c.last_name ?? ""}`), c.id);
    if (c.square_customer_id) bySquare.set(c.square_customer_id, c.id);
  }
  const productById = new Map<string, Product>(), productBySku = new Map<string, string>(), productByName = new Map<string, string>();
  for (const p of products) {
    productById.set(p.id, p);
    if (p.sku) productBySku.set(p.sku.toLowerCase(), p.id);
    for (const n of [p.master_name, p.square_name, p.senegence_name]) if (n) productByName.set(nameKey(n), p.id);
  }
  return { byName, bySquare, productById, productBySku, productByName };
}

// POST /api/import/orders
// { kind: "square_csv" | "sheet", add_missing_products, customers?: string[], orders: ImportOrder[] }
route("POST", "/api/import/orders", async (ctx) => {
  const body = await readJson<{ kind?: string; add_missing_products?: boolean; customers?: string[]; orders?: ImportOrder[] }>(ctx.request);
  const kind = body.kind === "sheet" ? "sheet" : "square_csv";
  const orders = Array.isArray(body.orders) ? body.orders : [];
  const names = Array.isArray(body.customers) ? body.customers : [];
  if (orders.length > IMPORT_BATCH) throw new HttpError(400, `Please send ${IMPORT_BATCH} orders or fewer at a time.`);
  if (names.length > 40) throw new HttpError(400, "Please send 40 customers or fewer at a time.");

  const s = await loadSettings(ctx);
  const look = await lookups(ctx);
  const result = { added: 0, skipped: 0, customersAdded: 0, productsAdded: 0, rewardsEarned: 0, problems: [] as string[] };

  const addCustomer = async (full: string, squareId: string | null, since: string | null) => {
    const parts = full.split(" ");
    const id = newId();
    await ctx.db.run(
      `INSERT INTO customers (distributor_id, id, first_name, last_name, square_customer_id, customer_since) VALUES (?1, ?2, ?3, ?4, ?5, ?6)`,
      id, parts[0], parts.slice(1).join(" ") || null, squareId, since,
    );
    look.byName.set(nameKey(full), id);
    if (squareId) look.bySquare.set(squareId, id);
    result.customersAdded++;
    return id;
  };

  // A plain customer list (names only), such as the +Customers tab.
  const freshNames = names.map((n) => text(n, 120)).filter((n): n is string => !!n && !look.byName.has(nameKey(n)));
  if (freshNames.length) {
    const st = freshNames.map((full) => {
      const parts = full.split(" ");
      const id = newId();
      look.byName.set(nameKey(full), id);
      return ctx.db.prepare("INSERT INTO customers (distributor_id, id, first_name, last_name) VALUES (?1, ?2, ?3, ?4)",
        id, parts[0], parts.slice(1).join(" ") || null);
    });
    await ctx.db.batch(st);
    result.customersAdded += freshNames.length;
  }

  if (orders.length) {
    const keys = orders.map((o) => text(o.key, 120)).filter(Boolean) as string[];
    const seen = new Set<string>();
    if (keys.length) {
      const marks = keys.map((_, i) => `?${i + 2}`).join(", ");
      const rows = await ctx.db.all<{ square_order_id: string }>(
        `SELECT square_order_id FROM orders WHERE distributor_id = ?1 AND square_order_id IN (${marks})`, ...keys,
      );
      for (const r of rows) seen.add(r.square_order_id);
    }

    for (const o of orders) {
      const key = text(o.key, 120);
      const who = text(o.customer_name, 120);
      try {
        if (!key || !who || !isDate(o.sold_on) || !Array.isArray(o.items) || !o.items.length) { result.skipped++; continue; }
        if (seen.has(key)) { result.skipped++; continue; }
        seen.add(key);
        const squareId = text(o.square_customer_id, 80);
        let customerId = (squareId && look.bySquare.get(squareId)) || look.byName.get(nameKey(who));
        if (!customerId) customerId = await addCustomer(who, squareId, o.sold_on);
        else await ctx.db.run(
          "UPDATE customers SET customer_since = ?3 WHERE distributor_id = ?1 AND id = ?2 AND (customer_since IS NULL OR customer_since > ?3)",
          customerId, o.sold_on,
        );

        const items: LineIn[] = [];
        const newProducts: D1PreparedStatement[] = [];
        for (const line of o.items) {
          const name = text(line.name, 160);
          if (!name) continue;
          const sku = text(line.sku, 60);
          let pid = (line.product_id && look.productById.has(line.product_id) ? line.product_id : null)
            || (sku && look.productBySku.get(sku.toLowerCase())) || look.productByName.get(nameKey(name)) || null;
          if (!pid && body.add_missing_products) {
            pid = newId();
            const price = Math.round(Number(line.unit_price_cents) || 0);
            newProducts.push(ctx.db.prepare(
              `INSERT INTO products (distributor_id, id, master_name, square_name, senegence_name, sku, price_cents, category)
               VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)`,
              pid, name, kind === "square_csv" ? name : null, kind === "sheet" ? name : null, sku, price, guessCategory(name),
            ));
            const p: Product = { id: pid, master_name: name, price_cents: price, days_to_reorder: null, counts_toward_club: 1, is_mini: 0 };
            look.productById.set(pid, p);
            look.productByName.set(nameKey(name), pid);
            if (sku) look.productBySku.set(sku.toLowerCase(), pid);
            result.productsAdded++;
          }
          items.push({ product_id: pid, name, quantity: line.quantity, unit_price_cents: line.unit_price_cents,
                       discount_cents: line.discount_cents, club_qualifying: line.club_qualifying });
        }
        if (!items.length) { result.skipped++; continue; }
        if (newProducts.length) await ctx.db.batch(newProducts);

        const saved = await saveOrder(ctx, s, {
          customer_id: customerId, sold_on: o.sold_on, items, payment: "already_paid", notes: text(o.notes, 500) ?? undefined,
        }, {
          source: kind === "sheet" ? "sheet_import" : "csv", externalId: key, historical: true, detectRewardUse: true,
          products: look.productById,
        });
        result.added++;
        if (saved.earned) result.rewardsEarned++;
      } catch (err) {
        result.skipped++;
        result.problems.push(`${who ?? "Someone"} on ${o.sold_on ?? "?"}: ${err instanceof HttpError ? err.message : "couldn't be saved"}`);
        if (!(err instanceof HttpError)) console.error(err);
      }
    }
  }
  return json(result);
});

// POST /api/import/finish  { kind, filename, added, skipped }  a note for the import history
route("POST", "/api/import/finish", async (ctx) => {
  const b = await readJson<{ kind?: string; filename?: string; added?: number; skipped?: number }>(ctx.request);
  await ctx.db.run(
    "INSERT INTO imports (distributor_id, id, kind, filename, rows_added, rows_skipped) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
    newId(), b.kind === "sheet" ? "sheet" : "square_csv", text(b.filename, 200),
    Math.max(0, Math.round(Number(b.added) || 0)), Math.max(0, Math.round(Number(b.skipped) || 0)),
  );
  return json({ ok: true });
});

// GET /api/import/history  and the catalog for matching names on the page
route("GET", "/api/import/history", async (ctx) => {
  const [history, products, square] = await Promise.all([
    ctx.db.all("SELECT id, kind, filename, rows_added, rows_skipped, created_at FROM imports WHERE distributor_id = ?1 ORDER BY created_at DESC, rowid DESC LIMIT 10"),
    ctx.db.all("SELECT id, master_name, square_name, senegence_name, sku FROM products WHERE distributor_id = ?1 AND active = 1 ORDER BY lower(master_name)"),
    ctx.db.first("SELECT 1 AS yes FROM square_connections WHERE distributor_id = ?1"),
  ]);
  return json({ history, products, squareConnected: !!square, batch: IMPORT_BATCH });
});
