import { route, readJson, type Ctx } from "./router";
import { json, HttpError } from "./http";
import { newId } from "./db";

export const CATEGORIES = ["Lips", "Eyes", "Face", "Skincare", "Tools", "Other"];

interface ProductInput {
  master_name?: string;
  square_name?: string;
  senegence_name?: string;
  category?: string;
  line?: string;
  shade?: string;
  sku?: string;
  price_cents?: number;
  days_to_reorder?: number | null;
  counts_toward_club?: boolean | number;
  is_mini?: boolean | number;
  active?: boolean | number;
  pv_x100?: number | null;
  wholesale_cents?: number | null;
}

const text = (v: unknown, max = 200) => {
  if (typeof v !== "string" && typeof v !== "number") return null;
  const t = String(v).trim().slice(0, max);
  return t === "" ? null : t;
};
const flag = (v: unknown, fallback: number) => (v === undefined || v === null ? fallback : v ? 1 : 0);

function category(v: unknown): string | null {
  const t = text(v, 40);
  if (!t) return null;
  return CATEGORIES.find((c) => c.toLowerCase() === t.toLowerCase()) ?? guessCategory(t);
}

/** Turns a CSV category like "Lip Color" or "Skin Care" into one of our pills. */
export function guessCategory(raw: string): string {
  const t = raw.toLowerCase();
  if (/lip|gloss/.test(t)) return "Lips";
  if (/eye|lash|brow|shadow|liner/.test(t)) return "Eyes";
  if (/skin|derm|cleans|moistur|serum|cream/.test(t)) return "Skincare";
  if (/face|foundation|blush|powder|makesense|bronz|primer/.test(t)) return "Face";
  if (/tool|brush|remover|sponge|bag|accessor/.test(t)) return "Tools";
  return "Other";
}

function validate(body: ProductInput) {
  const name = text(body.master_name, 160);
  if (!name) throw new HttpError(400, "Please add the product name.");
  const price = Math.round(Number(body.price_cents ?? 0));
  if (!Number.isFinite(price) || price < 0 || price > 10_000_00) throw new HttpError(400, "That price doesn't look right.");
  let days: number | null = null;
  if (body.days_to_reorder !== null && body.days_to_reorder !== undefined && String(body.days_to_reorder) !== "") {
    days = Math.round(Number(body.days_to_reorder));
    if (!Number.isFinite(days) || days < 1 || days > 730) throw new HttpError(400, "Days to reorder should be between 1 and 730.");
  }
  const optional = (v: unknown, what: string) => {
    if (v === null || v === undefined || String(v) === "") return null;
    const n = Math.round(Number(v));
    if (!Number.isFinite(n) || n < 0 || n > 10_000_00) throw new HttpError(400, `That ${what} doesn't look right.`);
    return n;
  };
  return {
    name, price, days,
    pv: optional(body.pv_x100, "PV"),
    wholesale: optional(body.wholesale_cents, "cost"),
    square: text(body.square_name, 160),
    senegence: text(body.senegence_name, 160),
    category: category(body.category),
    line: text(body.line, 120),
    shade: text(body.shade, 80),
    sku: text(body.sku, 60),
    club: flag(body.counts_toward_club, 1),
    mini: flag(body.is_mini, 0),
    active: flag(body.active, 1),
  };
}

const COLUMNS = `id, master_name, square_name, senegence_name, category, line, shade, sku, price_cents,
                 days_to_reorder, counts_toward_club, is_mini, active, square_variation_id, pv_x100, wholesale_cents, wholesale_on`;

// GET /api/products?q=&category=&include=inactive
route("GET", "/api/products", async (ctx) => {
  const q = (ctx.url.searchParams.get("q") ?? "").trim().toLowerCase();
  const cat = ctx.url.searchParams.get("category");
  const where = ["distributor_id = ?1"];
  const params: unknown[] = [];
  if (ctx.url.searchParams.get("include") !== "inactive") where.push("active = 1");
  if (q) {
    params.push(`%${q}%`);
    const n = params.length + 1;
    where.push(`(lower(master_name) LIKE ?${n} OR lower(COALESCE(sku, '')) LIKE ?${n}
                 OR lower(COALESCE(square_name, '')) LIKE ?${n} OR lower(COALESCE(senegence_name, '')) LIKE ?${n})`);
  }
  if (cat && cat !== "All") {
    params.push(cat);
    where.push(`COALESCE(category, 'Other') = ?${params.length + 1}`);
  }
  const products = await ctx.db.all(
    `SELECT ${COLUMNS} FROM products WHERE ${where.join(" AND ")} ORDER BY lower(master_name) LIMIT 1000`,
    ...params,
  );
  const total = await ctx.db.first<{ n: number }>("SELECT COUNT(*) AS n FROM products WHERE distributor_id = ?1 AND active = 1");
  return json({ products, total: total?.n ?? 0, categories: CATEGORIES });
});

// POST /api/products
route("POST", "/api/products", async (ctx) => {
  const v = validate(await readJson<ProductInput>(ctx.request));
  const id = newId();
  await ctx.db.run(
    `INSERT INTO products (distributor_id, id, master_name, square_name, senegence_name, category, line, shade, sku,
                           price_cents, days_to_reorder, counts_toward_club, is_mini, active, pv_x100, wholesale_cents)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16)`,
    id, v.name, v.square, v.senegence, v.category, v.line, v.shade, v.sku, v.price, v.days, v.club, v.mini, v.active, v.pv, v.wholesale,
  );
  return json({ id }, 201);
});

// PUT /api/products/:id
route("PUT", "/api/products/:id", async (ctx) => {
  const v = validate(await readJson<ProductInput>(ctx.request));
  const res = await ctx.db.run(
    `UPDATE products SET master_name = ?3, square_name = ?4, senegence_name = ?5, category = ?6, line = ?7, shade = ?8,
            sku = ?9, price_cents = ?10, days_to_reorder = ?11, counts_toward_club = ?12, is_mini = ?13, active = ?14,
            pv_x100 = ?15, wholesale_cents = ?16
      WHERE distributor_id = ?1 AND id = ?2`,
    ctx.params.id, v.name, v.square, v.senegence, v.category, v.line, v.shade, v.sku, v.price, v.days, v.club, v.mini, v.active,
    v.pv, v.wholesale,
  );
  if (!res.meta.changes) throw new HttpError(404, "We couldn't find that product.");
  return json({ id: ctx.params.id });
});

// POST /api/products/:id/club  { counts }  the quick toggle on each card
route("POST", "/api/products/:id/club", async (ctx) => {
  const { counts } = await readJson<{ counts?: boolean }>(ctx.request);
  const res = await ctx.db.run(
    "UPDATE products SET counts_toward_club = ?3 WHERE distributor_id = ?1 AND id = ?2",
    ctx.params.id, counts ? 1 : 0,
  );
  if (!res.meta.changes) throw new HttpError(404, "We couldn't find that product.");
  return json({ ok: true });
});

/**
 * POST /api/products/import  { rows: [{ name, category, sku, price, sub_category, line?, shade? }] }
 * The page reads the CSV (Item Name, Category, SKU, Price, Sub Category, and Square's Variation Name) and sends up to 300 rows at a time.
 * A row with a SKU or name we already have updates that product; anything else is added.
 */
route("POST", "/api/products/import", async (ctx) => {
  const { rows } = await readJson<{ rows?: Record<string, unknown>[] }>(ctx.request);
  if (!Array.isArray(rows) || !rows.length) throw new HttpError(400, "We didn't find any products in that file.");
  if (rows.length > 300) throw new HttpError(400, "Please send 300 products or fewer at a time.");

  const existing = await ctx.db.all<{ id: string; sku: string | null; master_name: string }>(
    "SELECT id, sku, master_name FROM products WHERE distributor_id = ?1",
  );
  const bySku = new Map(existing.filter((p) => p.sku).map((p) => [p.sku!.toLowerCase(), p.id]));
  const byName = new Map(existing.map((p) => [p.master_name.toLowerCase(), p.id]));

  const statements: D1PreparedStatement[] = [];
  let added = 0, updated = 0, skipped = 0;
  for (const r of rows) {
    const name = text(r.name, 160);
    if (!name) { skipped++; continue; }
    const sku = text(r.sku, 60);
    const price = Math.round(parseFloat(String(r.price ?? "").replace(/[$,]/g, "")) * 100);
    const cat = category(r.category) ?? (text(r.sub_category) ? guessCategory(String(r.sub_category)) : null);
    const id = (sku && bySku.get(sku.toLowerCase())) || byName.get(name.toLowerCase());
    if (id) {
      statements.push(ctx.db.prepare(
        `UPDATE products SET square_name = COALESCE(square_name, ?3), sku = COALESCE(?4, sku),
                price_cents = CASE WHEN ?5 >= 0 THEN ?5 ELSE price_cents END, category = COALESCE(?6, category)
          WHERE distributor_id = ?1 AND id = ?2`,
        id, name, sku, Number.isFinite(price) ? price : -1, cat,
      ));
      updated++;
    } else {
      const newProductId = newId();
      statements.push(ctx.db.prepare(
        `INSERT INTO products (distributor_id, id, master_name, square_name, sku, price_cents, category, line, shade)
         VALUES (?1, ?2, ?3, ?3, ?4, ?5, ?6, ?7, ?8)`,
        newProductId, name, sku, Number.isFinite(price) ? price : 0, cat, text(r.line, 120), text(r.shade, 80),
      ));
      byName.set(name.toLowerCase(), newProductId);
      if (sku) bySku.set(sku.toLowerCase(), newProductId);
      added++;
    }
  }
  if (statements.length) await ctx.db.batch(statements);
  return json({ added, updated, skipped });
});

export async function productsById(ctx: Ctx, ids: string[]) {
  const unique = [...new Set(ids.filter(Boolean))];
  if (!unique.length) return new Map<string, Product>();
  const marks = unique.map((_, i) => `?${i + 2}`).join(", ");
  const rows = await ctx.db.all<Product>(
    `SELECT id, master_name, price_cents, days_to_reorder, counts_toward_club, is_mini FROM products
      WHERE distributor_id = ?1 AND id IN (${marks})`,
    ...unique,
  );
  return new Map(rows.map((p) => [p.id, p]));
}

export interface Product {
  id: string;
  master_name: string;
  price_cents: number;
  days_to_reorder: number | null;
  counts_toward_club: number;
  is_mini: number;
}
