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
- **Watching a blessing.** "Open your blessings"; a one-time hint that tapping the sides moves between people; no automatic "record a video back" dialog at the end (a gentle note points to Thank you instead); no "Post a short version"; Share reads "Send". The ending stays up longer when there are many names (`endSecondsFor` in `public/cover.js`: +0.25 s per name past six, 14 s at most).
- **Choices for the host.** On step 2 a Blessing card offers the verse on the front (`VERSES` in `public/cover.js`: a blessing, healing, grief, peace, courage, strength, each an excerpt checked against the WEB text in digital-lutheran-church) and the first words after the cover (`GIFT_LINES`). Both ride inside the card's design (`cleanDesign` keeps `verse` and `gift`), so no new column was needed.
- **Picking the verse.** Step 2 of a Blessing card opens with "What are they going through?": six situations, each shown as a small ivory card with its verse, and the live preview follows the pick. The two verses in God's or Jesus' own voice carry who is speaking (`by`, shown as "God's promise, Isaiah 41:10" / "Jesus, John 14:27") so "I am with you" never reads as the sender. Tone is hidden on a Blessing (always gentle); the first words sit under More options. The contributor page puts the chosen verse first in Words you can read (`verse` in `publicCard`).
- **For every age.** A Blessing card defaults to 30-second messages (the host can switch back to 15), shows helper text at 15px, puts the email box beside Google instead of behind a link, and tells hosts and contributors that only people with the link can add to it and the person sees it when the host sends it.
- **Start and join with nothing asked twice.** Hosts get the invite link right after Make the card ("Start the blessing" on a Blessing card); the private board link still only arrives by email, and the reel can only be made and sent from it, but people can add messages before the host opens that email. The DLC start box sends `?from=dlc&moment=blessing&for=&host=&verse=`: both names arrive filled in, the verse is picked and shown alone with "Show other verses" (not asked again), setup opens on step 2, and the last step keeps the cover designer behind "Change the look or song". On a Blessing invite: a glimpse of the card at the top, the contributor's name and town remembered on their phone (`churpie:me`), and after sending, "Start a blessing for them" with their name filled in. The QR note reads "For the church bulletin or a screen at church".
- **`/blessing`** (`public/blessing.html`): the occasion page for Blessing cards, in the quiet skin. Share images and creator links point here, so someone arriving cold sees what it is before the form; the DLC box still goes straight to setup. It uses `/og/quietnote.png` as its link picture until a `/og/blessing.png` is rendered with the real fonts. Listed in `sitemap.xml` and under "more ways" on `/get-well`. Co-branded with Digital Lutheran Church by credit, not by merging: a "Words for prayer" section links DLC's prayers for someone sick, for grief and A moment of peace (checked live 2026-12-06); the verses are credited to the WEB as DLC's translation; the footer says Sherwood Digital built both. With `?from=dlc` the eyebrow becomes one credit line, "Churpie Blessings, with Digital Lutheran Church · Back to prayers" (gold, then DLC plum), and its start buttons carry `from=dlc`. Design pass 2026-12-06: the verses use the setup picker's label + ivory card (`.vp-*`, references never split mid-line); the header button reads "Start a blessing" and goes to Blessing setup (set after `brand.js` draws it); paragraphs and answers are 17px in a darker grey for older readers; the questions open with a gold +/−; "More ways" is Get well, In memory and Other occasions (no Birthdays beside grief).
- **The quiet skin.** `body.bless` in `public/app.css` re-colours the setup, contributor and watch pages (ivory, antique gold, sage, the hymnal serif, no bird) for Blessing cards. Video name tags match the card too (`HYMNAL_TAG_CSS` in `stitcher/render.js`).
- **Back to DLC.** A card started from `?from=dlc` ends its setup with a link to the matching prayer on digitallutheranchurch.com (healing: someone who is sick; grief: grieving; otherwise A moment of peace), pages checked live on 2026-12-06.
- **Old press type.** `TYPES.fell` in `public/cover.js` uses IM Fell English (SIL Open Font License, via Google Fonts), a revival of the 1600s Fell types. It's offered as a choice, not the default, until someone has seen it rendered with the real font.
- **From DLC.** `/new?from=dlc` starts a Blessing card and shows "With Digital Lutheran Church · Back to prayers" (in DLC plum, with a line saying the church never sees the card) at the top of whichever step is showing, since step 1 is usually skipped. "Back to prayers" goes to the prayer that fits the verse. The server logs one `from_dlc` event for the card, with no names or emails. Nothing goes back to DLC.
- **Look.** A Blessing card starts in the Hymnal design (`PRESETS.hymnal` in `public/cover.js`): ivory paper, a double rule in antique gold, a line-drawn Holy Spirit dove (wings spread and arched, head up in profile, a small fan of tail, an olive sprig in sage green), simplified from the flying dove in an engraving after Francis Barlow (Wellcome Collection, Public Domain Mark), with a small scroll ornament from the same engraving at the bottom of the frame, Crimson Text type, Numbers 6:24 under the name, "held in prayer by N people" as plain text, and quiet ivory/gold/sage face circles with no bird on the ending. The server applies it when no design is sent; a host can still pick plain Quiet note (Airmail is left off Blessing cards: its stripes, postmark and script verse don't suit them).

## Business detection

An email at a non-consumer domain (anything that isn't gmail, yahoo, icloud, outlook, …) marks the card `account_type = business`. That's the lead list for brand mode. Nothing else changes yet.

## Costs

Personal cards cost about a penny each (see the product brief). Fixed: Cloudflare Workers Paid $5/month, which includes D1, R2's first 10 GB, and the container minutes for stitching.
- **Blessing setup on a phone (2026-12-06 first-time review).** The "your card so far" preview scrolls away on phones instead of staying pinned (it took 40% of the screen, worse with large text). The last step asks "Where should we send your link?" and says it's the host's own email, not the recipient's. The last day defaults to A week (someone sick or grieving; the video gets finished) until the host picks; other occasions keep No end date.
