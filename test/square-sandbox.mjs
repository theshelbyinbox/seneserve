// End-to-end check of SeneServe against a real Square Sandbox account.
// Run from the project folder while `npm run dev -- --test-scheduled` is running and Square is connected:
//   node test/square-sandbox.mjs pull       make sample data in Sandbox, sync it in, check it landed
//   node test/square-sandbox.mjs catchup    run the nightly catch-up once, check it moved
//   node test/square-sandbox.mjs renew      make the sign-in look nearly expired, check it renews
//   node test/square-sandbox.mjs webhooks   needs SQUARE_SANDBOX_ACCESS_TOKEN and cloudflared; see below
//   node test/square-sandbox.mjs borrow     if that token is for another test account, point SeneServe at it for the tests
//   node test/square-sandbox.mjs giveback   put the real connection back afterwards
// It prints yes/no checks and counts, never tokens, emails or phone numbers.
import { execSync, spawn } from "node:child_process";
import fs from "node:fs";
import { webcrypto as wc, createHmac } from "node:crypto";

const APP = "http://localhost:8787";
const SQ = "https://connect.squareupsandbox.com";
const VERSION = "2026-09-16";
const readVars = () => Object.fromEntries(fs.readFileSync(".dev.vars", "utf8").split("\n").filter((l) => l.includes("=") && !l.startsWith("#"))
  .map((l) => [l.slice(0, l.indexOf("=")).trim(), l.slice(l.indexOf("=") + 1).trim()]));
const d1 = (sql) => JSON.parse(execSync(`npx wrangler d1 execute seneserve --local --json --command "${sql.replace(/"/g, '\\"')}"`,
  { stdio: ["ignore", "pipe", "ignore"] }).toString())[0].results;
let failures = 0;
const check = (label, ok, extra = "") => { console.log(`${ok ? "PASS" : "FAIL"}  ${label}${extra ? "  (" + extra + ")" : ""}`); if (!ok) failures++; };

async function oauthToken() {
  const vars = readVars();
  const [conn] = d1("SELECT access_token_enc, location_id FROM square_connections");
  if (!conn) throw new Error("Square isn't connected in SeneServe.");
  const key = await wc.subtle.importKey("raw", Buffer.from(vars.TOKEN_KEY, "base64"), "AES-GCM", false, ["decrypt"]);
  const [iv, data] = conn.access_token_enc.split(".");
  const token = new TextDecoder().decode(await wc.subtle.decrypt({ name: "AES-GCM", iv: Buffer.from(iv, "base64") }, key, Buffer.from(data, "base64")));
  return { token, location: conn.location_id };
}
const square = (token) => async (method, path, body) => {
  const r = await fetch(SQ + path, { method, headers: { Authorization: `Bearer ${token}`, "Square-Version": VERSION, "Content-Type": "application/json" },
    body: body && JSON.stringify(body) });
  const json = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`Square ${method} ${path} said ${r.status}: ${json.errors?.[0]?.detail}`);
  return json;
};
const app = async (method, path, body) => {
  const r = await fetch(APP + path, { method, headers: { "Content-Type": "application/json", Origin: APP }, body: body && JSON.stringify(body) });
  const json = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`SeneServe ${method} ${path} said ${r.status}: ${json.error}`);
  return json;
};
async function syncAll() {
  const got = {};
  for (const resource of ["customers", "catalog", "orders", "invoices"]) {
    got[resource] = 0;
    for (let i = 0; i < 200; i++) {
      const r = await app("POST", "/api/square/sync", { resource });
      got[resource] += r.count;
      if (r.done) break;
    }
  }
  return got;
}
const run = Date.now().toString(36); // keeps each run's sample data apart

/**
 * Sample data is made with the Sandbox test account's own access token (Developer Console > Credentials),
 * so SeneServe itself never needs to ask Square for permission to change products or take payments.
 * It checks that token belongs to the same test account SeneServe is connected to.
 */
async function sellerSquare() {
  const vars = readVars();
  if (!vars.SQUARE_SANDBOX_ACCESS_TOKEN) throw new Error("SQUARE_SANDBOX_ACCESS_TOKEN isn't in .dev.vars yet.");
  const seller = square(vars.SQUARE_SANDBOX_ACCESS_TOKEN);
  const { token, location } = await oauthToken();
  const [a, b] = await Promise.all([seller("GET", "/v2/merchants/me"), square(token)("GET", "/v2/merchants/me")]);
  if (a.merchant?.id !== b.merchant?.id) throw new Error("The Sandbox access token is for a different test account than the one SeneServe is connected to.");
  return { sq: seller, location };
}

// ---------- 1. pull: Square -> SeneServe ----------
async function pull() {
  const { sq, location } = await sellerSquare();
  console.log("Making sample data in your Square Sandbox...");
  const people = [];
  for (const [i, last] of ["Avery", "Brooke", "Cora"].entries()) {
    const c = await sq("POST", "/v2/customers", { idempotency_key: `ss-cust-${run}-${i}`, given_name: "SeneTest", family_name: `${last} ${run}`,
      email_address: `seneserve.test+${run}${i}@example.com`, birthday: "0000-04-1" + i });
    people.push(c.customer.id);
  }
  const cat = await sq("POST", "/v2/catalog/batch-upsert", { idempotency_key: `ss-cat-${run}`, batches: [{ objects: [
    { type: "ITEM", id: "#gloss", item_data: { name: `SeneTest Gloss ${run}`, variations: [
      { type: "ITEM_VARIATION", id: "#rose", item_variation_data: { item_id: "#gloss", name: "Rose", sku: `ST-ROSE-${run}`, pricing_type: "FIXED_PRICING", price_money: { amount: 2000, currency: "USD" } } },
      { type: "ITEM_VARIATION", id: "#berry", item_variation_data: { item_id: "#gloss", name: "Berry", sku: `ST-BERRY-${run}`, pricing_type: "FIXED_PRICING", price_money: { amount: 2000, currency: "USD" } } }] } },
    { type: "ITEM", id: "#cream", item_data: { name: `SeneTest Cream ${run}`, variations: [
      { type: "ITEM_VARIATION", id: "#creamreg", item_variation_data: { item_id: "#cream", name: "Regular", sku: `ST-CREAM-${run}`, pricing_type: "FIXED_PRICING", price_money: { amount: 3500, currency: "USD" } } }] } },
  ] }] });
  const idOf = Object.fromEntries(cat.id_mappings.map((m) => [m.client_object_id, m.object_id]));

  // A paid sale (order + card payment = COMPLETED) and an open, unpaid one.
  const paidOrder = (await sq("POST", "/v2/orders", { idempotency_key: `ss-o1-${run}`, order: { location_id: location, customer_id: people[0],
    line_items: [{ catalog_object_id: idOf["#rose"], quantity: "2" }, { catalog_object_id: idOf["#creamreg"], quantity: "1" }] } })).order;
  await sq("POST", "/v2/payments", { idempotency_key: `ss-p1-${run}`, source_id: "cnon:card-nonce-ok", amount_money: paidOrder.total_money,
    order_id: paidOrder.id, customer_id: people[0], location_id: location, autocomplete: true });
  const openOrder = (await sq("POST", "/v2/orders", { idempotency_key: `ss-o2-${run}`, order: { location_id: location, customer_id: people[1],
    line_items: [{ catalog_object_id: idOf["#berry"], quantity: "1" }] } })).order;
  console.log("Made 3 customers, 2 products (3 shades), 1 paid sale and 1 open sale. Giving Square 20 seconds to index them...");
  await new Promise((res) => setTimeout(res, 20_000));
  console.log("Syncing into SeneServe...");

  const got = await syncAll();
  console.log("Sync brought in:", got);
  const custRows = d1(`SELECT square_customer_id, birthday FROM customers WHERE square_customer_id IN ('${people.join("','")}')`);
  check("all 3 Sandbox customers are in SeneServe", custRows.length === 3, `${custRows.length} of 3`);
  check("birthdays came across", custRows.every((r) => r.birthday && r.birthday.startsWith("04-")));
  const prodRows = d1(`SELECT square_variation_id, line, shade, price_cents FROM products WHERE square_variation_id IN ('${idOf["#rose"]}','${idOf["#berry"]}','${idOf["#creamreg"]}')`);
  check("all 3 product shades are in the catalog", prodRows.length === 3, `${prodRows.length} of 3`);
  check("shades kept their line and shade name", prodRows.filter((r) => r.shade).length === 2);
  const o1 = d1(`SELECT paid_at, total_cents, (SELECT COUNT(*) FROM order_items i WHERE i.order_id = o.id) AS lines,
                        (SELECT COUNT(*) FROM order_items i WHERE i.order_id = o.id AND i.product_id IS NOT NULL) AS linked,
                        (SELECT COUNT(*) FROM follow_ups f WHERE f.order_id = o.id) AS follow_ups
                   FROM orders o WHERE square_order_id = '${paidOrder.id}'`)[0];
  check("the paid sale came in", !!o1);
  check("it's marked Paid", !!o1?.paid_at);
  check("its total matches Square ($75.00)", o1?.total_cents === 7500, `${o1?.total_cents}`);
  check("its items are linked to catalog products", o1 && o1.linked === o1.lines, `${o1?.linked} of ${o1?.lines}`);
  check("follow-ups were scheduled", (o1?.follow_ups ?? 0) >= 3, `${o1?.follow_ups}`);
  const o2 = d1(`SELECT paid_at, invoiced_at FROM orders WHERE square_order_id = '${openOrder.id}'`)[0];
  check("the open sale came in, not paid yet", !!o2 && !o2.paid_at);
  const again = await syncAll();
  check("syncing again adds nothing twice", again.orders === 0, JSON.stringify(again));
  const dupes = d1(`SELECT COUNT(*) AS n FROM orders WHERE square_order_id IN ('${paidOrder.id}','${openOrder.id}')`)[0].n;
  check("each Square sale is in SeneServe exactly once", dupes === 2, `${dupes} rows`);
}

// ---------- 2. catch-up: the scheduled job ----------
async function catchup() {
  d1("UPDATE sync_state SET synced_through = '2000-01-01T00:00:00Z', cursor = NULL WHERE resource = 'customers'");
  const r = await fetch(`${APP}/cdn-cgi/handler/scheduled?cron=${encodeURIComponent("*/15 1-5 * * *")}`);
  check("the scheduled job ran", r.ok, `HTTP ${r.status}`);
  await new Promise((res) => setTimeout(res, 3000));
  const [s] = d1("SELECT synced_through, cursor, last_error FROM sync_state WHERE resource = 'customers'");
  check("it picked up the part that was behind", !!s && (s.cursor !== null || s.synced_through > "2001"), s?.last_error || "");
  check("no errors", !s?.last_error);
}

// ---------- 3. renew: refresh the Square sign-in ----------
async function renew() {
  const [before] = d1("SELECT expires_at, refreshed_at FROM square_connections");
  const soon = new Date(Date.now() + 86400_000).toISOString();
  d1(`UPDATE square_connections SET expires_at = '${soon}'`);
  await app("POST", "/api/square/sync", { resource: "invoices" });
  const [after] = d1("SELECT expires_at, refreshed_at, status FROM square_connections");
  check("the sign-in was renewed", after.expires_at > new Date(Date.now() + 20 * 86400_000).toISOString(), `expires ${after.expires_at.slice(0, 10)}`);
  check("renewal was recorded", !!after.refreshed_at && after.refreshed_at !== before.refreshed_at);
  check("still connected", after.status === "connected");
  const got = await syncAll();
  check("Square still answers with the new sign-in", typeof got.customers === "number");
}

// ---------- 4. webhooks, through a free temporary tunnel ----------
// Needs SQUARE_SANDBOX_ACCESS_TOKEN in .dev.vars (Square Developer Console > Credentials > Sandbox Access token),
// because Square only lets the app's own token manage webhook subscriptions.
async function webhooks() {
  const vars = readVars();
  if (!vars.SQUARE_SANDBOX_ACCESS_TOKEN) throw new Error("SQUARE_SANDBOX_ACCESS_TOKEN isn't in .dev.vars yet.");
  const appSq = square(vars.SQUARE_SANDBOX_ACCESS_TOKEN);
  const tunnelUrl = fs.readFileSync("imports/tunnel-url.txt", "utf8").trim();
  const notificationUrl = `${tunnelUrl}/api/square/webhook`;
  const sub = (await appSq("POST", "/v2/webhooks/subscriptions", { idempotency_key: `ss-wh-${run}`, subscription: {
    name: `SeneServe local test ${run}`, notification_url: notificationUrl, api_version: VERSION,
    event_types: ["customer.created", "customer.updated", "order.created", "order.updated", "invoice.updated", "invoice.payment_made", "oauth.authorization.revoked"],
  } })).subscription;
  console.log("Webhook subscription made. Its signing key and URL go into .dev.vars; restart the app, then run: node test/square-sandbox.mjs webhooks2 " + sub.id);
  let text = fs.readFileSync(".dev.vars", "utf8").split("\n").filter((l) => !/^SQUARE_WEBHOOK_(KEY|URL)=/.test(l)).join("\n").trimEnd();
  text += `\nSQUARE_WEBHOOK_KEY=${sub.signature_key}\nSQUARE_WEBHOOK_URL=${notificationUrl}\n`;
  fs.writeFileSync(".dev.vars", text);
}
async function webhooks2(subId) {
  const vars = readVars();
  const appSq = square(vars.SQUARE_SANDBOX_ACCESS_TOKEN);
  const { sq, location } = await sellerSquare();
  const before = d1("SELECT COUNT(*) AS n FROM webhook_events")[0].n;

  // A forged event must be refused.
  const fake = JSON.stringify({ merchant_id: "x", type: "customer.created", event_id: `fake-${run}`, data: {} });
  const bad = await fetch(vars.SQUARE_WEBHOOK_URL, { method: "POST", headers: { "content-type": "application/json", "x-square-hmacsha256-signature": "bm9wZQ==" }, body: fake });
  check("an event with a wrong signature is refused", bad.status === 403, `HTTP ${bad.status}`);
  const good = createHmac("sha256", vars.SQUARE_WEBHOOK_KEY).update(vars.SQUARE_WEBHOOK_URL + fake).digest("base64");
  const ok = await fetch(vars.SQUARE_WEBHOOK_URL, { method: "POST", headers: { "content-type": "application/json", "x-square-hmacsha256-signature": good }, body: fake });
  check("an event with the right signature is accepted", ok.status === 200, `HTTP ${ok.status}`);

  // Real events from Square.
  await appSq("POST", `/v2/webhooks/subscriptions/${subId}/test`, { event_type: "customer.created" }).catch(() => null);
  const c = (await sq("POST", "/v2/customers", { idempotency_key: `ss-whc-${run}`, given_name: "SeneTest", family_name: `Webhook ${run}`,
    email_address: `seneserve.webhook+${run}@example.com` })).customer;
  const o = (await sq("POST", "/v2/orders", { idempotency_key: `ss-who-${run}`, order: { location_id: location, customer_id: c.id,
    line_items: [{ name: "Webhook test item", quantity: "1", base_price_money: { amount: 1500, currency: "USD" } }] } })).order;
  await sq("POST", "/v2/payments", { idempotency_key: `ss-whp-${run}`, source_id: "cnon:card-nonce-ok", amount_money: o.total_money,
    order_id: o.id, customer_id: c.id, location_id: location, autocomplete: true });
  console.log("Waiting up to 60 seconds for Square to deliver events...");
  let rows = [];
  for (let i = 0; i < 12; i++) {
    await new Promise((res) => setTimeout(res, 5000));
    rows = d1(`SELECT type, processed_at, error FROM webhook_events ORDER BY received_at DESC LIMIT 30`);
    if (d1(`SELECT 1 AS y FROM orders WHERE square_order_id = '${o.id}' AND paid_at IS NOT NULL`).length) break;
  }
  const after = d1("SELECT COUNT(*) AS n FROM webhook_events")[0].n;
  const types = [...new Set(rows.map((r) => r.type))];
  check("Square's events arrived", after - before >= 2, `${after - before} new: ${types.join(", ")}`);
  check("they were applied without errors", rows.filter((r) => r.error).length === 0, rows.filter((r) => r.error).map((r) => r.error).join("; "));
  check("the new customer arrived by webhook", d1(`SELECT 1 AS y FROM customers WHERE square_customer_id = '${c.id}'`).length === 1);
  check("the paid sale arrived by webhook, marked Paid", d1(`SELECT 1 AS y FROM orders WHERE square_order_id = '${o.id}' AND paid_at IS NOT NULL`).length === 1);

  // Clean up: remove the test subscription and the two lines.
  await appSq("DELETE", `/v2/webhooks/subscriptions/${subId}`).catch(() => null);
  fs.writeFileSync(".dev.vars", fs.readFileSync(".dev.vars", "utf8").split("\n").filter((l) => !/^SQUARE_WEBHOOK_(KEY|URL)=/.test(l)).join("\n"));
  console.log("Removed the test webhook subscription and its lines in .dev.vars.");
}

// ---------- borrow / giveback ----------
// When the Credentials-page token belongs to a different Sandbox test account than the one SeneServe is
// connected to, `borrow` points SeneServe at that token's account for a while (no clicks needed), and
// `giveback` puts the real connection and sync progress back exactly as they were.
const BACKUP = "imports/borrowed-connection.json";
const sqlText = (v) => (v === null || v === undefined ? "NULL" : typeof v === "number" ? String(v) : `'${String(v).replace(/'/g, "''")}'`);
async function borrow() {
  if (fs.existsSync(BACKUP)) throw new Error("Already borrowed. Run giveback first.");
  const vars = readVars();
  if (!vars.SQUARE_SANDBOX_ACCESS_TOKEN) throw new Error("SQUARE_SANDBOX_ACCESS_TOKEN isn't in .dev.vars yet.");
  const [conn] = d1("SELECT * FROM square_connections");
  if (!conn) throw new Error("Square isn't connected in SeneServe.");
  const seller = square(vars.SQUARE_SANDBOX_ACCESS_TOKEN);
  const [me, loc] = await Promise.all([seller("GET", "/v2/merchants/me"), seller("GET", "/v2/locations/main")]);
  if (me.merchant.id === conn.merchant_id) { console.log("Same test account already. Nothing to borrow."); return; }
  const sync = d1(`SELECT * FROM sync_state WHERE distributor_id = '${conn.distributor_id}'`);
  fs.writeFileSync(BACKUP, JSON.stringify({ conn, sync }));
  const key = await wc.subtle.importKey("raw", Buffer.from(vars.TOKEN_KEY, "base64"), "AES-GCM", false, ["encrypt"]);
  const iv = wc.getRandomValues(new Uint8Array(12));
  const enc = await wc.subtle.encrypt({ name: "AES-GCM", iv }, key, new TextEncoder().encode(vars.SQUARE_SANDBOX_ACCESS_TOKEN));
  const sealed = `${Buffer.from(iv).toString("base64")}.${Buffer.from(enc).toString("base64")}`;
  d1(`UPDATE square_connections SET merchant_id = ${sqlText(me.merchant.id)}, location_id = ${sqlText(loc.location.id)},
        access_token_enc = ${sqlText(sealed)}, refresh_token_enc = ${sqlText(sealed)}, expires_at = '2099-01-01T00:00:00Z', status = 'connected'
      WHERE distributor_id = ${sqlText(conn.distributor_id)}`);
  d1(`DELETE FROM sync_state WHERE distributor_id = ${sqlText(conn.distributor_id)}`);
  console.log("SeneServe now points at the token's test account. Run giveback when the tests are done.");
}
async function giveback() {
  if (!fs.existsSync(BACKUP)) { console.log("Nothing borrowed."); return; }
  const { conn, sync } = JSON.parse(fs.readFileSync(BACKUP, "utf8"));
  const cols = Object.keys(conn);
  d1(`UPDATE square_connections SET ${cols.map((c) => `${c} = ${sqlText(conn[c])}`).join(", ")} WHERE distributor_id = ${sqlText(conn.distributor_id)}`);
  d1(`DELETE FROM sync_state WHERE distributor_id = ${sqlText(conn.distributor_id)}`);
  for (const r of sync) {
    const k = Object.keys(r);
    d1(`INSERT INTO sync_state (${k.join(", ")}) VALUES (${k.map((c) => sqlText(r[c])).join(", ")})`);
  }
  const [now] = d1(`SELECT merchant_id FROM square_connections WHERE distributor_id = ${sqlText(conn.distributor_id)}`);
  check("the real Square connection is back", now?.merchant_id === conn.merchant_id);
  fs.unlinkSync(BACKUP);
}

const [cmd, arg] = process.argv.slice(2);
try {
  if (cmd === "pull") await pull();
  else if (cmd === "catchup") await catchup();
  else if (cmd === "renew") await renew();
  else if (cmd === "webhooks") await webhooks();
  else if (cmd === "webhooks2") await webhooks2(arg);
  else if (cmd === "borrow") await borrow();
  else if (cmd === "giveback") await giveback();
  else console.log("Use: pull | catchup | renew | webhooks | webhooks2 <subscription id> | borrow | giveback");
} catch (err) {
  console.log("STOPPED:", err.message);
  failures++;
}
console.log(failures ? `${failures} check(s) failed.` : "All checks passed.");
process.exitCode = failures ? 1 : 0;
