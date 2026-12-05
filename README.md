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
