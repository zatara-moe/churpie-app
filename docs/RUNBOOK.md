# churpie runbook

How changes reach churpie.me, how to check them first, and how to undo one. Keep this next to DEPLOY.md (first-time setup).

## How a change goes live

```
push to main on GitHub
  ├─ GitHub Actions "checks" ─ npm test (every script parses, shared copies match, names, covers, server headers and limits)
  ├─ Cloudflare Workers Builds ─ deploys the site and API (src/, public/) in about a minute
  └─ Cloud Build ─ rebuilds the reel maker on Cloud Run when stitcher/ changed (5 to 10 minutes)
```

Today the checks run beside the deploys, not in front of them. Branch protection (below) is what puts them in front.

## Before you push

1. `npm test` in the churpie-app folder (or let GitHub run it). All green, or don't ship.
2. Double-click **PREVIEW-MAC.command** and click through what you changed on a phone-sized window.
3. For anything that touches the reel: make one real card with two messages and let it stitch.

## Branch protection (one-time, on github.com)

Repository → Settings → Branches → Add branch ruleset for `main`:

- Require a pull request before merging (1 approval once there's a second person; 0 until then).
- Require status checks to pass: **checks / test**.
- Block force pushes.

After this, GitHub Desktop pushes go to a branch, you open a pull request, the checks run, and merging is the deploy.

## Staging (one-time)

A second copy of everything, so a change can be tried on real infrastructure without touching real cards.

```
npx wrangler d1 create churpie-staging
npx wrangler r2 bucket create churpie-clips-staging
```

Then add to wrangler.toml, with the database id the first command printed:

```toml
[env.staging]
name = "churpie-staging"
vars = { APP_URL = "https://churpie-staging.<your-subdomain>.workers.dev", CLIP_LIFETIME_DAYS = "1", MAX_CLIPS_PER_CARD = "50", MAX_UPLOAD_MB = "300", EMAIL_FROM = "churpie staging <cards@churpie.me>" }
d1_databases = [{ binding = "DB", database_name = "churpie-staging", database_id = "<id>", migrations_dir = "migrations" }]
r2_buckets = [{ binding = "CLIPS", bucket_name = "churpie-clips-staging" }]
```

`npx wrangler d1 migrations apply churpie-staging --remote --env staging`, then `npx wrangler deploy --env staging`.
Give staging its own STITCH_TOKEN (`npx wrangler secret put STITCH_TOKEN --env staging`) and run the reel maker for it
on your Mac (STITCHER-MAC.command with the staging address and token), so staging never wakes the live reel maker.

## Undo a bad release

| What broke | Fastest undo |
|---|---|
| The site or API | Cloudflare dashboard → Workers & Pages → churpie-app → Deployments → the previous one → **Rollback**. Or `npx wrangler rollback --name churpie-app`. |
| The reel maker | Google Cloud → Cloud Run → churpie-stitcher → Revisions → send 100% of traffic to the previous revision. Or `gcloud run services update-traffic churpie-stitcher --region us-west1 --to-revisions <previous-revision>=100` |
| Both, from the code | GitHub Desktop → History → right-click the commit → **Revert changes in commit** → push. This redeploys both. |

Rolling back the code never rolls back the database. That's why database changes only ever add (see below).

## Secrets

| Secret | Where it lives | Used for |
|---|---|---|
| STITCH_TOKEN | Worker secret and the Cloud Run service's environment | the reel maker talking to the API |
| ADMIN_SESSION_SECRET | Worker secret | signing admin sign-ins (falls back to STITCH_TOKEN if missing). Set it with **ADMIN-SIGNIN-MAC.command** |
| ADMIN_EMAILS | Worker secret | who can open /admin |
| RESEND_API_KEY | Worker secret | email |
| TURNSTILE_SECRET | Worker secret | the bot check |

Keep the values in a password manager or the Keychain, not in files. **SAVE-TOKEN-MAC.command** moves STITCH_TOKEN.txt into
the Mac's Keychain (as "churpie STITCH_TOKEN") and deletes the file; STITCHER-MAC.command reads it from there.
The live Worker is named **churpie-app** (deployed from GitHub), even though wrangler.toml says "churpie": pass
`--name churpie-app` to wrangler commands that change the live site.

Rotating STITCH_TOKEN (any time someone who knew it leaves, and once a year):
1. Make a new 40-character random value.
2. `npx wrangler secret put STITCH_TOKEN --name churpie-app` and paste it.
3. Cloud Run → churpie-stitcher → Edit & deploy new revision → Variables → STITCH_TOKEN → the new value.
4. Between steps 2 and 3, reels wait in line; nothing is lost. Make one test reel afterwards.

## Database changes

Rules from now on:

- Only ever **add**: new tables, new nullable columns. Never rename or drop in the same release as the code that stops using it.
- Every new column gets a migration file in `migrations/` first, applied to staging, then to live with
  `npx wrangler d1 migrations apply churpie --remote` before the code that uses it is pushed.

**One-time switch** (the code still adds some columns on first use; until this is done, keep doing it that way):

1. See what the live database has: `npx wrangler d1 execute churpie --remote --command "PRAGMA table_info(cards)"`
   and `npx wrangler d1 migrations list churpie --remote`.
2. For each column the code added at runtime that has no migration recorded (song, cover_headline, cover_photo_key,
   cover_design, frame, and the card_facts host columns), write the migration file, then mark it applied without running it.
3. Remove the `ALTER TABLE` calls from `coverDb` / `factsDb` / the notify setup in src/index.js in the same release.

## Protections now in place

- **Security headers** on every page and file: `Referrer-Policy: strict-origin` (private /h/ and /w/ links never leak to
  fonts, Google or Turnstile), `X-Content-Type-Options: nosniff`, HSTS. Set in src/index.js and public/_headers.
  Not yet: a Content Security Policy (pages use inline scripts) and frame-ancestors (the Blessing page is embedded on the church's site).
- **Rate limits** per visitor (wrangler.toml `[[ratelimits]]`): STRICT 6 a minute for making a card and anything that sends
  email; LIMITER 60 a minute for messages, uploads and invite lookups. Over the limit gets a friendly "wait a minute".
  The reel maker and the admin page are not limited. If a deploy ever fails on those blocks, delete them: the site runs
  as before, without limits.
- **Constant-time checks** for the reel maker secret and message edit links.

## When something's wrong

1. Cloudflare → Workers & Pages → churpie-app → Logs: filter for `error`.
2. /admin → the system notes at the top flag problems such as email bounces and tracking that went quiet.
3. A reel stuck in "We are making the reel": the host can press Try again; from /admin, Retry. Cloud Run logs say why.
4. If in doubt, roll back first (table above), then investigate.
