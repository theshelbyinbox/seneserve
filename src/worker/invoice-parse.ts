// Reads a pasted SeneGence invoice or back office order list.
// The order table has the columns Quantity, Item ID, Description, PV, Price, Total PV, Total Cost.
// A paste can arrive with tabs between cells (copied from a web page), one cell per line (copied
// from some email apps), or plain spaces. This file has no imports so it can be tested with plain Node.

export interface ParsedLine {
  quantity: number;
  item_id: string;
  description: string;
  pv_x100: number;          // each
  price_cents: number;      // each
  total_pv_x100: number;
  total_cost_cents: number;
  is_sample: boolean;       // free sample strips (no PV, no price)
  check: string | null;     // a gentle note when the row's math doesn't add up
}

export interface ParsedInvoice {
  lines: ParsedLine[];
  senegence_no: string | null;
  ordered_on: string | null;      // YYYY-MM-DD
  shipping_cents: number | null;
  tax_cents: number | null;
  discount_cents: number | null;
  order_total_cents: number | null;
  name: string | null;            // ship-to or customer name, for website orders
  email: string | null;
  total_pv_x100: number;
  retail_cents: number;
}

const NUM = String.raw`\$?\s?-?\d[\d,]*(?:\.\d+)?`;
const ITEM = String.raw`[A-Za-z]{0,5}-?\d{3,7}[A-Za-z]{0,3}`;
const ROW = new RegExp(String.raw`^\s*(\d{1,3})\s+(${ITEM})\s+(.+?)\s+(${NUM})\s+(${NUM})\s+(${NUM})\s+(${NUM})\s*$`);
const isNum = (s: string) => new RegExp(`^${NUM}$`).test(s.trim());
const isQty = (s: string) => /^\d{1,3}$/.test(s.trim());
const isItem = (s: string) => new RegExp(`^${ITEM}$`).test(s.trim());

/** "$1,234.5" -> 123450 (hundredths). */
export function hundredths(s: string | number | null | undefined): number {
  const n = parseFloat(String(s ?? "").replace(/[$,\s]/g, ""));
  return Number.isFinite(n) ? Math.round(n * 100) : 0;
}

function makeLine(q: string, item: string, desc: string, pv: string, price: string, tpv: string, tcost: string): ParsedLine | null {
  const quantity = parseInt(q, 10);
  const description = desc.replace(/\s+/g, " ").trim();
  if (!quantity || !description || /^(description|item)/i.test(description)) return null;
  const line: ParsedLine = {
    quantity,
    item_id: item.trim().toUpperCase(),
    description: description.slice(0, 200),
    pv_x100: hundredths(pv),
    price_cents: hundredths(price),
    total_pv_x100: hundredths(tpv),
    total_cost_cents: hundredths(tcost),
    is_sample: false,
    check: null,
  };
  line.is_sample = line.price_cents === 0 && line.pv_x100 === 0 && line.total_cost_cents === 0;
  if (Math.abs(line.pv_x100 * quantity - line.total_pv_x100) > quantity) {
    line.check = "Total PV doesn't match quantity times PV. Please check this row.";
  } else if (Math.abs(line.price_cents * quantity - line.total_cost_cents) > quantity) {
    line.check = "Total Cost doesn't match quantity times Price. Please check this row.";
  }
  return line;
}

/** Finds the order table rows, whether cells are split by tabs, new lines or spaces. */
export function parseLines(text: string): ParsedLine[] {
  const rows = text.replace(/\r\n?/g, "\n").replace(/ /g, " ").split("\n");
  const out: ParsedLine[] = [];

  // 1. Each row on its own line (tabs or spaces between cells).
  const leftover: string[] = [];
  for (const row of rows) {
    const cells = row.split("\t").map((c) => c.trim()).filter(Boolean);
    let line: ParsedLine | null = null;
    if (cells.length >= 7 && isQty(cells[0]) && isItem(cells[1]) && cells.slice(-4).every(isNum)) {
      line = makeLine(cells[0], cells[1], cells.slice(2, -4).join(" "), ...(cells.slice(-4) as [string, string, string, string]));
    } else {
      const m = row.replace(/\t/g, " ").match(ROW);
      if (m) line = makeLine(m[1], m[2], m[3], m[4], m[5], m[6], m[7]);
    }
    if (line) out.push(line);
    else leftover.push(...cells);
  }
  if (out.length) return out;

  // 2. One cell per line: walk the cells looking for Quantity, Item ID, Description, then four numbers.
  const cells = leftover;
  for (let i = 0; i + 6 < cells.length; i++) {
    if (!isQty(cells[i]) || !isItem(cells[i + 1]) || isNum(cells[i + 2])) continue;
    // The description can wrap onto more than one cell; allow up to three.
    for (let d = 1; d <= 3 && i + 2 + d + 3 < cells.length; d++) {
      const nums = cells.slice(i + 2 + d, i + 6 + d);
      if (nums.every(isNum)) {
        const line = makeLine(cells[i], cells[i + 1], cells.slice(i + 2, i + 2 + d).join(" "), nums[0], nums[1], nums[2], nums[3]);
        if (line) { out.push(line); i += 5 + d; }
        break;
      }
    }
  }
  return out;
}

const MONTH_NAMES = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

/** "12/1/2026", "Dec 1, 2026", "December 1 2026" or "2026-12-01" -> "2026-12-01". */
export function toIsoDate(raw: string): string | null {
  const s = raw.trim();
  let y: number, m: number, d: number;
  let r = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (r) { y = +r[1]; m = +r[2]; d = +r[3]; }
  else if ((r = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2,4})/))) { m = +r[1]; d = +r[2]; y = +r[3]; if (y < 100) y += 2000; }
  else if ((r = s.match(/^([A-Za-z]{3,9})\.?\s+(\d{1,2}),?\s+(\d{4})/))) {
    m = MONTH_NAMES.indexOf(r[1].slice(0, 3).toLowerCase()) + 1; d = +r[2]; y = +r[3];
  } else return null;
  if (!m || m > 12 || !d || d > 31 || y < 2000 || y > 2100) return null;
  return `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}

const DATE_RE = String.raw`(\d{4}-\d{1,2}-\d{1,2}|\d{1,2}\/\d{1,2}\/\d{2,4}|[A-Za-z]{3,9}\.?\s+\d{1,2},?\s+\d{4})`;
const MONEY_RE = String.raw`-?\(?\$?\s?(\d[\d,]*\.\d{2})`;

function money(text: string, labels: string): number | null {
  const m = text.match(new RegExp(String.raw`(?:^|\n|\t)\s*(?:${labels})\b[^\n$\d]{0,30}?(?:\n\s*)?${MONEY_RE}`, "i"));
  return m ? hundredths(m[1]) : null;
}

/** Reads the order table plus whatever order details the paste includes. Missing details stay blank to fill in. */
export function parseInvoice(text: string): ParsedInvoice {
  const lines = parseLines(text);
  const no = text.match(/\b(?:order|invoice)\s*(?:#|no\.?|number|id)\s*:?\s*#?\s*([A-Z0-9][A-Z0-9-]{3,24})/i);
  const date = text.match(new RegExp(String.raw`(?:order\s*date|invoice\s*date|date\s*ordered|order\s*placed|date)\s*:?\s*(?:\n\s*)?${DATE_RE}`, "i"));
  const label = text.match(/(?:ship(?:ping)?\s*to|sold\s*to|bill(?:ing)?\s*to|customer(?:\s*name)?)\s*:?\s*(?:\n\s*)?/i);
  const after = label ? text.slice((label.index ?? 0) + label[0].length) : "";
  const name = after.match(/^([A-Z][A-Za-z'.-]+(?:[ \t]+[A-Z][A-Za-z'.-]+){1,3})/);
  const email = text.match(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/);
  return {
    lines,
    senegence_no: no && /\d/.test(no[1]) ? no[1].toUpperCase() : null,
    ordered_on: date ? toIsoDate(date[1]) : null,
    shipping_cents: money(text, "shipping(?:\\s*(?:&|and)\\s*handling)?|s&h|delivery"),
    tax_cents: money(text, "(?:sales\\s*)?tax"),
    discount_cents: money(text, "(?:order\\s*|distributor\\s*)?discount"),
    order_total_cents: money(text, "order\\s*total|grand\\s*total|total\\s*(?:charged|paid|due)|amount\\s*(?:paid|charged)"),
    name: name ? name[1].trim() : null,
    email: email ? email[0].toLowerCase() : null,
    total_pv_x100: lines.reduce((t, l) => t + l.total_pv_x100, 0),
    retail_cents: lines.reduce((t, l) => t + l.total_cost_cents, 0),
  };
}

/** SeneGence's order discount by the order's PV (her 20, 30, 40 and 50 percent tiers). */
export function discountForPv(pv_x100: number, tiers: [minPv: number, pct: number][] = [[750, 50], [300, 40], [100, 30], [0, 20]]): number {
  for (const [min, pct] of tiers) if (pv_x100 >= min * 100) return pct;
  return 20;
}
