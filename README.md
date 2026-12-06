# churpie.

**What it is:** A group video card that edits itself. Everyone records 15 seconds from one shared link, and the clips are stitched into one reel automatically.

**Who it's for:** Anyone organizing a birthday, farewell or thank-you video who doesn't want to chase people for clips or edit them by hand. Built on Cloudflare Workers, D1 and an FFmpeg stitcher.

**Live:** [churpie.me](https://churpie.me)

Built by [David Zatara](https://davidzatara.com) in partnership with Gage Stone.

---

*The notes below are for maintaining the project.*

a group video card that edits itself and plays like a reel.

One link to share. People open it on any phone, record 15 seconds (or upload, or write), no sign-in needed. The host previews, hides anything, taps send. A stitcher weaves one reel: blurred-fill framing (no black bars), leveled sound, music ducked under voices, name stickers, a title card with the prompt, an end card. The recipient opens an envelope, watches, saves it to their phone. Fourteen days after the reel is made, everything is deleted.

## What's in here

```
src/            the whole app: one Cloudflare Worker (pages + API + nightly sweep)
public/         the pages: index, new, contribute, host, watch, gone  (plain HTML/JS, no build step)
migrations/     the D1 database schema (3 tables + events)
stitcher/       the FFmpeg worker: one Node file + Dockerfile. Runs anywhere.
DEPLOY.md       Step-by-step setup guide
```

## Run it on your laptop in two minutes

```bash
npm install
npm run db:local                       # creates the local database
echo "STITCH_TOKEN=dev-token" > .dev.vars
npm run dev                            # app at http://localhost:8787
# in a second terminal, the stitcher:
cd stitcher && APP_URL=http://localhost:8787 STITCH_TOKEN=dev-token node stitch.js
```

Needs Node 20+ and `ffmpeg` on your PATH for the stitcher (`brew install ffmpeg` on a Mac).

## How the pieces talk

```
phone ──PUT clip──▶ Worker ──▶ R2 (clips/<card>/<clip>.mp4)
                     │
host taps send ──▶  D1: card.status = queued
                     │
stitcher polls ──▶ POST /api/stitch/next  (claims the job)
                   GET  /api/stitch/object?key=…  (pulls each clip)
                   POST /api/stitch/flags/:clip   (quiet / short / dark)
                   PUT  /api/stitch/final/:card   (pushes reel.mp4 + manifest)
                     │
recipient ──▶ /w/<token> streams finals/<card>/reel.mp4 with range support
                     │
nightly cron ──▶ deletes raw clips once the reel is sent (or 3 days after it's made), deletes everything 14 days after the reel is made
```

The stitcher never holds storage keys or database access: one shared secret, `STITCH_TOKEN`. That's why it can run on a laptop, a free VM, or a pay-per-second container without changing a line.

## Links are the accounts

| Link | Who | What it does |
| --- | --- | --- |
| `/c/<id>` | everyone invited | opens on the camera |
| `/h/<host_token>` | the host only | the board: preview, hide, reorder, send, extend |
| `/w/<watch_token>` | the recipient | envelope, reel, save, reply |
| `/c/<id>?edit=<edit_token>` | one contributor | replace or remove their own clip before send |

Tokens are 24 characters from an alphabet with no 0/O/1/l, so they can be read aloud.

## Blessing cards and Digital Lutheran Church

`blessing` is a quiet moment, like `memory`: no confetti or party paper, no "big energy" tone, gentle songs only, and its own end lines ("are praying for you" / "You are held in prayer"). `QUIET_MOMENTS` in `src/catalog.js` lists the quiet moments; `public/cover.js`, `stitcher/cover.js` and `public/designer.js` keep their own copy of the rule, so update all of them together.

- **Words you can read.** The contributor page shows short passages (Numbers 6:24–26, Psalm 121:7–8, Romans 15:13, Philippians 4:7) from `MOMENTS[].words`. They are World English Bible text, checked word for word against `digital-lutheran-church/src/data/web-bible`, with the divine name written "the LORD" as DLC does. Check any new passage the same way before adding it. Tapping one shows it on screen while recording.
- **No sponsors, ever.** The moment carries `noSponsor: true`. Sponsor placement isn't built yet; when it is, it must skip any moment with that flag (and memorials).
- **Plain words for churchgoers.** On a Blessing card: "video", never "reel" (in the setup steps, the watch page and every host email, via `plainWords` in `sendEmail`); "What should everyone be invited to say?" instead of a question to answer; no Fun or Big energy tone; only the reflective songs; "Write it instead" offered up front to contributors; the watch page reads "6 people are praying for you".
- **The reel itself.** On a Blessing card the cover never shows the host's question; it says "These blessings were gathered for you", from the host and everyone praying. Each video fades up from the ivory paper and back down to it (`soft` in `stitcher/stitch.js`), so there is a short breath between people. Written blessings are hymnal pages (ivory, gold double rule, serif italic, signed name), not taped notes (`HYMNAL_NOTE_CSS` in `stitcher/render.js`), headed "Blessings for Margaret".
- **Old press type.** `TYPES.fell` in `public/cover.js` uses IM Fell English (SIL Open Font License, via Google Fonts), a revival of the 1600s Fell types. It's offered as a choice, not the default, until someone has seen it rendered with the real font.
- **From DLC.** `/new?from=dlc` starts a Blessing card and shows "Started from Digital Lutheran Church". The server logs one `from_dlc` event for the card, with no names or emails. Nothing goes back to DLC.
- **Look.** A Blessing card starts in the Hymnal design (`PRESETS.hymnal` in `public/cover.js`): ivory paper, a double rule in antique gold, a line-drawn Holy Spirit dove (wings spread and arched, head up in profile, a small fan of tail, an olive sprig in sage green), simplified from the flying dove in an engraving after Francis Barlow (Wellcome Collection, Public Domain Mark), with a small scroll ornament from the same engraving at the bottom of the frame, Crimson Text type, Numbers 6:24 under the name, "held in prayer by N people" as plain text, and quiet ivory/gold/sage face circles with no bird on the ending. The server applies it when no design is sent; a host can still pick plain Quiet note (Airmail is left off Blessing cards: its stripes, postmark and script verse don't suit them).

## Business detection

An email at a non-consumer domain (anything that isn't gmail, yahoo, icloud, outlook, …) marks the card `account_type = business`. That's the lead list for brand mode. Nothing else changes yet.

## Costs

Personal cards cost about a penny each (see the product brief). Fixed: Cloudflare Workers Paid $5/month, which includes D1, R2's first 10 GB, and the container minutes for stitching.
