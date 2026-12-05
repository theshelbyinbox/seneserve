#!/usr/bin/env python3
"""Bring Mandy's "Sales and Customers" spreadsheet into SeneServe.

How to use it (on your own computer, with `npm run dev` running):

  1. In Google Sheets, open the +Orders tab, then File > Download > Comma Separated Values.
     Do the same for the +Customers tab.
  2. Put both files in the imports/ folder of the seneserve project.
  3. Run:  python3 tools/import_sheet.py --orders "imports/<orders file>.csv" --customers "imports/<customers file>.csv"
     Either file can be left out, for example to bring in only the customer list.

Add --dry-run to see the counts without saving anything.
Running it twice is safe: orders it already brought in are skipped.

It only uses Python's standard library. Customer details stay on this computer and in
your local SeneServe database; the script prints counts, not names. Anything that
couldn't be saved is listed in imports/import-problems.txt.
"""
import argparse
import csv
import json
import re
import sys
import urllib.error
import urllib.request
from datetime import datetime
from pathlib import Path

# +Orders columns, counted from A = 0
COL = {
    "date": 2,        # C  "Oct 01, 2024"
    "customer": 3,    # D
    "qty": 7,         # H
    "sku": 9,         # J  Item ID such as 3167D
    "product": 10,    # K
    "price": 14,      # O  full price for the row ("$65")
    "discount": 17,   # R  "-$10.00"
    "paid": 18,       # S  price paid
    "qualifier": 20,  # U  a check mark or X
}
CUSTOMER_NAME_COL = 2  # +Customers column C
ORDER_BATCH = 6        # matches IMPORT_BATCH on the server
CUSTOMER_BATCH = 40
# Rows on the customer list that are Square items, not people.
NOT_PEOPLE = {"custom amount", "walk in", "walk-in", "guest", "unknown"}

DATE_FORMATS = ("%b %d, %Y", "%B %d, %Y", "%m/%d/%Y", "%m/%d/%y", "%Y-%m-%d", "%d-%b-%Y")


def parse_date(text):
    text = (text or "").strip()
    for fmt in DATE_FORMATS:
        try:
            return datetime.strptime(text, fmt).date().isoformat()
        except ValueError:
            pass
    return None


def cents(text):
    """'$65' -> 6500, '-$10.00' -> -1000, '' -> None"""
    t = (text or "").strip()
    if not t:
        return None
    negative = t.startswith("-") or (t.startswith("(") and t.endswith(")"))
    digits = re.sub(r"[^0-9.]", "", t)
    if not digits or digits == ".":
        return None
    value = round(float(digits) * 100)
    return -value if negative else value


def clean_name(text):
    return re.sub(r"\s+", " ", (text or "").strip())


def qualifier(text):
    t = (text or "").strip()
    if not t:
        return None
    if t.upper() == "X":
        return False
    if "✔" in t or "✓" in t or t.upper() in ("Y", "YES", "TRUE"):
        return True
    return None


def cell(row, i):
    return row[i] if i < len(row) else ""


def read_orders(path):
    """Group the rows into orders: one per customer per day, oldest first."""
    orders = {}
    rows_used = rows_skipped = 0
    with open(path, newline="", encoding="utf-8-sig") as f:
        for row in csv.reader(f):
            sold_on = parse_date(cell(row, COL["date"]))
            who = clean_name(cell(row, COL["customer"]))
            product = clean_name(cell(row, COL["product"]))
            if not sold_on or not who or not product:
                # Title rows, the header, blank rows and totals land here.
                if any(c.strip() for c in row[:27]):
                    rows_skipped += 1
                continue
            qty = cell(row, COL["qty"]).strip()
            try:
                quantity = max(1, int(float(qty))) if qty else 1
            except ValueError:
                quantity = 1
            price = cents(cell(row, COL["price"]))
            discount = cents(cell(row, COL["discount"]))
            paid = cents(cell(row, COL["paid"]))
            if price is None:
                price = paid if paid is not None else 0
            price = abs(price)
            discount = abs(discount) if discount is not None else (max(0, price - paid) if paid is not None else 0)
            discount = min(discount, price)
            line = {
                "sku": cell(row, COL["sku"]).strip() or None,
                "name": product,
                "quantity": quantity,
                "unit_price_cents": round(price / quantity),
                "discount_cents": discount,
            }
            q = qualifier(cell(row, COL["qualifier"]))
            if q is not None:
                line["club_qualifying"] = q
            key = f"sheet:{sold_on}:{who.lower()}"
            order = orders.setdefault(key, {"key": key, "customer_name": who, "sold_on": sold_on, "items": []})
            order["items"].append(line)
            rows_used += 1
    ordered = sorted(orders.values(), key=lambda o: (o["sold_on"], o["customer_name"].lower()))
    return ordered, rows_used, rows_skipped


def read_customers(path):
    names, seen = [], set()
    with open(path, newline="", encoding="utf-8-sig") as f:
        for i, row in enumerate(csv.reader(f)):
            if i < 5:  # names start on row 6
                continue
            name = clean_name(cell(row, CUSTOMER_NAME_COL))
            if (not name or len(name) > 120 or name.lower() in seen or name.lower() in NOT_PEOPLE
                    or any(ch.isdigit() for ch in name)):
                continue
            seen.add(name.lower())
            names.append(name)
    return names


def post(base, path, body):
    req = urllib.request.Request(
        base.rstrip("/") + path,
        data=json.dumps(body).encode(),
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=60) as res:
            return json.load(res)
    except urllib.error.HTTPError as err:
        detail = err.read().decode(errors="replace")[:300]
        sys.exit(f"SeneServe said no ({err.code}): {detail}")
    except urllib.error.URLError as err:
        sys.exit(f"Couldn't reach SeneServe at {base}. Is `npm run dev` running? ({err.reason})")


def main():
    ap = argparse.ArgumentParser(description="Import Mandy's spreadsheet into SeneServe.")
    ap.add_argument("--orders", help="CSV download of the +Orders tab (optional)")
    ap.add_argument("--customers", help="CSV download of the +Customers tab (optional)")
    ap.add_argument("--url", default="http://localhost:8787", help="Where SeneServe is running")
    ap.add_argument("--dry-run", action="store_true", help="Show counts only, save nothing")
    args = ap.parse_args()

    if not args.orders and not args.customers:
        sys.exit("Please give --orders, --customers, or both.")
    orders, rows_used, rows_skipped = read_orders(args.orders) if args.orders else ([], 0, 0)
    names = read_customers(args.customers) if args.customers else []
    people = {o["customer_name"].lower() for o in orders}
    items = sum(len(o["items"]) for o in orders)
    first = orders[0]["sold_on"] if orders else "-"
    last = orders[-1]["sold_on"] if orders else "-"

    if args.orders:
        print(f"Read {rows_used} sale rows ({rows_skipped} title, header or total rows left out).")
        print(f"That makes {len(orders)} orders with {items} items, from {first} to {last}, for {len(people)} people.")
    if args.customers:
        print(f"The customer list has {len(names)} names.")
    if args.dry_run:
        print("Dry run: nothing was saved.")
        return

    totals = {"added": 0, "skipped": 0, "customersAdded": 0, "productsAdded": 0, "rewardsEarned": 0}
    problems = []

    for i in range(0, len(names), CUSTOMER_BATCH):
        r = post(args.url, "/api/import/orders", {"kind": "sheet", "customers": names[i:i + CUSTOMER_BATCH]})
        totals["customersAdded"] += r["customersAdded"]

    for i in range(0, len(orders), ORDER_BATCH):
        r = post(args.url, "/api/import/orders",
                 {"kind": "sheet", "add_missing_products": True, "orders": orders[i:i + ORDER_BATCH]})
        for k in totals:
            totals[k] += r[k]
        problems += r["problems"]
        done = min(i + ORDER_BATCH, len(orders))
        if done % 120 < ORDER_BATCH or done == len(orders):
            print(f"  {done} of {len(orders)} orders checked")

    if args.orders:
        post(args.url, "/api/import/finish", {
            "kind": "sheet", "filename": Path(args.orders).name,
            "added": totals["added"], "skipped": totals["skipped"],
        })
        print(f"Done. {totals['added']} orders added, {totals['skipped']} skipped (already there or incomplete).")
    else:
        post(args.url, "/api/import/finish", {
            "kind": "sheet", "filename": Path(args.customers).name,
            "added": totals["customersAdded"], "skipped": len(names) - totals["customersAdded"],
        })
        print(f"Done. {totals['customersAdded']} customers added, {len(names) - totals['customersAdded']} were already there.")
    print(f"New customers: {totals['customersAdded']}. New products: {totals['productsAdded']}. "
          f"30% Club rewards earned along the way: {totals['rewardsEarned']}.")
    if problems:
        out = Path(args.orders or args.customers).resolve().parent / "import-problems.txt"
        out.write_text("\n".join(problems) + "\n", encoding="utf-8")
        print(f"{len(problems)} orders couldn't be saved. They're listed in {out}")


if __name__ == "__main__":
    main()
