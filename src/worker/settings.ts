import type { Ctx } from "./router";
import { todayIn } from "./dates";

export interface Settings {
  timezone: string;
  today: string;
  follow_up_1_days: number;
  follow_up_2_days: number;
  follow_up_3_days: number;
  win_back_days: number;
  club_items_needed: number;
  club_discount_pct: number;
  club_months: number;
  club_max_item_discount_pct: number;
  club_mini_under_cents: number;
}

export async function loadSettings(ctx: Ctx): Promise<Settings> {
  const row = await ctx.db.first<Omit<Settings, "today">>(
    `SELECT d.timezone,
            COALESCE(s.follow_up_1_days, 4) AS follow_up_1_days, COALESCE(s.follow_up_2_days, 28) AS follow_up_2_days,
            COALESCE(s.follow_up_3_days, 120) AS follow_up_3_days, COALESCE(s.win_back_days, 90) AS win_back_days,
            COALESCE(s.club_items_needed, 10) AS club_items_needed, COALESCE(s.club_discount_pct, 30) AS club_discount_pct,
            COALESCE(s.club_months, 2) AS club_months, COALESCE(s.club_max_item_discount_pct, 10) AS club_max_item_discount_pct,
            COALESCE(s.club_mini_under_cents, 1500) AS club_mini_under_cents
       FROM distributors d LEFT JOIN settings s ON s.distributor_id = d.id WHERE d.id = ?1`,
  );
  const tz = row?.timezone ?? "America/Chicago";
  return { ...(row as Omit<Settings, "today">), timezone: tz, today: todayIn(tz) };
}

/** The 30% Club rule for one line, worked out once when the order is saved. */
export function qualifies(
  s: Settings,
  line: { quantity: number; unit_price_cents: number; discount_cents: number; is_free: boolean },
  product: { counts_toward_club: number; is_mini: number } | null,
): boolean {
  if (line.is_free || line.unit_price_cents <= 0) return false;
  if (product && (!product.counts_toward_club || product.is_mini)) return false;
  if (line.unit_price_cents < s.club_mini_under_cents) return false;
  const full = line.unit_price_cents * line.quantity;
  return line.discount_cents * 100 <= full * s.club_max_item_discount_pct;
}
