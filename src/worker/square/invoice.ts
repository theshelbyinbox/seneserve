// Send invoice: makes the order and an invoice in Square, then hands her the link to text herself.
// Square marks it paid (webhook or catch-up), so Paid never needs ticking by hand.
import { route, readJson } from "../router";
import { json, HttpError } from "../http";
import { loadSettings } from "../settings";
import { addDays } from "../dates";
import { Square, SquareError } from "./client";

interface OrderRow {
  id: string; number: number; customer_id: string; discount_cents: number; shipping_cents: number; total_cents: number;
  paid_at: string | null; square_order_id: string | null; square_invoice_id: string | null; square_invoice_url: string | null;
}
interface CustomerRow { id: string; first_name: string; last_name: string | null; email: string | null; phone: string | null; square_customer_id: string | null }

const money = (amount: number) => ({ amount, currency: "USD" });

// POST /api/orders/:id/invoice  { due_days? }
route("POST", "/api/orders/:id/invoice", async (ctx) => {
  const { due_days } = await readJson<{ due_days?: number }>(ctx.request);
  const sq = await Square.for(ctx.env, ctx.db);
  if (!sq || sq.conn.status !== "connected") throw new HttpError(409, "Connect Square first, under More, then Square Sync.");
  if (!sq.locationId) throw new HttpError(409, "Square didn't share a location, so it can't send invoices yet.");

  const order = await ctx.db.first<OrderRow>(
    `SELECT id, number, customer_id, discount_cents, shipping_cents, total_cents, paid_at, square_order_id, square_invoice_id, square_invoice_url
       FROM orders WHERE distributor_id = ?1 AND id = ?2`, ctx.params.id,
  );
  if (!order) throw new HttpError(404, "We couldn't find that order.");
  if (order.paid_at) throw new HttpError(400, "This order is already paid.");
  if (order.square_invoice_url) return json({ url: order.square_invoice_url, already: true });
  if (order.total_cents <= 0) throw new HttpError(400, "This order has nothing to pay, so there's no invoice to send.");

  const [customer, items] = await Promise.all([
    ctx.db.first<CustomerRow>(
      "SELECT id, first_name, last_name, email, phone, square_customer_id FROM customers WHERE distributor_id = ?1 AND id = ?2",
      order.customer_id,
    ),
    ctx.db.all<{ name: string; quantity: number; unit_price_cents: number; discount_cents: number }>(
      "SELECT name, quantity, unit_price_cents, discount_cents FROM order_items WHERE distributor_id = ?1 AND order_id = ?2 ORDER BY rowid",
      order.id,
    ),
  ]);
  if (!customer) throw new HttpError(400, "This order needs a customer before it can be invoiced.");
  const s = await loadSettings(ctx);

  try {
    // 1. Make sure she's a customer in Square too.
    let squareCustomer = customer.square_customer_id;
    if (!squareCustomer) {
      const base = { idempotency_key: `cust-${customer.id}`, given_name: customer.first_name, family_name: customer.last_name ?? undefined,
                     email_address: customer.email ?? undefined, reference_id: customer.id };
      let made = await sq.call<{ customer?: { id: string } }>("POST", "/v2/customers", { ...base, phone_number: customer.phone ?? undefined })
        .catch(async (err) => {
          // Square is picky about phone formats; try again without it rather than fail.
          if (err instanceof SquareError && err.status === 400 && customer.phone) {
            return sq.call<{ customer?: { id: string } }>("POST", "/v2/customers", { ...base, idempotency_key: `cust2-${customer.id}` });
          }
          throw err;
        });
      squareCustomer = made.customer!.id;
      await ctx.db.run("UPDATE customers SET square_customer_id = ?3 WHERE distributor_id = ?1 AND id = ?2", customer.id, squareCustomer);
    }

    // 2. The order, line by line, with her discounts and shipping, so the total matches SeneServe.
    let squareOrder = order.square_order_id;
    if (!squareOrder) {
      const lines = items.map((l, i) => ({
        uid: `l${i}`, name: l.name, quantity: String(l.quantity), base_price_money: money(l.unit_price_cents),
        ...(l.discount_cents > 0 ? { applied_discounts: [{ discount_uid: `d${i}` }] } : {}),
      }));
      const discounts = items.flatMap((l, i) => (l.discount_cents > 0
        ? [{ uid: `d${i}`, name: "Discount", amount_money: money(l.discount_cents), scope: "LINE_ITEM" }] : []));
      const made = await sq.call<{ order?: { id: string } }>("POST", "/v2/orders", {
        idempotency_key: `ord-${order.id}`,
        order: {
          location_id: sq.locationId, customer_id: squareCustomer, reference_id: `SeneServe #${order.number}`,
          line_items: lines, discounts: discounts.length ? discounts : undefined,
          service_charges: order.shipping_cents > 0
            ? [{ name: "Shipping", amount_money: money(order.shipping_cents), calculation_phase: "TOTAL_PHASE" }] : undefined,
        },
      });
      squareOrder = made.order!.id;
      await ctx.db.run("UPDATE orders SET square_order_id = ?3 WHERE distributor_id = ?1 AND id = ?2", order.id, squareOrder);
    }

    // 3. The invoice. She shares the link herself, so Square doesn't email anyone.
    const days = Math.min(30, Math.max(0, Math.round(Number(due_days ?? 3))));
    const created = await sq.call<{ invoice?: { id: string; version: number } }>("POST", "/v2/invoices", {
      idempotency_key: `inv-${order.id}`,
      invoice: {
        location_id: sq.locationId, order_id: squareOrder, primary_recipient: { customer_id: squareCustomer },
        delivery_method: "SHARE_MANUALLY", title: `Order #${order.number}`,
        payment_requests: [{ request_type: "BALANCE", due_date: addDays(s.today, days) }],
        accepted_payment_methods: { card: true, square_gift_card: false, bank_account: false, buy_now_pay_later: false, cash_app_pay: true },
      },
    });
    const inv = created.invoice!;
    const published = await sq.call<{ invoice?: { id: string; public_url?: string } }>("POST", `/v2/invoices/${inv.id}/publish`, {
      version: inv.version, idempotency_key: `pub-${order.id}`,
    });
    const url = published.invoice?.public_url ?? null;
    await ctx.db.run(
      `UPDATE orders SET square_invoice_id = ?3, square_invoice_url = ?4, payment = 'square_invoice',
              messaged_at = COALESCE(messaged_at, ?5), invoiced_at = COALESCE(invoiced_at, ?5), updated_at = datetime('now')
        WHERE distributor_id = ?1 AND id = ?2`,
      order.id, inv.id, url, s.today,
    );
    return json({ url });
  } catch (err) {
    if (err instanceof SquareError) {
      console.error("square invoice", err.status, err.code, err.detail);
      throw new HttpError(502, `Square couldn't make the invoice: ${err.detail}`);
    }
    throw err;
  }
});
