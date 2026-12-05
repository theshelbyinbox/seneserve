export interface Env {
  DB: D1Database;
  ASSETS: Fetcher;
  ACCESS_TEAM_DOMAIN: string; // e.g. "yourteam.cloudflareaccess.com"
  ACCESS_AUD: string;         // Access application audience tag
  DEV_AUTH_EMAIL?: string;    // local dev only, from .dev.vars
}

export interface Member {
  memberId: string;
  distributorId: string;
  email: string;
  role: string;
}
