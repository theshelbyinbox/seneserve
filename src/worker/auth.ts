// Sign-in lives in this one file so it can be swapped later
// (for example, to built-in email codes) without touching the rest of the app.
import type { Env, Member } from "./env";
import { HttpError } from "./http";

type Jwk = JsonWebKey & { kid: string };
let certCache: { keys: Jwk[]; fetchedAt: number } | null = null;

/** Works out who is signed in, and which distributor's data they may see. */
export async function whoIsThis(request: Request, env: Env, ctx?: ExecutionContext): Promise<Member> {
  const email = await signedInEmail(request, env, ctx);
  const row = await env.DB.prepare(
    "SELECT id, distributor_id, email, role FROM members WHERE email = ?1 COLLATE NOCASE",
  )
    .bind(email)
    .first<{ id: string; distributor_id: string; email: string; role: string }>();
  if (!row) throw new HttpError(403, "This email isn't set up in SeneServe yet.");
  return { memberId: row.id, distributorId: row.distributor_id, email: row.email, role: row.role };
}

async function signedInEmail(request: Request, env: Env, ctx?: ExecutionContext): Promise<string> {
  // Local dev: wrangler dev has no Access in front, so .dev.vars names the email.
  // Only honoured on localhost so it can never open the live site.
  // Also refused when the request came through a tunnel or proxy (they add the visitor's address),
  // so sharing a local copy through something like a quick tunnel can't sign anyone in.
  const host = new URL(request.url).hostname;
  const local = (ip: string | null) => !ip || ip.split(",").every((a) => ["127.0.0.1", "::1", "localhost"].includes(a.trim()));
  if (env.DEV_AUTH_EMAIL && (host === "localhost" || host === "127.0.0.1")
      && local(request.headers.get("Cf-Connecting-IP")) && local(request.headers.get("X-Forwarded-For"))) {
    return env.DEV_AUTH_EMAIL;
  }

  // Live: Cloudflare Access is switched on for this Worker (Workers & Pages > seneserve > Access).
  // Cloudflare checks the sign-in before the request reaches us and hands over who it is here.
  if (ctx?.access && (!env.ACCESS_AUD || ctx.access.aud === env.ACCESS_AUD)) {
    const who = await ctx.access.getIdentity().catch(() => undefined);
    if (typeof who?.email === "string" && who.email) return who.email;
  }

  // Otherwise check the signed token Access adds to every request ourselves.
  // Needs ACCESS_TEAM_DOMAIN and ACCESS_AUD. Without Access in front, nothing gets in.
  const token = request.headers.get("Cf-Access-Jwt-Assertion");
  if (!token || !env.ACCESS_TEAM_DOMAIN || !env.ACCESS_AUD) {
    // Open mode, for a short public review only: anyone without a sign-in is treated as this member.
    // Off unless the deploy sets it (npm run deploy:open); a normal deploy turns it off again.
    if (env.OPEN_AS_EMAIL) return env.OPEN_AS_EMAIL;
    throw new HttpError(401, "Please sign in.");
  }
  const claims = await verifyAccessJwt(token, env);
  if (typeof claims.email !== "string") throw new HttpError(401, "Please sign in.");
  return claims.email;
}

async function verifyAccessJwt(token: string, env: Env): Promise<Record<string, unknown>> {
  const [h, p, s] = token.split(".");
  if (!h || !p || !s) throw new HttpError(401, "Please sign in.");
  const header = JSON.parse(b64urlText(h)) as { kid?: string; alg?: string };
  const claims = JSON.parse(b64urlText(p)) as Record<string, unknown>;
  if (header.alg !== "RS256") throw new HttpError(401, "Please sign in.");

  const jwk = await findKey(env, header.kid ?? "");
  const key = await crypto.subtle.importKey(
    "jwk", jwk, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"],
  );
  const ok = await crypto.subtle.verify(
    "RSASSA-PKCS1-v1_5", key, b64urlBytes(s), new TextEncoder().encode(`${h}.${p}`),
  );
  if (!ok) throw new HttpError(401, "Please sign in.");

  const now = Math.floor(Date.now() / 1000);
  const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (!aud.includes(env.ACCESS_AUD)) throw new HttpError(401, "Please sign in.");
  if (typeof claims.exp !== "number" || claims.exp < now) throw new HttpError(401, "Please sign in again.");
  if (claims.iss !== `https://${env.ACCESS_TEAM_DOMAIN}`) throw new HttpError(401, "Please sign in.");
  return claims;
}

async function findKey(env: Env, kid: string): Promise<Jwk> {
  const fresh = certCache && Date.now() - certCache.fetchedAt < 3600_000;
  let key = fresh ? certCache!.keys.find((k) => k.kid === kid) : undefined;
  if (!key) {
    const res = await fetch(`https://${env.ACCESS_TEAM_DOMAIN}/cdn-cgi/access/certs`);
    const body = (await res.json()) as { keys: Jwk[] };
    certCache = { keys: body.keys, fetchedAt: Date.now() };
    key = body.keys.find((k) => k.kid === kid);
  }
  if (!key) throw new HttpError(401, "Please sign in.");
  return key;
}

function b64urlBytes(s: string): Uint8Array {
  const b64 = s.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(s.length / 4) * 4, "=");
  return Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
}
function b64urlText(s: string): string {
  return new TextDecoder().decode(b64urlBytes(s));
}
