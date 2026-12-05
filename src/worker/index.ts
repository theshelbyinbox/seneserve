import type { Env } from "./env";
import { json, HttpError } from "./http";
import { whoIsThis } from "./auth";
import { Scoped } from "./db";

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (!url.pathname.startsWith("/api/")) return env.ASSETS.fetch(request);

    try {
      if (url.pathname === "/api/health") return json({ ok: true });

      const member = await whoIsThis(request, env);
      const db = Scoped.for(env.DB, member);

      if (url.pathname === "/api/me" && request.method === "GET") {
        const d = await db.first<{ display_name: string; business_name: string | null; photo_url: string | null; timezone: string }>(
          "SELECT display_name, business_name, photo_url, timezone FROM distributors WHERE id = ?1",
        );
        return json({ email: member.email, role: member.role, distributor: d });
      }

      return json({ error: "Not found" }, 404);
    } catch (err) {
      if (err instanceof HttpError) return json({ error: err.message }, err.status);
      console.error(err);
      return json({ error: "Something went wrong on our side. Please try again." }, 500);
    }
  },
} satisfies ExportedHandler<Env>;
