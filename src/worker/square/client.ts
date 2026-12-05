// Talking to Square for one distributor: picks Sandbox or live, keeps the access token fresh.
import type { Env } from "../env";
import type { Scoped } from "../db";
import { HttpError } from "../http";
import { seal, open } from "./crypto";

export const SQUARE_VERSION = "2026-09-16";
export const SCOPES = [
  "MERCHANT_PROFILE_READ", "CUSTOMERS_READ", "CUSTOMERS_WRITE", "ITEMS_READ",
  "ORDERS_READ", "ORDERS_WRITE", "INVOICES_READ", "INVOICES_WRITE", "PAYMENTS_READ",
];

export const squareBase = (env: Env) =>
  // A local stand-in for Square, used only by the automated tests.
  env.SQUARE_BASE_URL && /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(env.SQUARE_BASE_URL) ? env.SQUARE_BASE_URL
  : env.SQUARE_ENV === "production" ? "https://connect.squareup.com" : "https://connect.squareupsandbox.com";

export function squareReady(env: Env) {
  return !!(env.SQUARE_APP_ID && env.SQUARE_APP_SECRET && env.TOKEN_KEY);
}

export interface Connection {
  merchant_id: string;
  location_id: string | null;
  access_token_enc: string;
  refresh_token_enc: string;
  expires_at: string;
  status: string;
}

export class SquareError extends Error {
  constructor(public status: number, public detail: string, public code?: string) {
    super(detail);
  }
}

/** Calls Square's token endpoint (new connection or refresh). */
export async function tokenRequest(env: Env, body: Record<string, string>) {
  const res = await fetch(`${squareBase(env)}/oauth2/token`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "Square-Version": SQUARE_VERSION },
    body: JSON.stringify({ client_id: env.SQUARE_APP_ID, client_secret: env.SQUARE_APP_SECRET, ...body }),
  });
  const data = (await res.json().catch(() => ({}))) as {
    access_token?: string; refresh_token?: string; expires_at?: string; merchant_id?: string;
    errors?: { detail?: string; code?: string }[];
  };
  if (!res.ok || !data.access_token) {
    throw new SquareError(res.status, data.errors?.[0]?.detail ?? "Square didn't accept the connection.", data.errors?.[0]?.code);
  }
  return data as { access_token: string; refresh_token?: string; expires_at: string; merchant_id: string };
}

export class Square {
  private token: string | null = null;
  constructor(private env: Env, private db: Scoped, public conn: Connection) {}

  static async for(env: Env, db: Scoped): Promise<Square | null> {
    const conn = await db.first<Connection>(
      `SELECT merchant_id, location_id, access_token_enc, refresh_token_enc, expires_at, status
         FROM square_connections WHERE distributor_id = ?1`,
    );
    return conn ? new Square(env, db, conn) : null;
  }

  get locationId() { return this.conn.location_id; }

  /** The access token, refreshed when it has less than a week left (Square's last 30 days). */
  async accessToken(): Promise<string> {
    if (this.token) return this.token;
    const soon = new Date(Date.now() + 7 * 86400_000).toISOString();
    if (this.conn.expires_at > soon) return (this.token = await open(this.env, this.conn.access_token_enc));
    try {
      const t = await tokenRequest(this.env, { grant_type: "refresh_token", refresh_token: await open(this.env, this.conn.refresh_token_enc) });
      const access = await seal(this.env, t.access_token);
      const refresh = t.refresh_token ? await seal(this.env, t.refresh_token) : this.conn.refresh_token_enc;
      await this.db.run(
        `UPDATE square_connections SET access_token_enc = ?2, refresh_token_enc = ?3, expires_at = ?4,
                status = 'connected', refreshed_at = datetime('now') WHERE distributor_id = ?1`,
        access, refresh, t.expires_at,
      );
      Object.assign(this.conn, { access_token_enc: access, refresh_token_enc: refresh, expires_at: t.expires_at, status: "connected" });
      return (this.token = t.access_token);
    } catch (err) {
      if (err instanceof SquareError && err.status >= 400 && err.status < 500) {
        await this.db.run("UPDATE square_connections SET status = 'needs_reconnect' WHERE distributor_id = ?1");
        throw new HttpError(409, "Square needs you to connect again. Open More, then Square Sync.");
      }
      throw err;
    }
  }

  async call<T = Record<string, unknown>>(method: string, path: string, body?: unknown): Promise<T> {
    const res = await fetch(`${squareBase(this.env)}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${await this.accessToken()}`,
        "Square-Version": SQUARE_VERSION,
        "Content-Type": "application/json",
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const data = (await res.json().catch(() => ({}))) as T & { errors?: { detail?: string; code?: string; category?: string }[] };
    if (!res.ok) {
      const e = data.errors?.[0];
      if (res.status === 401) {
        await this.db.run("UPDATE square_connections SET status = 'needs_reconnect' WHERE distributor_id = ?1");
        throw new HttpError(409, "Square needs you to connect again. Open More, then Square Sync.");
      }
      throw new SquareError(res.status, e?.detail ?? `Square said ${res.status}`, e?.code);
    }
    return data;
  }
}

/** Money from Square ({amount, currency}) in cents. */
export const cents = (m: { amount?: number | bigint | null } | null | undefined) => Number(m?.amount ?? 0);
