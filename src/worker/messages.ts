import type { Ctx } from "./router";

export type Templates = Record<string, string>;

const FALLBACK: Templates = {
  follow_up_1: "Hi {first_name}! Your {product} should have landed by now. How are you liking it so far?",
  follow_up_2: "Hi {first_name}! It's been about a month with your {product}. Is it still treating you well?",
  follow_up_3: "Hi {first_name}! Just thinking of you today. I hope your {product} has been lovely.",
  run_out: "Hi {first_name}! Your {product} might be getting low around now. Want me to set one aside for you?",
  win_back: "Hi {first_name}! Thinking of you today. I hope you're doing well.",
  club_earned: "Hi {first_name}! Good news: you've earned 30% off, good through {expires_on}.",
  club_expiring: "Hi {first_name}! A gentle reminder that your 30% off is good through {expires_on}.",
  restock: "Hi {first_name}! I'm placing my SeneGence order this week. If anything is running low or there's something you've been wanting to try, let me know and I'll add it for you.",
};
export const TEMPLATE_KINDS = Object.keys(FALLBACK);

export async function loadTemplates(ctx: Ctx): Promise<Templates> {
  const rows = await ctx.db.all<{ kind: string; body: string }>(
    "SELECT kind, body FROM message_templates WHERE distributor_id = ?1",
  );
  const out = { ...FALLBACK };
  for (const r of rows) out[r.kind] = r.body;
  return out;
}

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
export const longDate = (iso: string) => `${MONTHS[Number(iso.slice(5, 7)) - 1]} ${Number(iso.slice(8, 10))}`;

/** Fills {first_name}, {product} and {expires_on}. Missing pieces fall back to gentle words. */
export function fill(body: string, v: { first_name?: string | null; product?: string | null; expires_on?: string | null }) {
  return body
    .replaceAll("{first_name}", v.first_name || "there")
    .replaceAll("{product}", v.product || "order")
    .replaceAll("{expires_on}", v.expires_on ? longDate(v.expires_on) : "the end of your reward");
}
