# SeneServe

A customer and order app for SeneGence distributors: customers, orders, gentle follow-ups, the 30% Club, gifts, and Square. Part of SeneSuite.

Runs on Cloudflare's free plan: one Worker serves the screens and the API, D1 holds the data, and Cloudflare Access handles sign-in.

## Try it on your Mac

You need Node.js 20 or newer (`node -v` to check).

1. Install the packages:
   ```
   npm install
   ```
2. Copy the local settings file. It signs you in as the test distributor, Mandy, so you don't need Access while testing:
   ```
   cp .dev.vars.example .dev.vars
   ```
3. Create the local database and add the test data:
   ```
   npm run setup:local
   ```
4. Start the app:
   ```
   npm run dev
   ```
5. Open http://localhost:8787 in your browser. Make the window narrow to see the phone layout with bottom tabs, and wide to see the sidebar.

Press `x` in the terminal (or Ctrl+C) to stop it. Your local data stays in `.wrangler/` between runs. To start fresh, delete `.wrangler/` and run step 3 again.

## How it's put together

| Folder | What's inside |
| --- | --- |
| `src/worker/` | The Worker: API routes, sign-in (`auth.ts`), and the database helper that keeps each distributor's data separate (`db.ts`) |
| `src/pages/` | One HTML file per screen, started from the Google Stitch export |
| `src/layout.html` | The shared page frame |
| `src/styles/app.css` | Tailwind setup and the SeneServe design tokens |
| `scripts/build.mjs` | Wraps each page in the layout with the sidebar and bottom tabs, compiles Tailwind, copies static files into `dist/` |
| `static/` | Manifest, icons, shared JavaScript |
| `migrations/` | Database tables |
| `seed/dev.sql` | Test data for local use only |
| `tools/` | One-off Python scripts |

## Going live

SeneServe runs on Cloudflare's free plan at `https://seneserve.<your-subdomain>.workers.dev`. Sign-in is Cloudflare Access with emailed one-time codes, switched on for this one Worker.

1. Sign Wrangler in to Cloudflare once: `npx wrangler login`.
2. Make the database: `npx wrangler d1 create seneserve`, then put the `database_id` it prints into `wrangler.jsonc`.
3. Make the tables: `npm run db:migrate:live`.
4. Add the starting records (her sign-in email, settings, wording, gift tiers and customer list). The file is written to `imports/` and never committed:
   ```
   python3 tools/live_start.py --owner <her email> --helper <your email> --customers "imports/<customers file>.csv"
   npx wrangler d1 execute seneserve --remote --file=imports/live-start.sql
   ```
5. Add the secrets. Each command asks for the value, or you can pipe it in so it never shows on screen:
   ```
   openssl rand -base64 32 | npx wrangler secret put TOKEN_KEY
   npx wrangler secret put SQUARE_APP_ID
   npx wrangler secret put SQUARE_APP_SECRET
   ```
   `SQUARE_ENV` defaults to `sandbox`. Set it to `production` only when switching to the real Square account.
6. Deploy: `npm run deploy`. Until step 7 is done the screens load but show no data, because every API call needs a signed-in person.
7. Turn on sign-in: in Zero Trust open **Access controls**, then **Applications**, then **Create new application**, and make a self-hosted application named SeneServe. Give it two destinations, the public hostname `seneserve.<your-subdomain>.workers.dev` and the Worker `seneserve` (production and preview URLs), an **Allow** policy listing the sign-in emails from step 4, and a 1 month session. Copy its **Application Audience (AUD) Tag** from **Additional settings** into `ACCESS_AUD` in `wrangler.jsonc`, put your team domain in `ACCESS_TEAM_DOMAIN`, and deploy again. Then make a second self-hosted application with a **Bypass** policy for **Everyone** and these two paths on the same hostname, because these callers sign in their own way:
   - `api/square/webhook` (Square signs each webhook)
   - `api/export` (the Google Sheet backup uses its backup key)
8. In the Square Developer Console add the live redirect URL `https://<site>/api/square/callback` and a webhook subscription to `https://<site>/api/square/webhook`, then:
   ```
   npx wrangler secret put SQUARE_WEBHOOK_KEY
   npx wrangler secret put SQUARE_WEBHOOK_URL
   ```

Sign-in reads the email from Cloudflare (`ctx.access`, or the signed `Cf-Access-Jwt-Assertion` token), looks it up in `members`, and opens that distributor's data. An email that Access lets in but `members` doesn't list sees "This email isn't set up in SeneServe yet."

### Open mode (a short public review only)

`npm run deploy:open` lets visitors without a sign-in act as Shelby's member, so the site works with the Cloudflare Access gate set to Bypass. Turn it off with a normal `npm run deploy` and put the Access policy back.
