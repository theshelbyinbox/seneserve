// Connect Square, see the connection, and disconnect.
import { route } from "../router";
import { json, HttpError } from "../http";
import { seal } from "./crypto";
import { SCOPES, SQUARE_VERSION, squareBase, squareReady, tokenRequest, SquareError, Square } from "./client";
import { RESOURCES } from "./sync";

const back = (url: URL, query: string) => Response.redirect(`${url.origin}/square?${query}`, 302);

// GET /api/square/status
route("GET", "/api/square/status", async (ctx) => {
  const [conn, sync] = await Promise.all([
    ctx.db.first<{ environment: string; merchant_id: string; location_id: string | null; status: string; connected_at: string }>(
      "SELECT environment, merchant_id, location_id, status, connected_at FROM square_connections WHERE distributor_id = ?1",
    ),
    ctx.db.all<{ resource: string; cursor: string | null; synced_through: string | null; last_error: string | null }>(
      "SELECT resource, cursor, synced_through, last_error FROM sync_state WHERE distributor_id = ?1",
    ),
  ]);
  return json({
    ready: squareReady(ctx.env),
    environment: ctx.env.SQUARE_ENV === "production" ? "production" : "sandbox",
    connection: conn,
    resources: RESOURCES.map((r) => {
      const s = sync.find((x) => x.resource === r);
      return { resource: r, synced_through: s?.synced_through ?? null, in_progress: !!s?.cursor, last_error: s?.last_error ?? null };
    }),
  });
});

// GET /api/square/connect  sends the browser to Square's "Allow SeneServe?" page
route("GET", "/api/square/connect", async (ctx) => {
  if (!squareReady(ctx.env)) return back(ctx.url, "error=setup");
  const state = crypto.randomUUID();
  await ctx.db.run("DELETE FROM oauth_states WHERE distributor_id = ?1 AND created_at < datetime('now', '-1 hour')");
  await ctx.db.run("INSERT INTO oauth_states (distributor_id, state) VALUES (?1, ?2)", state);
  const q = new URLSearchParams({ client_id: ctx.env.SQUARE_APP_ID!, scope: SCOPES.join(" "), state });
  if (ctx.env.SQUARE_ENV === "production") q.set("session", "false");
  return Response.redirect(`${squareBase(ctx.env)}/oauth2/authorize?${q}`, 302);
});

// GET /api/square/callback  Square sends the browser back here
route("GET", "/api/square/callback", async (ctx) => {
  const code = ctx.url.searchParams.get("code");
  const state = ctx.url.searchParams.get("state") ?? "";
  if (ctx.url.searchParams.get("error")) return back(ctx.url, "error=declined");
  const ok = await ctx.db.first(
    "SELECT 1 AS yes FROM oauth_states WHERE distributor_id = ?1 AND state = ?2 AND created_at > datetime('now', '-15 minutes')", state,
  );
  await ctx.db.run("DELETE FROM oauth_states WHERE distributor_id = ?1 AND state = ?2", state);
  if (!ok || !code) return back(ctx.url, "error=expired");

  let t;
  try {
    t = await tokenRequest(ctx.env, { grant_type: "authorization_code", code });
  } catch (err) {
    console.error("square token", err instanceof SquareError ? `${err.status} ${err.code} ${err.detail}` : err);
    return back(ctx.url, "error=token");
  }

  // Someone else's SeneServe already linked to this Square account?
  const taken = await ctx.env.DB.prepare("SELECT distributor_id FROM square_connections WHERE merchant_id = ?1")
    .bind(t.merchant_id).first<{ distributor_id: string }>();
  if (taken && taken.distributor_id !== ctx.db.distributorId) return back(ctx.url, "error=taken");

  const loc = await fetch(`${squareBase(ctx.env)}/v2/locations/main`, {
    headers: { Authorization: `Bearer ${t.access_token}`, "Square-Version": SQUARE_VERSION },
  }).then((r) => r.json() as Promise<{ location?: { id: string } }>).catch(() => ({ location: undefined }));

  await ctx.db.batch([
    ctx.db.prepare(
      `INSERT INTO square_connections (distributor_id, environment, merchant_id, location_id, access_token_enc, refresh_token_enc, expires_at, scopes, status)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, 'connected')
       ON CONFLICT (distributor_id) DO UPDATE SET environment = ?2, merchant_id = ?3, location_id = ?4, access_token_enc = ?5,
         refresh_token_enc = ?6, expires_at = ?7, scopes = ?8, status = 'connected', connected_at = datetime('now')`,
      ctx.env.SQUARE_ENV === "production" ? "production" : "sandbox", t.merchant_id, loc.location?.id ?? null,
      await seal(ctx.env, t.access_token), await seal(ctx.env, t.refresh_token ?? ""), t.expires_at, SCOPES.join(" "),
    ),
    ctx.db.prepare("DELETE FROM sync_state WHERE distributor_id = ?1"),
  ]);
  return back(ctx.url, "connected=1");
});

// POST /api/square/disconnect
route("POST", "/api/square/disconnect", async (ctx) => {
  const sq = await Square.for(ctx.env, ctx.db);
  if (!sq) throw new HttpError(404, "Square isn't connected.");
  try {
    await fetch(`${squareBase(ctx.env)}/oauth2/revoke`, {
      method: "POST",
      headers: { Authorization: `Client ${ctx.env.SQUARE_APP_SECRET}`, "Content-Type": "application/json", "Square-Version": SQUARE_VERSION },
      body: JSON.stringify({ client_id: ctx.env.SQUARE_APP_ID, merchant_id: sq.conn.merchant_id }),
    });
  } catch (err) { console.error("square revoke", err); }
  await ctx.db.batch([
    ctx.db.prepare("DELETE FROM square_connections WHERE distributor_id = ?1"),
    ctx.db.prepare("DELETE FROM sync_state WHERE distributor_id = ?1"),
  ]);
  return json({ ok: true });
});
