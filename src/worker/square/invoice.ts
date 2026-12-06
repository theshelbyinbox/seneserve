// Send invoice: makes the order and an invoice in Square. Either Square emails it to the customer
// (the way Square invoices usually arrive), or she gets the link to text or paste herself.
// Square marks it paid (webhook or catch-up), so Paid never needs ticking by hand.
import { route, readJson } from "../router";
import { json, HttpError } from "../http";
import { loadSettings } from "../settings";
import { addDays } from "../dates";
import { Square, SquareError } from "./client";

interface OrderRow {
  id: string; number: number; customer_id: string; discount_cents: number; shipping_cents: number; total_cents: number;
  paid_at: string | null; square_order_id: string | null; square_invoice_id: string | null; square_invoice_url: string | null;
  square_invoice_emailed_to: string | null;
}
interface CustomerRow { id: string; first_name: string; last_name: string | null; email: string | null; phone: string | null; square_customer_id: string | null }

const money = (amount: number) => ({ amount, currency: "USD" });

/** "(512) 555-0142" -> "+15125550142". Square wants full international numbers. */
export function e164(phone: string | null | undefined): string | null {
  if (!phone) return null;
  const digits = phone.replace(/\D/g, "");
  if (phone.trim().startsWith("+") && digits.length >= 8) return `+${digits}`;
  if (digits.length === 10) return `+1${digits}`;
  if (digits.length === 11 && digits.startsWith("1")) return `+${digits}`;
  return null;
}
const emailOk = (e: string | null | undefined) => !!e && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e);
const isPhoneProblem = (err: unknown) =>
  err instanceof SquareError && err.status === 400 && /phone/i.test(`${err.code} ${err.detail}`);

type Inv = { id: string; version: number; status?: string; order_id?: string; public_url?: string; delivery_method?: string };

/** Switch a published invoice to Square's email delivery. Square emails the customer when an EMAIL invoice changes. */
async function emailPublished(sq: Square, invoiceId: string): Promise<void> {
  const got = await sq.call<{ invoice?: Inv }>("GET", `/v2/invoices/${encodeURIComponent(invoiceId)}`);
  const inv = got.invoice;
  if (!inv) throw new HttpError(404, "Square couldn't find that invoice anymore.");
  if (!["UNPAID", "SCHEDULED", "PARTIALLY_PAID"].includes(inv.status ?? "")) {
    throw new HttpError(400, "Square can only email an invoice that's still waiting to be paid.");
  }
  await sq.call("PUT", `/v2/invoices/${encodeURIComponent(inv.id)}`, {
    idempotency_key: crypto.randomUUID(),
    invoice: { version: inv.version, delivery_method: "EMAIL" },
  });
}

// POST /api/orders/:id/invoice  { due_days?, email?, phone?, send?: "email" | "link" }
// send "email": Square emails the invoice to her. send "link" (the default): she shares the link herself.
route("POST", "/api/orders/:id/invoice", async (ctx) => {
  const body = await readJson<{ due_days?: number; email?: string; phone?: string; send?: string }>(ctx.request);
  const due_days = body.due_days;
  const byEmail = body.send === "email";
  const sq = await Square.for(ctx.env, ctx.db);
  if (!sq || sq.conn.status !== "connected") throw new HttpError(409, "Connect Square first, under More, then Square Sync.");
  if (!sq.locationId) throw new HttpError(409, "Square didn't share a location, so it can't send invoices yet.");

  const order = await ctx.db.first<OrderRow>(
    `SELECT id, number, customer_id, discount_cents, shipping_cents, total_cents, paid_at, square_order_id, square_invoice_id, square_invoice_url,
            square_invoice_emailed_to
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

  // Square needs a way to reach her: an email or a cell number. Save any she typed in the invoice box first.
  const newEmail = body.email?.trim() || null, newPhone = body.phone?.trim() || null;
  if (newEmail && !emailOk(newEmail)) throw new HttpError(400, "That email doesn't look quite right. Please check it.");
  if (newPhone && !e164(newPhone)) throw new HttpError(400, "That cell number doesn't look quite right. Please include the area code.");
  if (newEmail || newPhone) {
    await ctx.db.run(
      "UPDATE customers SET email = COALESCE(?3, email), phone = COALESCE(?4, phone), updated_at = datetime('now') WHERE distributor_id = ?1 AND id = ?2",
      customer.id, newEmail, newPhone,
    );
    customer.email = newEmail ?? customer.email;
    customer.phone = newPhone ?? customer.phone;
  }
  const email = emailOk(customer.email) ? customer.email!.trim() : null;
  const phone = e164(customer.phone);
  if (byEmail && !email) {
    throw new HttpError(400, `Square needs ${customer.first_name}'s email to send the invoice. Add it above and try again.`);
  }
  if (!email && !phone) {
    throw new HttpError(400, `Square needs ${customer.first_name}'s email or cell number to make an invoice. Add one above and try again.`);
  }
  const s = await loadSettings(ctx);

  try {
    // 1. Make sure she's a customer in Square too, with her email or cell number on file there.
    const contactSets = [
      { email_address: email ?? undefined, phone_number: phone ?? undefined },
      ...(email && phone ? [{ email_address: email, phone_number: undefined }] : []), // if Square turns down the number
    ];
    const withContact = async <T>(attempt: (contact: (typeof contactSets)[number], i: number) => Promise<T>): Promise<T> => {
      for (let i = 0; ; i++) {
        try { return await attempt(contactSets[i], i); }
        catch (err) {
          if (isPhoneProblem(err) && i + 1 < contactSets.length) continue;
          if (isPhoneProblem(err)) {
            throw new HttpError(400, `Square didn't accept ${customer.phone} as a cell number. Please double-check it, or add her email instead.`);
          }
          throw err;
        }
      }
    };
    let squareCustomer = customer.square_customer_id;
    if (!squareCustomer) {
      const made = await withContact((contact, i) => sq.call<{ customer?: { id: string } }>("POST", "/v2/customers", {
        idempotency_key: `cust-${customer.id}-${i}-${email ?? ""}-${phone ?? ""}`.slice(0, 120),
        given_name: customer.first_name, family_name: customer.last_name ?? undefined, reference_id: customer.id, ...contact,
      }));
      squareCustomer = made.customer!.id;
      await ctx.db.run("UPDATE customers SET square_customer_id = ?3 WHERE distributor_id = ?1 AND id = ?2", customer.id, squareCustomer);
    } else {
      await withContact((contact) => sq.call("PUT", `/v2/customers/${encodeURIComponent(squareCustomer!)}`, contact));
    }

    // 2. The order, line by line, with her discounts and shipping, so the total matches SeneServe.
    const makeSquareOrder = async () => {
      const lines = items.map((l, i) => ({
        uid: `l${i}`, name: l.name, quantity: String(l.quantity), base_price_money: money(l.unit_price_cents),
        ...(l.discount_cents > 0 ? { applied_discounts: [{ discount_uid: `d${i}` }] } : {}),
      }));
      const discounts = items.flatMap((l, i) => (l.discount_cents > 0
        ? [{ uid: `d${i}`, name: "Discount", amount_money: money(l.discount_cents), scope: "LINE_ITEM" }] : []));
      const made = await sq.call<{ order?: { id: string } }>("POST", "/v2/orders", {
        idempotency_key: crypto.randomUUID(),
        order: {
          location_id: sq.locationId, customer_id: squareCustomer, reference_id: `SeneServe #${order.number}`,
          line_items: lines, discounts: discounts.length ? discounts : undefined,
          service_charges: order.shipping_cents > 0
            ? [{ name: "Shipping", amount_money: money(order.shipping_cents), calculation_phase: "TOTAL_PHASE" }] : undefined,
        },
      });
      await ctx.db.run("UPDATE orders SET square_order_id = ?3 WHERE distributor_id = ?1 AND id = ?2", order.id, made.order!.id);
      return made.order!.id;
    };
    let squareOrder = order.square_order_id ?? await makeSquareOrder();

    // 3. Is there already an invoice on this order from an earlier try? Square allows only one per order.
    let existing: Inv | null = null;
    if (order.square_invoice_id) {
      existing = (await sq.call<{ invoice?: Inv }>("GET", `/v2/invoices/${encodeURIComponent(order.square_invoice_id)}`).catch(() => ({ invoice: undefined }))).invoice ?? null;
    } else {
      const found = await sq.call<{ invoices?: Inv[] }>("POST", "/v2/invoices/search", {
        query: { filter: { location_ids: [sq.locationId], customer_ids: [squareCustomer] }, sort: { field: "INVOICE_SORT_DATE", order: "DESC" } },
        limit: 100,
      }).catch(() => ({ invoices: [] as Inv[] }));
      existing = found.invoices?.find((i) => i.order_id === squareOrder) ?? null;
    }
    const saveInvoice = (id: string | null, url: string | null) => ctx.db.run(
      "UPDATE orders SET square_invoice_id = ?3, square_invoice_url = ?4 WHERE distributor_id = ?1 AND id = ?2", order.id, id, url,
    );
    if (existing) {
      if (existing.status === "DRAFT") {
        // A draft keeps the contact details from when it was made, so start it fresh.
        // Square cancels the order along with a deleted draft, so a fresh order follows below.
        await sq.call("DELETE", `/v2/invoices/${encodeURIComponent(existing.id)}?version=${existing.version}`).catch(() => null);
        await saveInvoice(null, null);
      } else if (["UNPAID", "SCHEDULED", "PARTIALLY_PAID", "PAID"].includes(existing.status ?? "") && existing.public_url) {
        // An earlier try got as far as publishing. Use that invoice, and email it now if she asked.
        let emailedTo: string | null = existing.delivery_method === "EMAIL" ? email : null;
        if (byEmail && !emailedTo && existing.status !== "PAID") { await emailPublished(sq, existing.id); emailedTo = email; }
        await ctx.db.run(
          `UPDATE orders SET square_invoice_id = ?3, square_invoice_url = ?4, payment = 'square_invoice',
                  messaged_at = COALESCE(messaged_at, ?5), invoiced_at = COALESCE(invoiced_at, ?5),
                  paid_at = CASE WHEN ?6 THEN COALESCE(paid_at, ?5) ELSE paid_at END,
                  square_invoice_emailed_to = COALESCE(?7, square_invoice_emailed_to), updated_at = datetime('now')
            WHERE distributor_id = ?1 AND id = ?2`,
          order.id, existing.id, existing.public_url, s.today, existing.status === "PAID" ? 1 : 0, emailedTo,
        );
        return json({ url: existing.public_url, emailed_to: emailedTo });
      } else {
        // Canceled or failed: that Square order can't take a new invoice, so make a fresh one.
        await saveInvoice(null, null);
        squareOrder = await makeSquareOrder();
      }
    }

    // Square only invoices an OPEN order. If ours was canceled (a removed draft cancels it), make a new one.
    const current = await sq.call<{ order?: { state?: string } }>("GET", `/v2/orders/${encodeURIComponent(squareOrder)}`)
      .catch(() => ({ order: undefined }));
    if (current.order?.state !== "OPEN") squareOrder = await makeSquareOrder();

    // 4. The invoice. Square emails it to her, or she shares the link herself and Square stays quiet.
    const days = Math.min(30, Math.max(0, Math.round(Number(due_days ?? 3))));
    const created = await sq.call<{ invoice?: Inv }>("POST", "/v2/invoices", {
      idempotency_key: crypto.randomUUID(),
      invoice: {
        location_id: sq.locationId, order_id: squareOrder, primary_recipient: { customer_id: squareCustomer },
        delivery_method: byEmail ? "EMAIL" : "SHARE_MANUALLY", title: `Order #${order.number}`,
        payment_requests: [{ request_type: "BALANCE", due_date: addDays(s.today, days) }],
        accepted_payment_methods: { card: true, square_gift_card: false, bank_account: false, buy_now_pay_later: false, cash_app_pay: true },
      },
    });
    const inv = created.invoice!;
    await saveInvoice(inv.id, null); // remembered right away, so a later try never makes a second one
    let published: { invoice?: Inv };
    try {
      published = await sq.call<{ invoice?: Inv }>("POST", `/v2/invoices/${inv.id}/publish`, {
        version: inv.version, idempotency_key: crypto.randomUUID(),
      });
    } catch (err) {
      // Leave nothing half-made behind: remove the draft so the next try starts clean.
      await sq.call("DELETE", `/v2/invoices/${encodeURIComponent(inv.id)}?version=${inv.version}`).catch(() => null);
      await saveInvoice(null, null);
      throw err; // the next try sees the canceled order and makes a fresh one
    }
    const url = published.invoice?.public_url ?? null;
    const emailedTo = byEmail ? email : null;
    await ctx.db.run(
      `UPDATE orders SET square_invoice_id = ?3, square_invoice_url = ?4, payment = 'square_invoice', square_invoice_emailed_to = ?6,
              messaged_at = COALESCE(messaged_at, ?5), invoiced_at = COALESCE(invoiced_at, ?5), updated_at = datetime('now')
        WHERE distributor_id = ?1 AND id = ?2`,
      order.id, inv.id, url, s.today, emailedTo,
    );
    return json({ url, emailed_to: emailedTo });
  } catch (err) {
    if (err instanceof SquareError) {
      console.error("square invoice", err.status, err.code, err.detail);
      throw new HttpError(502, `Square couldn't make the invoice: ${err.detail}`);
    }
    throw err;
  }
});

// POST /api/orders/:id/invoice/email  { email? }
// The invoice was made as a link. Have Square email it to her as well.
route("POST", "/api/orders/:id/invoice/email", async (ctx) => {
  const body = await readJson<{ email?: string }>(ctx.request);
  const sq = await Square.for(ctx.env, ctx.db);
  if (!sq || sq.conn.status !== "connected") throw new HttpError(409, "Connect Square first, under More, then Square Sync.");
  const order = await ctx.db.first<{ id: string; customer_id: string; paid_at: string | null; square_invoice_id: string | null }>(
    "SELECT id, customer_id, paid_at, square_invoice_id FROM orders WHERE distributor_id = ?1 AND id = ?2", ctx.params.id,
  );
  if (!order) throw new HttpError(404, "We couldn't find that order.");
  if (order.paid_at) throw new HttpError(400, "This order is already paid.");
  if (!order.square_invoice_id) throw new HttpError(400, "Make the invoice first.");
  const customer = await ctx.db.first<CustomerRow>(
    "SELECT id, first_name, last_name, email, phone, square_customer_id FROM customers WHERE distributor_id = ?1 AND id = ?2", order.customer_id,
  );
  if (!customer) throw new HttpError(400, "This order needs a customer first.");
  const typed = body.email?.trim() || null;
  if (typed && !emailOk(typed)) throw new HttpError(400, "That email doesn't look quite right. Please check it.");
  if (typed) {
    await ctx.db.run("UPDATE customers SET email = ?3, updated_at = datetime('now') WHERE distributor_id = ?1 AND id = ?2", customer.id, typed);
    customer.email = typed;
  }
  const email = emailOk(customer.email) ? customer.email!.trim() : null;
  if (!email) throw new HttpError(400, `Square needs ${customer.first_name}'s email to send the invoice. Add it above and try again.`);
  try {
    // Square emails the address on her Square customer record, so make sure it's there.
    if (customer.square_customer_id) {
      await sq.call("PUT", `/v2/customers/${encodeURIComponent(customer.square_customer_id)}`, { email_address: email });
    }
    await emailPublished(sq, order.square_invoice_id);
  } catch (err) {
    if (err instanceof SquareError) {
      console.error("square invoice email", err.status, err.code, err.detail);
      throw new HttpError(502, `Square couldn't email the invoice: ${err.detail} You can still copy the link and send it yourself.`);
    }
    throw err;
  }
  await ctx.db.run(
    "UPDATE orders SET square_invoice_emailed_to = ?3, updated_at = datetime('now') WHERE distributor_id = ?1 AND id = ?2", order.id, email,
  );
  return json({ emailed_to: email });
});
