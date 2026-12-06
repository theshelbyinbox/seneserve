// Profile photos: a small square JPEG made in the browser, kept in D1 and served from /api/photos/:id.
import { route, readJson, type Ctx } from "./router";
import { json, HttpError } from "./http";
import { newId } from "./db";

const MAX_BYTES = 300_000;

function parseImage(data: unknown, maxBytes = MAX_BYTES) {
  const m = typeof data === "string" ? data.match(/^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/) : null;
  if (!m) throw new HttpError(400, "That photo didn't come through. Please try another one.");
  if (m[2].length * 0.75 > maxBytes) throw new HttpError(400, "That photo is too big. Please try another one.");
  return { type: m[1], base64: m[2] };
}

/** Saves the new photo, removes the old one, and returns the new URL. */
export async function replacePhoto(ctx: Ctx, oldUrl: string | null, data: unknown, setUrl: (url: string) => D1PreparedStatement, maxBytes = MAX_BYTES) {
  const img = parseImage(data, maxBytes);
  const id = newId();
  const url = `/api/photos/${id}`;
  const st = [
    ctx.db.prepare("INSERT INTO photos (distributor_id, id, content_type, data) VALUES (?1, ?2, ?3, ?4)", id, img.type, img.base64),
    setUrl(url),
  ];
  const old = oldUrl?.match(/^\/api\/photos\/([\w-]+)$/)?.[1];
  if (old) st.push(ctx.db.prepare("DELETE FROM photos WHERE distributor_id = ?1 AND id = ?2", old));
  await ctx.db.batch(st);
  return url;
}

export async function removePhoto(ctx: Ctx, oldUrl: string | null, clear: D1PreparedStatement) {
  const old = oldUrl?.match(/^\/api\/photos\/([\w-]+)$/)?.[1];
  const st = [clear];
  if (old) st.push(ctx.db.prepare("DELETE FROM photos WHERE distributor_id = ?1 AND id = ?2", old));
  await ctx.db.batch(st);
}

// GET /api/photos/:id
route("GET", "/api/photos/:id", async (ctx) => {
  const p = await ctx.db.first<{ content_type: string; data: string }>(
    "SELECT content_type, data FROM photos WHERE distributor_id = ?1 AND id = ?2", ctx.params.id,
  );
  if (!p) return new Response("Not found", { status: 404 });
  const bytes = Uint8Array.from(atob(p.data), (c) => c.charCodeAt(0));
  // Each upload gets a new id, so the browser can keep it for good.
  return new Response(bytes, { headers: { "content-type": p.content_type, "cache-control": "private, max-age=31536000, immutable" } });
});

const customerPhotoUrl = async (ctx: Ctx) => {
  const c = await ctx.db.first<{ photo_url: string | null }>(
    "SELECT photo_url FROM customers WHERE distributor_id = ?1 AND id = ?2", ctx.params.id,
  );
  if (!c) throw new HttpError(404, "We couldn't find that customer.");
  return c.photo_url;
};

// PUT /api/customers/:id/photo  { data: "data:image/jpeg;base64,..." }
route("PUT", "/api/customers/:id/photo", async (ctx) => {
  const { data } = await readJson<{ data?: string }>(ctx.request);
  const url = await replacePhoto(ctx, await customerPhotoUrl(ctx), data, (u) =>
    ctx.db.prepare("UPDATE customers SET photo_url = ?3, updated_at = datetime('now') WHERE distributor_id = ?1 AND id = ?2", ctx.params.id, u));
  return json({ photo_url: url });
});

// DELETE /api/customers/:id/photo
route("DELETE", "/api/customers/:id/photo", async (ctx) => {
  await removePhoto(ctx, await customerPhotoUrl(ctx),
    ctx.db.prepare("UPDATE customers SET photo_url = NULL, updated_at = datetime('now') WHERE distributor_id = ?1 AND id = ?2", ctx.params.id));
  return json({ ok: true });
});

const myPhotoUrl = async (ctx: Ctx) =>
  (await ctx.db.first<{ photo_url: string | null }>("SELECT photo_url FROM distributors WHERE id = ?1"))?.photo_url ?? null;

// PUT /api/me/photo  and  DELETE /api/me/photo  (her own picture, shown in the menu and Settings)
route("PUT", "/api/me/photo", async (ctx) => {
  const { data } = await readJson<{ data?: string }>(ctx.request);
  const url = await replacePhoto(ctx, await myPhotoUrl(ctx), data, (u) =>
    ctx.db.prepare("UPDATE distributors SET photo_url = ?2 WHERE id = ?1", u));
  return json({ photo_url: url });
});
route("DELETE", "/api/me/photo", async (ctx) => {
  await removePhoto(ctx, await myPhotoUrl(ctx), ctx.db.prepare("UPDATE distributors SET photo_url = NULL WHERE id = ?1"));
  return json({ ok: true });
});
