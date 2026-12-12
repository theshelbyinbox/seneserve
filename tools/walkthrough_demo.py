#!/usr/bin/env python3
"""
Builds the SQL for the walkthrough-video demo: 17 made-up customers, each at a different stage, so every
action in the walkthrough can be shown. Live use:

    python3 tools/walkthrough_demo.py --today 2026-12-13 --photos path/to/photos > imports/walkthrough-demo.sql
    npx wrangler d1 execute seneserve --remote --file=imports/walkthrough-demo.sql

What it does, in order (safe to run again; it replaces its own demo rows):
  1. Clears every order and what was made from them (all orders on live are demo: mock imports and test orders).
  2. Clears contact details that were typed onto real customers for earlier invoice tests.
  3. Deletes the Square Sandbox test customers (added on or after Dec 6) and the old demo rows.
  4. Archives (hides) the real customers. Nothing about them is deleted.
  5. Adds the 17 demo customers (ids start "demo_"), their photos, orders, follow-ups and samples.

The Square connection, catalog, settings, wording and Money are left alone.
Undo after recording: tools/walkthrough_demo.py --undo prints the SQL that removes the demo and brings
the real customers back.
"""
import argparse
import base64
import datetime as dt
import glob
import random
import os

D = "dist_mandy"
DEMO_ARCHIVED_AT = "2026-12-12 00:00:00"  # marks the real customers this script tucked away


def q(v):
    if v is None:
        return "NULL"
    if isinstance(v, (int, float)):
        return str(v)
    return "'" + str(v).replace("'", "''") + "'"


# Items: (name, price in dollars). Names match the catalog made from the mock sheet, so product links work.
P = {
    "cc": ("Climate Control", 75), "neo": ("NeoTight Revitalizing Eye Serum", 65),
    "tint": ("Light-Medium MakeSense Color Correcting Tinted Moisturizer", 48),
    "retinol": ("Advanced SenePlex+ Renewal Serum with Retinol", 85), "brow": ("BrowSense Volumizing Brow Gel", 50),
    "mascara": ("Black LashSense VolumeIntense Mascara", 30), "cleanser": ("Normal-Dry 3 in 1 Cleanser", 34),
    "gloss": ("Glossy Gloss", 22), "resurfacer": ("Facial Resurfacer", 55), "primer": ("UnderSense 3 in 1 Maximizing Lash Primer", 25),
    "neck": ("Lifting & Firming Neck Cream", 81), "evening": ("Normal-Dry Evening Moisturizer", 75),
    "silk": ("MakeSense Silk Primer and Pore Minimizer", 65), "powder": ("Translucent Loose Powder", 55),
    "serumc": ("SeneSerum-C", 67), "blush": ("Toasted Rose BlushSense", 35), "oat": ("Oat Milk ShadowSense", 25),
    "balm": ("LipSense Moisturizing Lip Balm", 22), "wipes": ("Fooops! Color Removing Wipes - 35ct Pouch", 25),
    "eyecreme": ("EyeCreme", 65), "bella": ("Bella Hydramatte", 27), "liner": ("Black Brown EyeSense Long Lasting Eyeliner Pencil", 24),
}

# Each customer: who she is, how to reach her, and where she is in the walkthrough.
# stage keys: ready = order messaged, waiting to be invoiced; invoiced; paid; ordered; shipped; delivered.
CUSTOMERS = [
    # Ready to invoice (Make invoice in Square)
    dict(id="lesley", first="Lesley", last="Hart", photo=1, phone="(555) 010-2231", email="lesley.hart@example.com", fb="lesleyhart.demo",
         birthday="04-18", since=-700, favorites="Bella Hydramatte, Glossy Gloss, Climate Control", skin="Normal to dry",
         orders=[(-230, ["cc", "bella"], "delivered", True), (-1, ["neo", "gloss", "balm"], "ready", False)]),
    dict(id="jenna", first="Jenna", last="Morales", photo=3, phone="(555) 010-4417", email="jenna.morales@example.com", fb=None,
         birthday="09-02", since=-600, favorites="Light-Medium tinted moisturizer, Oat Milk ShadowSense", skin="Combination",
         orders=[(0, ["tint", "oat", "mascara"], "ready", False)]),
    dict(id="priya", first="Priya", last="Raman", photo=2, phone=None, email="priya.raman@example.com", fb=None,
         birthday="07-21", since=-260, favorites="SeneSerum-C, Facial Resurfacer", skin="Oily",
         orders=[(-2, ["serumc", "resurfacer"], "ready", False)]),
    # Invoiced, waiting on payment
    dict(id="emily", first="Emily", last="Chen", photo=9, phone="(555) 010-7720", email=None, fb="emilychen.demo",
         birthday="02-11", since=-60, favorites="BrowSense, VolumeIntense Mascara", skin="Normal",
         orders=[(-3, ["brow", "mascara", "primer"], "invoiced", False)]),
    # Paid, ready to order from SeneGence
    dict(id="mei", first="Mei", last="Lin", photo=4, phone="(555) 010-3385", email="mei.lin@example.com", fb="meilin.demo",
         birthday="12-28", since=-650, favorites="Advanced SenePlex+ with Retinol, EyeCreme", skin="Normal to dry",
         orders=[(-150, ["retinol"], "delivered", True), (-4, ["retinol", "eyecreme"], "invoiced", True)]),
    # Ordered from SeneGence
    dict(id="anita", first="Anita", last="Desai", photo=5, phone="(555) 010-9012", email="anita.desai@example.com", fb=None,
         birthday="05-30", since=-720, favorites="Neck Cream, Climate Control", skin="Mature, dry",
         orders=[(-6, ["neck", "cc"], "ordered", True)]),
    # Shipped, and her 4-day check-in is waiting
    dict(id="rosa", first="Rosa", last="Vega", photo=6, phone="(555) 010-5546", email=None, fb="rosavega.demo",
         birthday="10-09", since=-45, favorites="Toasted Rose BlushSense, Translucent Loose Powder", skin="Oily",
         orders=[(-9, ["blush", "powder"], "shipped", True)]),
    # Delivered; 4-day check-in due today
    dict(id="grace", first="Grace", last="Kim", photo=7, phone="(555) 010-6678", email="grace.kim@example.com", fb=None,
         birthday="08-14", since=-760, favorites="NeoTight Eye Serum, Normal-Dry Cleanser", skin="Mature",
         orders=[(-4, ["neo", "cleanser"], "delivered", True)]),
    # 4-week check-in due today
    dict(id="molly", first="Molly", last="Reed", photo=8, phone="(555) 010-1123", email="molly.reed@example.com", fb="mollyreed.demo",
         birthday="03-03", since=-420, favorites="Silk Primer, Glossy Gloss", skin="Sensitive",
         orders=[(-28, ["silk", "gloss"], "delivered", True)]),
    # 4-month check-in due
    dict(id="diane", first="Diane", last="Whitaker", photo=10, phone="(555) 010-8834", email="diane.whitaker@example.com", fb=None,
         birthday="06-25", since=-900, favorites="Normal-Dry Evening Moisturizer, EyeCreme", skin="Mature, dry",
         orders=[(-120, ["evening", "eyecreme"], "delivered", True)]),
    # Running low on her Climate Control
    dict(id="leila", first="Leila", last="Haddad", photo=11, phone="(555) 010-2290", email=None, fb="leilahaddad.demo",
         birthday="11-19", since=-560, favorites="Climate Control, LipSense Lip Balm", skin="Dry",
         orders=[(-62, ["cc", "balm"], "delivered", True)], run_out=("cc", -1)),
    # Win-backs: quiet for a while
    dict(id="maria", first="Maria", last="Santos", photo=12, phone="(555) 010-3347", email="maria.santos@example.com", fb="mariasantos.demo",
         birthday="01-27", since=-700, favorites="Oat Milk ShadowSense, Black Brown Eyeliner", skin="Normal",
         orders=[(-300, ["oat", "liner"], "delivered", True), (-132, ["mascara", "oat"], "delivered", True)]),
    dict(id="tasha", first="Tasha", last="Brooks", photo=13, phone=None, email=None, fb="tashabrooks.demo",
         birthday="09-16", since=-800, favorites="Bella Hydramatte, Fooops! Wipes", skin="Combination",
         orders=[(-221, ["bella", "wipes"], "delivered", True)]),
    dict(id="kelsey", first="Kelsey", last="Nolan", photo=None, phone="(555) 010-4471", email=None, fb=None,
         birthday=None, since=-1000, favorites="Glossy Gloss", skin=None,
         orders=[(-400, ["gloss", "balm"], "delivered", True)]),
    # Brand new, no orders yet, birthday this month
    dict(id="brianna", first="Brianna", last="Lee", photo=None, phone="(555) 010-5589", email="brianna.lee@example.com", fb=None,
         birthday="12-30", since=-3, favorites="Wants to try LipSense", skin=None, orders=[]),
    # Check-in coming up this week
    dict(id="courtney", first="Courtney", last="Hale", photo=None, phone="(555) 010-6602", email="courtney.hale@example.com", fb="courtneyhale.demo",
         birthday="05-05", since=-330, favorites="SeneSerum-C", skin="Normal",
         orders=[(-25, ["serumc", "gloss"], "delivered", True)]),
    # Happy and all caught up, birthday this week
    dict(id="natalie", first="Natalie", last="Grant", photo=None, phone="(555) 010-7735", email="natalie.grant@example.com", fb=None,
         birthday="BDAY_THIS_WEEK", since=-640, favorites="Translucent Loose Powder, Black LashSense", skin="Normal",
         orders=[(-15, ["powder", "mascara"], "delivered", True)]),
]
STEPS = ["ready", "invoiced", "ordered", "shipped", "delivered"]
SAMPLES = [("grace", "Climate Control Sample - Strip of 3", -4), ("molly", "Brightening Multi-Vitamin Treatment Individual Sample", -28),
           ("rosa", "Lifting & Firming Neck Cream Individual Sample", -9)]


def history(today: dt.date):
    """Older, finished orders so every month back to Jan 2025 has believable sales.
    Each customer only buys between joining and a few weeks before her walkthrough orders,
    so win-backs stay quiet and every story above still reads the same."""
    rng = random.Random(2026)
    keys = list(P)
    windows = []
    for c in CUSTOMERS:
        if not c["orders"]:
            continue
        first = min(o[0] for o in c["orders"])
        windows.append((c, c["since"] + 7, first - 21, [k for o in c["orders"] for k in o[1]]))
    out = []
    y, m = 2025, 1
    while (y, m) < (today.year, today.month):
        lift = {5: 1.15, 11: 1.2, 12: 1.15}.get(m, 1.0)  # Mother's Day and the holidays
        target = (rng.uniform(820, 1000) if y == today.year else rng.uniform(600, 760)) * lift
        days_in = (dt.date(y + m // 12, m % 12 + 1, 1) - dt.timedelta(days=1)).day
        sales, tries = 0, 0
        while sales < target - 40 and tries < 60:
            tries += 1
            sold = dt.date(y, m, rng.randint(1, days_in))
            off = (sold - today).days
            ok = [w for w in windows if w[1] <= off <= w[2]]
            if not ok:
                continue
            c, _, _, likes = rng.choice(ok)
            n = rng.choices([1, 2, 3], weights=[4, 4, 2])[0]
            picks = []
            while len(picks) < n:
                k = rng.choice(likes) if rng.random() < 0.5 else rng.choice(keys)
                if k not in picks:
                    picks.append(k)
            sales += sum(P[k][1] for k in picks)
            out.append((off, c["id"], picks))
        m += 1
        if m == 13:
            y, m = y + 1, 1
    out.sort()
    return out


def undo_sql():
    return f"""-- Remove the walkthrough demo and bring the real customers back.
DELETE FROM check_ins WHERE distributor_id = '{D}' AND customer_id LIKE 'demo_%';
DELETE FROM samples WHERE distributor_id = '{D}' AND customer_id LIKE 'demo_%';
DELETE FROM follow_ups WHERE distributor_id = '{D}' AND customer_id LIKE 'demo_%';
DELETE FROM gift_awards WHERE distributor_id = '{D}' AND customer_id LIKE 'demo_%';
DELETE FROM club_rewards WHERE distributor_id = '{D}' AND customer_id LIKE 'demo_%';
DELETE FROM order_items WHERE distributor_id = '{D}' AND order_id IN (SELECT id FROM orders WHERE distributor_id = '{D}' AND customer_id LIKE 'demo_%');
DELETE FROM orders WHERE distributor_id = '{D}' AND customer_id LIKE 'demo_%';
DELETE FROM customers WHERE distributor_id = '{D}' AND id LIKE 'demo_%';
DELETE FROM photos WHERE distributor_id = '{D}' AND id LIKE 'demo_photo_%';
UPDATE customers SET archived_at = NULL WHERE distributor_id = '{D}' AND archived_at = '{DEMO_ARCHIVED_AT}';
"""


def build(today: dt.date, photos: list[str]):
    day = lambda n: (today + dt.timedelta(days=n)).isoformat()
    out = ["-- SeneServe walkthrough demo, built for " + today.isoformat(), ""]
    a = out.append
    # 1. Orders and everything made from them. Every order on live is demo data.
    a(f"UPDATE orders SET club_reward_id = NULL WHERE distributor_id = '{D}';")
    for t in ["check_ins", "gift_awards", "follow_ups", "samples", "club_rewards"]:
        a(f"DELETE FROM {t} WHERE distributor_id = '{D}';")
    a(f"UPDATE senegence_orders SET order_id = NULL, customer_id = NULL WHERE distributor_id = '{D}';")
    a(f"DELETE FROM order_items WHERE distributor_id = '{D}';")
    a(f"DELETE FROM orders WHERE distributor_id = '{D}';")
    # 2. Contact details typed onto real customers for earlier invoice tests (they had Square ids).
    a(f"UPDATE customers SET email = NULL, phone = NULL, square_customer_id = NULL WHERE distributor_id = '{D}' AND id NOT LIKE 'demo_%' AND square_customer_id IS NOT NULL AND created_at < '2026-12-06';")
    # 3. Sandbox test customers and the old demo rows.
    a(f"DELETE FROM box_ideas WHERE distributor_id = '{D}' AND customer_id IN (SELECT id FROM customers WHERE distributor_id = '{D}' AND (created_at >= '2026-12-06' OR id LIKE 'demo_%'));")
    a(f"DELETE FROM customers WHERE distributor_id = '{D}' AND (created_at >= '2026-12-06' OR id LIKE 'demo_%');")
    a(f"DELETE FROM photos WHERE distributor_id = '{D}' AND id LIKE 'demo_photo_%';")
    # 4. Tuck the real customers away (restore with --undo).
    a(f"UPDATE customers SET archived_at = '{DEMO_ARCHIVED_AT}' WHERE distributor_id = '{D}' AND archived_at IS NULL;")
    a("")
    # 5. The demo.
    bday_week = (today + dt.timedelta(days=3)).strftime("%m-%d")
    number = 1100
    for c in CUSTOMERS:
        cid = "demo_" + c["id"]
        photo_url = None
        if c["photo"] and photos:
            path = photos[(c["photo"] - 1) % len(photos)]
            b64 = base64.b64encode(open(path, "rb").read()).decode()
            pid = f"demo_photo_{c['id']}"
            a(f"INSERT INTO photos (distributor_id, id, content_type, data) VALUES ('{D}', '{pid}', 'image/jpeg', '{b64}');")
            photo_url = f"/api/photos/{pid}"
        birthday = bday_week if c["birthday"] == "BDAY_THIS_WEEK" else c["birthday"]
        fb = f"https://www.facebook.com/{c['fb']}" if c["fb"] else None
        a("INSERT INTO customers (id, distributor_id, first_name, last_name, phone, email, messenger_url, birthday, customer_since, favorites, skin_type, photo_url, created_at) VALUES ("
          + ", ".join(q(x) for x in [cid, D, c["first"], c["last"], c["phone"], c["email"], fb, birthday, day(c["since"]),
                                       c["favorites"], c["skin"], photo_url, day(c["since"]) + " 15:00:00"]) + ");")
        last_order = None
        for (offset, keys, stage, paid) in c["orders"]:
            number += 1
            oid = f"demo_o{number}"
            sold = day(offset)
            last_order = (oid, sold, keys)
            reached = STEPS.index(stage)
            at = lambda i, plus: day(min(offset + plus, 0)) if reached >= i else None
            total = sum(P[k][1] for k in keys) * 100
            a("INSERT INTO orders (distributor_id, id, number, customer_id, source, sold_on, messaged_at, invoiced_at, ordered_senegence_at, shipped_at, delivered_at, paid_at, subtotal_cents, total_cents, delivery, payment) VALUES ("
              + ", ".join(q(x) for x in [D, oid, number, cid, "app", sold, sold, at(1, 0), at(2, 1), at(3, 3), at(4, 6),
                                           (at(1, 0) or sold) if paid else None, total, total, "shipped", "square_invoice"]) + ");")
            for i, k in enumerate(keys):
                name, price = P[k]
                a(f"INSERT INTO order_items (distributor_id, id, order_id, product_id, name, quantity, unit_price_cents, club_qualifying) VALUES ("
                  f"'{D}', '{oid}_{i}', '{oid}', (SELECT id FROM products WHERE distributor_id = '{D}' AND master_name = {q(name)} LIMIT 1), {q(name)}, 1, {price * 100}, 1);")
            # Check-ins at 4 days, 4 weeks and 4 months: past ones done, today's or later ones open.
            for kind, plus in [("follow_up_1", 4), ("follow_up_2", 28), ("follow_up_3", 120)]:
                due = offset + plus
                if (offset, keys, stage, paid) != c["orders"][-1] and due < 0:
                    continue  # her older orders: keep the history short
                if due < 0 and not (c["id"] == "rosa" and kind == "follow_up_1"):
                    a(f"INSERT INTO follow_ups (distributor_id, id, customer_id, order_id, kind, due_on, status, done_at, note) VALUES ('{D}', '{oid}_{kind}', '{cid}', '{oid}', '{kind}', '{day(due)}', 'done', '{day(due)} 17:00:00', NULL);")
                else:
                    a(f"INSERT INTO follow_ups (distributor_id, id, customer_id, order_id, kind, due_on) VALUES ('{D}', '{oid}_{kind}', '{cid}', '{oid}', '{kind}', '{day(due)}');")
        if c.get("run_out") and last_order:
            key, due = c["run_out"]
            a(f"INSERT INTO follow_ups (distributor_id, id, customer_id, order_id, product_id, kind, due_on) VALUES ('{D}', '{last_order[0]}_run_out', '{cid}', '{last_order[0]}', "
              f"(SELECT id FROM products WHERE distributor_id = '{D}' AND master_name = {q(P[key][0])} LIMIT 1), 'run_out', '{day(due)}');")
        a("")
    # 6. Finished orders from earlier months, numbered just below the walkthrough orders.
    past = history(today)
    for i, (offset, who, keys) in enumerate(past):
        number = 1101 - len(past) + i
        oid = f"demo_h{number}"
        sold = day(offset)
        total = sum(P[k][1] for k in keys) * 100
        a("INSERT INTO orders (distributor_id, id, number, customer_id, source, sold_on, messaged_at, invoiced_at, ordered_senegence_at, shipped_at, delivered_at, paid_at, subtotal_cents, total_cents, delivery, payment) VALUES ("
          + ", ".join(q(x) for x in [D, oid, number, "demo_" + who, "app", sold, sold, sold, day(offset + 1), day(offset + 3), day(offset + 6),
                                       sold, total, total, "shipped", "square_invoice"]) + ");")
        for j, k in enumerate(keys):
            name, price = P[k]
            a(f"INSERT INTO order_items (distributor_id, id, order_id, product_id, name, quantity, unit_price_cents, club_qualifying) VALUES ("
              f"'{D}', '{oid}_{j}', '{oid}', (SELECT id FROM products WHERE distributor_id = '{D}' AND master_name = {q(name)} LIMIT 1), {q(name)}, 1, {price * 100}, 1);")
    a("")
    for who, name, off in SAMPLES:
        a(f"INSERT INTO samples (distributor_id, id, customer_id, name, given_on) VALUES ('{D}', 'demo_s_{who}', 'demo_{who}', {q(name)}, '{day(off)}');")
    return "\n".join(out) + "\n"


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--today", default=dt.date.today().isoformat(), help="the day you'll record, YYYY-MM-DD")
    ap.add_argument("--photos", help="folder of square JPEG profile photos (used in name order)")
    ap.add_argument("--undo", action="store_true", help="print the SQL that removes the demo instead")
    args = ap.parse_args()
    if args.undo:
        print(undo_sql())
    else:
        photos = sorted(glob.glob(os.path.join(args.photos, "*.jpg"))) if args.photos else []
        print(build(dt.date.fromisoformat(args.today), photos), end="")
