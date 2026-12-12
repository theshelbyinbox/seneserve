// The Money page math and file reading. Pure: no database, so it can be tested on its own.

export const INCOME_CATEGORIES: Record<string, string> = {
  venmo: "Venmo", cash: "Cash", red_aspen: "Red Aspen", refund: "Refund", other: "Other income",
};
export const COST_CATEGORIES: Record<string, string> = {
  red_aspen_order: "Red Aspen order", other: "Other product cost",
};
export const EXPENSE_CATEGORIES: Record<string, string> = {
  subscriptions: "Subscriptions", shipping: "Shipping", events: "Events and seminars", travel: "Travel",
  meals: "Meals", party: "Party", supplies: "Supplies", samples: "Samples and demo products",
  marketing: "Marketing and ads", phone: "Phone and internet", fees: "Bank and card fees", other: "Other",
};

/**
 * Reads one row of a bank-statement CSV (Date, Description, Amount, Category, Business, Note) into an expense.
 * Category and Business can be the name she sees ("Marketing and ads") or the short key. Returns null for a
 * row to leave out: Personal, money coming in, or a row without a date and amount.
 */
export function expenseFromCsv(r: Record<string, string>): { on_date: string; vendor: string; amount_cents: number; category: string; business: string; note: string } | "personal" | null {
  const find = (table: Record<string, string>, v: string) => {
    const t = v.trim().toLowerCase();
    if (!t) return "";
    return Object.keys(table).find((k) => k === t || table[k].toLowerCase() === t) ?? "";
  };
  const cat = (r.category ?? "").trim().toLowerCase();
  if (cat === "personal" || cat === "skip" || cat === "transfer") return "personal";
  const on_date = toIsoDate(r.date ?? "");
  const amount = Number(String(r.amount ?? "").replace(/[$,\s()]/g, ""));
  if (!on_date || !Number.isFinite(amount) || amount === 0) return null;
  return {
    on_date, vendor: (r.description ?? "").trim().slice(0, 80), amount_cents: Math.round(Math.abs(amount) * 100),
    category: find(EXPENSE_CATEGORIES, r.category ?? "") || "other",
    business: find(BUSINESSES, r.business ?? "") || "senegence", note: (r.note ?? "").trim().slice(0, 500),
  };
}

/** "2026-11-03", "11/3/2026" or "11/03/26" -> "2026-11-03" (or "" when it isn't a date). */
export function toIsoDate(v: string): string {
  const s = v.trim();
  let m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
  if (m) return `${m[1]}-${m[2].padStart(2, "0")}-${m[3].padStart(2, "0")}`;
  m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2}|\d{4})$/);
  if (m) return `${m[3].length === 2 ? "20" + m[3] : m[3]}-${m[1].padStart(2, "0")}-${m[2].padStart(2, "0")}`;
  return "";
}
export const BUSINESSES: Record<string, string> = { senegence: "SeneGence", red_aspen: "Red Aspen", shared: "Shared" };

export const categoriesFor = (kind: string): Record<string, string> | null =>
  kind === "income" ? INCOME_CATEGORIES : kind === "cost_of_sales" ? COST_CATEGORIES : kind === "expense" ? EXPENSE_CATEGORIES : null;

/** The raw pieces of one month (or any date range), all in cents. */
export interface MoneyParts {
  sales: number;          // Square and app sales, after discounts, without sales tax
  payouts: number;        // SeneGence commissions
  other_income: number;   // Venmo, cash, Red Aspen, refunds
  senegence_orders: number;
  square_fees: number;    // known fees plus the estimate for the rest
  gifts: number;
  red_aspen: number;      // cost-of-sales entries
  operating: number;      // every expense entry
}

export interface MoneyTotals extends MoneyParts {
  income: number; cost_of_sales: number; gross: number; net: number;
  margin_pct: number | null;  // one decimal, null when there was no income
}

export const emptyParts = (): MoneyParts => ({
  sales: 0, payouts: 0, other_income: 0, senegence_orders: 0, square_fees: 0, gifts: 0, red_aspen: 0, operating: 0,
});

/** income - cost of sales = gross; gross - operating = net; net / income = margin. */
export function totals(p: MoneyParts): MoneyTotals {
  const income = p.sales + p.payouts + p.other_income;
  const cost_of_sales = p.senegence_orders + p.square_fees + p.gifts + p.red_aspen;
  const gross = income - cost_of_sales;
  const net = gross - p.operating;
  const margin_pct = income > 0 ? Math.round((net / income) * 1000) / 10 : null;
  return { ...p, income, cost_of_sales, gross, net, margin_pct };
}

/** Totals for a month that only has her old spreadsheet numbers. */
export function histTotals(sales: number, cost: number | null, expenses: number | null): MoneyTotals {
  const t = totals({ ...emptyParts(), other_income: sales, senegence_orders: cost ?? 0, operating: expenses ?? 0 });
  return t;
}

/** Square's fee estimate in basis points (300 = 3%), rounded to the cent. */
export const estimateFee = (cents: number, bp: number) => Math.round((cents * bp) / 10000);

/** Reads CSV text into rows of cells. Handles quotes, doubled quotes and newlines inside quotes. */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  const s = text.replace(/^﻿/, "");
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (quoted) {
      if (c === '"') {
        if (s[i + 1] === '"') { cell += '"'; i++; } else quoted = false;
      } else cell += c;
    } else if (c === '"') quoted = true;
    else if (c === ",") { row.push(cell); cell = ""; }
    else if (c === "\n" || c === "\r") {
      if (c === "\r" && s[i + 1] === "\n") i++;
      row.push(cell); cell = "";
      if (row.some((x) => x.trim() !== "")) rows.push(row);
      row = [];
    } else cell += c;
  }
  row.push(cell);
  if (row.some((x) => x.trim() !== "")) rows.push(row);
  return rows;
}

export const csvCell = (v: unknown) => {
  const s = v === null || v === undefined ? "" : String(v);
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};
export const toCsv = (rows: unknown[][]) => rows.map((r) => r.map(csvCell).join(",")).join("\r\n") + "\r\n";

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

/** "12/05/2026", "2026-12-05", "Dec 5, 2026", "12/5/26 3:14 PM" -> "2026-12-05". */
export function looseDate(v: string): string | null {
  const s = v.trim();
  let m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (m) return iso(+m[1], +m[2], +m[3]);
  m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2,4})/);
  if (m) return iso(m[3].length === 2 ? 2000 + +m[3] : +m[3], +m[1], +m[2]);
  m = s.match(/^([A-Za-z]{3})[a-z]*\.?\s+(\d{1,2}),?\s+(\d{4})/);
  if (m) { const mo = MONTHS.indexOf(m[1].toLowerCase()) + 1; if (mo) return iso(+m[3], mo, +m[2]); }
  m = s.match(/^(\d{1,2})\s+([A-Za-z]{3})[a-z]*\.?\s+(\d{4})/);
  if (m) { const mo = MONTHS.indexOf(m[2].toLowerCase()) + 1; if (mo) return iso(+m[3], mo, +m[1]); }
  return null;
}
function iso(y: number, m: number, d: number) {
  if (m < 1 || m > 12 || d < 1 || d > 31 || y < 2000 || y > 2100) return null;
  return `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}

/** "$1,234.56", "(12.00)", "-12" -> cents. */
export function looseCents(v: string): number | null {
  const s = v.trim();
  if (!s) return null;
  const neg = /^\(.*\)$/.test(s) || /^-|^\$-|-\$/.test(s);
  const n = parseFloat(s.replace(/[^0-9.]/g, ""));
  if (!Number.isFinite(n)) return null;
  return Math.round(n * 100) * (neg ? -1 : 1);
}

export interface PayQuickerRow {
  paid_on: string; amount_cents: number; transaction_id: string; description: string; memo: string; status: string;
}
export interface PayQuickerResult { rows: PayQuickerRow[]; skipped_out: number; skipped_failed: number; unreadable: number }

const SKIP_STATUS = /fail|cancel|declin|revers|void|reject/i;

/**
 * A PayQuicker transactions CSV: Date, Transaction ID, Display Amount, Decimal Amount, Currency, Description, Memo, Status.
 * Only money coming in counts. Transfers out to her bank are negative and are left out, so nothing is counted twice.
 */
export function parsePayQuicker(text: string): PayQuickerResult {
  const all = parseCsv(text);
  const out: PayQuickerResult = { rows: [], skipped_out: 0, skipped_failed: 0, unreadable: 0 };
  if (!all.length) return out;
  const head = all[0].map((h) => h.trim().toLowerCase());
  const col = (...names: string[]) => head.findIndex((h) => names.includes(h));
  const iDate = col("date", "transaction date", "created", "date/time");
  const iId = col("transaction id", "transactionid", "id");
  const iDec = col("decimal amount", "amount");
  const iDisp = col("display amount");
  const iDesc = col("description");
  const iMemo = col("memo");
  const iStatus = col("status");
  if (iDate < 0 || (iDec < 0 && iDisp < 0)) throw new Error("This doesn't look like a PayQuicker file. It needs Date and Amount columns.");
  for (const r of all.slice(1)) {
    const get = (i: number) => (i >= 0 ? (r[i] ?? "").trim() : "");
    const paid_on = looseDate(get(iDate));
    const amount = looseCents(get(iDec) || get(iDisp));
    if (!paid_on || amount === null) { out.unreadable++; continue; }
    const status = get(iStatus);
    if (status && SKIP_STATUS.test(status)) { out.skipped_failed++; continue; }
    if (amount <= 0) { out.skipped_out++; continue; }
    const transaction_id = get(iId) || `${paid_on}:${amount}:${get(iDesc)}`;
    out.rows.push({ paid_on, amount_cents: amount, transaction_id, description: get(iDesc), memo: get(iMemo), status });
  }
  return out;
}

/** The best month of a year by net profit, ignoring months with nothing in them. */
export function bestMonth(rows: { month: string; net: number; income: number }[]) {
  let best: { month: string; net: number } | null = null;
  for (const r of rows) if (r.income > 0 && (!best || r.net > best.net)) best = { month: r.month, net: r.net };
  return best;
}
