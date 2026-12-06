export interface Env {
  DB: D1Database;
  ASSETS: Fetcher;
  ACCESS_TEAM_DOMAIN: string; // e.g. "yourteam.cloudflareaccess.com"
  ACCESS_AUD: string;         // Access application audience tag
  DEV_AUTH_EMAIL?: string;    // local dev only, from .dev.vars
  OPEN_AS_EMAIL?: string;     // open mode: visitors with no sign-in act as this member (deploy:open only)
  // Square (secrets live in .dev.vars locally and in Worker secrets once deployed)
  SQUARE_ENV?: string;         // "sandbox" (default) or "production"
  SQUARE_APP_ID?: string;
  SQUARE_APP_SECRET?: string;
  SQUARE_WEBHOOK_KEY?: string; // signature key from the Square webhook subscription
  SQUARE_WEBHOOK_URL?: string; // the exact notification URL given to Square
  SQUARE_BASE_URL?: string;    // tests only: a local stand-in for Square (localhost URLs only)
  TOKEN_KEY?: string;          // 32 random bytes, base64: encrypts Square tokens at rest
}

export interface Member {
  memberId: string;
  distributorId: string;
  email: string;
  role: string;
}
