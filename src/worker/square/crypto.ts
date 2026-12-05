// Square tokens are stored encrypted (AES-GCM). The key lives only in the TOKEN_KEY secret.
import type { Env } from "../env";

const b64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));
const unb64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

async function key(env: Env) {
  if (!env.TOKEN_KEY) throw new Error("TOKEN_KEY is not set");
  const raw = unb64(env.TOKEN_KEY);
  if (raw.length !== 32) throw new Error("TOKEN_KEY must be 32 bytes, base64");
  return crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]);
}

export async function seal(env: Env, plain: string): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const out = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await key(env), new TextEncoder().encode(plain));
  return `${b64(iv)}.${b64(new Uint8Array(out))}`;
}

export async function open(env: Env, sealed: string): Promise<string> {
  const [iv, data] = sealed.split(".");
  const out = await crypto.subtle.decrypt({ name: "AES-GCM", iv: unb64(iv) }, await key(env), unb64(data));
  return new TextDecoder().decode(out);
}

/** Square webhook check: base64 HMAC-SHA256 of notification URL + raw body. */
export async function squareSignatureOk(env: Env, body: string, signature: string | null): Promise<boolean> {
  if (!env.SQUARE_WEBHOOK_KEY || !env.SQUARE_WEBHOOK_URL || !signature) return false;
  const k = await crypto.subtle.importKey("raw", new TextEncoder().encode(env.SQUARE_WEBHOOK_KEY),
    { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", k, new TextEncoder().encode(env.SQUARE_WEBHOOK_URL + body)));
  const expected = b64(mac);
  if (expected.length !== signature.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i++) diff |= expected.charCodeAt(i) ^ signature.charCodeAt(i);
  return diff === 0;
}
