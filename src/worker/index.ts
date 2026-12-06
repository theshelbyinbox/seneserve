import type { Env } from "./env";
import { json, HttpError } from "./http";
import { whoIsThis } from "./auth";
import { Scoped } from "./db";
import { route, match } from "./router";
import "./customers";
import "./photos";
import "./catalog";
import "./orders";
import "./care";
import "./rewards";
import "./imports";
import "./senegence";
import "./goals";
import "./money";
import "./frontload";
import "./power-hour";
import "./square/connect";
import "./square/sync";
import "./square/invoice";
import { handleWebhook, runCatchUp } from "./square/background";
import { handleExport } from "./backup";

route("GET", "/api/me", async ({ db, member }) => {
  const d = await db.first<{ display_name: string; business_name: string | null; photo_url: string | null; timezone: string }>(
    "SELECT display_name, business_name, photo_url, timezone FROM distributors WHERE id = ?1",
  );
  return json({ email: member.email, role: member.role, distributor: d });
});

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    if (!url.pathname.startsWith("/api/")) return env.ASSETS.fetch(request);

    try {
      if (url.pathname === "/api/health") return json({ ok: true });
      // Square signs its webhooks itself; there's no signed-in person here.
      if (url.pathname === "/api/square/webhook" && request.method === "POST") return await handleWebhook(request, env);
      // The Google Sheet backup signs in with its own backup key.
      if (url.pathname === "/api/export" && request.method === "GET") return await handleExport(request, env);

      const found = match(request.method, url.pathname);
      if (!found) return json({ error: "Not found" }, 404);

      if (request.method !== "GET" && request.method !== "HEAD") {
        // Only accept writes from our own pages.
        const origin = request.headers.get("Origin");
        if (origin && origin !== url.origin) throw new HttpError(403, "That request came from somewhere else.");
      }

      const member = await whoIsThis(request, env, ctx);
      const db = Scoped.for(env.DB, member);
      return await found.handler({ request, env, member, db, params: found.params, url });
    } catch (err) {
      if (err instanceof HttpError) return json({ error: err.message }, err.status);
      console.error(err);
      return json({ error: "Something went wrong on our side. Please try again." }, 500);
    }
  },

  async scheduled(_event, env, ctx) {
    ctx.waitUntil(runCatchUp(env));
  },
} satisfies ExportedHandler<Env>;
