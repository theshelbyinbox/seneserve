# SeneServe notes for Claude

- Plan and table design: https://claude.ai/artifact/5TpvBYc2waDTiKQsskDds1 (approved by Shelby on Dec 5, 2026).
- Designs: Google Stitch export in Shelby's Drive. Use each screen's code.html as the starting point, but swap placeholder people and photo links for real data or initials avatars.
- Every table has `distributor_id`. Query only through `Scoped` in `src/worker/db.ts`; `?1` is always the distributor.
- Sign-in lives only in `src/worker/auth.ts` (`whoIsThis`). Live sign-in is Worker-level Cloudflare Access (`ctx.access.getIdentity()`), with the JWT check as a fallback. `DEV_AUTH_EMAIL` works on localhost only.
- The live database starts from `tools/live_start.py` (no seed or test data). Never run `seed/dev.sql` with `--remote`.
- Money is whole cents. Dates are ISO text.
- Tailwind v4: the design's spacing tokens (`xs`..`3xl`) clash with named max-widths, so `max-w-md` and similar become tiny. Use arbitrary values such as `max-w-[448px]`.
- Wording is warm and soft. SeneServe reminds; the distributor sends the message herself.
- Free tier only: keep each request well under 10 ms CPU; big Square syncs go one page per step.
- No em dashes in user-facing text.
- Cloudflare Access must bypass `/api/square/webhook` and `/api/export` (the Sheet backup signs in with its own key).
