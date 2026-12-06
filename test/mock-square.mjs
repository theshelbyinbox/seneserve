// A tiny stand-in for Square's API, for testing the Square piece without a real account.
// Run: node test/mock-square.mjs  (listens on 8788)
import http from "node:http";
const log = [];
const customers = Array.from({ length: 45 }, (_, i) => ({
  id: `SQC${i}`, given_name: i === 0 ? "Rachel" : `Sq${i}`, family_name: i === 0 ? "Adams" : "Tester",
  email_address: `c${i}@example.com`, birthday: "0000-05-1" + (i % 9), created_at: "2024-01-02T15:00:00Z",
}));
const items = [{ id: "IT1", type: "ITEM", item_data: { name: "LipSense Liquid Lip Color", variations: [
  { id: "V1", type: "ITEM_VARIATION", item_variation_data: { name: "Bella", sku: "SQ-BELLA", price_money: { amount: 2500 } } },
  { id: "V2", type: "ITEM_VARIATION", item_variation_data: { name: "Mock Mauve", sku: "SQ-MAUVE", price_money: { amount: 2500 } } }] } },
  { id: "IT2", type: "ITEM", item_data: { name: "Mock Moisturizer", variations: [
  { id: "V3", type: "ITEM_VARIATION", item_variation_data: { name: "Regular", price_money: { amount: 4000 } } }] } }];
const now = new Date().toISOString();
const orders = [
  { id: "SQO1", state: "COMPLETED", customer_id: "SQC1", created_at: now, closed_at: now, version: 3, location_id: "LOC1",
    line_items: [{ name: "LipSense Liquid Lip Color", variation_name: "Mock Mauve", quantity: "2", catalog_object_id: "V2", base_price_money: { amount: 2500 }, total_discount_money: { amount: 0 } }],
    tenders: [{}], net_amount_due_money: { amount: 0 }, total_money: { amount: 5000 } },
  { id: "SQO2", state: "OPEN", customer_id: "SQC2", created_at: now, version: 1, location_id: "LOC1",
    line_items: [{ name: "Mock Moisturizer", variation_name: "Regular", quantity: "1", catalog_object_id: "V3", base_price_money: { amount: 4000 } }],
    net_amount_due_money: { amount: 4000 }, total_money: { amount: 4000 } },
  { id: "SQO3", state: "COMPLETED", created_at: now, location_id: "LOC1", line_items: [{ name: "Walk-in", quantity: "1", base_price_money: { amount: 1000 } }] },
];
const page = (list, body, key) => {
  const start = Number(body.cursor || 0), n = body.limit || 100;
  const out = { [key]: list.slice(start, start + n) };
  if (start + n < list.length) out.cursor = String(start + n);
  return out;
};
let invoiceVersion = 0;
const contacts = new Map();
const invoices = new Map();
const replays = new Map();
const orderState = new Map();
let invoiceCount = 0; // Square customer id -> has email or phone
const badPhone = (b) => b.phone_number && (b.phone_number.startsWith("+1555") || !b.phone_number.startsWith("+"));
http.createServer(async (req, res) => {
  let raw = ""; for await (const c of req) raw += c;
  const body = raw ? JSON.parse(raw) : {};
  const url = new URL(req.url, "http://x");
  log.push(`${req.method} ${url.pathname}`);
  const send = (code, data) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(data)); };
  const p = url.pathname;
  if (p === "/_log") return send(200, log);
  if (p === "/oauth2/authorize") {
    res.writeHead(302, { location: `http://localhost:8787/api/square/callback?code=MOCKCODE&state=${url.searchParams.get("state")}` });
    return res.end();
  }
  if (p === "/oauth2/token") {
    if (body.grant_type === "authorization_code" && body.code !== "MOCKCODE") return send(401, { errors: [{ detail: "bad code" }] });
    return send(200, { access_token: "ACCESS-" + Date.now(), refresh_token: "REFRESH", expires_at: new Date(Date.now() + 30 * 864e5).toISOString(), merchant_id: "MERCH1" });
  }
  if (p === "/oauth2/revoke") return send(200, { success: true });
  if (!String(req.headers.authorization || "").startsWith("Bearer ACCESS-")) return send(401, { errors: [{ detail: "no token" }] });
  if (p === "/v2/locations/main") return send(200, { location: { id: "LOC1" } });
  if (p === "/v2/customers/search") return send(200, page(customers, body, "customers"));
  if (p.startsWith("/v2/customers/") && req.method === "GET") return send(200, { customer: customers.find((c) => c.id === p.split("/")[3]) });
  if (p === "/v2/customers" || (p.startsWith("/v2/customers/") && req.method === "PUT")) {
    if (badPhone(body)) return send(400, { errors: [{ code: "INVALID_PHONE_NUMBER", detail: "Expected phone_number to be a valid phone number" }] });
    const id = req.method === "PUT" ? p.split("/")[3] : "NEWSQC-" + body.reference_id;
    contacts.set(id, !!(body.email_address || body.phone_number));
    log.push("CUSTOMER " + JSON.stringify(body));
    return send(200, { customer: { id } });
  }
  if (p === "/v2/catalog/search") return send(200, page(items, body, "objects"));
  if (p === "/v2/orders/search") return send(200, page(orders, body, "orders"));
  if (p === "/v2/orders" && req.method === "POST") {
    const id = "MADE-" + body.idempotency_key; orderState.set(id, "OPEN"); log.push("ORDER " + JSON.stringify(body.order));
    return send(200, { order: { id } });
  }
  if (p.startsWith("/v2/orders/")) {
    const id = p.split("/")[3];
    return send(200, { order: orders.find((o) => o.id === id) ?? { id, state: orderState.get(id) ?? "OPEN" } });
  }
  // Invoices, behaving like real Square: one invoice per order, a draft keeps the payer contact from
  // when it was made, publish needs that contact, and a repeated idempotency key replays the first answer.
  if (body.idempotency_key && replays.has(body.idempotency_key)) { const [c, d] = replays.get(body.idempotency_key); return send(c, d); }
  const remember = (c, d) => { if (body.idempotency_key) replays.set(body.idempotency_key, [c, d]); return send(c, d); };
  if (p === "/v2/payments" && req.method === "GET") return send(200, { payments: [] });
  if (p === "/v2/invoices/search") return send(200, { invoices: [...invoices.values()] });
  if (p === "/v2/invoices" && req.method === "POST") {
    if ((orderState.get(body.invoice.order_id) ?? "OPEN") !== "OPEN") {
      return remember(400, { errors: [{ code: "BAD_REQUEST", detail: "The order must be in the OPEN state to create an invoice" }] });
    }
    if ([...invoices.values()].some((i) => i.order_id === body.invoice.order_id)) {
      return remember(400, { errors: [{ code: "BAD_REQUEST", detail: "The provided order is already linked to an invoice or other entity" }] });
    }
    const inv = { id: "INV" + (++invoiceCount), version: 0, status: "DRAFT", order_id: body.invoice.order_id,
                  delivery_method: body.invoice.delivery_method,
                  payer_ok: !!contacts.get(body.invoice.primary_recipient.customer_id) };
    invoices.set(inv.id, inv); log.push("INVOICE " + JSON.stringify(body.invoice));
    return remember(200, { invoice: inv });
  }
  if (p.endsWith("/publish")) {
    const inv = invoices.get(p.split("/")[3]);
    if (!inv.payer_ok) return remember(400, { errors: [{ code: "BAD_REQUEST", detail: "Payer email or phone number is required" }] });
    Object.assign(inv, { status: "UNPAID", version: inv.version + 1, public_url: "https://squareup.com/pay-invoice/" + inv.id });
    return remember(200, { invoice: inv });
  }
  if (p.startsWith("/v2/invoices/") && req.method === "DELETE") {
    const inv = invoices.get(p.split("/")[3]);
    if (inv) { orderState.set(inv.order_id, "CANCELED"); invoices.delete(inv.id); }
    log.push("DELETE " + p); return send(200, {});
  }
  if (p.startsWith("/v2/invoices/") && req.method === "PUT") {
    const inv = invoices.get(p.split("/")[3]);
    if (!inv) return send(404, { errors: [{ detail: "not found" }] });
    if (body.invoice.version !== inv.version) return send(400, { errors: [{ code: "VERSION_MISMATCH", detail: "Version mismatch" }] });
    Object.assign(inv, { ...body.invoice, version: inv.version + 1 }); log.push("UPDATE " + p + " " + JSON.stringify(body.invoice));
    return send(200, { invoice: inv });
  }
  if (p.startsWith("/v2/invoices/")) {
    const inv = invoices.get(p.split("/")[3]);
    if (inv && process.env.MOCK_HOLD_UNPAID) return send(200, { invoice: inv }); // leave it unpaid, for invoice tests
    return inv ? send(200, { invoice: { ...inv, status: inv.status === "UNPAID" ? "PAID" : inv.status, updated_at: now } }) : send(404, { errors: [{ detail: "not found" }] });
  }
  send(404, { errors: [{ detail: "mock: unknown " + p }] });
}).listen(8788, () => console.log("mock square on 8788"));
