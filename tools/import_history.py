#!/usr/bin/env python3
"""Bring your 2024 and 2025 monthly totals into the Money page's Year view.

How to use it (on your own computer):

  1. In Google Sheets, open "Profit and Finance - Business Finance Tracker" (2024),
     click the 2024 tab, then File > Download > Comma Separated Values.
  2. Open the 2025 tracker. Download its 2025 tab the same way, and its Feb tab too
     (the 2025 tab copied January's profit into February, so February comes from its own tab).
  3. Put the files in the imports/ folder of the seneserve project.
  4. With the test copy running, run:

     python3 tools/import_history.py \\
        --year 2024 "imports/<2024 tab file>.csv" \\
        --year 2025 "imports/<2025 tab file>.csv" \\
        --month 2025-02 "imports/<Feb tab file>.csv" \\
        --url http://localhost:8788

Add --dry-run to see the months without saving. Running it again is safe: each month is replaced.
For the live site, add --sql imports/history.sql instead of --url, then run
  npx wrangler d1 execute seneserve --remote --file=imports/history.sql

How each sheet is read:
  2024 tab: "total monthly income", "cost of sales", "general expenses".
  2025 tab: "INCOME" and "EXPENSES" (the totals; it has no separate cost of sales).
  A month tab: the cells under "TOTAL INCOME" and "TOTAL EXPENSE".
Months with no income and no expenses are skipped.

Standard library only. Your numbers stay on this computer and in your SeneServe database.
"""
import argparse
import csv
import json
import re
import sys
import urllib.error
import urllib.request

MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"]


def cents(text):
    s = (text or "").strip()
    if not re.search(r"\d", s):
        return None
    neg = s.startswith("-") or s.startswith("(") or "-$" in s
    n = float(re.sub(r"[^0-9.]", "", s) or 0)
    return round(n * 100) * (-1 if neg else 1)


def norm(text):
    return re.sub(r"\s+", " ", (text or "").replace("\n", " ")).strip().lower().rstrip(" .")


def squash(text):
    return re.sub(r"\s+", "", text or "").upper()


def read_rows(path):
    with open(path, newline="", encoding="utf-8-sig") as f:
        return list(csv.reader(f))


def year_tab(path, year):
    rows = read_rows(path)
    cols = None
    for r in rows:
        low = [c.strip().lower() for c in r]
        if all(m in low for m in MONTHS):
            cols = [low.index(m) for m in MONTHS]
            break
    if not cols:
        sys.exit(f"{path}: couldn't find a row with Jan to Dec across it.")

    def find(*labels, starts=False):
        for r in rows:
            for c in r[: cols[0]]:
                n = norm(c)
                if n in labels or (starts and any(n.startswith(l) for l in labels)):
                    return [cents(r[i]) if i < len(r) else None for i in cols]
        return None

    income = find("total monthly income", "income", starts=False)
    if income is None:
        sys.exit(f"{path}: couldn't find the income row.")
    cost = find("cost of sales")
    general = find("general expenses")
    total_exp = find("total monthly expense", "expenses")
    out = []
    for i, m in enumerate(MONTHS):
        inc = income[i] or 0
        if cost is not None and general is not None:
            c, e = cost[i] or 0, general[i] or 0
        else:
            c, e = None, (total_exp[i] if total_exp else None) or 0
        if inc == 0 and not c and not e:
            continue
        out.append({"month": f"{year}-{i + 1:02d}", "income_cents": inc, "cost_cents": c, "expenses_cents": e})
    return out


def month_tab(path, month):
    rows = read_rows(path)

    def under(label):
        for ri, r in enumerate(rows):
            for ci, c in enumerate(r):
                if squash(c) == label:
                    for below in rows[ri + 1: ri + 6]:
                        v = cents(below[ci]) if ci < len(below) else None
                        if v is not None:
                            return v
        return None

    inc, exp = under("TOTALINCOME"), under("TOTALEXPENSE")
    if inc is None or exp is None:
        sys.exit(f"{path}: couldn't find TOTAL INCOME and TOTAL EXPENSE.")
    return {"month": month, "income_cents": inc, "cost_cents": None, "expenses_cents": exp}


def money(c):
    return "-" if c is None else ("-" if c < 0 else "") + f"${abs(c) / 100:,.0f}"


def sql_for(rows, distributor):
    def v(x):
        return "NULL" if x is None else str(int(x))
    lines = []
    for r in rows:
        lines.append(
            "INSERT INTO months (distributor_id, month, hist_sales_cents, hist_cost_cents, hist_expenses_cents) "
            f"VALUES ('{distributor}', '{r['month']}', {v(r['income_cents'])}, {v(r['cost_cents'])}, {v(r['expenses_cents'])}) "
            f"ON CONFLICT (distributor_id, month) DO UPDATE SET hist_sales_cents = {v(r['income_cents'])}, "
            f"hist_cost_cents = {v(r['cost_cents'])}, hist_expenses_cents = {v(r['expenses_cents'])};"
        )
    return "\n".join(lines) + "\n"


def main():
    ap = argparse.ArgumentParser(description="Import 2024 and 2025 monthly totals into SeneServe.")
    ap.add_argument("--year", nargs=2, action="append", metavar=("YEAR", "CSV"), default=[], help="A year tab and its year")
    ap.add_argument("--month", nargs=2, action="append", metavar=("YYYY-MM", "CSV"), default=[], help="A month tab that replaces that month")
    ap.add_argument("--url", default="http://localhost:8787", help="Where SeneServe is running")
    ap.add_argument("--sql", help="Write SQL for the live database to this file instead of sending to --url")
    ap.add_argument("--distributor", default="dist_mandy", help="For --sql: whose months these are")
    ap.add_argument("--dry-run", action="store_true", help="Show the months, save nothing")
    args = ap.parse_args()
    if not args.year and not args.month:
        ap.error("give at least one --year or --month")

    by_month = {}
    for year, path in args.year:
        if not re.fullmatch(r"20\d\d", year):
            ap.error(f"--year needs a year like 2025, not {year}")
        for r in year_tab(path, year):
            by_month[r["month"]] = r
    for month, path in args.month:
        if not re.fullmatch(r"20\d\d-(0[1-9]|1[0-2])", month):
            ap.error(f"--month needs a month like 2025-02, not {month}")
        by_month[month] = month_tab(path, month)
    rows = [by_month[k] for k in sorted(by_month)]

    print(f"{'Month':8}  {'Income':>9}  {'Cost':>9}  {'Expenses':>9}  {'Profit':>9}")
    for r in rows:
        profit = r["income_cents"] - (r["cost_cents"] or 0) - (r["expenses_cents"] or 0)
        print(f"{r['month']:8}  {money(r['income_cents']):>9}  {money(r['cost_cents']):>9}  {money(r['expenses_cents']):>9}  {money(profit):>9}")
    if args.dry_run:
        print(f"\n{len(rows)} months found. Nothing saved (dry run).")
        return
    if args.sql:
        with open(args.sql, "w") as f:
            f.write(sql_for(rows, args.distributor))
        print(f"\nWrote {len(rows)} months to {args.sql}.")
        return
    req = urllib.request.Request(args.url.rstrip("/") + "/api/money/history", data=json.dumps({"rows": rows}).encode(),
                                 headers={"Content-Type": "application/json"}, method="POST")
    try:
        with urllib.request.urlopen(req) as res:
            saved = json.loads(res.read()).get("saved")
    except urllib.error.HTTPError as e:
        sys.exit(f"SeneServe said: {e.read().decode()[:300]}")
    except urllib.error.URLError:
        sys.exit(f"Couldn't reach SeneServe at {args.url}. Is the test copy running?")
    print(f"\nSaved {saved} months.")


if __name__ == "__main__":
    main()
