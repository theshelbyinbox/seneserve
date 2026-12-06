// Nightly Google Sheet backup.
// The distributor makes a backup key in SeneServe (only its hash is stored). A small Apps Script in her
// own Google Sheet calls GET /api/export with that key each night and writes one tab per table.
import type { Env } from "./env";
import { json, HttpError } from "./http";
import { Scoped } from "./db";
import { route } from "./router";

/** What goes into the backup. Sign-in tokens, Square secrets and photos stay out. */
const TABLES: [name: string, sql: string][] = [
  ["distributor", "SELECT display_name, business_name, timezone, created_at FROM distributors WHERE id = ?1"],
  ["members", "SELECT email, role, last_seen_at FROM members WHERE distributor_id = ?1"],
  ["settings", "SELECT * FROM settings WHERE distributor_id = ?1"],
  ["message_templates", "SELECT * FROM message_templates WHERE distributor_id = ?1"],
  ["gift_tiers", "SELECT * FROM gift_tiers WHERE distributor_id = ?1"],
  ["customers", "SELECT * FROM customers WHERE distributor_id = ?1 ORDER BY first_name, last_name"],
  ["products", "SELECT * FROM products WHERE distributor_id = ?1 ORDER BY line, shade"],
  ["orders", "SELECT * FROM orders WHERE distributor_id = ?1 ORDER BY sold_on, number"],
  ["order_items", "SELECT * FROM order_items WHERE distributor_id = ?1 ORDER BY order_id"],
  ["follow_ups", "SELECT * FROM follow_ups WHERE distributor_id = ?1 ORDER BY due_on"],
  ["club_rewards", "SELECT * FROM club_rewards WHERE distributor_id = ?1"],
  ["gift_awards", "SELECT * FROM gift_awards WHERE distributor_id = ?1"],
  ["samples", "SELECT * FROM samples WHERE distributor_id = ?1"],
  ["box_ideas", "SELECT * FROM box_ideas WHERE distributor_id = ?1"],
  ["senegence_orders", "SELECT id, kind, status, ordered_on, senegence_no, customer_id, order_id, total_pv_x100, retail_cents, discount_pct, total_cost_cents, shipping_cents, tax_cents, note, created_at FROM senegence_orders WHERE distributor_id = ?1 ORDER BY ordered_on"],
  ["senegence_order_lines", "SELECT * FROM senegence_order_lines WHERE distributor_id = ?1 ORDER BY senegence_order_id"],
  ["pv_weeks", "SELECT * FROM pv_weeks WHERE distributor_id = ?1 ORDER BY week_start"],
  ["months", "SELECT * FROM months WHERE distributor_id = ?1 ORDER BY month"],
  ["first_line_pv", "SELECT * FROM first_line_pv WHERE distributor_id = ?1 ORDER BY month"],
  ["trips", "SELECT * FROM trips WHERE distributor_id = ?1"],
  ["trip_options", "SELECT * FROM trip_options WHERE distributor_id = ?1"],
  ["payouts", "SELECT * FROM payouts WHERE distributor_id = ?1 ORDER BY paid_on"],
  ["money_entries", "SELECT * FROM money_entries WHERE distributor_id = ?1 ORDER BY on_date"],
  ["recurring_expenses", "SELECT * FROM recurring_expenses WHERE distributor_id = ?1"],
  ["mileage", "SELECT * FROM mileage WHERE distributor_id = ?1 ORDER BY driven_on"],
  ["check_ins", "SELECT * FROM check_ins WHERE distributor_id = ?1 ORDER BY checked_on"],
  ["imports", "SELECT * FROM imports WHERE distributor_id = ?1 ORDER BY created_at"],
];

const hex = (buf: ArrayBuffer) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
const hashKey = async (key: string) => hex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(key)));

/** GET /api/export with "Authorization: Bearer <backup key>". Runs before sign-in, like the Square webhook. */
export async function handleExport(request: Request, env: Env): Promise<Response> {
  const key = (request.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "").trim();
  if (!/^ssb_[A-Za-z0-9_-]{40,}$/.test(key)) throw new HttpError(401, "That backup key isn't right.");
  const owner = await env.DB.prepare("SELECT distributor_id FROM backup_keys WHERE key_hash = ?1")
    .bind(await hashKey(key)).first<{ distributor_id: string }>();
  if (!owner) throw new HttpError(401, "That backup key isn't right. Make a new one in SeneServe under Settings, Google Sheet backup.");

  const db = new Scoped(env.DB, owner.distributor_id);
  const results = await db.batch(TABLES.map(([, sql]) => db.prepare(sql)));
  const tables: Record<string, Record<string, unknown>[]> = {};
  let rows = 0;
  TABLES.forEach(([name], i) => {
    const list = (results[i].results as Record<string, unknown>[]).map(({ distributor_id: _d, ...rest }) => rest);
    tables[name] = list;
    rows += list.length;
  });
  await db.run("UPDATE backup_keys SET last_used_at = datetime('now'), last_rows = ?2 WHERE distributor_id = ?1", rows);
  return json({ app: "SeneServe", exported_at: new Date().toISOString(), rows, tables });
}

route("GET", "/api/backup", async ({ db, url }) => {
  const k = await db.first<{ created_at: string; last_used_at: string | null; last_rows: number | null }>(
    "SELECT created_at, last_used_at, last_rows FROM backup_keys WHERE distributor_id = ?1",
  );
  return json({ set_up: !!k, created_at: k?.created_at ?? null, last_used_at: k?.last_used_at ?? null,
                last_rows: k?.last_rows ?? null, export_url: `${url.origin}/api/export` });
});

/** Makes a new key (the old one stops working). The key is shown once and never stored. */
route("POST", "/api/backup/key", async ({ db, member, url }) => {
  if (member.role !== "owner") throw new HttpError(403, "Only the account owner can make a backup key.");
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  const key = "ssb_" + btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  await db.run(
    `INSERT INTO backup_keys (distributor_id, key_hash) VALUES (?1, ?2)
     ON CONFLICT (distributor_id) DO UPDATE SET key_hash = ?2, created_at = datetime('now'), last_used_at = NULL, last_rows = NULL`,
    await hashKey(key),
  );
  return json({ key, export_url: `${url.origin}/api/export` });
});
