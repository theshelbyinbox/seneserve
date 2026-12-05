// Work Square starts on its own: webhooks (right away) and the nightly catch-up (cron).
// Neither has a signed-in person, so each acts as the distributor that owns the Square account.
import type { Env } from "../env";
import type { Ctx } from "../router";
import { Scoped } from "../db";
import { json } from "../http";
import { loadSettings } from "../settings";
import { squareSignatureOk } from "./crypto";
import { Square, squareReady } from "./client";
import { RESOURCES, syncStep, applySquareOrder, markInvoicePaid, type SqOrder } from "./sync";

function systemCtx(env: Env, request: Request, distributorId: string): Ctx {
  const member = { memberId: "square", distributorId, email: "square", role: "system" };
  return { request, env, member, db: Scoped.for(env.DB, member), params: {}, url: new URL(request.url) };
}

interface SquareEvent {
  merchant_id?: string; type?: string; event_id?: string;
  data?: { id?: string; object?: Record<string, any> };
}

/** POST /api/square/webhook  (signed by Square, not by Cloudflare Access) */
export async function handleWebhook(request: Request, env: Env): Promise<Response> {
  const raw = await request.text();
  if (!(await squareSignatureOk(env, raw, request.headers.get("x-square-hmacsha256-signature")))) {
    return json({ error: "Signature didn't match" }, 403);
  }
  let ev: SquareEvent;
  try { ev = JSON.parse(raw) as SquareEvent; } catch { return json({ ok: true }); }
  if (!ev.event_id || !ev.type || !ev.merchant_id) return json({ ok: true });

  const owner = await env.DB.prepare("SELECT distributor_id FROM square_connections WHERE merchant_id = ?1")
    .bind(ev.merchant_id).first<{ distributor_id: string }>();
  // Each event is applied once, even when Square sends it again.
  const fresh = await env.DB.prepare("INSERT OR IGNORE INTO webhook_events (event_id, distributor_id, type) VALUES (?1, ?2, ?3)")
    .bind(ev.event_id, owner?.distributor_id ?? null, ev.type).run();
  if (!fresh.meta.changes || !owner) return json({ ok: true });

  let error: string | null = null;
  try {
    const ctx = systemCtx(env, request, owner.distributor_id);
    await applyEvent(ctx, ev);
  } catch (err) {
    error = (err instanceof Error ? err.message : String(err)).slice(0, 300);
    console.error("square webhook", ev.type, err);
  }
  await env.DB.prepare("UPDATE webhook_events SET processed_at = datetime('now'), error = ?2 WHERE event_id = ?1")
    .bind(ev.event_id, error).run();
  return json({ ok: true });
}

async function applyEvent(ctx: Ctx, ev: SquareEvent) {
  const obj = ev.data?.object ?? {};
  if (ev.type === "oauth.authorization.revoked") {
    await ctx.db.run("UPDATE square_connections SET status = 'revoked' WHERE distributor_id = ?1");
    return;
  }
  const sq = await Square.for(ctx.env, ctx.db);
  if (!sq || sq.conn.status !== "connected") return;
  const s = await loadSettings(ctx);

  if (ev.type === "invoice.payment_made" || ev.type === "invoice.updated") {
    const inv = obj.invoice as { id?: string; status?: string; updated_at?: string } | undefined;
    if (inv?.id && inv.status === "PAID") await markInvoicePaid(ctx, s, inv.id, inv.updated_at);
    return;
  }
  if (ev.type === "order.created" || ev.type === "order.updated") {
    const id = (obj.order_created ?? obj.order_updated)?.order_id ?? ev.data?.id;
    if (!id) return;
    const r = await sq.call<{ order?: SqOrder }>("GET", `/v2/orders/${encodeURIComponent(id)}`);
    if (r.order && (!sq.locationId || (r.order as { location_id?: string }).location_id === sq.locationId)) {
      await applySquareOrder(ctx, sq, s, r.order);
    }
    return;
  }
  if (ev.type === "customer.created" || ev.type === "customer.updated") {
    await syncStep(ctx, "customers"); // picks up anything changed since the last sync
  }
}

/**
 * Nightly catch-up, every 15 minutes between 1 and 5 AM (UTC). Each run takes one page for each
 * connected distributor: finishing a part that's mid-way first, then any part not synced in 20 hours.
 */
export async function runCatchUp(env: Env) {
  if (!squareReady(env)) return;
  const rows = await env.DB.prepare("SELECT distributor_id FROM square_connections WHERE status = 'connected'").all<{ distributor_id: string }>();
  const request = new Request("https://seneserve.internal/cron");
  const stale = new Date(Date.now() - 20 * 3600_000).toISOString();
  for (const { distributor_id } of rows.results) {
    const ctx = systemCtx(env, request, distributor_id);
    try {
      const state = await ctx.db.all<{ resource: string; cursor: string | null; synced_through: string | null }>(
        "SELECT resource, cursor, synced_through FROM sync_state WHERE distributor_id = ?1",
      );
      const pick = RESOURCES.find((r) => state.find((x) => x.resource === r)?.cursor)
        ?? RESOURCES.find((r) => { const x = state.find((y) => y.resource === r); return !x?.synced_through || x.synced_through < stale; });
      if (pick) await syncStep(ctx, pick);
    } catch (err) {
      console.error("square catch-up", distributor_id, err);
    }
  }
}
