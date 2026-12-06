#!/usr/bin/env python3
"""Write the starting records for the live SeneServe database.

The live database starts empty: no sample customers, no test orders. This script writes one SQL file
with everything a new distributor needs to sign in and start:

  - her distributor record, settings, warm message wording and gift tiers (all editable in Settings)
  - who may sign in: her email as the owner, plus any helper emails
  - optionally, her customer list from the +Customers tab CSV (names only, the same rules as
    tools/import_sheet.py)

How to use it (on your own computer):

  python3 tools/live_start.py --owner mandy@example.com --helper you@example.com \\
      --customers "imports/<customers file>.csv"
  npx wrangler d1 execute seneserve --remote --file=imports/live-start.sql

Running it twice is safe: everything uses INSERT OR IGNORE with steady ids, so nothing doubles up.
The file is written to imports/ (never committed). The script prints counts, not names.
"""
import argparse
import hashlib
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from import_sheet import read_customers  # noqa: E402

TEMPLATES = {
    "follow_up_1": "Hi {first_name}! Your {product} should have landed by now. How are you liking it so far? I'm here if you have any questions.",
    "follow_up_2": "Hi {first_name}! It's been about a month with your {product}. Is it still treating you well? I'd love to hear.",
    "follow_up_3": "Hi {first_name}! Just thinking of you today. I hope your {product} has been lovely. Let me know if you'd ever like to try something new.",
    "run_out": "Hi {first_name}! Your {product} might be getting low around now. Want me to set one aside for you?",
    "win_back": "Hi {first_name}! Thinking of you today. I hope you're doing well. I'm putting together an order this week if you need anything at all.",
    "club_earned": "Hi {first_name}! Good news: you've earned 30% off for the next two months, through {expires_on}. Thank you for being such a wonderful customer.",
    "club_expiring": "Hi {first_name}! A gentle reminder that your 30% off is good through {expires_on}. Let me know if there's anything you've had your eye on.",
}
# Starting ideas for each tier; she changes them in Settings > Gift tiers.
GIFT_IDEAS = {
    5000: "A deluxe sample duo and a handwritten note",
    10000: "A full-size LipSense Gloss",
    20000: "A full-size LipSense color and Gloss",
    35000: "A mini beauty box picked just for her",
}
GIFT_TIERS = [5000, 10000, 20000, 35000]


def q(value):
    return "NULL" if value is None else "'" + str(value).replace("'", "''") + "'"


def steady_id(prefix, *parts):
    return prefix + hashlib.sha256("|".join(parts).lower().encode()).hexdigest()[:20]


def main():
    ap = argparse.ArgumentParser(description="Write the starting SQL for the live SeneServe database.")
    ap.add_argument("--owner", required=True, help="The distributor's sign-in email")
    ap.add_argument("--helper", action="append", default=[], help="A helper's sign-in email (can repeat)")
    ap.add_argument("--name", default="Mandy", help="The distributor's first name, shown on Today")
    ap.add_argument("--distributor-id", default="dist_mandy")
    ap.add_argument("--timezone", default="America/Chicago")
    ap.add_argument("--customers", help="CSV download of the +Customers tab (optional)")
    ap.add_argument("--out", default="imports/live-start.sql")
    args = ap.parse_args()

    emails = [args.owner, *args.helper]
    if any("@" not in e for e in emails):
        sys.exit("Each email needs an @ in it.")
    d = args.distributor_id
    lines = [
        "-- Starting records for the live SeneServe database. Made by tools/live_start.py.",
        f"INSERT OR IGNORE INTO distributors (id, display_name, timezone) VALUES ({q(d)}, {q(args.name)}, {q(args.timezone)});",
        f"INSERT OR IGNORE INTO settings (distributor_id) VALUES ({q(d)});",
    ]
    for i, email in enumerate(emails):
        role = "owner" if i == 0 else "helper"
        lines.append("INSERT OR IGNORE INTO members (id, distributor_id, email, role) VALUES "
                     f"({q(steady_id('mem_', d, email))}, {q(d)}, {q(email.strip())}, {q(role)});")
    for kind, body in TEMPLATES.items():
        lines.append("INSERT OR IGNORE INTO message_templates (id, distributor_id, kind, body) VALUES "
                     f"({q(steady_id('mt_', d, kind))}, {q(d)}, {q(kind)}, {q(body)});")
    for cents in GIFT_TIERS:
        lines.append("INSERT OR IGNORE INTO gift_tiers (id, distributor_id, min_cents, gift) VALUES "
                     f"({q(steady_id('gt_', d, str(cents)))}, {q(d)}, {cents}, {q(GIFT_IDEAS.get(cents, 'A thank-you gift'))});")

    names = read_customers(args.customers) if args.customers else []
    for full in names:
        parts = full.split(" ")
        lines.append("INSERT OR IGNORE INTO customers (id, distributor_id, first_name, last_name) VALUES "
                     f"({q(steady_id('cus_', d, full))}, {q(d)}, {q(parts[0])}, {q(' '.join(parts[1:]) or None)});")
    if names:
        lines.append("INSERT OR IGNORE INTO imports (id, distributor_id, kind, filename, rows_added, rows_skipped) VALUES "
                     f"({q(steady_id('imp_', d, 'live-start'))}, {q(d)}, 'sheet', {q(Path(args.customers).name)}, {len(names)}, 0);")

    out = Path(args.out)
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text("\n".join(lines) + "\n", encoding="utf-8")
    print(f"Wrote {out}: 1 distributor, {len(emails)} sign-in emails ({len(emails) - 1} helpers), "
          f"{len(TEMPLATES)} message wordings, {len(GIFT_TIERS)} gift tiers, {len(names)} customers.")
    print(f"Next: npx wrangler d1 execute seneserve --remote --file={out}")


if __name__ == "__main__":
    main()
