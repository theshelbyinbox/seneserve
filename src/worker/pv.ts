// PV math for the PV Pulse card and Goals page. No imports, so it can be tested with plain Node.
// PV values ending in _x100 are hundredths (27.5 PV = 2750). Goals and thresholds are whole PV.

export interface Tier { pct: number; minPv: number }
export interface Level { name: string; pv: number }
export interface Quarter { q: number; label: string; start: string; end: string; months: string[] }

/** "20:0,30:100,40:300,50:750" -> tiers, lowest first. */
export function parseTiers(s: string | null | undefined): Tier[] {
  const out = String(s ?? "").split(",").map((p) => p.split(":").map((x) => Number(x.trim())))
    .filter(([pct, min]) => Number.isFinite(pct) && Number.isFinite(min) && pct > 0 && min >= 0)
    .map(([pct, minPv]) => ({ pct, minPv }));
  return out.length ? out.sort((a, b) => a.minPv - b.minPv) : [{ pct: 20, minPv: 0 }, { pct: 30, minPv: 100 }, { pct: 40, minPv: 300 }, { pct: 50, minPv: 750 }];
}
export const formatTiers = (t: Tier[]) => t.map((x) => `${x.pct}:${x.minPv}`).join(",");

/** "Ruby:5000,Sapphire:10000" -> levels, lowest first. */
export function parseLevels(s: string | null | undefined): Level[] {
  const out = String(s ?? "").split(",").map((p) => p.split(":"))
    .map(([name, pv]) => ({ name: (name ?? "").trim(), pv: Number((pv ?? "").trim()) }))
    .filter((l) => l.name && Number.isFinite(l.pv) && l.pv > 0);
  return out.length ? out.sort((a, b) => a.pv - b.pv)
    : [{ name: "Ruby", pv: 5000 }, { name: "Sapphire", pv: 10000 }, { name: "Emerald", pv: 15000 }, { name: "Amethyst", pv: 20000 }];
}
export const formatLevels = (l: Level[]) => l.map((x) => `${x.name}:${x.pv}`).join(",");

export const daysInMonth = (month: string) => {
  const [y, m] = month.split("-").map(Number);
  return new Date(Date.UTC(y, m, 0)).getUTCDate();
};
const pad = (n: number) => String(n).padStart(2, "0");
const lastDay = (month: string) => `${month}-${pad(daysInMonth(month))}`;
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** SeneSales runs on the seminar year: Q1 Apr-Jun, Q2 Jul-Sep, Q3 Oct-Dec, Q4 Jan-Mar. */
export function quarterOf(iso: string): Quarter {
  const y = Number(iso.slice(0, 4)), m = Number(iso.slice(5, 7));
  const q = m >= 4 && m <= 6 ? 1 : m >= 7 && m <= 9 ? 2 : m >= 10 ? 3 : 4;
  const firstMonth = [4, 7, 10, 1][q - 1];
  const months = [0, 1, 2].map((i) => `${y}-${pad(firstMonth + i)}`);
  return {
    q, months,
    label: `Q${q} (${MONTHS[firstMonth - 1]} to ${MONTHS[firstMonth + 1]})`,
    start: `${months[0]}-01`, end: lastDay(months[2]),
  };
}

/** W1 is days 1-7, W2 8-14, W3 15-21, W4 22-28, W5 the rest (if any). */
export function weekBuckets(month: string) {
  const n = daysInMonth(month);
  const out: { w: number; start: string; end: string }[] = [];
  for (let w = 1, d = 1; d <= n; w++, d += 7) out.push({ w, start: `${month}-${pad(d)}`, end: `${month}-${pad(Math.min(n, d + 6))}` });
  return out;
}
export const weekOfDay = (iso: string) => Math.min(5, Math.floor((Number(iso.slice(8, 10)) - 1) / 7) + 1);

const days = (from: string, to: string) => Math.round((Date.parse(`${to}T12:00:00Z`) - Date.parse(`${from}T12:00:00Z`)) / 86_400_000);

export type PaceStatus = "hit" | "on_pace" | "behind" | "fresh" | "done";
export interface Pace { status: PaceStatus; daysLeft: number; projected: number; perDay: number; message: string }

/** Where the month stands, in warm words. today is YYYY-MM-DD; month is YYYY-MM. */
export function pace(pvX100: number, goal: number, month: string, today: string): Pace {
  const pv = pvX100 / 100;
  const total = daysInMonth(month);
  const nice = (n: number) => Math.round(n).toLocaleString("en-US");
  if (today.slice(0, 7) > month) {
    return { status: pv >= goal ? "hit" : "done", daysLeft: 0, projected: pv, perDay: 0,
             message: pv >= goal ? `You hit your goal: ${nice(pv)} PV.` : `Finished at ${nice(pv)} PV.` };
  }
  const day = today.slice(0, 7) < month ? 0 : Number(today.slice(8, 10));
  const daysLeft = total - day + 1;  // today still counts
  if (pv >= goal) return { status: "hit", daysLeft, projected: pv, perDay: 0, message: `You did it! ${nice(pv)} PV, past your ${nice(goal)} goal.` };
  const perDay = (goal - pv) / Math.max(1, daysLeft);
  const projected = day >= 3 ? (pv / day) * total : 0;
  if (day < 3 && pv < goal / 10) return { status: "fresh", daysLeft, projected, perDay, message: `A fresh month. ${nice(goal)} PV is the goal.` };
  // Front loads land early in the month, so "on pace" means at or ahead of an even share of the goal by today.
  if (pv >= (goal * day) / total) {
    return { status: "on_pace", daysLeft, projected, perDay,
             message: `Ahead of pace. ${nice(goal - pv)} PV to go, about ${nice(Math.ceil(perDay))} a day.` };
  }
  return { status: "behind", daysLeft, projected, perDay,
           message: `About ${nice(Math.ceil(perDay))} PV a day reaches ${nice(goal)}. One strong order puts you right back on pace.` };
}

/** Current SeneSales level and the gap to the next one. */
export function levelFor(levels: Level[], pvX100: number) {
  const pv = pvX100 / 100;
  let current: Level | null = null;
  for (const l of levels) if (pv >= l.pv) current = l;
  const next = levels.find((l) => pv < l.pv) ?? null;
  return { current, next, toNext: next ? Math.ceil(next.pv - pv) : 0 };
}

export function quarterDaysLeft(q: Quarter, today: string) {
  if (today > q.end) return 0;
  return days(today < q.start ? q.start : today, q.end) + 1;
}

/** Trip options are PV plus downline PV (DPV). Percent earned counts each side up to what the option needs. */
export function tripProgress(options: { id: string; pv_needed: number; dpv_needed: number }[], pvX100: number, dpvX100: number) {
  const pv = pvX100 / 100, dpv = dpvX100 / 100;
  const rows = options.map((o) => {
    const need = o.pv_needed + o.dpv_needed;
    const have = Math.min(pv, o.pv_needed) + Math.min(dpv, o.dpv_needed);
    return { ...o, pct: need ? Math.min(100, Math.floor((have / need) * 100)) : 0,
             pv_left: Math.max(0, Math.ceil(o.pv_needed - pv)), dpv_left: Math.max(0, Math.ceil(o.dpv_needed - dpv)) };
  });
  const best = rows.reduce<(typeof rows)[number] | null>((b, r) => (!b || r.pct > b.pct ? r : b), null);
  return { rows, best };
}

/** Last day of a YYYY-MM month, and the month before or after. */
export { lastDay };
export function shiftMonth(month: string, by: number) {
  const [y, m] = month.split("-").map(Number);
  const t = y * 12 + (m - 1) + by;
  return `${Math.floor(t / 12)}-${pad((t % 12) + 1)}`;
}

/** Where one order's PV sits on the discount tiers: the tier it reaches, the next one, and PV to go. */
export function orderTier(pvX100: number, tiers: Tier[]) {
  const pv = pvX100 / 100;
  let now = tiers[0];
  for (const t of tiers) if (pv >= t.minPv) now = t;
  const next = tiers.find((t) => t.minPv > pv) ?? null;
  const top = tiers[tiers.length - 1];
  return {
    pct: pv >= now.minPv ? now.pct : 0,
    next: next ? { pct: next.pct, min_pv: next.minPv, to_go: Math.ceil((next.minPv - pv) * 100) / 100 } : null,
    top_pv: top.minPv,
    fill_pct: top.minPv > 0 ? Math.min(100, Math.round((pv / top.minPv) * 1000) / 10) : 100,
  };
}

/** Today's front-load banner shows on her chosen day, or the last day of a short month. */
export function isFrontLoadDay(today: string, day: number) {
  const last = daysInMonth(today.slice(0, 7));
  return Number(today.slice(8, 10)) === Math.min(Math.max(1, day), last);
}
