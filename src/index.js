// churpie · one Worker: pages + API + nightly sweep
// No accounts to make. Hosts confirm an email (typed, or one tap of Google); the host link is the key.
// Contributors and recipients never sign in. Everything in R2 self-deletes.

import { Hono } from 'hono'
import { isBusinessEmail, newId, newToken, plusDays, nowIso, sanitize, escapeHtml, firstName } from './lib.js'
import { MOMENTS, VIBES, vibesFor, looksFor, MOODS, SONGS, songsFor, HEADLINE_MAX, isQuiet } from './catalog.js'
import { cleanDesign, PRESETS } from '../public/cover.js'
import { FRAME_IDS } from '../public/frames.js'

const app = new Hono()

// ── Security headers on everything the Worker answers (public/_headers covers the static files) ─────────
// strict-origin: other sites (fonts, Google, Turnstile) see churpie.me, never the path, so a private /h/<token> or
// /w/<token> link can't leak through the Referer header. No frame-ancestors rule yet: the Blessing page is embedded
// on the church's site.
app.use('*', async (c, next) => {
  await next()
  const res = new Response(c.res.body, c.res) // a copy: responses from fetch() and ASSETS have read-only headers
  res.headers.set('Referrer-Policy', 'strict-origin')
  res.headers.set('X-Content-Type-Options', 'nosniff')
  if (new URL(c.req.url).protocol === 'https:') res.headers.set('Strict-Transport-Security', 'max-age=31536000')
  c.res = res
})

// ── Rate limits, per visitor, per kind of request (wrangler.toml [[ratelimits]]: LIMITER 60/min, STRICT 6/min) ──
// STRICT: anything that sends an email or makes a card. LIMITER: adding messages, uploads, and looking up an invite
// (so open cards can't be listed by guessing short invite ids). The reel maker and the admin page are left alone.
// Without the bindings (local runs, or a plan without them) nothing is limited.
function limitRule(method, path) {
  if (method === 'POST' && (path === '/api/cards' || path === '/api/lost' || path === '/api/lost/google' || /^\/api\/cards\/[^/]+\/(email|google)$/.test(path))) return 'STRICT'
  if (method === 'GET' && /^\/api\/cards\/[^/]+\/(public|email)$/.test(path)) return 'LIMITER'
  if ((method === 'POST' || method === 'PUT') && (/^\/api\/cards\/[^/]+\/clips$/.test(path) || path.startsWith('/api/clips/') || /^\/api\/watch\/[^/]+\/(reply|reaction)$/.test(path) || /^\/api\/host\/[^/]+\/(photo|intro)$/.test(path))) return 'LIMITER'
  return null
}
app.use('/api/*', async (c, next) => {
  const rule = limitRule(c.req.method, c.req.path), limiter = rule && c.env[rule]
  if (limiter) {
    const who = c.req.header('cf-connecting-ip') || 'unknown'
    const { success } = await limiter.limit({ key: `${rule}:${c.req.path.split('/').slice(0, 3).join('/')}:${who}` }).catch(() => ({ success: true }))
    if (!success) return c.json({ error: 'That was a lot of tries in a row. Wait a minute, then try again.' }, 429)
  }
  await next()
})

// constant-time comparison for shared secrets, so response timing says nothing about how much of a guess was right
function sameSecret(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false
  const x = new TextEncoder().encode(a), y = new TextEncoder().encode(b)
  let diff = x.length ^ y.length
  for (let i = 0; i < Math.max(x.length, y.length); i++) diff |= (x[i] || 0) ^ (y[i] || 0)
  return diff === 0
}

// ─────────────────────────────────────────────────────────────────────────────
// Helpers
// ─────────────────────────────────────────────────────────────────────────────

const bad = (c, msg, status = 400) => c.json({ error: msg }, status)

async function getCard(db, where, value) {
  return db.prepare(`SELECT * FROM cards WHERE ${where} = ?`).bind(value).first()
}

async function listClips(db, cardId, { includeHidden = false } = {}) {
  const sql = includeHidden
    ? `SELECT * FROM clips WHERE card_id = ? AND status IN ('ready','hidden') ORDER BY COALESCE(position, 999999), created_at`
    : `SELECT * FROM clips WHERE card_id = ? AND status = 'ready' ORDER BY COALESCE(position, 999999), created_at`
  const { results } = await db.prepare(sql).bind(cardId).all()
  return results.map(parseClip)
}

function parseClip(row) {
  return { ...row, flags: row.flags ? JSON.parse(row.flags) : [] }
}

async function logEvent(db, cardId, type) {
  await db.prepare(`INSERT INTO events (card_id, type) VALUES (?, ?)`).bind(cardId, type).run()
}

// When the card last went into the queue, and when a reel maker last picked it up.
// Read from the events log, so no schema change is needed.
async function queueTimes(db, cardId) {
  // claims count only since the host last pressed "make the reel", so a fresh try starts fresh
  const row = await db.prepare(
    `WITH q AS (SELECT MAX(at) AS queuedAt FROM events WHERE card_id = ?1 AND type = 'sent')
     SELECT q.queuedAt, MAX(e.at) AS claimedAt, COUNT(e.id) AS claims
       FROM q LEFT JOIN events e ON e.card_id = ?1 AND e.type = 'claimed' AND e.at >= q.queuedAt`
  ).bind(cardId).first()
  return { queuedAt: row?.queuedAt || null, claimedAt: row?.claimedAt || null, claims: Number(row?.claims || 0) }
}

// The host's "last day to add a message" is a real close, not just a label.
function pastDeadline(card) {
  return card.status === 'open' && !!card.deadline_at && card.deadline_at < nowIso()
}

// Unfinished cards: kept while people are still adding, then let go.
// After IDLE_DAYS with nothing new, the card gets a delete date GRACE_DAYS out (shown on the board).
// Any new message, or the host pressing "keep it", clears that date. No schema change: uses expires_at and the events log.
const IDLE_DAYS = 30
const GRACE_DAYS = 14

const parseDesign = (t) => { try { return t ? cleanDesign(JSON.parse(t)) : null } catch { return null } }

function publicCard(card, clipCount) {
  return {
    id: card.id,
    recipientName: card.recipient_name,
    hostName: card.host_name,
    moment: card.moment,
    vibe: card.vibe,
    // a Blessing card's verse (public/cover.js VERSES), so the contributor page can offer it first
    verse: card.moment === 'blessing' ? (parseDesign(card.cover_design)?.verse || 'blessing') : undefined,
    prompt: card.prompt,
    tone: card.tone,
    rules: card.rules ? JSON.parse(card.rules) : [],
    clipSeconds: card.clip_seconds,
    status: card.status,
    deadlineAt: card.deadline_at,
    deadlinePassed: pastDeadline(card),
    hasIntro: !!card.host_intro_key,
    song: card.song || null,
    headline: card.cover_headline || null,
    hasPhoto: !!card.cover_photo_key,
    design: parseDesign(card.cover_design),
    frame: card.frame || null,
    clipCount,
  }
}

function stitchAuth(c) {
  const token = c.env.STITCH_TOKEN
  const given = c.req.header('authorization')?.replace(/^Bearer\s+/i, '')
  return !!token && sameSecret(given, token)
}

// Admin "peek" links: a signed, short-lived pass that lets an admin look at a board or a reel without it
// counting as the host or the recipient opening it. Signed with STITCH_TOKEN; good for this hour and the next.
const PEEK_EXPIRED = 'This admin preview has run out. Open it again from the admin page.'
async function peekSig(env, token, hour = Math.floor(Date.now() / 3600e3)) {
  if (!env.STITCH_TOKEN) return ''
  const enc = new TextEncoder()
  const key = await crypto.subtle.importKey('raw', enc.encode(env.STITCH_TOKEN), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
  const mac = await crypto.subtle.sign('HMAC', key, enc.encode(`peek:${token}:${hour}`))
  return [...new Uint8Array(mac)].slice(0, 16).map((b) => b.toString(16).padStart(2, '0')).join('')
}
// null = an ordinary visit, 'ok' = a valid admin peek, 'expired' = a peek link that no longer checks out.
// An expired peek is refused rather than treated as an ordinary visit, so a stale admin tab can never count as "opened".
async function peekState(c, token) {
  const given = c.req.query('peek')
  if (!given) return null
  const hour = Math.floor(Date.now() / 3600e3)
  const good = [await peekSig(c.env, token, hour), await peekSig(c.env, token, hour - 1)].filter(Boolean)
  return good.includes(given) ? 'ok' : 'expired'
}

// Streams an R2 object with HTTP range support (video scrubbing on phones needs it).
async function streamObject(c, key, contentTypeFallback = 'video/mp4', extra = {}) {
  const range = c.req.header('range')
  let obj
  if (range) {
    const m = /bytes=(\d+)-(\d*)/.exec(range)
    if (m) {
      const start = Number(m[1])
      const end = m[2] ? Number(m[2]) : undefined
      obj = await c.env.CLIPS.get(key, { range: { offset: start, length: end !== undefined ? end - start + 1 : undefined } })
      if (!obj) return c.notFound()
      const total = obj.size
      const length = end !== undefined ? end - start + 1 : total - start
      return new Response(obj.body, {
        status: 206,
        headers: {
          'content-type': obj.httpMetadata?.contentType || contentTypeFallback,
          'content-range': `bytes ${start}-${start + length - 1}/${total}`,
          'content-length': String(length),
          'accept-ranges': 'bytes',
          'cache-control': 'private, max-age=3600',
          ...extra,
        },
      })
    }
  }
  obj = await c.env.CLIPS.get(key)
  if (!obj) return c.notFound()
  return new Response(obj.body, {
    headers: {
      'content-type': obj.httpMetadata?.contentType || contentTypeFallback,
      'content-length': String(obj.size),
      'accept-ranges': 'bytes',
      'cache-control': 'private, max-age=3600',
      ...extra,
    },
  })
}

// ─────────────────────────────────────────────────────────────────────────────
// Catalog (moments, vibes, ready-made prompts)
// ─────────────────────────────────────────────────────────────────────────────

app.get('/api/catalog', (c) => c.json({ moments: MOMENTS, vibes: VIBES, moods: MOODS, songs: SONGS, headlineMax: HEADLINE_MAX, turnstile: (c.env.TURNSTILE_SECRET && c.env.TURNSTILE_SITE_KEY) || null, email: emailOn(c.env), google: c.env.GOOGLE_CLIENT_ID || null, keepDays: LIFETIME(c.env) }))

// ── email: the host's board link, the finished reel, and a reminder before it's deleted ─────────────
// Sent through Resend. Off until RESEND_API_KEY (secret) is set; then hosts give a verified email.
const emailOn = (env) => !!env.RESEND_API_KEY
const LIFETIME = (env) => Number(env.CLIP_LIFETIME_DAYS || 14)
const looksLikeEmail = (e) => /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(e || '')

// A Blessing card says "video", never "reel" (Instagram's word means little to most churchgoers)
const plainWords = (t) => String(t).replace(/\breels\b/g, 'videos').replace(/\bReels\b/g, 'Videos').replace(/\breel\b/g, 'video').replace(/\bReel\b/g, 'Video')
async function sendEmail(env, { to, subject, lines, button, after = [], replyTo = null, why = "You're getting this because you made a card on churpie.me.", moment = null }) {
  if (!emailOn(env) || !to) return { skipped: true }
  if (moment === 'blessing') { subject = plainWords(subject); lines = lines.map(plainWords); after = after.map(plainWords); if (button) button = { ...button, label: plainWords(button.label) } }
  const esc = (t) => String(t).replace(/[&<>"]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[ch]))
  const p = (t) => `<p style="margin:0 0 14px;font:16px/1.5 -apple-system,Segoe UI,Helvetica,Arial,sans-serif;color:#1A1410">${esc(t)}</p>`
  const html = `<div style="background:#F5F0E8;padding:28px 16px"><div style="max-width:480px;margin:0 auto;background:#fff;border-radius:18px;padding:28px 24px">`
    + `<p style="margin:0 0 18px;font:italic 26px Georgia,serif;color:#1A1410">churpie<span style="color:#D4266A">.</span> <span style="font:italic 15px Georgia,serif;color:#7A6E5C">so they know they're loved</span></p>`
    + lines.map(p).join('')
    + (button ? `<p style="margin:22px 0"><a href="${esc(button.url)}" style="display:inline-block;background:#D4266A;color:#fff;text-decoration:none;font:700 16px -apple-system,Segoe UI,Helvetica,Arial,sans-serif;padding:14px 22px;border-radius:999px">${esc(button.label)}</a></p>` : '')
    + after.map(p).join('')
    + `<p style="margin:18px 0 0;font:13px/1.5 -apple-system,Segoe UI,Helvetica,Arial,sans-serif;color:#7A6E5C">Made by <a href="https://davidzatara.com/" style="color:inherit">David Zatara</a> in Flagstaff, Arizona. ${esc(why)}</p></div></div>`
  const text = [...lines, ...(button ? [`${button.label}: ${button.url}`] : []), ...after].join('\n\n')
  const r = await fetch(env.RESEND_URL || 'https://api.resend.com/emails', { // RESEND_URL only for local testing
    method: 'POST',
    headers: { authorization: `Bearer ${env.RESEND_API_KEY}`, 'content-type': 'application/json' },
    body: JSON.stringify({ from: env.EMAIL_FROM || 'churpie <cards@churpie.me>', to: [to], subject, html, text, ...(replyTo ? { reply_to: replyTo } : {}) }),
  }).catch((e) => ({ ok: false, status: 0, text: async () => String(e) }))
  if (!r.ok) console.error('email failed', r.status, await r.text().catch(() => ''))
  return { ok: r.ok }
}

// ── "Tell me when it's opened" ──────────────────────────────────────────────
// A contributor can leave an email after sending a message. They hear back once, a little after the reel is
// first opened: the reel, whether their message was loved, and the thank-you note if there is one.
// The email lives in its own small table and is deleted with the card. The table is made on first use, so a
// deploy needs no database step (migrations/0003_notify.sql is the same statement, for new setups).
let notifyTable = false
async function notifyDb(db) {
  if (!notifyTable) {
    await db.prepare(`CREATE TABLE IF NOT EXISTS notify (clip_id TEXT PRIMARY KEY, card_id TEXT NOT NULL, email TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')), sent_at TEXT)`).run()
    await db.prepare(`CREATE INDEX IF NOT EXISTS notify_card_idx ON notify(card_id)`).run()
    // the recipient's video back to everyone: one per card, deleted with the card (migrations/0004_reactions.sql)
    await db.prepare(`CREATE TABLE IF NOT EXISTS reactions (card_id TEXT PRIMARY KEY, storage_key TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')))`).run()
    notifyTable = true
  }
  return db
}

// The cover choices (song, headline, photo) live on the card. The columns are added on first use, the same way the
// notify tables are, so an existing database needs no manual step (migrations/0005_cover.sql records them).
let coverCols = false
async function coverDb(db) {
  if (!coverCols) {
    for (const col of ['song TEXT', 'cover_headline TEXT', 'cover_photo_key TEXT', 'cover_design TEXT', 'frame TEXT']) {
      try { await db.prepare(`ALTER TABLE cards ADD COLUMN ${col}`).run() } catch {} // already there
    }
    coverCols = true
  }
  return db
}
// Lasting facts: the anonymous shape of each card (its moment, look, song, how many messages, how long the reel took),
// with no names, emails, words or videos. Kept after the card is deleted, so the admin numbers stay true over time
// instead of shrinking every time the nightly sweep clears a card. Added on first use (migrations/0007_facts.sql records it).
let factsTable = false
async function factsDb(db) {
  if (!factsTable) {
    await db.prepare(`CREATE TABLE IF NOT EXISTS card_facts (
      card_id TEXT PRIMARY KEY, created_at TEXT NOT NULL, moment TEXT, vibe TEXT, song TEXT, clip_seconds INTEGER,
      business INTEGER NOT NULL DEFAULT 0, google INTEGER NOT NULL DEFAULT 0, photo INTEGER NOT NULL DEFAULT 0, design INTEGER NOT NULL DEFAULT 0,
      messages INTEGER, videos INTEGER, notes INTEGER, hidden INTEGER, seconds REAL, made_at TEXT, make_seconds REAL, host_key TEXT, host_domain TEXT)`).run()
    for (const col of ['host_key TEXT', 'host_domain TEXT']) { try { await db.prepare(`ALTER TABLE card_facts ADD COLUMN ${col}`).run() } catch {} } // already there
    // what an admin marked as handled or snoozed, and the phones that already opened an invite (both deleted with the card)
    await db.prepare(`CREATE TABLE IF NOT EXISTS admin_marks (card_id TEXT NOT NULL, kind TEXT NOT NULL, state TEXT NOT NULL, until TEXT, status_at TEXT, at TEXT NOT NULL, PRIMARY KEY (card_id, kind))`).run()
    await db.prepare(`CREATE TABLE IF NOT EXISTS invite_seen (card_id TEXT NOT NULL, fp TEXT NOT NULL, PRIMARY KEY (card_id, fp))`).run()
    for (const col of ['by_email TEXT', 'note TEXT']) { try { await db.prepare(`ALTER TABLE admin_marks ADD COLUMN ${col}`).run() } catch {} }
    await db.prepare(`CREATE TABLE IF NOT EXISTS admin_notes (id INTEGER PRIMARY KEY AUTOINCREMENT, card_id TEXT NOT NULL, by_email TEXT NOT NULL, text TEXT NOT NULL, at TEXT NOT NULL)`).run()
    await db.prepare(`CREATE INDEX IF NOT EXISTS admin_notes_card_idx ON admin_notes(card_id)`).run()
    await db.prepare(`CREATE TABLE IF NOT EXISTS admin_seen (email TEXT PRIMARY KEY, last_at TEXT NOT NULL, prev_at TEXT)`).run()
    await db.prepare(`CREATE INDEX IF NOT EXISTS card_facts_created_idx ON card_facts(created_at)`).run()
    // every admin number reads the events log card by card; without these it reads the whole log each time
    await db.prepare(`CREATE INDEX IF NOT EXISTS events_card_idx ON events(card_id, type)`).run()
    await db.prepare(`CREATE INDEX IF NOT EXISTS events_type_idx ON events(type, at)`).run()
    factsTable = true
  }
  return db
}
// A one-way key for a host's email (SHA-256, cut short): the same host gets the same key, and the email can't be read back.
const emailDomain = (email) => String(email || '').toLowerCase().split('@')[1] || null
async function hostKey(email) {
  if (!email) return null
  const d = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`churpie-host:${String(email).trim().toLowerCase()}`)))
  return [...d.slice(0, 12)].map((x) => x.toString(16).padStart(2, '0')).join('')
}
// the card as it is now: its moment, look and song. Safe to call more than once; the first call makes the row.
async function factsBase(db, card, { google = false } = {}) {
  if (!card) return
  await factsDb(await coverDb(db))
  await db.prepare(`INSERT OR IGNORE INTO card_facts (card_id, created_at, moment, clip_seconds, business, google) VALUES (?, ?, ?, ?, ?, ?)`)
    .bind(card.id, card.created_at || nowIso(), card.moment, card.clip_seconds, card.account_type === 'business' ? 1 : 0, google ? 1 : 0).run()
  const key = await hostKey(card.host_email)
  if (key) await db.prepare(`UPDATE card_facts SET host_key = ?, host_domain = ? WHERE card_id = ?`).bind(key, emailDomain(card.host_email), card.id).run()
  await db.prepare(`UPDATE card_facts SET vibe = ?, song = ?, photo = ?, design = ? WHERE card_id = ?`)
    .bind(card.vibe || null, card.song || null, card.cover_photo_key ? 1 : 0, card.cover_design ? 1 : 0, card.id).run()
}
// once the reel exists: how many messages went in, and how long it took from "make the reel" to done
async function factsMade(db, card) {
  await factsBase(db, card)
  const k = await db.prepare(`SELECT COALESCE(SUM(status = 'ready'), 0) AS messages, COALESCE(SUM(status = 'ready' AND kind = 'video'), 0) AS videos,
      COALESCE(SUM(status = 'ready' AND kind = 'text'), 0) AS notes, COALESCE(SUM(status = 'hidden'), 0) AS hidden,
      COALESCE(SUM(CASE WHEN status = 'ready' THEN duration END), 0) AS seconds FROM clips WHERE card_id = ?`).bind(card.id).first()
  const asked = await db.prepare(`SELECT MAX(at) AS at FROM events WHERE card_id = ? AND type = 'sent'`).bind(card.id).first()
  const now = nowIso()
  const took = asked?.at ? Math.max(0, (Date.parse(now) - Date.parse(asked.at)) / 1000) : null
  await db.prepare(`UPDATE card_facts SET messages = ?, videos = ?, notes = ?, hidden = ?, seconds = ?, made_at = ?, make_seconds = ? WHERE card_id = ?`)
    .bind(k.messages, k.videos, k.notes, k.hidden, k.seconds, now, took, card.id).run()
}
// Cards made before the facts existed: live ones are copied in full, deleted ones keep at least the day they were made.
// Runs once per Worker start, from the admin page only, so the public pages never wait on it.
let factsFilled = false
async function factsBackfill(db) {
  await factsDb(await coverDb(db))
  if (factsFilled) return
  await db.batch([
    db.prepare(`INSERT OR IGNORE INTO card_facts (card_id, created_at, moment, vibe, song, clip_seconds, business, photo, design, made_at)
      SELECT id, created_at, moment, vibe, song, clip_seconds, account_type = 'business', cover_photo_key IS NOT NULL, cover_design IS NOT NULL,
             CASE WHEN final_key IS NOT NULL THEN sent_at END FROM cards`),
    db.prepare(`UPDATE card_facts SET
        messages = (SELECT COUNT(*) FROM clips k WHERE k.card_id = card_facts.card_id AND k.status = 'ready'),
        videos = (SELECT COUNT(*) FROM clips k WHERE k.card_id = card_facts.card_id AND k.status = 'ready' AND k.kind = 'video'),
        notes = (SELECT COUNT(*) FROM clips k WHERE k.card_id = card_facts.card_id AND k.status = 'ready' AND k.kind = 'text'),
        hidden = (SELECT COUNT(*) FROM clips k WHERE k.card_id = card_facts.card_id AND k.status = 'hidden'),
        seconds = (SELECT COALESCE(SUM(duration), 0) FROM clips k WHERE k.card_id = card_facts.card_id AND k.status = 'ready')
      WHERE made_at IS NOT NULL AND messages IS NULL AND card_id IN (SELECT id FROM cards)`),
    db.prepare(`INSERT OR IGNORE INTO card_facts (card_id, created_at) SELECT card_id, MIN(at) FROM events WHERE type = 'created' GROUP BY card_id`),
    db.prepare(`UPDATE card_facts SET google = 1 WHERE google = 0 AND card_id IN (SELECT card_id FROM events WHERE type = 'google')`),
  ])
  const { results: keyless } = await db.prepare(`SELECT c.id, c.host_email FROM cards c JOIN card_facts f ON f.card_id = c.id WHERE (f.host_key IS NULL OR f.host_domain IS NULL) AND c.host_email IS NOT NULL LIMIT 500`).all()
  if (keyless.length) await db.batch(await Promise.all(keyless.map(async (r) => db.prepare(`UPDATE card_facts SET host_key = ?, host_domain = ? WHERE card_id = ?`).bind(await hostKey(r.host_email), emailDomain(r.host_email), r.id))))
  factsFilled = true
}
const factsQuiet = (p) => p.catch((e) => console.log('facts', e.message)) // the numbers never get in the way of a card

// the look, song and headline a host asked for, checked against what suits the card; undefined means "leave it"
function coverChoices(b, moment) {
  const out = {}
  if (b.vibe !== undefined) { if (!looksFor(moment).some((v) => v.id === b.vibe)) return { error: "That look doesn't suit this card." }; out.vibe = b.vibe }
  if (b.song !== undefined) {
    if (!b.song) out.song = null
    else if (songsFor(moment).some((x) => x.id === b.song)) out.song = b.song
    else return { error: "That song isn't one we have." }
  }
  if (b.headline !== undefined) out.cover_headline = sanitize(b.headline, HEADLINE_MAX) || null
  // the illustrated border around every message in the reel (public/frames.js); null means full screen
  if (b.frame !== undefined) {
    if (!b.frame) out.frame = null
    else if (FRAME_IDS.includes(b.frame)) out.frame = b.frame
    else return { error: "That frame isn't one we have." }
  }
  // a design the host built layer by layer (public/cover.js). A memorial keeps only the quiet choices.
  if (b.design !== undefined) {
    const d = b.design ? cleanDesign(b.design) : null
    if (d && isQuiet(moment)) { // a memorial or a blessing keeps only the quiet choices
      if (d.paper === 'party') d.paper = 'ivory'
      if (d.type === 'marker' || d.type === 'round') d.type = 'gentle'
      d.decor = d.decor.filter((k) => k !== 'doodles')
      d.fall = 'none'
    }
    out.cover_design = d ? JSON.stringify(d) : null
  }
  return out
}

async function reactionOf(db, cardId) {
  return (await notifyDb(db)).prepare(`SELECT storage_key, created_at FROM reactions WHERE card_id = ?`).bind(cardId).first()
}

// Runs every minute with the reel-maker wake-up. Kept tiny: one query when nothing is due.
async function tellContributors(env) {
  if (!emailOn(env)) return { skipped: 'email off' }
  const db = await notifyDb(env.DB)
  // wait a little after the first open, so the email can carry the love and the thank-you note too
  const wait = Number(env.NOTIFY_AFTER_MINUTES ?? 30)
  const cutoff = new Date(Date.now() - wait * 60000).toISOString()
  const { results } = await db.prepare(
    `SELECT n.clip_id, n.email, k.contributor_name, k.loved, c.id AS card_id, c.recipient_name, c.moment, c.watch_token, c.expires_at,
            EXISTS(SELECT 1 FROM reactions x WHERE x.card_id = c.id) AS reacted
       FROM notify n JOIN cards c ON c.id = n.card_id JOIN clips k ON k.id = n.clip_id
      WHERE n.sent_at IS NULL AND c.status = 'sent' AND k.status = 'ready'
        AND (SELECT MIN(e.at) FROM events e WHERE e.card_id = c.id AND e.type = 'opened') <= ?
      LIMIT 20`
  ).bind(cutoff).all()
  let told = 0
  const notes = new Map()
  for (const r of results) {
    // claim it first: if two runs overlap, only one sends
    const claim = await db.prepare(`UPDATE notify SET sent_at = ? WHERE clip_id = ? AND sent_at IS NULL`).bind(nowIso(), r.clip_id).run()
    if (!claim.meta.changes) continue
    if (!notes.has(r.card_id)) notes.set(r.card_id, (await db.prepare(`SELECT text FROM replies WHERE card_id = ? ORDER BY created_at DESC LIMIT 1`).bind(r.card_id).first())?.text || '')
    const note = notes.get(r.card_id)
    const first = firstName(r.recipient_name)
    const you = String(r.contributor_name || '').trim().split(/\s+/)[0] || 'Hi'
    const memorial = r.moment === 'memory'
    const until = r.expires_at ? new Date(r.expires_at).toLocaleDateString('en-US', { month: 'long', day: 'numeric', timeZone: 'UTC' }) : ''
    await sendEmail(env, {
      to: r.email,
      moment: r.moment,
      subject: memorial ? `The reel in memory of ${first} has been watched` : `${first} opened the reel you were part of`,
      lines: [
        memorial ? `${you}, the reel in memory of ${first} has been watched.` : `${you}, ${first} watched the reel you helped make.`,
        ...(r.loved > 0 ? [memorial ? 'Your message was marked as loved.' : `${first} tapped "Love it" on your message.`] : []),
        ...(note ? [memorial ? `A note came back for everyone: “${note}”` : `${first} wrote back to everyone: “${note}”`] : []),
        ...(r.reacted && !memorial ? [`${first} also recorded a video back for everyone. It's waiting under the reel.`] : []),
        memorial ? 'Here it is, so you can see what everyone remembered.' : 'Here it is, so you can see what everyone said.',
      ],
      button: { label: 'Watch the reel', url: `${env.APP_URL}/w/${r.watch_token}?guest=1` },
      after: [
        `${until ? `It's there until ${until}. Then` : 'Soon'} churpie deletes the reel, every message and this email address, as promised.`,
        ...(memorial ? [] : [`Is there someone you'd make one for? Starting one takes a minute: ${env.APP_URL}/new`]),
      ],
      why: "You're getting this one email because you asked to hear when the reel was opened.",
    })
    await logEvent(db, r.card_id, 'told')
    told++
  }
  return { told }
}

// Whether the host has opened the board link from their email yet. Messages can come in before they do (the invite link
// is handed over straight away, Dec 2026, so nobody waits on an inbox); the board, and so making and sending the reel,
// still only opens from that email.
async function needsVerify(db, cardId) {
  const row = await db.prepare(`SELECT
      EXISTS(SELECT 1 FROM events WHERE card_id = ?1 AND type = 'needs_verify') AS needs,
      EXISTS(SELECT 1 FROM events WHERE card_id = ?1 AND type = 'verified') AS done`).bind(cardId).first()
  return !!row?.needs && !row?.done
}

// The first email: the board link. Opening it confirms the address and opens the card.
function sendBoardEmail(env, { to, recipientName, hostName, hostToken }) {
  const first = firstName(recipientName)
  return sendEmail(env, {
    to,
    subject: `Your private link to ${first}'s card`,
    lines: [`Hi ${hostName.split(' ')[0]},`, `Your card for ${first} is ready. People can already add to it from the invite link you shared. Open your card here to see who's in, hide anything you'd rather leave out, and send the finished video when you're ready.`],
    button: { label: 'Open my card', url: `${env.APP_URL}/h/${hostToken}` },
    after: ['Keep this email. Your card page is private to you, and this link is how you get back to it from any phone or computer.'],
  })
}

// ── bounces: Resend tells us by webhook when an address can't take mail ──────
// One-time setup: Resend > Webhooks > add https://churpie.me/api/resend/webhook with events
// email.bounced and email.complained, then save its signing secret as the Worker secret RESEND_WEBHOOK_SECRET.
async function resendSignatureOk(env, req, body) {
  const secret = env.RESEND_WEBHOOK_SECRET
  const id = req.header('svix-id'), ts = req.header('svix-timestamp'), sigs = req.header('svix-signature')
  if (!secret || !id || !ts || !sigs) return false
  if (Math.abs(Date.now() / 1000 - Number(ts)) > 300) return false // older than 5 minutes: a replay
  const raw = Uint8Array.from(atob(secret.replace(/^whsec_/, '')), (ch) => ch.charCodeAt(0))
  const key = await crypto.subtle.importKey('raw', raw, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`${id}.${ts}.${body}`)))
  const want = btoa(String.fromCharCode(...mac))
  return sigs.split(' ').some((s) => s.split(',')[1] === want)
}

app.post('/api/resend/webhook', async (c) => {
  const body = await c.req.text()
  if (!(await resendSignatureOk(c.env, c.req, body))) return bad(c, 'Bad signature.', 401)
  let ev = {}; try { ev = JSON.parse(body) } catch {}
  const type = { 'email.bounced': 'email_bounced', 'email.complained': 'email_complained' }[ev.type]
  if (!type) return c.json({ ok: true })
  console.log('email problem', ev.type, ev.data?.bounce?.type || '', ev.data?.bounce?.message || '')
  for (const to of [].concat(ev.data?.to || [])) {
    const email = String(to).toLowerCase()
    // only cards still using this address, so a host who already fixed it isn't flagged again
    const { results } = await c.env.DB.prepare(`SELECT id FROM cards WHERE host_email = ?`).bind(email).all()
    for (const r of results) await logEvent(c.env.DB, r.id, type)
  }
  return c.json({ ok: true })
})

const hasBounced = async (db, email) => !!(await db.prepare(
  `SELECT 1 FROM events e JOIN cards c ON c.id = e.card_id WHERE c.host_email = ? AND e.type = 'email_bounced'
     AND e.at > COALESCE((SELECT MAX(at) FROM events WHERE card_id = c.id AND type = 'email_changed'), '') LIMIT 1`).bind(email).first())

// The "check your email" screen asks this, so a bounce shows up there instead of leaving the host waiting.
// Only says yes/no; never shows the address.
app.get('/api/cards/:id/email', async (c) => {
  const id = c.req.param('id')
  const row = await c.env.DB.prepare(`SELECT
      EXISTS(SELECT 1 FROM events WHERE card_id = ?1 AND type = 'verified') AS verified,
      (SELECT MAX(at) FROM events WHERE card_id = ?1 AND type = 'email_bounced') AS bouncedAt,
      (SELECT MAX(at) FROM events WHERE card_id = ?1 AND type = 'email_changed') AS changedAt`).bind(id).first()
  const bounced = !!row?.bouncedAt && (!row.changedAt || row.bouncedAt > row.changedAt)
  return c.json({ verified: !!row?.verified, bounced })
})

// Fix the address and send the board link again. Only before the card is opened: until then the
// card id is known only to the person who just made it (the invite link isn't shown yet).
app.post('/api/cards/:id/email', async (c) => {
  const b = await c.req.json().catch(() => ({}))
  if (!(await isPerson(c, b.turnstile))) return bad(c, NOT_A_PERSON, 403)
  const card = await getCard(c.env.DB, 'id', c.req.param('id'))
  if (!card) return bad(c, "We can't find that card. Start a new one.", 404)
  if (!(await needsVerify(c.env.DB, card.id))) return bad(c, 'This card is already open. Use the link in your email.', 409)
  const email = sanitize(b.email, 120)?.toLowerCase()
  if (!looksLikeEmail(email)) return bad(c, 'Check the email address.')
  if (await hasBounced(c.env.DB, email)) return bad(c, "Email to that address bounces. Check it for a typo, or use a different one.")
  const tries = await c.env.DB.prepare(`SELECT COUNT(*) AS n FROM events WHERE card_id = ? AND type = 'email_changed'`).bind(card.id).first()
  if ((tries?.n || 0) >= 5) return bad(c, 'That is a lot of tries. Start a new card with an address you know works.', 429)
  await c.env.DB.prepare(`UPDATE cards SET host_email = ?, account_type = ? WHERE id = ?`)
    .bind(email, isBusinessEmail(email) ? 'business' : 'personal', card.id).run()
  await logEvent(c.env.DB, card.id, 'email_changed')
  const sent = await sendBoardEmail(c.env, { to: email, recipientName: card.recipient_name, hostName: card.host_name, hostToken: card.host_token })
  if (!sent.ok) return bad(c, "We couldn't send the email. Check the address and try once more.", 502)
  return c.json({ ok: true, email })
})

// ── "Continue with Google": Google vouches for the email, so the card opens right away ──
// Needs only GOOGLE_CLIENT_ID (a public value in wrangler.toml). No secret, no stored Google data:
// we check Google's signature on the sign-in token and keep just the email.
let googleKeys = { at: 0, keys: [] }
const b64url = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (s.length % 4)) % 4)), (ch) => ch.charCodeAt(0))
async function googleEmail(env, credential) {
  try {
    if (!env.GOOGLE_CLIENT_ID || typeof credential !== 'string') return null
    const [h, p, sig] = credential.split('.'); if (!sig) return null
    const header = JSON.parse(new TextDecoder().decode(b64url(h)))
    const claims = JSON.parse(new TextDecoder().decode(b64url(p)))
    if (header.alg !== 'RS256') return null
    let jwk = googleKeys.keys.find((k) => k.kid === header.kid)
    if (!jwk || Date.now() - googleKeys.at > 6 * 3600e3) {
      const r = await fetch('https://www.googleapis.com/oauth2/v3/certs')
      googleKeys = { at: Date.now(), keys: (await r.json()).keys || [] }
      jwk = googleKeys.keys.find((k) => k.kid === header.kid)
    }
    if (!jwk) return null
    const key = await crypto.subtle.importKey('jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify'])
    if (!(await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, b64url(sig), new TextEncoder().encode(`${h}.${p}`)))) return null
    if (!['accounts.google.com', 'https://accounts.google.com'].includes(claims.iss)) return null
    if (claims.aud !== env.GOOGLE_CLIENT_ID || claims.exp * 1000 < Date.now() || !claims.email_verified) return null
    return String(claims.email).toLowerCase()
  } catch { return null }
}

// Waiting on an email that bounced (or never came)? The browser that made the card can sign in with
// Google instead: Google vouches for the new address and the card opens. Only before it's opened,
// when the card id is known only to whoever just made it.
app.post('/api/cards/:id/google', async (c) => {
  const b = await c.req.json().catch(() => ({}))
  const card = await getCard(c.env.DB, 'id', c.req.param('id'))
  if (!card) return bad(c, "We can't find that card. Start a new one.", 404)
  if (!(await needsVerify(c.env.DB, card.id))) return bad(c, 'This card is already open. Use the link in your email.', 409)
  const email = await googleEmail(c.env, b.credential)
  if (!email) return bad(c, "Google sign-in didn't go through. Tap the Google button again.", 401)
  await c.env.DB.prepare(`UPDATE cards SET host_email = ?, account_type = ? WHERE id = ?`)
    .bind(email, isBusinessEmail(email) ? 'business' : 'personal', card.id).run()
  await logEvent(c.env.DB, card.id, 'email_changed')
  await logEvent(c.env.DB, card.id, 'verified')
  c.executionCtx.waitUntil(sendBoardEmail(c.env, { to: email, recipientName: card.recipient_name, hostName: card.host_name, hostToken: card.host_token }))
  return c.json({ host: `${c.env.APP_URL}/h/${card.host_token}` })
})

// "Lost your card?" with Google: no email round trip, straight to the boards made with that address
app.post('/api/lost/google', async (c) => {
  const b = await c.req.json().catch(() => ({}))
  const email = await googleEmail(c.env, b.credential)
  if (!email) return bad(c, "Google sign-in didn't go through. Tap the Google button again.", 401)
  const { results } = await c.env.DB.prepare(`SELECT recipient_name, host_token, status FROM cards WHERE host_email = ? ORDER BY created_at DESC LIMIT 20`).bind(email).all()
  return c.json({ email, cards: results.map((r) => ({ name: r.recipient_name, status: r.status, url: `${c.env.APP_URL}/h/${r.host_token}` })) })
})

// Cloudflare Turnstile: an invisible "are you a person" check on making cards and sending messages.
// Off until both TURNSTILE_SITE_KEY (variable) and TURNSTILE_SECRET (secret) are set.
async function isPerson(c, token) {
  if (!c.env.TURNSTILE_SECRET || !c.env.TURNSTILE_SITE_KEY) return true
  if (!token) return false
  const form = new FormData()
  form.append('secret', c.env.TURNSTILE_SECRET)
  form.append('response', String(token))
  const ip = c.req.header('cf-connecting-ip'); if (ip) form.append('remoteip', ip)
  const r = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', { method: 'POST', body: form }).then((x) => x.json()).catch(() => ({ success: false }))
  return !!r.success
}
const NOT_A_PERSON = "We couldn't confirm you're a person. Refresh the page and try once more."


// ─────────────────────────────────────────────────────────────────────────────
// Host: create a card
// ─────────────────────────────────────────────────────────────────────────────

app.post('/api/cards', async (c) => {
  const b = await c.req.json().catch(() => ({}))
  if (!(await isPerson(c, b.turnstile))) return bad(c, NOT_A_PERSON, 403)
  const recipientName = sanitize(b.recipientName, 60)
  const hostName = sanitize(b.hostName, 60)
  const prompt = sanitize(b.prompt, 240)
  const moment = MOMENTS.find((m) => m.id === b.moment) ? b.moment : 'birthday'
  // only a theme that suits the moment; anything else falls back to the moment's own
  const fits = looksFor(moment)
  const vibe = fits.find((v) => v.id === b.vibe) ? b.vibe : (fits[0]?.id || 'postcard')
  // a Blessing card the host didn't restyle wears the Hymnal design (ivory, double rule, dove, Numbers 6:24)
  // (only when no design was sent at all: a host who picked plain Quiet note sends design: null and keeps it)
  const design = b.design !== undefined ? (b.design || null) : (moment === 'blessing' && vibe === 'quietnote' ? { ...PRESETS.hymnal } : null)
  const cover = coverChoices({ song: b.song || null, headline: b.headline || '', design, frame: b.frame || null }, moment)
  let tone = ['funny', 'heartfelt', 'hype', 'quiet'].includes(b.tone) ? b.tone : null
  if (isQuiet(moment) && tone === 'hype') tone = 'quiet' // big energy never fits a memorial or a blessing
  if (moment === 'blessing' && tone === 'funny') tone = 'quiet' // nor does a joke on a prayer card
  const rules = Array.isArray(b.rules) ? b.rules.map((r) => sanitize(r, 80)).filter(Boolean).slice(0, 5) : []
  const clipSeconds = Number(b.clipSeconds) === 30 ? 30 : 15
  let hostEmail = sanitize(b.hostEmail, 120)?.toLowerCase() || null
  const byGoogle = !!b.googleCredential
  if (byGoogle) {
    hostEmail = await googleEmail(c.env, b.googleCredential)
    if (!hostEmail) return bad(c, "Google sign-in didn't go through. Tap the Google button again, or use your email instead.", 401)
  }
  const deadlineAt = b.deadlineAt ? new Date(b.deadlineAt).toISOString() : null

  if (!recipientName) return bad(c, "Who's it for? Even just a first name.")
  if (!hostName) return bad(c, "Add your name so people know who's asking.")
  if (!prompt) return bad(c, 'Write the one question everyone will answer.')
  if (emailOn(c.env) && !looksLikeEmail(hostEmail)) return bad(c, "Add your email. It's where the link to your card and the finished reel go.")
  if (emailOn(c.env) && !byGoogle && (await hasBounced(c.env.DB, hostEmail))) return bad(c, "Email to that address bounces. Check it for a typo, or use a different one.")

  const id = newId(8)
  const hostToken = newToken()
  const watchToken = newToken()
  const accountType = hostEmail && isBusinessEmail(hostEmail) ? 'business' : 'personal'

  await c.env.DB.prepare(
    `INSERT INTO cards (id, host_token, watch_token, recipient_name, moment, vibe, prompt, tone, rules, host_name, host_email, account_type, clip_seconds, deadline_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  )
    .bind(id, hostToken, watchToken, recipientName, moment, vibe, prompt, tone, JSON.stringify(rules), hostName, hostEmail, accountType, clipSeconds, deadlineAt)
    .run()
  if (!cover.error && (cover.song || cover.cover_headline || cover.cover_design || cover.frame)) {
    await (await coverDb(c.env.DB)).prepare(`UPDATE cards SET song = ?, cover_headline = ?, cover_design = ?, frame = ? WHERE id = ?`).bind(cover.song || null, cover.cover_headline || null, cover.cover_design || null, cover.frame || null, id).run()
  }
  c.executionCtx.waitUntil(refreshOg(c.env, id, ['invite']))
  await logEvent(c.env.DB, id, 'created')
  // started from a partner site's link (/new?from=dlc): one event with no names or emails, so the admin can count them
  if (b.from === 'dlc') await logEvent(c.env.DB, id, 'from_dlc')
  await factsQuiet(getCard(c.env.DB, 'id', id).then((card) => factsBase(c.env.DB, card, { google: byGoogle })))

  const base = c.env.APP_URL
  if (emailOn(c.env) && byGoogle) {
    await logEvent(c.env.DB, id, 'google')
    // Google already confirmed the address: open the card now, and email the board link as a keepsake
    c.executionCtx.waitUntil(sendBoardEmail(c.env, { to: hostEmail, recipientName, hostName, hostToken }))
  } else if (emailOn(c.env)) {
    // the board link is the key, so it only goes to the inbox; opening it confirms the email and opens the card
    await logEvent(c.env.DB, id, 'needs_verify')
    const sent = await sendBoardEmail(c.env, { to: hostEmail, recipientName, hostName, hostToken })
    if (!sent.ok) return bad(c, "We couldn't send the email. Check the address and try once more.", 502)
    // the invite link isn't the secret part, so they can start sharing now; the private board link only goes by email
    return c.json({ id, checkEmail: true, email: hostEmail, links: { invite: `${base}/c/${id}` } })
  }
  return c.json({
    id,
    hostToken,
    links: {
      host: `${base}/h/${hostToken}`,
      invite: `${base}/c/${id}`,
      watch: `${base}/w/${watchToken}`,
    },
    accountType,
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// Contributor: what the invite link shows, and submitting a clip
// ─────────────────────────────────────────────────────────────────────────────

// a friend opened the invite (sent once per phone by the invite page): invites opened vs messages sent is how well a card spreads
app.post('/api/cards/:id/seen', async (c) => {
  const card = await getCard(c.env.DB, 'id', c.req.param('id'))
  if (!card || card.status !== 'open') return c.json({ ok: true })
  // a one-way fingerprint of the connection and browser, kept only with this card and deleted with it
  const raw = `${card.id}|${c.req.header('cf-connecting-ip') || ''}|${c.req.header('user-agent') || ''}`
  const fp = [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(raw)))].slice(0, 10).map((x) => x.toString(16).padStart(2, '0')).join('')
  const db = await factsDb(c.env.DB)
  const r = await db.prepare(`INSERT OR IGNORE INTO invite_seen (card_id, fp) VALUES (?, ?)`).bind(card.id, fp).run()
  if (r.meta.changes) await logEvent(db, card.id, 'invite_view')
  return c.json({ ok: true })
})

app.get('/api/cards/:id/public', async (c) => {
  const card = await getCard(c.env.DB, 'id', c.req.param('id'))
  if (!card) return bad(c, "This card isn't here anymore.", 404)
  const { count } = await c.env.DB.prepare(`SELECT COUNT(*) AS count FROM clips WHERE card_id = ? AND status = 'ready'`).bind(card.id).first()
  // who's already in, names as they typed them, so a guest can see the crowd (never the messages)
  const { results: inRows } = await c.env.DB.prepare(`SELECT contributor_name FROM clips WHERE card_id = ? AND status = 'ready' ORDER BY created_at DESC LIMIT 5`).bind(card.id).all()
  const names = inRows.map((r) => String(r.contributor_name || '').trim().slice(0, 24)).filter(Boolean)
  // full is checked up front, so nobody records a message that can't go in
  return c.json({ ...publicCard(card, count), names, full: count >= Number(c.env.MAX_CLIPS_PER_CARD || 50), notYet: false, canNotify: emailOn(c.env) })
})

app.get('/api/cards/:id/intro', async (c) => {
  const card = await getCard(c.env.DB, 'id', c.req.param('id'))
  if (!card?.host_intro_key) return c.notFound()
  return streamObject(c, card.host_intro_key)
})

// Step 1: register the clip, get an upload target.
app.post('/api/cards/:id/clips', async (c) => {
  const card = await getCard(c.env.DB, 'id', c.req.param('id'))
  if (!card) return bad(c, "This card isn't here anymore.", 404)
  if (card.status !== 'open') return bad(c, card.status === 'ready' || card.status === 'sent' || card.status === 'expired' ? `${card.host_name} already made the reel, so this card is closed.` : `${card.host_name} closed messages to make the reel.`, 409)

  if (pastDeadline(card)) return bad(c, `The last day to add a message for ${card.recipient_name} has passed.`, 409)

  const b = await c.req.json().catch(() => ({}))
  if (!(await isPerson(c, b.turnstile))) return bad(c, NOT_A_PERSON, 403)
  const name = sanitize(b.name, 40)
  const location = sanitize(b.location, 40) || null
  const kind = b.kind === 'text' ? 'text' : 'video'
  const text = kind === 'text' ? sanitize(b.text, 280) : null
  if (!name) return bad(c, 'Add your name so they know who this is from.')
  if (kind === 'text' && !text) return bad(c, 'Write a few words first.')

  const { count } = await c.env.DB.prepare(`SELECT COUNT(*) AS count FROM clips WHERE card_id = ? AND status IN ('ready','uploading','hidden')`).bind(card.id).first()
  if (count >= Number(c.env.MAX_CLIPS_PER_CARD || 50)) return bad(c, `This card is full. You can still start a card of your own for ${card.recipient_name} from this page.`, 409)

  const clipId = newId(10)
  const editToken = newToken()
  const contentType = kind === 'video' ? (String(b.contentType || 'video/mp4').startsWith('video/') ? b.contentType : 'video/mp4') : null
  const ext = contentType?.includes('webm') ? 'webm' : contentType?.includes('quicktime') ? 'mov' : 'mp4'
  const storageKey = kind === 'video' ? `clips/${card.id}/${clipId}.${ext}` : null

  await c.env.DB.prepare(
    `INSERT INTO clips (id, card_id, edit_token, contributor_name, location, kind, text, storage_key, content_type, status)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  )
    .bind(clipId, card.id, editToken, name, location, kind, text, storageKey, contentType, kind === 'text' ? 'ready' : 'uploading')
    .run()

  if (kind === 'text') await logEvent(c.env.DB, card.id, 'clip')
  // someone is still adding: a quiet card's delete date goes away
  if (card.expires_at) await c.env.DB.prepare(`UPDATE cards SET expires_at = NULL WHERE id = ? AND status = 'open'`).bind(card.id).run()

  return c.json({
    clipId,
    editToken,
    uploadUrl: kind === 'video' ? `/api/clips/${clipId}/upload?edit=${editToken}` : null,
    editUrl: `${c.env.APP_URL}/c/${card.id}?edit=${editToken}`,
  })
})

// Step 2: the phone PUTs the file straight through to R2. No S3 keys anywhere.
app.put('/api/clips/:clipId/upload', async (c) => {
  const clip = await c.env.DB.prepare(`SELECT * FROM clips WHERE id = ?`).bind(c.req.param('clipId')).first()
  if (!clip) return c.notFound()
  if (clip.edit_token !== c.req.query('edit')) return bad(c, "That link doesn't match this message. Use the private link you saved.", 403)
  if (clip.kind !== 'video') return bad(c, 'Written messages have nothing to upload.')

  const maxBytes = Number(c.env.MAX_UPLOAD_MB || 200) * 1024 * 1024
  const len = Number(c.req.header('content-length') || 0)
  if (len > maxBytes) return bad(c, `That video is too big. Trim it on your phone to under ${c.env.MAX_UPLOAD_MB || 200} MB, or record here instead.`, 413)

  const contentType = c.req.header('content-type') || clip.content_type || 'video/mp4'
  const obj = await c.env.CLIPS.put(clip.storage_key, c.req.raw.body, {
    httpMetadata: { contentType },
  })
  await c.env.DB.prepare(`UPDATE clips SET status = 'ready', bytes = ?, content_type = ?, flags = NULL WHERE id = ?`)
    .bind(obj.size, contentType, clip.id)
    .run()
  // counted once per message: re-recording the same message replaces it, it isn't a new one
  await logEvent(c.env.DB, clip.card_id, clip.status === 'uploading' ? 'clip' : 'clip_replaced')
  return c.json({ ok: true, bytes: obj.size })
})

// Big videos (a phone's own camera can make 100+ MB) go up in pieces. Cloudflare turns away any single
// request over 100 MB before the Worker sees it, so one file is sent as several smaller requests and
// R2 joins them back together. Same clip, same key, same "ready" at the end as the one-request path above.
async function videoClip(c) {
  const clip = await c.env.DB.prepare(`SELECT * FROM clips WHERE id = ?`).bind(c.req.param('clipId')).first()
  if (!clip) return { error: c.notFound() }
  if (clip.edit_token !== c.req.query('edit')) return { error: bad(c, "That link doesn't match this message. Use the private link you saved.", 403) }
  if (clip.kind !== 'video') return { error: bad(c, 'Written messages have nothing to upload.') }
  return { clip }
}

app.post('/api/clips/:clipId/parts', async (c) => {
  const { clip, error } = await videoClip(c); if (error) return error
  const b = await c.req.json().catch(() => ({}))
  const maxBytes = Number(c.env.MAX_UPLOAD_MB || 300) * 1024 * 1024
  if (Number(b.size) > maxBytes) return bad(c, `That video is over ${c.env.MAX_UPLOAD_MB || 300} MB. Record it here instead, or trim it on your phone first.`, 413)
  const contentType = String(b.contentType || clip.content_type || 'video/mp4')
  const mpu = await c.env.CLIPS.createMultipartUpload(clip.storage_key, { httpMetadata: { contentType: contentType.startsWith('video/') ? contentType : 'video/mp4' } })
  return c.json({ uploadId: mpu.uploadId })
})

app.put('/api/clips/:clipId/parts/:n', async (c) => {
  const { clip, error } = await videoClip(c); if (error) return error
  const n = Number(c.req.param('n'))
  if (!Number.isInteger(n) || n < 1 || n > 100) return bad(c, 'That piece of the video is out of order. Try once more.')
  const mpu = c.env.CLIPS.resumeMultipartUpload(clip.storage_key, c.req.query('uploadId'))
  const part = await mpu.uploadPart(n, c.req.raw.body)
  return c.json(part) // { partNumber, etag }
})

app.post('/api/clips/:clipId/parts/done', async (c) => {
  const { clip, error } = await videoClip(c); if (error) return error
  const b = await c.req.json().catch(() => ({}))
  const parts = Array.isArray(b.parts) ? b.parts.map((p) => ({ partNumber: Number(p.partNumber), etag: String(p.etag) })) : []
  if (!parts.length) return bad(c, "The video didn't arrive. Try once more.")
  const mpu = c.env.CLIPS.resumeMultipartUpload(clip.storage_key, String(b.uploadId || ''))
  const obj = await mpu.complete(parts)
  await c.env.DB.prepare(`UPDATE clips SET status = 'ready', bytes = ?, content_type = ?, flags = NULL WHERE id = ?`)
    .bind(obj.size, obj.httpMetadata?.contentType || clip.content_type || 'video/mp4', clip.id)
    .run()
  await logEvent(c.env.DB, clip.card_id, clip.status === 'uploading' ? 'clip' : 'clip_replaced')
  return c.json({ ok: true, bytes: obj.size })
})

app.get('/api/clips/by-edit/:token', async (c) => {
  const clip = await c.env.DB.prepare(`SELECT id FROM clips WHERE edit_token = ? AND status != 'removed'`).bind(c.req.param('token')).first()
  return c.json({ clipId: clip?.id || null })
})

// The contributor's own clip: see it, replace it (re-upload to the same key), or remove it.
app.get('/api/clips/:clipId', async (c) => {
  const clip = await c.env.DB.prepare(`SELECT * FROM clips WHERE id = ?`).bind(c.req.param('clipId')).first()
  if (!clip || clip.edit_token !== c.req.query('edit')) return c.notFound()
  const card = await getCard(c.env.DB, 'id', clip.card_id)
  return c.json({ clip: { id: clip.id, name: clip.contributor_name, kind: clip.kind, text: clip.text, status: clip.status, locked: card.status !== 'open' } })
})

// "Tell me when it's opened": the contributor's own choice, made with their private edit link. An empty email takes it back.
app.post('/api/clips/:clipId/notify', async (c) => {
  if (!emailOn(c.env)) return bad(c, "Email isn't switched on here, so we can't tell you.", 409)
  const clip = await c.env.DB.prepare(`SELECT * FROM clips WHERE id = ?`).bind(c.req.param('clipId')).first()
  if (!clip || clip.edit_token !== c.req.query('edit') || clip.status === 'removed') return c.notFound()
  const b = await c.req.json().catch(() => ({}))
  const email = sanitize(b.email, 120).toLowerCase()
  const db = await notifyDb(c.env.DB)
  if (!email) { await db.prepare(`DELETE FROM notify WHERE clip_id = ?`).bind(clip.id).run(); return c.json({ ok: true, on: false }) }
  if (!looksLikeEmail(email)) return bad(c, "That email doesn't look right. Check it for a typo.")
  const had = await db.prepare(`SELECT 1 AS x FROM notify WHERE clip_id = ?`).bind(clip.id).first()
  await db.prepare(`INSERT INTO notify (clip_id, card_id, email) VALUES (?, ?, ?) ON CONFLICT(clip_id) DO UPDATE SET email = excluded.email`).bind(clip.id, clip.card_id, email).run()
  if (!had) await logEvent(db, clip.card_id, 'optin')
  return c.json({ ok: true, on: true })
})

app.delete('/api/clips/:clipId', async (c) => {
  const clip = await c.env.DB.prepare(`SELECT * FROM clips WHERE id = ?`).bind(c.req.param('clipId')).first()
  if (!clip || clip.edit_token !== c.req.query('edit')) return c.notFound()
  const card = await getCard(c.env.DB, 'id', clip.card_id)
  if (card.status !== 'open') return bad(c, 'The reel is already made, so your message is in it now.', 409)
  if (clip.storage_key) await c.env.CLIPS.delete(clip.storage_key)
  await c.env.DB.prepare(`UPDATE clips SET status = 'removed' WHERE id = ?`).bind(clip.id).run()
  // their message is out, so the email they left to hear back goes too
  await (await notifyDb(c.env.DB)).prepare(`DELETE FROM notify WHERE clip_id = ?`).bind(clip.id).run()
  return c.json({ ok: true })
})

app.get('/api/clips/:clipId/stream', async (c) => {
  const clip = await c.env.DB.prepare(`SELECT * FROM clips WHERE id = ?`).bind(c.req.param('clipId')).first()
  if (!clip || !clip.storage_key) return c.notFound()
  const edit = c.req.query('edit')
  const host = c.req.query('host')
  let allowed = !!clip.edit_token && sameSecret(edit, clip.edit_token)
  if (!allowed && host) {
    const card = await getCard(c.env.DB, 'host_token', host)
    allowed = card && card.id === clip.card_id
  }
  if (!allowed) return c.notFound()
  return streamObject(c, clip.storage_key, clip.content_type)
})

// ─────────────────────────────────────────────────────────────────────────────
// Host board
// ─────────────────────────────────────────────────────────────────────────────

app.get('/api/host/:token', async (c) => {
  const card = await getCard(c.env.DB, 'host_token', c.req.param('token'))
  if (!card) return bad(c, "We can't find a card at this link. Check that you copied all of it.", 404)
  // an admin looking at the board is not the host opening their email: it must not confirm the address
  const peek = await peekState(c, card.host_token)
  if (peek === 'expired') return bad(c, PEEK_EXPIRED, 403)
  if (!peek && await needsVerify(c.env.DB, card.id)) await logEvent(c.env.DB, card.id, 'verified')
  const clips = await listClips(c.env.DB, card.id, { includeHidden: true })
  const base = c.env.APP_URL
  const times = card.status === 'queued' || card.status === 'stitching' ? await queueTimes(c.env.DB, card.id) : {}
  const opened = card.status === 'sent' ? await c.env.DB.prepare(`SELECT MIN(at) AS at FROM events WHERE card_id = ? AND type = 'opened'`).bind(card.id).first() : null
  const asked = emailOn(c.env) ? await (await notifyDb(c.env.DB)).prepare(`SELECT COUNT(*) AS n FROM notify n JOIN clips k ON k.id = n.clip_id WHERE n.card_id = ? AND k.status = 'ready'`).bind(card.id).first() : null
  const reaction = card.final_key ? await reactionOf(c.env.DB, card.id) : null
  let reelSeconds = null
  try { const m = card.manifest ? JSON.parse(card.manifest) : null; if (m?.length) reelSeconds = Math.round(m[m.length - 1].end) } catch {}
  return c.json({
    card: {
      ...publicCard(card, clips.filter((x) => x.status === 'ready').length),
      hostEmail: card.host_email,
      peek: !!peek,
      notifyCount: asked?.n || 0,
      reactionUrl: reaction ? `/api/host/${card.host_token}/reaction?v=${encodeURIComponent(reaction.created_at)}` : null,
      maxClips: Number(c.env.MAX_CLIPS_PER_CARD || 50),
      hasReel: !!card.final_key,
      keepDays: LIFETIME(c.env),
      accountType: card.account_type,
      sentAt: card.sent_at,
      expiresAt: card.expires_at,
      extended: !!card.extended,
      stitchError: card.stitch_error,
      queuedAt: times.queuedAt || null,
      claimedAt: times.claimedAt || null,
      now: nowIso(),
      openedAt: opened?.at || null,
      reelSeconds,
      // "Edit" after watching it first: only while every original video is still here to remake it from
      canEdit: canRemake(card, clips),
      links: { invite: `${base}/c/${card.id}`, watch: `${base}/w/${card.watch_token}`, host: `${base}/h/${card.host_token}` },
    },
    clips: clips.map((x) => ({
      id: x.id, name: x.contributor_name, location: x.location, kind: x.kind, text: x.text,
      status: x.status, flags: x.flags, duration: x.duration, position: x.position, createdAt: x.created_at, loved: x.loved || 0,
      streamUrl: x.storage_key ? `/api/clips/${x.id}/stream?host=${card.host_token}` : null,
    })),
  })
})

// hide / unhide / reorder
app.post('/api/host/:token/clips/:clipId', async (c) => {
  const card = await getCard(c.env.DB, 'host_token', c.req.param('token'))
  if (!card) return c.notFound()
  // hiding is allowed while collecting, and after a failed reel so the host can drop a message and try again
  if (card.status !== 'open' && card.status !== 'failed') return bad(c, 'The reel is already made, so this card is closed.', 409)
  const b = await c.req.json().catch(() => ({}))
  const sets = []
  const vals = []
  if (b.status === 'hidden' || b.status === 'ready') { sets.push('status = ?'); vals.push(b.status) }
  if (Number.isInteger(b.position)) { sets.push('position = ?'); vals.push(b.position) }
  if (!sets.length) return bad(c, 'Nothing to change.')
  vals.push(c.req.param('clipId'), card.id)
  await c.env.DB.prepare(`UPDATE clips SET ${sets.join(', ')} WHERE id = ? AND card_id = ?`).bind(...vals).run()
  return c.json({ ok: true })
})

app.post('/api/host/:token/order', async (c) => {
  const card = await getCard(c.env.DB, 'host_token', c.req.param('token'))
  if (!card) return c.notFound()
  const { order } = await c.req.json().catch(() => ({}))
  if (!Array.isArray(order)) return bad(c, 'Something went wrong saving the order. Try dragging again.')
  const stmts = order.map((id, i) => c.env.DB.prepare(`UPDATE clips SET position = ? WHERE id = ? AND card_id = ?`).bind(i, id, card.id))
  await c.env.DB.batch(stmts)
  return c.json({ ok: true })
})

// the card's look: cover look, song and headline. Only while the card is still open (or its reel failed).
const LOOK_LOCKED = 'The reel is already made. Open the card again to change how it looks.'
const canDress = (card) => card.status === 'open' || card.status === 'failed'
app.post('/api/host/:token/look', async (c) => {
  const card = await getCard(c.env.DB, 'host_token', c.req.param('token'))
  if (!card) return c.notFound()
  if (!canDress(card)) return bad(c, LOOK_LOCKED, 409)
  const pick = coverChoices(await c.req.json().catch(() => ({})), card.moment)
  if (pick.error) return bad(c, pick.error)
  const cols = Object.keys(pick)
  if (cols.length) await (await coverDb(c.env.DB)).prepare(`UPDATE cards SET ${cols.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`).bind(...cols.map((k) => pick[k]), card.id).run()
  if (cols.some((k) => k !== 'song' && k !== 'frame')) c.executionCtx.waitUntil(refreshOg(c.env, card.id, ['invite']))
  return c.json({ ok: true, ...pick })
})
// a photo of the person, for the cover. The board shrinks it to about 900 px before sending.
const PHOTO_MAX = 4 * 1024 * 1024
app.put('/api/host/:token/photo', async (c) => {
  const card = await getCard(c.env.DB, 'host_token', c.req.param('token'))
  if (!card) return c.notFound()
  if (!canDress(card)) return bad(c, LOOK_LOCKED, 409)
  const type = (c.req.header('content-type') || '').split(';')[0].trim()
  const ext = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' }[type]
  if (!ext) return bad(c, 'Use a photo: JPG, PNG or WebP.', 415)
  if (Number(c.req.header('content-length') || 0) > PHOTO_MAX) return bad(c, 'That photo is too big. Try a smaller one.', 413)
  const body = await c.req.arrayBuffer()
  if (!body.byteLength) return bad(c, 'That photo came through empty. Try again.')
  if (body.byteLength > PHOTO_MAX) return bad(c, 'That photo is too big. Try a smaller one.', 413)
  const key = `clips/${card.id}/cover.${ext}`
  if (card.cover_photo_key && card.cover_photo_key !== key) await c.env.CLIPS.delete(card.cover_photo_key)
  await c.env.CLIPS.put(key, body, { httpMetadata: { contentType: type } })
  await (await coverDb(c.env.DB)).prepare(`UPDATE cards SET cover_photo_key = ? WHERE id = ?`).bind(key, card.id).run()
  c.executionCtx.waitUntil(refreshOg(c.env, card.id, ['invite']))
  return c.json({ ok: true })
})
app.delete('/api/host/:token/photo', async (c) => {
  const card = await getCard(c.env.DB, 'host_token', c.req.param('token'))
  if (!card) return c.notFound()
  if (!canDress(card)) return bad(c, LOOK_LOCKED, 409)
  if (card.cover_photo_key) await c.env.CLIPS.delete(card.cover_photo_key)
  await (await coverDb(c.env.DB)).prepare(`UPDATE cards SET cover_photo_key = NULL WHERE id = ?`).bind(card.id).run()
  c.executionCtx.waitUntil(refreshOg(c.env, card.id, ['invite']))
  return c.json({ ok: true })
})
app.get('/api/host/:token/photo', async (c) => {
  const card = await getCard(c.env.DB, 'host_token', c.req.param('token'))
  if (!card?.cover_photo_key) return c.notFound()
  return streamObject(c, card.cover_photo_key, 'image/jpeg')
})

// optional "hear Maria" clip
app.put('/api/host/:token/intro', async (c) => {
  const card = await getCard(c.env.DB, 'host_token', c.req.param('token'))
  if (!card) return c.notFound()
  const contentType = c.req.header('content-type') || 'video/mp4'
  const ext = contentType.includes('webm') ? 'webm' : 'mp4'
  const key = `clips/${card.id}/intro.${ext}`
  await c.env.CLIPS.put(key, c.req.raw.body, { httpMetadata: { contentType } })
  await c.env.DB.prepare(`UPDATE cards SET host_intro_key = ? WHERE id = ?`).bind(key, card.id).run()
  return c.json({ ok: true })
})

// the moment: queue the stitch
app.post('/api/host/:token/send', async (c) => {
  const card = await getCard(c.env.DB, 'host_token', c.req.param('token'))
  if (!card) return c.notFound()
  if (card.status !== 'open' && card.status !== 'failed') return bad(c, "It's already being put together.", 409)
  const clips = await listClips(c.env.DB, card.id)
  if (!clips.length) return bad(c, 'No messages yet. Invite a few people first.')
  const expiresAt = plusDays(Number(c.env.CLIP_LIFETIME_DAYS || 30))
  await c.env.DB.prepare(`UPDATE cards SET status = 'queued', stitch_error = NULL, expires_at = ? WHERE id = ?`).bind(expiresAt, card.id).run()
  await logEvent(c.env.DB, card.id, 'sent')
  return c.json({ ok: true, status: 'queued', expiresAt })
})

// Still in line and no reel maker has picked it up: the host can reopen the card and keep collecting.
app.post('/api/host/:token/reopen', async (c) => {
  const card = await getCard(c.env.DB, 'host_token', c.req.param('token'))
  if (!card) return c.notFound()
  if (card.status === 'ready') {
    // "Edit": the host watched it first and wants to change something. The old reel goes; the messages stay.
    if (!canRemake(card, await listClips(c.env.DB, card.id, { includeHidden: true }))) return bad(c, 'The original messages are already cleared, so this reel can only be saved as it is.', 409)
    const listed = await c.env.CLIPS.list({ prefix: `finals/${card.id}/` })
    if (listed.objects.length) await c.env.CLIPS.delete(listed.objects.map((o) => o.key))
    await c.env.DB.prepare(`UPDATE cards SET status = 'open', expires_at = NULL, stitch_error = NULL, final_key = NULL, final_wide_key = NULL, manifest = NULL, sent_at = NULL, extended = 0 WHERE id = ? AND status = 'ready'`).bind(card.id).run()
    await logEvent(c.env.DB, card.id, 'reopened')
    return c.json({ ok: true, status: 'open' })
  }
  if (card.status === 'sent') return bad(c, 'The reel has already been opened, so it stays as it is.', 409)
  if (card.status !== 'queued' && card.status !== 'failed') return bad(c, "It's already being put together, so it can't be reopened now.", 409)
  await c.env.DB.prepare(`UPDATE cards SET status = 'open', expires_at = NULL, stitch_error = NULL WHERE id = ? AND status IN ('queued','failed')`).bind(card.id).run()
  await logEvent(c.env.DB, card.id, 'reopened')
  return c.json({ ok: true, status: 'open' })
})

// "Give them 3 more days": moves the last day to add a message (from now, if it already passed)
app.post('/api/host/:token/deadline', async (c) => {
  const card = await getCard(c.env.DB, 'host_token', c.req.param('token'))
  if (!card) return c.notFound()
  if (card.status !== 'open') return bad(c, 'Messages are already closed for this card.', 409)
  const b = await c.req.json().catch(() => ({}))
  const days = Math.min(14, Math.max(1, Number(b.days) || 3))
  const from = Math.max(Date.now(), card.deadline_at ? new Date(card.deadline_at).getTime() : 0)
  const next = new Date(from + days * 86400000).toISOString()
  await c.env.DB.prepare(`UPDATE cards SET deadline_at = ? WHERE id = ?`).bind(next, card.id).run()
  await logEvent(c.env.DB, card.id, 'deadline')
  return c.json({ ok: true, deadlineAt: next })
})

// A quiet card the host still wants: clears the delete date and restarts the clock
app.post('/api/host/:token/keep', async (c) => {
  const card = await getCard(c.env.DB, 'host_token', c.req.param('token'))
  if (!card) return c.notFound()
  if (card.status !== 'open' && card.status !== 'failed') return bad(c, 'This card is already finished.', 409)
  await c.env.DB.prepare(`UPDATE cards SET expires_at = NULL WHERE id = ?`).bind(card.id).run()
  await logEvent(c.env.DB, card.id, 'kept')
  return c.json({ ok: true })
})

// "Lost your board?": email every card this address has, with its board link
app.post('/api/lost', async (c) => {
  const b = await c.req.json().catch(() => ({}))
  if (!(await isPerson(c, b.turnstile))) return bad(c, NOT_A_PERSON, 403)
  const email = sanitize(b.email, 120)?.toLowerCase()
  if (!looksLikeEmail(email)) return bad(c, 'Check the email address.')
  const { results } = await c.env.DB.prepare(`SELECT recipient_name, host_token, status FROM cards WHERE host_email = ? ORDER BY created_at DESC LIMIT 20`).bind(email).all()
  if (results.length) {
    c.executionCtx.waitUntil(sendEmail(c.env, {
      to: email,
      subject: results.length === 1 ? `Your churpie card for ${firstName(results[0].recipient_name)}` : 'Your churpie cards',
      lines: ['Here are the cards made with this email:', ...results.map((r) => `${r.recipient_name}: ${c.env.APP_URL}/h/${r.host_token}`)],
      after: ['Keep this email. Each link is private to you.'],
    }))
  }
  return c.json({ ok: true })
})

// "Delete this card": everything goes now, not when the window ends
app.post('/api/host/:token/delete', async (c) => {
  const card = await getCard(c.env.DB, 'host_token', c.req.param('token'))
  if (!card) return c.notFound()
  if (card.status === 'stitching') return bad(c, "The reel is being made right this minute. Try again in a minute or two.", 409)
  await expireCard(c.env, card.id, 'deleted')
  return c.json({ ok: true })
})

// "Watch it first": the host's own preview of the finished reel. Doesn't mark it opened.
app.get('/api/host/:token/reel.mp4', async (c) => {
  const card = await getCard(c.env.DB, 'host_token', c.req.param('token'))
  if (!card?.final_key) return c.notFound()
  // "Save video": the same file, as a download with a name people recognize in their Files app
  const name = `${firstName(card.recipient_name).replace(/[^\w-]+/g, '-').replace(/^-+|-+$/g, '') || 'churpie'}-churpie.mp4`
  return streamObject(c, card.final_key, 'video/mp4', c.req.query('download') ? { 'content-disposition': `attachment; filename="${name}"` } : {})
})

app.post('/api/host/:token/extend', async (c) => {
  const card = await getCard(c.env.DB, 'host_token', c.req.param('token'))
  if (!card) return c.notFound()
  if (card.extended) return bad(c, `This card already got its ${LIFETIME(c.env)} extra days.`, 409)
  if (!card.expires_at) return bad(c, 'Make the reel first, then you can add days.')
  const next = new Date(new Date(card.expires_at).getTime() + LIFETIME(c.env) * 86400000).toISOString()
  await c.env.DB.prepare(`UPDATE cards SET expires_at = ?, extended = 1 WHERE id = ?`).bind(next, card.id).run()
  await logEvent(c.env.DB, card.id, 'extended')
  return c.json({ ok: true, expiresAt: next })
})

// ─────────────────────────────────────────────────────────────────────────────
// Recipient
// ─────────────────────────────────────────────────────────────────────────────

app.get('/api/watch/:token', async (c) => {
  const card = await getCard(c.env.DB, 'watch_token', c.req.param('token'))
  if (!card) return bad(c, "This reel isn't here anymore.", 404)
  const clips = await listClips(c.env.DB, card.id)
  const ready = card.status === 'ready' || card.status === 'sent'
  // an admin preview is not the recipient: it never marks the reel as sent, clears the originals, or counts as opened
  const peek = await peekState(c, card.watch_token)
  if (peek === 'expired') return bad(c, PEEK_EXPIRED, 403)
  // someone who added a message, watching from the email they asked for: not the recipient either
  const guest = !peek && c.req.query('guest') === '1'
  // the host checking the link they're about to send, from the browser that has their board: not the person either
  const self = !peek && !guest && c.req.query('self') === '1'
  if (!peek && !guest && !self) {
    if (ready && card.status === 'ready') {
      await c.env.DB.prepare(`UPDATE cards SET status = 'sent' WHERE id = ?`).bind(card.id).run()
      c.executionCtx.waitUntil(deleteOriginals(c.env, card.id))
    }
    await logEvent(c.env.DB, card.id, 'opened')
  } else if (guest) await logEvent(c.env.DB, card.id, 'guest_view')
  const manifest = card.manifest ? JSON.parse(card.manifest) : null
  const reaction = ready ? await reactionOf(c.env.DB, card.id) : null
  return c.json({
    card: { ...publicCard(card, clips.length), expiresAt: card.expires_at, hasIntro: !!card.host_intro_key },
    reactionUrl: reaction ? `/api/watch/${card.watch_token}/reaction?v=${encodeURIComponent(reaction.created_at)}` : null,
    ready,
    peek: !!peek,
    guest,
    expired: card.status === 'expired',
    manifest,
    reelUrl: ready ? `/api/watch/${card.watch_token}/reel.mp4` : null,
    reelWideUrl: ready && card.final_wide_key ? `/api/watch/${card.watch_token}/reel-wide.mp4` : null,
    reelShortUrl: ready && (await c.env.CLIPS.head(`finals/${card.id}/reel-short.mp4`)) ? `/api/watch/${card.watch_token}/reel-short.mp4` : null,
    people: clips.map((x) => ({ id: x.id, name: x.contributor_name, location: x.location, kind: x.kind })),
  })
})

app.get('/api/watch/:token/photo', async (c) => {
  const card = await getCard(c.env.DB, 'watch_token', c.req.param('token'))
  if (!card?.cover_photo_key) return c.notFound()
  return streamObject(c, card.cover_photo_key, 'image/jpeg')
})

app.get('/api/watch/:token/reel.mp4', async (c) => {
  const card = await getCard(c.env.DB, 'watch_token', c.req.param('token'))
  if (!card?.final_key) return c.notFound()
  return streamObject(c, card.final_key)
})

app.get('/api/watch/:token/reel-short.mp4', async (c) => {
  const card = await getCard(c.env.DB, 'watch_token', c.req.param('token'))
  if (!card?.final_key) return c.notFound()
  return streamObject(c, `finals/${card.id}/reel-short.mp4`)
})

app.get('/api/watch/:token/reel-wide.mp4', async (c) => {
  const card = await getCard(c.env.DB, 'watch_token', c.req.param('token'))
  if (!card?.final_wide_key) return c.notFound()
  return streamObject(c, card.final_wide_key)
})

app.post('/api/watch/:token/event', async (c) => {
  const card = await getCard(c.env.DB, 'watch_token', c.req.param('token'))
  if (!card) return c.notFound()
  const { type, clipId } = await c.req.json().catch(() => ({}))
  if (type === 'saved') await logEvent(c.env.DB, card.id, 'saved')
  if (type === 'posted') await logEvent(c.env.DB, card.id, 'posted') // shared the short cut: the growth loop
  // how far the person got: half way, and to the end. Once each per card is enough to answer "do people watch it all?"
  if (type === 'halfway' || type === 'finished') {
    const seen = await c.env.DB.prepare(`SELECT 1 FROM events WHERE card_id = ? AND type = ? LIMIT 1`).bind(card.id, type).first()
    if (!seen) await logEvent(c.env.DB, card.id, type)
  }
  if (type === 'loved' && clipId) await c.env.DB.prepare(`UPDATE clips SET loved = loved + 1 WHERE id = ? AND card_id = ?`).bind(clipId, card.id).run()
  return c.json({ ok: true })
})

app.post('/api/watch/:token/reply', async (c) => {
  const card = await getCard(c.env.DB, 'watch_token', c.req.param('token'))
  if (!card) return c.notFound()
  const { text } = await c.req.json().catch(() => ({}))
  const clean = sanitize(text, 500)
  if (!clean) return bad(c, 'Write a few words first.')
  await c.env.DB.prepare(`INSERT INTO replies (id, card_id, text) VALUES (?, ?, ?)`).bind(newId(10), card.id, clean).run()
  await logEvent(c.env.DB, card.id, 'replied')
  return c.json({ ok: true })
})

// ── A video back to everyone ────────────────────────────────────────────────
// The recipient's own choice: recorded and watched on their phone first, sent only when they say so.
// One per card (a new one replaces the old), never on memorial cards, deleted with the card.
const REACTION_MAX_MB = 80
app.put('/api/watch/:token/reaction', async (c) => {
  const card = await getCard(c.env.DB, 'watch_token', c.req.param('token'))
  if (!card) return c.notFound()
  if (card.status !== 'sent' && card.status !== 'ready') return bad(c, "This reel isn't ready yet.", 409)
  if (card.moment === 'memory') return bad(c, "Videos back aren't part of a memorial card.", 409)
  const type = (c.req.header('content-type') || '').split(';')[0].trim().toLowerCase()
  if (!type.startsWith('video/')) return bad(c, "That file isn't a video.")
  const size = Number(c.req.header('content-length') || 0)
  if (!size) return bad(c, "That video didn't arrive. Try once more.")
  if (size > REACTION_MAX_MB * 1048576) return bad(c, 'That video is too long to send. Keep it under half a minute.', 413)
  const ext = type.includes('webm') ? 'webm' : type.includes('quicktime') ? 'mov' : 'mp4'
  const old = await reactionOf(c.env.DB, card.id)
  const key = `finals/${card.id}/reaction-${newId(6)}.${ext}`
  await c.env.CLIPS.put(key, c.req.raw.body, { httpMetadata: { contentType: type } })
  await c.env.DB.prepare(`INSERT INTO reactions (card_id, storage_key) VALUES (?, ?) ON CONFLICT(card_id) DO UPDATE SET storage_key = excluded.storage_key, created_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')`).bind(card.id, key).run()
  if (old?.storage_key) await c.env.CLIPS.delete(old.storage_key)
  else await logEvent(c.env.DB, card.id, 'reacted')
  return c.json({ ok: true })
})

// "Take it back"
app.delete('/api/watch/:token/reaction', async (c) => {
  const card = await getCard(c.env.DB, 'watch_token', c.req.param('token'))
  if (!card) return c.notFound()
  const r = await reactionOf(c.env.DB, card.id)
  if (r?.storage_key) await c.env.CLIPS.delete(r.storage_key)
  await c.env.DB.prepare(`DELETE FROM reactions WHERE card_id = ?`).bind(card.id).run()
  return c.json({ ok: true })
})

app.get('/api/watch/:token/reaction', async (c) => {
  const card = await getCard(c.env.DB, 'watch_token', c.req.param('token'))
  const r = card && await reactionOf(c.env.DB, card.id)
  if (!r?.storage_key) return c.notFound()
  return streamObject(c, r.storage_key)
})

app.get('/api/host/:token/reaction', async (c) => {
  const card = await getCard(c.env.DB, 'host_token', c.req.param('token'))
  const r = card && await reactionOf(c.env.DB, card.id)
  if (!r?.storage_key) return c.notFound()
  return streamObject(c, r.storage_key)
})

app.get('/api/host/:token/replies', async (c) => {
  const card = await getCard(c.env.DB, 'host_token', c.req.param('token'))
  if (!card) return c.notFound()
  const { results } = await c.env.DB.prepare(`SELECT text, created_at FROM replies WHERE card_id = ? ORDER BY created_at DESC`).bind(card.id).all()
  return c.json({ replies: results })
})

// ─────────────────────────────────────────────────────────────────────────────
// Stitcher API (shared-secret). The container polls; it never holds R2 keys.
// ─────────────────────────────────────────────────────────────────────────────

app.use('/api/stitch/*', async (c, next) => {
  if (!stitchAuth(c)) return bad(c, 'Unauthorized', 401)
  await next()
})

// Claim the next queued card. Returns null when nothing is waiting.
const STALE_MINUTES = 20 // a reel takes a few minutes; past this, the reel maker that claimed it is gone
const MAX_CLAIMS = 2      // after two tries, stop and tell the host instead of looping

async function recoverStale(db) {
  const cutoff = new Date(Date.now() - STALE_MINUTES * 60000).toISOString()
  const { results } = await db.prepare(`SELECT id FROM cards WHERE status = 'stitching'`).all()
  for (const { id } of results) {
    const t = await queueTimes(db, id)
    if (t.claimedAt && t.claimedAt > cutoff) continue
    if (t.claims >= MAX_CLAIMS) {
      await db.prepare(`UPDATE cards SET status = 'failed', stitch_error = ? WHERE id = ? AND status = 'stitching'`)
        .bind(`timed out after ${t.claims} tries`, id).run()
      await logEvent(db, id, 'failed')
    } else {
      await db.prepare(`UPDATE cards SET status = 'queued' WHERE id = ? AND status = 'stitching'`).bind(id).run()
    }
  }
}

app.post('/api/stitch/next', async (c) => {
  await recoverStale(c.env.DB)
  const card = await c.env.DB.prepare(`SELECT * FROM cards WHERE status = 'queued' ORDER BY created_at LIMIT 1`).first()
  if (!card) return c.json({ job: null })
  const res = await c.env.DB.prepare(`UPDATE cards SET status = 'stitching' WHERE id = ? AND status = 'queued'`).bind(card.id).run()
  if (!res.meta.changes) return c.json({ job: null })
  await logEvent(c.env.DB, card.id, 'claimed')
  const clips = await listClips(c.env.DB, card.id)
  return c.json({
    job: {
      cardId: card.id,
      recipientName: card.recipient_name,
      hostName: card.host_name,
      prompt: card.prompt,
      moment: card.moment,
      vibe: card.vibe,
      theme: card.vibe,
      clipSeconds: card.clip_seconds,
      introKey: card.host_intro_key,
      song: card.song || null,
      headline: card.cover_headline || null,
      photoKey: card.cover_photo_key || null,
      design: parseDesign(card.cover_design),
      frame: card.frame || null,
      clips: clips.map((x) => ({ id: x.id, name: x.contributor_name, location: x.location, kind: x.kind, text: x.text, key: x.storage_key, contentType: x.content_type })),
    },
  })
})

app.get('/api/stitch/object', async (c) => {
  const key = c.req.query('key')
  if (!key || !/^clips\//.test(key)) return bad(c, 'Bad key')
  return streamObject(c, key)
})

app.post('/api/stitch/flags/:clipId', async (c) => {
  const { flags, duration } = await c.req.json().catch(() => ({}))
  await c.env.DB.prepare(`UPDATE clips SET flags = ?, duration = ? WHERE id = ?`).bind(JSON.stringify(flags || []), duration ?? null, c.req.param('clipId')).run()
  return c.json({ ok: true })
})

app.put('/api/stitch/final/:cardId', async (c) => {
  const cardId = c.req.param('cardId')
  const card = await getCard(c.env.DB, 'id', cardId)
  if (!card) return c.notFound()
  const variant = c.req.query('variant')
  const wide = variant === 'wide'
  // the ~45 s share cut lives beside the reel under a fixed name; the watch page checks for it
  if (variant === 'short') {
    await c.env.CLIPS.put(`finals/${cardId}/reel-short.mp4`, c.req.raw.body, { httpMetadata: { contentType: 'video/mp4' } })
    return c.json({ ok: true })
  }
  const key = wide ? `finals/${cardId}/reel-wide.mp4` : `finals/${cardId}/reel.mp4`
  await c.env.CLIPS.put(key, c.req.raw.body, { httpMetadata: { contentType: 'video/mp4' } })
  if (wide) {
    await c.env.DB.prepare(`UPDATE cards SET final_wide_key = ? WHERE id = ?`).bind(key, cardId).run()
    return c.json({ ok: true })
  }
  const manifest = c.req.header('x-churpie-manifest')
  await c.env.DB.prepare(`UPDATE cards SET status = 'ready', final_key = ?, manifest = ?, sent_at = ? WHERE id = ?`)
    .bind(key, manifest ? decodeURIComponent(manifest) : null, nowIso(), cardId)
    .run()
  await logEvent(c.env.DB, cardId, 'made')
  await factsQuiet(getCard(c.env.DB, 'id', cardId).then((fresh) => factsMade(c.env.DB, fresh)))
  // originals stay until the reel is sent (or 3 days), so the host can still fix something after watching it first
  c.executionCtx.waitUntil(refreshOg(c.env, cardId, ['watch']))
  const first = firstName(card.recipient_name)
  c.executionCtx.waitUntil(sendEmail(c.env, {
    to: card.host_email,
    moment: card.moment,
    subject: `${first}'s reel is ready`,
    lines: [`${first}'s reel is ready. Watch it first, then send ${first} the link, or download it to keep.`],
    button: { label: 'Watch and send it', url: `${c.env.APP_URL}/h/${card.host_token}` },
    after: [`You have ${LIFETIME(c.env)} days to save it. After that, churpie deletes the reel and every message, as promised.`],
  }))
  return c.json({ ok: true, watch: `${c.env.APP_URL}/w/${card.watch_token}` })
})

app.post('/api/stitch/failed/:cardId', async (c) => {
  const { error } = await c.req.json().catch(() => ({}))
  await c.env.DB.prepare(`UPDATE cards SET status = 'failed', stitch_error = ? WHERE id = ?`).bind(String(error || 'unknown').slice(0, 500), c.req.param('cardId')).run()
  await logEvent(c.env.DB, c.req.param('cardId'), 'failed')
  return c.json({ ok: true })
})

// ─────────────────────────────────────────────────────────────────────────────
// Admin: churpie.me/admin. Sign in with Google; only addresses in the ADMIN_EMAILS secret
// (comma-separated) get in. The Google sign-in token rides along on every call, so there's
// no admin password or session to look after. It lasts about an hour, then sign in again.
// ─────────────────────────────────────────────────────────────────────────────

// After Google confirms who you are, the admin page swaps that hour-long Google token for a pass that lasts
// ADMIN_SESSION_HOURS (12). The pass is signed with ADMIN_SESSION_SECRET (or STITCH_TOKEN if that isn't set), and
// the email in it must still be on ADMIN_EMAILS on every call, so taking someone off the list locks them out at once.
const SESSION_HOURS = (env) => Math.max(1, Math.min(72, Number(env.ADMIN_SESSION_HOURS) || 12))
const sessionKey = (env) => env.ADMIN_SESSION_SECRET || env.STITCH_TOKEN || ''
async function sessionSig(env, body) {
  const k = await crypto.subtle.importKey('raw', new TextEncoder().encode(`admin-session:${sessionKey(env)}`), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', k, new TextEncoder().encode(body)))
  return btoa(String.fromCharCode(...mac)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}
async function makeSession(env, email) {
  const body = btoa(JSON.stringify({ e: email, x: Date.now() + SESSION_HOURS(env) * 3600e3 })).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
  return `cs1.${body}.${await sessionSig(env, body)}`
}
async function sessionEmail(env, token) {
  try {
    const [v, body, sig] = String(token || '').split('.')
    if (v !== 'cs1' || !body || !sig || !sessionKey(env)) return null
    const want = await sessionSig(env, body)
    if (want.length !== sig.length) return null
    let diff = 0; for (let i = 0; i < want.length; i++) diff |= want.charCodeAt(i) ^ sig.charCodeAt(i)
    if (diff) return null
    const { e, x } = JSON.parse(new TextDecoder().decode(b64url(body)))
    return x > Date.now() ? String(e).toLowerCase() : null
  } catch { return null }
}
async function adminEmail(c) {
  const token = (c.req.header('authorization') || '').replace(/^Bearer\s+/i, '')
  const email = token.startsWith('cs1.') ? await sessionEmail(c.env, token) : await googleEmail(c.env, token)
  const allowed = String(c.env.ADMIN_EMAILS || '').toLowerCase().split(/[\s,]+/).filter(Boolean)
  return email && allowed.includes(email) ? email : null
}
app.use('/api/admin/*', async (c, next) => {
  const email = await adminEmail(c)
  if (!email) return bad(c, 'Sign in with an admin Google account.', 403)
  c.set('admin', email)
  await next()
})

// From card to thank-you: how many cards reach each step. Counted from the events log, which outlives a card's
// videos and names, so the numbers stay true after cards are deleted. since = '' counts every card ever made.
// 'sent' is the host pressing "make the reel"; 'made' is the reel maker finishing it. Cards from before 'made' was logged
// count as made once the reel was opened or its delete reminder went out, since both need a finished reel.
const FUNNEL_STEPS = [[['clip'], 'messaged'], [['sent'], 'asked'], [['made', 'opened', 'reminded'], 'reelMade'], [['opened'], 'opened'], [['saved'], 'saved'], [['replied'], 'thanked']]
const FUNNEL_SQL = `WITH born AS (SELECT card_id FROM events WHERE type = 'created' AND at >= ?1 GROUP BY card_id)
  SELECT (SELECT COUNT(*) FROM born) AS started,
  ${FUNNEL_STEPS.map(([types, name]) => `(SELECT COUNT(*) FROM born b WHERE EXISTS(SELECT 1 FROM events e WHERE e.card_id = b.card_id AND e.type IN (${types.map((t) => `'${t}'`).join(',')}))) AS ${name}`).join(',\n  ')}`

const EMAIL_STATE = `CASE
    WHEN EXISTS(SELECT 1 FROM events WHERE card_id = c.id AND type = 'email_bounced'
                AND at > COALESCE((SELECT MAX(at) FROM events WHERE card_id = c.id AND type = 'email_changed'), '')) THEN 'bounced'
    WHEN EXISTS(SELECT 1 FROM events WHERE card_id = c.id AND type = 'email_complained') THEN 'spam report'
    WHEN EXISTS(SELECT 1 FROM events WHERE card_id = c.id AND type = 'google') THEN 'google'
    WHEN EXISTS(SELECT 1 FROM events WHERE card_id = c.id AND type = 'verified') THEN 'confirmed'
    WHEN EXISTS(SELECT 1 FROM events WHERE card_id = c.id AND type = 'needs_verify') THEN 'waiting'
    ELSE 'none' END`

// swap a Google sign-in for a 12-hour pass (the gate above already checked the Google token and the admin list)
app.post('/api/admin/session', async (c) => {
  if (!sessionKey(c.env)) return c.json({ session: null, hours: 1 }) // no secret set: keep using Google's hour-long token
  let name = ''
  try { const claims = JSON.parse(new TextDecoder().decode(b64url((c.req.header('authorization') || '').split('.')[1]))); name = claims.given_name || String(claims.name || '').split(' ')[0] || '' } catch {}
  return c.json({ session: await makeSession(c.env, c.get('admin')), hours: SESSION_HOURS(c.env), name })
})
app.get('/api/admin/whoami', (c) => c.json({ email: c.get('admin') }))

// "since you last looked", per admin and kept on the server, so phone and laptop agree and a new tab doesn't reset it.
// A visit is a stretch of use with no gap over 30 minutes; "since" is when the visit before this one began.
app.post('/api/admin/seen', async (c) => {
  const db = await factsDb(c.env.DB), email = c.get('admin'), now = nowIso()
  const row = await db.prepare(`SELECT last_at, prev_at FROM admin_seen WHERE email = ?`).bind(email).first()
  let prev = row?.prev_at || null
  if (!row) await db.prepare(`INSERT INTO admin_seen (email, last_at, prev_at) VALUES (?, ?, NULL)`).bind(email, now).run()
  else {
    if (Date.now() - Date.parse(row.last_at) > 30 * 60e3) prev = row.last_at
    await db.prepare(`UPDATE admin_seen SET last_at = ?, prev_at = ? WHERE email = ?`).bind(now, prev, email).run()
  }
  return c.json({ since: prev })
})

app.get('/api/admin/stats', async (c) => {
  const db = await factsDb(c.env.DB)
  const since = (days) => new Date(Date.now() - days * 86400e3).toISOString()
  const one = (sql, ...v) => db.prepare(sql).bind(...v).first()
  const [byStatus, totals, waiting, problems, daily, moments, funnel30, funnelAll, repeat] = await Promise.all([
    db.prepare(`SELECT status, COUNT(*) AS n FROM cards GROUP BY status`).all(),
    one(`SELECT
        (SELECT COUNT(*) FROM cards) AS cards,
        (SELECT COUNT(*) FROM cards WHERE created_at >= ?1) AS cards7,
        (SELECT COUNT(*) FROM cards WHERE account_type = 'business') AS business,
        (SELECT COUNT(DISTINCT host_email) FROM cards WHERE host_email IS NOT NULL) AS hosts,
        (SELECT COUNT(*) FROM clips WHERE status IN ('ready','hidden')) AS messages,
        (SELECT COUNT(*) FROM clips WHERE status IN ('ready','hidden') AND created_at >= ?1) AS messages7,
        (SELECT COUNT(*) FROM clips WHERE status = 'hidden') AS hidden,
        (SELECT COUNT(*) FROM replies) AS replies,
        (SELECT COUNT(DISTINCT card_id) FROM events WHERE type = 'opened') AS opened,
        (SELECT COUNT(*) FROM events WHERE type = 'optin') AS optins,
        (SELECT COUNT(*) FROM events WHERE type = 'told') AS told,
        (SELECT COUNT(*) FROM events WHERE type = 'reacted') AS reactions,
        (SELECT COALESCE(SUM(bytes), 0) FROM clips WHERE status IN ('uploading','ready','hidden')) AS bytes`, since(7)),
    one(`SELECT COUNT(*) AS n FROM cards c WHERE EXISTS(SELECT 1 FROM events WHERE card_id = c.id AND type = 'needs_verify')
         AND NOT EXISTS(SELECT 1 FROM events WHERE card_id = c.id AND type = 'verified')`),
    one(`SELECT COUNT(*) AS n FROM events WHERE type IN ('email_bounced','email_complained') AND at >= ?`, since(30)),
    db.prepare(`SELECT substr(created_at, 1, 10) AS day, COUNT(*) AS n FROM cards WHERE created_at >= ? GROUP BY day ORDER BY day`).bind(since(14)).all(),
    db.prepare(`SELECT moment, COUNT(*) AS n FROM cards GROUP BY moment ORDER BY n DESC`).all(),
    one(FUNNEL_SQL, since(30)),
    one(FUNNEL_SQL, ''),
    one(`SELECT COUNT(*) AS n FROM (SELECT host_email FROM cards WHERE host_email IS NOT NULL GROUP BY host_email HAVING COUNT(*) > 1)`),
  ])
  return c.json({
    status: Object.fromEntries(byStatus.results.map((r) => [r.status, r.n])),
    ...totals, waiting: waiting.n, emailProblems30: problems.n,
    daily: daily.results, moments: moments.results,
    funnel30, funnelAll, repeatHosts: repeat.n,
  })
})

app.get('/api/admin/cards', async (c) => {
  let q = sanitize(c.req.query('q') || '', 300).toLowerCase()
  // a pasted link finds its card: /c/<card id>, /h/<board key>, /w/<reel key>
  const link = q.match(/\/(c|h|w)\/([a-z0-9_-]+)/)
  if (link) {
    const col = { c: 'id', h: 'host_token', w: 'watch_token' }[link[1]]
    const hit = await c.env.DB.prepare(`SELECT id FROM cards WHERE ${col} = ?`).bind(link[2]).first()
    q = hit ? hit.id : link[2]
  }
  q = q.slice(0, 120)
  const status = sanitize(c.req.query('status') || '', 20)
  const moment = sanitize(c.req.query('moment') || '', 40), song = sanitize(c.req.query('song') || '', 60), vibe = sanitize(c.req.query('vibe') || '', 40)
  await coverDb(c.env.DB)
  const like = `%${q}%`
  const { results } = await c.env.DB.prepare(`SELECT c.id, c.recipient_name, c.host_name, c.host_email, c.status, c.moment, c.account_type,
        c.created_at, c.expires_at, c.deadline_at, c.stitch_error,
        (SELECT COUNT(*) FROM clips WHERE card_id = c.id AND status = 'ready') AS messages,
        (SELECT COUNT(*) FROM clips WHERE card_id = c.id AND status = 'hidden') AS hidden,
        ${EMAIL_STATE} AS email_state
      FROM cards c
      WHERE (?1 = '' OR lower(c.host_email) LIKE ?2 OR lower(c.host_name) LIKE ?2 OR lower(c.recipient_name) LIKE ?2 OR c.id = ?1)
        AND (?3 = '' OR c.status = ?3 OR (?3 = 'email' AND (${EMAIL_STATE}) IN ('bounced','spam report','waiting')))
        AND (?4 = '' OR c.moment = ?4) AND (?5 = '' OR COALESCE(c.song, '-') = ?5) AND (?6 = '' OR c.vibe = ?6)
      ORDER BY c.created_at DESC LIMIT 200`).bind(q, like, status, moment, song, vibe).all()
  return c.json({ cards: results })
})

app.get('/api/admin/cards/:id', async (c) => {
  const db = c.env.DB, id = c.req.param('id')
  const card = await db.prepare(`SELECT c.*, ${EMAIL_STATE} AS email_state FROM cards c WHERE c.id = ?`).bind(id).first()
  if (!card) return bad(c, 'No card with that id.', 404)
  await factsDb(db)
  const [clips, replies, events, notes] = await Promise.all([
    db.prepare(`SELECT id, contributor_name, location, kind, substr(text, 1, 200) AS text, status, flags, duration, bytes, created_at
                FROM clips WHERE card_id = ? ORDER BY created_at`).bind(id).all(),
    db.prepare(`SELECT COUNT(*) AS n FROM replies WHERE card_id = ?`).bind(id).first(),
    db.prepare(`SELECT type, at FROM events WHERE card_id = ? ORDER BY at DESC LIMIT 400`).bind(id).all(),
    db.prepare(`SELECT by_email, text, at FROM admin_notes WHERE card_id = ? ORDER BY at DESC LIMIT 50`).bind(id).all(),
  ])
  const base = c.env.APP_URL
  const { host_token, watch_token, manifest, ...rest } = card
  // peekHost / peekWatch are the links an admin opens: read-only, and never counted. host is the real key, only for sending to the host.
  const [hostSig, watchSig] = await Promise.all([peekSig(c.env, host_token), peekSig(c.env, watch_token)])
  return c.json({
    card: rest,
    links: {
      host: `${base}/h/${host_token}`, invite: `${base}/c/${card.id}`,
      peekHost: hostSig ? `${base}/h/${host_token}?peek=${hostSig}` : null,
      peekWatch: watchSig ? `${base}/w/${watch_token}?peek=${watchSig}` : null,
    },
    clips: clips.results.map((r) => ({ ...r, flags: r.flags ? JSON.parse(r.flags) : [] })),
    replies: replies.n, events: events.results, notes: notes.results,
  })
})

// support: put the right address on a card and send the board link to it
app.post('/api/admin/cards/:id/email', async (c) => {
  const b = await c.req.json().catch(() => ({}))
  const card = await getCard(c.env.DB, 'id', c.req.param('id'))
  if (!card) return bad(c, 'No card with that id.', 404)
  const email = sanitize(b.email, 120)?.toLowerCase()
  if (!looksLikeEmail(email)) return bad(c, 'Check the email address.')
  await c.env.DB.prepare(`UPDATE cards SET host_email = ?, account_type = ? WHERE id = ?`)
    .bind(email, isBusinessEmail(email) ? 'business' : 'personal', card.id).run()
  await logEvent(c.env.DB, card.id, 'email_changed')
  await factsQuiet(factsDb(c.env.DB).then(async () => c.env.DB.prepare(`UPDATE card_facts SET host_key = ?, host_domain = ? WHERE card_id = ?`).bind(await hostKey(email), emailDomain(email), card.id).run()))
  const sent = await sendBoardEmail(c.env, { to: email, recipientName: card.recipient_name, hostName: card.host_name, hostToken: card.host_token })
  return sent.ok ? c.json({ ok: true }) : bad(c, 'Saved the address, but the email did not send. Check Resend.', 502)
})

app.post('/api/admin/cards/:id/resend', async (c) => {
  const card = await getCard(c.env.DB, 'id', c.req.param('id'))
  if (!card?.host_email) return bad(c, 'This card has no email.', 404)
  const sent = await sendBoardEmail(c.env, { to: card.host_email, recipientName: card.recipient_name, hostName: card.host_name, hostToken: card.host_token })
  return sent.ok ? c.json({ ok: true }) : bad(c, 'The email did not send. Check Resend.', 502)
})

// ── acting on "needs attention" without leaving the page ───────────────────────────
// handled: hidden until the card moves on (its status changes); snoozed: hidden until a time. Deleted with the card.
const MARK_KINDS = ['failed', 'stuck', 'email', 'unopened', 'deadline', 'deleting', 'empty']
app.post('/api/admin/cards/:id/mark', async (c) => {
  const b = await c.req.json().catch(() => ({}))
  const card = await getCard(c.env.DB, 'id', c.req.param('id'))
  if (!card) return bad(c, 'No card with that id.', 404)
  const kinds = [].concat(b.kind || []).filter((k) => MARK_KINDS.includes(k))
  if (!kinds.length) return bad(c, 'Which problem is this about?')
  const db = await factsDb(c.env.DB)
  for (const kind of kinds) {
    if (b.action === 'clear') await db.prepare(`DELETE FROM admin_marks WHERE card_id = ? AND kind = ?`).bind(card.id, kind).run()
    else if (b.action === 'handled' || b.action === 'snooze') {
      const until = b.action === 'snooze' ? new Date(Date.now() + Math.max(1, Math.min(14, Number(b.days) || 2)) * 86400e3).toISOString() : null
      await db.prepare(`INSERT INTO admin_marks (card_id, kind, state, until, status_at, at, by_email, note) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(card_id, kind) DO UPDATE SET state = excluded.state, until = excluded.until, status_at = excluded.status_at, at = excluded.at, by_email = excluded.by_email, note = excluded.note`)
        .bind(card.id, kind, b.action === 'snooze' ? 'snoozed' : 'handled', until, card.status, nowIso(), c.get('admin'), sanitize(b.note || '', 300) || null).run()
    } else return bad(c, 'Mark it handled, snooze it, or clear it.')
  }
  return c.json({ ok: true })
})

// team notes on a card ("Emailed her, she'll send it Sunday"), so Moe and Gage see each other's work. Deleted with the card.
app.post('/api/admin/cards/:id/notes', async (c) => {
  const b = await c.req.json().catch(() => ({}))
  const card = await getCard(c.env.DB, 'id', c.req.param('id'))
  if (!card) return bad(c, 'No card with that id.', 404)
  const text = sanitize(b.text || '', 500)
  if (!text) return bad(c, 'Write a note first.')
  const db = await factsDb(c.env.DB)
  await db.prepare(`INSERT INTO admin_notes (card_id, by_email, text, at) VALUES (?, ?, ?, ?)`).bind(card.id, c.get('admin'), text, nowIso()).run()
  return c.json({ ok: true })
})

// a friendly email to the host, written for the problem at hand. Logged, so the list shows "nudged 3h ago".
const NUDGES = {
  unopened: (f, n) => ({ subject: `${f}'s reel is waiting for them`, lines: [`${f}'s reel is made, but ${f} hasn't opened it yet.`, `Send ${f} the link when you're ready. It only takes a moment.`], button: 'Open your card to send it' }),
  empty: (f) => ({ subject: `Your card for ${f} is ready for messages`, lines: [`Nobody has added a message to ${f}'s card yet.`, `Share the invite link with a few people who love ${f}. Each message takes about a minute.`], button: 'Open your card to share the invite' }),
  deadline: (f, n) => ({ subject: `${f}'s card: time to make the reel`, lines: [`${n} ${n === 1 ? 'person has' : 'people have'} added a message to ${f}'s card.`, `When you're ready, press make and churpie puts the reel together.`], button: 'Open your card to make the reel' }),
  deleting: (f) => ({ subject: `${f}'s reel is deleted soon`, lines: [`${f}'s reel and every message are deleted in a few days, as promised.`, `Download it now to keep it forever.`], button: 'Open your card to download it' }),
}
// what the host would get, before it's sent
async function nudgeMessage(env, card, kind, note) {
  const make = NUDGES[kind]; if (!make) return null
  const { n } = await env.DB.prepare(`SELECT COUNT(*) AS n FROM clips WHERE card_id = ? AND status = 'ready'`).bind(card.id).first()
  const m = make(firstName(card.recipient_name), n)
  const personal = sanitize(note || '', 400)
  return { to: card.host_email, subject: m.subject, lines: personal ? [personal, ...m.lines] : m.lines, button: { label: m.button, url: `${env.APP_URL}/h/${card.host_token}` }, replyTo: env.SUPPORT_EMAIL || null }
}
app.get('/api/admin/cards/:id/nudge', async (c) => {
  const card = await getCard(c.env.DB, 'id', c.req.param('id'))
  if (!card) return bad(c, 'No card with that id.', 404)
  const kind = c.req.query('kind')
  const last = await c.env.DB.prepare(`SELECT MAX(at) AS at FROM events WHERE card_id = ? AND type = 'nudged'`).bind(card.id).first()
  const reminded = await c.env.DB.prepare(`SELECT 1 FROM events WHERE card_id = ? AND type = 'reminded' LIMIT 1`).bind(card.id).first()
  const preview = kind === 'email'
    ? { to: card.host_email, subject: `The link to your card for ${firstName(card.recipient_name)}`, lines: ['Their usual board-link email, sent again.'], button: { label: 'Open your card', url: '(their private board link)' }, replyTo: null }
    : await nudgeMessage(c.env, card, kind, c.req.query('note'))
  if (!preview) return bad(c, 'There is no nudge for this problem.')
  return c.json({ preview: { ...preview, button: { ...preview.button, url: '(their private board link)' } }, lastNudged: last?.at || null, reminded: !!reminded, emailOn: emailOn(c.env) })
})
app.post('/api/admin/cards/:id/nudge', async (c) => {
  const b = await c.req.json().catch(() => ({}))
  const card = await getCard(c.env.DB, 'id', c.req.param('id'))
  if (!card) return bad(c, 'No card with that id.', 404)
  if (!card.host_email) return bad(c, 'This card has no host email.', 404)
  const last = await c.env.DB.prepare(`SELECT MAX(at) AS at FROM events WHERE card_id = ? AND type = 'nudged'`).bind(card.id).first()
  if (last?.at && Date.now() - Date.parse(last.at) < 24 * 3600e3 && !b.force) return bad(c, 'This host was nudged in the last 24 hours. One a day is plenty.', 409)
  if (b.kind === 'deleting' && await c.env.DB.prepare(`SELECT 1 FROM events WHERE card_id = ? AND type = 'reminded' LIMIT 1`).bind(card.id).first()) return bad(c, 'The automatic delete reminder already went to this host.', 409)
  if (b.kind === 'email') {
    const sent = await sendBoardEmail(c.env, { to: card.host_email, recipientName: card.recipient_name, hostName: card.host_name, hostToken: card.host_token })
    if (!sent.ok) return bad(c, 'The email did not send. Check Resend.', 502)
  } else {
    const m = await nudgeMessage(c.env, card, b.kind, b.note); if (!m) return bad(c, 'There is no nudge for this problem.')
    const sent = await sendEmail(c.env, { to: m.to, subject: m.subject, lines: m.lines, button: m.button, replyTo: m.replyTo, moment: card.moment })
    if (sent.skipped) return bad(c, 'Email is off (RESEND_API_KEY is not set).', 503)
    if (sent.ok === false) return bad(c, 'The email did not send. Check Resend.', 502)
  }
  await logEvent(c.env.DB, card.id, 'nudged')
  return c.json({ ok: true })
})

// ── stepping in on content: hide or remove a message, or delete a whole card. Each is logged in the card's history.
app.post('/api/admin/clips/:clipId', async (c) => {
  const b = await c.req.json().catch(() => ({}))
  const clip = await c.env.DB.prepare(`SELECT * FROM clips WHERE id = ?`).bind(c.req.param('clipId')).first()
  if (!clip || clip.status === 'removed') return bad(c, 'That message is already gone.', 404)
  const card = await getCard(c.env.DB, 'id', clip.card_id)
  if (b.action === 'hide' || b.action === 'unhide') {
    await c.env.DB.prepare(`UPDATE clips SET status = ? WHERE id = ?`).bind(b.action === 'hide' ? 'hidden' : 'ready', clip.id).run()
    await logEvent(c.env.DB, clip.card_id, b.action === 'hide' ? 'admin_hid' : 'admin_unhid')
  } else if (b.action === 'remove') {
    if (clip.storage_key) await c.env.CLIPS.delete(clip.storage_key)
    await c.env.DB.prepare(`UPDATE clips SET status = 'removed', storage_key = NULL, text = NULL WHERE id = ?`).bind(clip.id).run()
    await logEvent(c.env.DB, clip.card_id, 'admin_removed')
  } else return bad(c, 'Hide, unhide, or remove.')
  // a finished reel already has the message in it: say so, so nobody thinks it's gone from the reel
  return c.json({ ok: true, inReel: !!card?.final_key })
})
app.delete('/api/admin/cards/:id', async (c) => {
  const b = await c.req.json().catch(() => ({}))
  const card = await getCard(c.env.DB, 'id', c.req.param('id'))
  if (!card) return bad(c, 'No card with that id.', 404)
  // typed confirmation: the first name of who it's for
  if (String(b.confirm || '').trim().toLowerCase() !== firstName(card.recipient_name).toLowerCase()) return bad(c, `Type "${firstName(card.recipient_name)}" to confirm.`)
  await expireCard(c.env, card.id, 'deleted_by_admin')
  return c.json({ ok: true })
})

// put a failed or stuck reel back in the queue (the same as the host pressing make again)
app.post('/api/admin/cards/:id/retry', async (c) => {
  const card = await getCard(c.env.DB, 'id', c.req.param('id'))
  if (!card) return bad(c, 'No card with that id.', 404)
  if (!['failed', 'queued', 'stitching'].includes(card.status)) return bad(c, 'Only a failed or stuck reel can be retried.', 409)
  const expiresAt = card.expires_at || plusDays(LIFETIME(c.env))
  await c.env.DB.prepare(`UPDATE cards SET status = 'queued', stitch_error = NULL, expires_at = ? WHERE id = ?`).bind(expiresAt, card.id).run()
  await logEvent(c.env.DB, card.id, 'sent') // a fresh try: the reel maker's try count starts again
  await logEvent(c.env.DB, card.id, 'retried')
  return c.json({ ok: true })
})

// ── the Monday digest: the week in one email to every admin ───────────────────────
// Sent by the daily job on Mondays (ADMIN_TZ, default America/Los_Angeles), once a week. "Send me one now" on the admin
// page sends it to just you, to try it.
function tzOffset(env, at = new Date()) {
  try {
    const part = new Intl.DateTimeFormat('en-US', { timeZone: env.ADMIN_TZ || 'America/Los_Angeles', timeZoneName: 'shortOffset' }).formatToParts(at).find((p) => p.type === 'timeZoneName')?.value || ''
    const m = part.match(/GMT([+-])(\d{1,2})(?::(\d{2}))?/)
    return m ? (m[1] === '-' ? -1 : 1) * (Number(m[2]) * 60 + Number(m[3] || 0)) : 0
  } catch { return -480 }
}
async function sendDigest(env, to) {
  const d = await insightsData(env, { days: 7, tz: tzOffset(env) })
  const a = d.activity || {}, p = d.prev || {}, f = d.cohort || {}
  const pl = (n, w) => `${n} ${n === 1 ? w : `${w}s`}`
  const ch = (now, before) => { const x = now - (before || 0); return x ? ` (${x > 0 ? '+' : '−'}${Math.abs(x)} on the week before)` : '' }
  const rate = f.started >= 5 ? `${Math.round((f.opened / f.started) * 100)}% of cards became a reel the person watched within 14 days (${f.opened} of ${f.started} followed).` : null
  const urgent = d.needs.filter((x) => x.level === 1).length
  const best = (d.good || []).find((g) => g.type === 'replied' || g.type === 'reacted' || g.type === 'finished') || (d.good || [])[0]
  const plays = (a.opened?.n || 0) + (a.guest_view?.n || 0)
  const lines = [
    `Here's churpie's week.`,
    ...(rate ? [rate] : []),
    `${pl(a.created?.cards || 0, 'new card')}${ch(a.created?.cards || 0, p.created?.cards)}, ${pl(a.clip?.n || 0, 'message')}${ch(a.clip?.n || 0, p.clip?.n)}, ${pl(a.made?.cards || 0, 'reel')} made, ${pl(plays, 'play')}.`,
    ...(d.system || []).filter((s) => s.level === 1).map((s) => `Needs a look: ${s.title}.`),
    urgent ? `${urgent} ${urgent === 1 ? 'card needs' : 'cards need'} you urgently.` : 'Nothing urgent on the list.',
    ...(best ? [`A good moment: ${best.recipient}${{ replied: ' wrote a thank-you', reacted: ' sent a video back', finished: ' watched their reel to the end', opened: ' watched their reel', made: "'s reel was made", posted: "'s reel was shared", saved: ' saved their reel' }[best.type] || ''}.`] : []),
  ]
  let sent = 0
  for (const email of to) {
    const r = await sendEmail(env, { to: email, subject: `churpie this week: ${pl(a.created?.cards || 0, 'card')}, ${pl(a.made?.cards || 0, 'reel')}`, lines, button: { label: 'Open the admin page', url: `${env.APP_URL}/admin` }, why: "You're getting this because you're a churpie admin." })
    if (r.ok) sent++
  }
  return { sent, lines }
}
async function weeklyDigest(env) {
  const local = new Date(Date.now() + tzOffset(env) * 60e3)
  if (local.getUTCDay() !== 1) return { skipped: 'not Monday' }
  const done = await env.DB.prepare(`SELECT 1 FROM events WHERE card_id = '_admin' AND type = 'digest' AND at >= ? LIMIT 1`).bind(new Date(Date.now() - 6 * 86400e3).toISOString()).first()
  if (done) return { skipped: 'already sent' }
  const to = String(env.ADMIN_EMAILS || '').toLowerCase().split(/[\s,]+/).filter((x) => x.includes('@'))
  const r = await sendDigest(env, to)
  await logEvent(env.DB, '_admin', 'digest')
  return r
}
app.post('/api/admin/digest', async (c) => {
  if (!emailOn(c.env)) return bad(c, 'Email is off (RESEND_API_KEY is not set).', 503)
  const r = await sendDigest(c.env, [c.get('admin')])
  return r.sent ? c.json({ ok: true, lines: r.lines }) : bad(c, 'The email did not send. Check Resend.', 502)
})

app.get('/api/admin/hosts', async (c) => {
  const { results } = await c.env.DB.prepare(`SELECT host_email AS email, MAX(host_name) AS name, COUNT(*) AS cards,
        SUM(CASE WHEN status IN ('ready','sent') THEN 1 ELSE 0 END) AS reels,
        MAX(account_type) AS type, MIN(created_at) AS first, MAX(created_at) AS last
      FROM cards WHERE host_email IS NOT NULL GROUP BY host_email ORDER BY last DESC LIMIT 300`).all()
  return c.json({ hosts: results })
})

// contributors leave a name, not an email: this is the stream of what they sent, newest first,
// with the automatic flags (quiet, dark, short, no name) so odd ones are easy to spot
app.get('/api/admin/messages', async (c) => {
  const flagged = c.req.query('flagged') === '1'
  const { results } = await c.env.DB.prepare(`SELECT k.id, k.card_id, k.contributor_name, k.location, k.kind, substr(k.text, 1, 160) AS text,
        k.status, k.flags, k.duration, k.created_at, c.recipient_name, c.host_name
      FROM clips k JOIN cards c ON c.id = k.card_id
      WHERE k.status IN ('ready','hidden','uploading') ${flagged ? "AND ((k.flags IS NOT NULL AND k.flags != '[]') OR k.status = 'hidden')" : ''}
      ORDER BY k.created_at DESC LIMIT 200`).all()
  return c.json({ messages: results.map((r) => ({ ...r, flags: r.flags ? JSON.parse(r.flags) : [] })) })
})

app.get('/api/admin/emails', async (c) => {
  const { results } = await c.env.DB.prepare(`SELECT e.type, e.at, c.id AS card_id, c.recipient_name, c.host_name, c.host_email, c.status
      FROM events e JOIN cards c ON c.id = e.card_id
      WHERE e.type IN ('email_bounced','email_complained','email_changed') ORDER BY e.at DESC LIMIT 200`).all()
  return c.json({ events: results })
})

// Insights: what's working and what needs a hand. days = 7 | 30 | 90 | 0 (all time); tz = the viewer's offset from UTC
// in minutes, so "a day" is their day; since = when they last looked; test = 1 to include the team's own test cards.
// Two kinds of numbers, never mixed in one panel:
//  · activity: things that happened in the window (cards made, messages, reels made, plays), whenever the card began
//  · cards followed: cards started in the window, and what happened within 14 days of each one starting, so every card
//    is judged over the same stretch of time. Cards younger than 14 days aren't followed yet; they get an early read.
// Everything is read from card_facts and the events log, which outlive the cards; "needs attention" is cards still here.
const SETTLE_DAYS = 14
const median = (xs) => { const a = xs.filter((x) => Number.isFinite(x) && x >= 0).sort((p, q) => p - q); if (!a.length) return null; const m = a.length >> 1; return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2 }
const W14 = `strftime('%Y-%m-%dT%H:%M:%fZ', f.created_at, '+${SETTLE_DAYS} days')`
const quote = (xs) => xs.map((t) => `'${String(t).replace(/'/g, "''")}'`).join(',')
const ever = (types) => `EXISTS(SELECT 1 FROM events e WHERE e.card_id = f.card_id AND e.type IN (${quote(types)}))`
const within = (types) => `EXISTS(SELECT 1 FROM events e WHERE e.card_id = f.card_id AND e.type IN (${quote(types)}) AND e.at <= ${W14})`
const MADE14 = `((f.made_at IS NOT NULL AND f.made_at <= ${W14}) OR ${within(['made', 'opened', 'reminded'])})`
const MADE_EVER = `(f.made_at IS NOT NULL OR ${ever(['made', 'opened', 'reminded'])})`
// a healthy start: three or more messages in the card's first 48 hours, the best early sign it becomes a reel
const HEALTHY = `((SELECT COUNT(*) FROM events e WHERE e.card_id = f.card_id AND e.type = 'clip' AND e.at <= strftime('%Y-%m-%dT%H:%M:%fZ', f.created_at, '+48 hours')) >= 3)`
const ACTIVE = ['open', 'queued', 'stitching', 'failed']
const HEALTH_TYPES = ['created', 'clip', 'sent', 'made', 'opened', 'halfway', 'finished', 'invite_view', 'saved', 'posted']

// the team's own test cards: exact emails (ADMIN_EMAILS, INTERNAL_EMAILS) and whole domains (INTERNAL_DOMAINS)
async function internalRules(env) {
  const list = (v) => String(v || '').toLowerCase().split(/[\s,]+/).filter(Boolean)
  const emails = [...new Set([...list(env.ADMIN_EMAILS), ...list(env.INTERNAL_EMAILS)])].filter((x) => x.includes('@'))
  const domains = list(env.INTERNAL_DOMAINS).map((d) => d.replace(/^@/, '')).filter((d) => /^[a-z0-9.-]+$/.test(d))
  const keys = await Promise.all(emails.map(hostKey))
  return {
    emails, domains,
    facts: `NOT (COALESCE(f.host_key, '') IN (${quote(keys.length ? keys : ['-'])}) OR COALESCE(f.host_domain, '') IN (${quote(domains.length ? domains : ['-'])}))`,
    live: `NOT (lower(COALESCE(c.host_email, '')) IN (${quote(emails.length ? emails : ['-'])}) OR substr(lower(COALESCE(c.host_email, '')), instr(c.host_email, '@') + 1) IN (${quote(domains.length ? domains : ['-'])}))`,
  }
}

app.get('/api/admin/insights', async (c) => c.json(await insightsData(c.env, { days: c.req.query('days'), tz: c.req.query('tz'), since: c.req.query('since'), test: c.req.query('test') })))

async function insightsData(env, q) {
  const db = env.DB
  await factsBackfill(db)
  const days = Math.max(0, Math.min(3650, Math.round(Number(q.days ?? 30)) || 0))
  const tz = Math.max(-840, Math.min(840, Math.round(Number(q.tz || 0)) || 0))
  const local = `${tz >= 0 ? '+' : ''}${tz} minutes`
  const since = q.since && !Number.isNaN(Date.parse(q.since)) ? new Date(q.since).toISOString() : null
  const withTest = q.test === '1'
  const rules = await internalRules(env)
  const F = withTest ? '1 = 1' : rules.facts, L = withTest ? '1 = 1' : rules.live
  const E = withTest ? '1 = 1' : `card_id NOT IN (SELECT f.card_id FROM card_facts f WHERE NOT (${rules.facts}))`
  const iso = (dAgo) => new Date(Date.now() - dAgo * 86400e3).toISOString()
  const from = days ? iso(days) : ''
  const prevFrom = days ? iso(2 * days) : null
  const cohortTo = iso(SETTLE_DAYS), cohortFrom = days ? iso(SETTLE_DAYS + days) : ''
  const earlyFrom = days ? (iso(days) > cohortTo ? iso(days) : cohortTo) : cohortTo
  const span = days || 90
  const all = (sql, ...v) => db.prepare(sql).bind(...v).all().then((r) => r.results)
  const one = (sql, ...v) => db.prepare(sql).bind(...v).first()
  const IN_COHORT = `f.created_at >= ?1 AND f.created_at < ?2 AND ${F}`
  const cohortSteps = (w) => `COUNT(*) AS started, COALESCE(SUM(${w(['clip'])}), 0) AS messaged, COALESCE(SUM(${HEALTHY}), 0) AS healthy,
        COALESCE(SUM(${w(['sent'])}), 0) AS asked, COALESCE(SUM(${w === within ? MADE14 : MADE_EVER}), 0) AS reelMade, COALESCE(SUM(${w(['opened'])}), 0) AS opened,
        COALESCE(SUM(${w(['halfway', 'finished'])}), 0) AS halfway, COALESCE(SUM(${w(['finished'])}), 0) AS finished,
        COALESCE(SUM(${w(['saved'])}), 0) AS saved, COALESCE(SUM(${w(['posted'])}), 0) AS posted, COALESCE(SUM(${w(['replied'])}), 0) AS thanked,
        COALESCE(SUM(${w(['reacted'])}), 0) AS reacted, COALESCE(SUM(${ever(['invite_view'])}), 0) AS invitesTracked,
        (SELECT COUNT(*) FROM events e JOIN card_facts f ON f.card_id = e.card_id WHERE e.type = 'invite_view' AND ${IN_COHORT}) AS inviteViews,
        (SELECT COUNT(*) FROM events e JOIN card_facts f ON f.card_id = e.card_id WHERE e.type = 'clip' AND ${IN_COHORT} AND ${ever(['invite_view'])}) AS inviteMessages`

  const [series, activity, prev, cohort, early, weekly, moments, songs, looks, choices, reels, firsts, heat, young, hostMonths, attention, marks, now, health, sinceRows, good] = await Promise.all([
    all(`SELECT type, strftime('%Y-%m-%d', at, ?2) AS day, COUNT(*) AS n, COUNT(DISTINCT card_id) AS cards FROM events
      WHERE at >= ?1 AND type IN ('created','clip','made','opened') AND ${E} GROUP BY 1, 2 ORDER BY 2`, iso(span + 1), local),
    all(`SELECT type, COUNT(*) AS n, COUNT(DISTINCT card_id) AS cards FROM events WHERE at >= ?1 AND ${E} GROUP BY type`, from),
    prevFrom ? all(`SELECT type, COUNT(*) AS n, COUNT(DISTINCT card_id) AS cards FROM events WHERE at >= ?1 AND at < ?2 AND ${E} GROUP BY type`, prevFrom, from) : Promise.resolve([]),
    // followed cards: each step counted only if it happened within 14 days of the card starting
    one(`SELECT ${cohortSteps(within)},
        COALESCE(SUM(${ever(['failed'])}), 0) AS failed, COALESCE(SUM(${ever(['quiet'])}), 0) AS quiet, COALESCE(SUM(${ever(['reopened'])}), 0) AS reopened,
        COALESCE(SUM(${ever(['extended'])}), 0) AS extended, COALESCE(SUM(${ever(['expired'])} AND NOT ${MADE_EVER}), 0) AS deletedNoReel,
        (SELECT COUNT(*) FROM events e JOIN card_facts f ON f.card_id = e.card_id WHERE e.type = 'optin' AND ${IN_COHORT}) AS optins,
        (SELECT COUNT(*) FROM events e JOIN card_facts f ON f.card_id = e.card_id WHERE e.type = 'told' AND ${IN_COHORT}) AS told
      FROM card_facts f WHERE ${IN_COHORT}`, cohortFrom, cohortTo),
    // the early read: cards too young to follow, as they stand so far
    one(`SELECT ${cohortSteps(ever)} FROM card_facts f WHERE ${IN_COHORT}`, earlyFrom, new Date().toISOString()),
    // the main number, week by week: cards started that week that became a watched reel within 14 days
    all(`SELECT date(f.created_at, ?1, '-6 days', 'weekday 1') AS week, COUNT(*) AS started, COALESCE(SUM(${MADE14}), 0) AS made, COALESCE(SUM(${within(['opened'])}), 0) AS watched
      FROM card_facts f WHERE f.created_at >= ?2 AND ${F} GROUP BY 1 ORDER BY 1`, local, iso(7 * 17)),
    all(`SELECT COALESCE(f.moment, '') AS moment, COUNT(*) AS started, SUM(${within(['clip'])}) AS messaged, SUM(${MADE14}) AS made,
        SUM(${within(['opened'])}) AS opened, SUM(${within(['posted'])}) AS posted, ROUND(AVG(f.messages), 1) AS avgMessages
      FROM card_facts f WHERE ${IN_COHORT} GROUP BY 1 ORDER BY started DESC`, cohortFrom, cohortTo),
    all(`SELECT COALESCE(f.song, '') AS song, COUNT(*) AS cards, SUM(${MADE14}) AS made FROM card_facts f WHERE ${IN_COHORT} AND f.moment IS NOT NULL GROUP BY 1 ORDER BY cards DESC`, cohortFrom, cohortTo),
    all(`SELECT COALESCE(f.vibe, '') AS vibe, COUNT(*) AS cards, SUM(${MADE14}) AS made FROM card_facts f WHERE ${IN_COHORT} AND f.moment IS NOT NULL GROUP BY 1 ORDER BY cards DESC`, cohortFrom, cohortTo),
    one(`SELECT COUNT(*) AS cards, COALESCE(SUM(photo), 0) AS photo, COALESCE(SUM(design), 0) AS design, COALESCE(SUM(song IS NOT NULL), 0) AS song,
        COALESCE(SUM(google), 0) AS google, COALESCE(SUM(business), 0) AS business, COALESCE(SUM(clip_seconds = 30), 0) AS long,
        COALESCE(SUM(song IS NOT NULL AND ${MADE14}), 0) AS songMade, COALESCE(SUM(song IS NULL AND ${MADE14}), 0) AS noSongMade
      FROM card_facts f WHERE ${IN_COHORT} AND f.moment IS NOT NULL`, cohortFrom, cohortTo),
    one(`SELECT COUNT(*) AS reels, COALESCE(SUM(messages), 0) AS messages, COALESCE(SUM(videos), 0) AS videos, COALESCE(SUM(notes), 0) AS notes,
        COALESCE(SUM(hidden), 0) AS hidden, COALESCE(SUM(seconds), 0) AS seconds,
        COALESCE(SUM(messages = 1), 0) AS b1, COALESCE(SUM(messages BETWEEN 2 AND 4), 0) AS b2, COALESCE(SUM(messages BETWEEN 5 AND 9), 0) AS b5,
        COALESCE(SUM(messages BETWEEN 10 AND 19), 0) AS b10, COALESCE(SUM(messages >= 20), 0) AS b20, MAX(messages) AS most
      FROM card_facts f WHERE f.made_at >= ?1 AND f.messages IS NOT NULL AND ${F}`, from),
    all(`SELECT f.created_at AS created,
        (SELECT MIN(at) FROM events WHERE card_id = f.card_id AND type = 'clip') AS firstClip,
        (SELECT MIN(at) FROM events WHERE card_id = f.card_id AND type = 'sent') AS asked,
        COALESCE((SELECT MIN(at) FROM events WHERE card_id = f.card_id AND type = 'made'), f.made_at) AS made,
        (SELECT MIN(at) FROM events WHERE card_id = f.card_id AND type = 'opened') AS opened,
        f.make_seconds AS makeSeconds
      FROM card_facts f WHERE ${IN_COHORT} ORDER BY f.created_at DESC LIMIT 3000`, cohortFrom, cohortTo),
    all(`SELECT type, CAST(strftime('%w', at, ?2) AS INTEGER) AS wd, CAST(strftime('%H', at, ?2) AS INTEGER) AS h, COUNT(*) AS n
      FROM events WHERE type IN ('created','clip') AND at >= ?1 AND ${E} GROUP BY 1, 2, 3`, from, local),
    one(`SELECT COUNT(*) AS n FROM card_facts f WHERE f.created_at >= ?1 AND ${F}`, earlyFrom),
    all(`SELECT substr(first, 1, 7) AS month, COUNT(*) AS hosts, SUM(cards > 1) AS returned, SUM(cards) AS cards FROM
        (SELECT host_key, MIN(created_at) AS first, COUNT(*) AS cards FROM card_facts f WHERE host_key IS NOT NULL AND ${F} GROUP BY host_key)
      GROUP BY 1 ORDER BY 1 DESC LIMIT 12`),
    all(`SELECT c.id, c.recipient_name, c.host_name, c.host_email, c.status, c.created_at, c.sent_at, c.expires_at, c.deadline_at, c.stitch_error,
        (SELECT COUNT(*) FROM clips WHERE card_id = c.id AND status = 'ready') AS messages,
        (SELECT MAX(at) FROM events WHERE card_id = c.id AND type = 'sent') AS asked_at,
        (SELECT MAX(at) FROM events WHERE card_id = c.id AND type = 'nudged') AS nudged_at,
        EXISTS(SELECT 1 FROM events WHERE card_id = c.id AND type = 'saved') AS saved,
        EXISTS(SELECT 1 FROM events WHERE card_id = c.id AND type = 'reminded') AS reminded,
        (SELECT text || ' — ' || substr(by_email, 1, instr(by_email, '@') - 1) FROM admin_notes WHERE card_id = c.id ORDER BY at DESC LIMIT 1) AS note,
        ${EMAIL_STATE} AS email_state
      FROM cards c
      WHERE (c.status IN ('failed','queued','stitching')
         OR (c.status = 'ready' AND c.sent_at < ?1)
         OR (c.status IN ('ready','sent') AND c.expires_at < ?2)
         OR (c.status = 'open' AND c.created_at < ?3)
         OR (c.status = 'open' AND c.deadline_at IS NOT NULL AND c.deadline_at < ?4)
         OR (${EMAIL_STATE}) IN ('bounced','spam report','waiting')) AND ${L}
      ORDER BY c.created_at DESC LIMIT 300`, iso(2), iso(-3), iso(3), iso(-1)),
    all(`SELECT card_id, kind, state, until, status_at, at, by_email, note FROM admin_marks`),
    one(`SELECT
        (SELECT COUNT(*) FROM cards c WHERE ${L}) AS cards,
        (SELECT COUNT(*) FROM cards c WHERE c.status = 'open' AND ${L}) AS open,
        (SELECT COUNT(*) FROM cards c WHERE c.status IN ('queued','stitching') AND ${L}) AS making,
        (SELECT COUNT(*) FROM cards c WHERE c.status = 'ready' AND ${L}) AS ready,
        (SELECT COUNT(*) FROM cards c WHERE c.status = 'sent' AND ${L}) AS sent,
        (SELECT COUNT(*) FROM cards c WHERE c.status = 'failed' AND ${L}) AS failed,
        (SELECT COUNT(DISTINCT c.host_email) FROM cards c WHERE c.host_email IS NOT NULL AND ${L}) AS hosts,
        (SELECT COUNT(*) FROM (SELECT c.host_email FROM cards c WHERE c.host_email IS NOT NULL AND ${L} GROUP BY c.host_email HAVING COUNT(*) > 1)) AS repeatHosts,
        (SELECT COUNT(*) FROM cards c WHERE c.account_type = 'business' AND ${L}) AS business,
        (SELECT COALESCE(SUM(k.bytes), 0) FROM clips k JOIN cards c ON c.id = k.card_id WHERE k.status IN ('uploading','ready','hidden') AND ${L}) AS bytes,
        (SELECT COUNT(*) FROM clips k JOIN cards c ON c.id = k.card_id WHERE k.status = 'hidden' AND ${L}) AS hidden,
        (SELECT COUNT(*) FROM cards c WHERE ${L} AND EXISTS(SELECT 1 FROM events WHERE card_id = c.id AND type = 'needs_verify') AND NOT EXISTS(SELECT 1 FROM events WHERE card_id = c.id AND type = 'verified')) AS unconfirmed,
        (SELECT COUNT(*) FROM events WHERE type IN ('email_bounced','email_complained') AND at >= ?1 AND ${E}) AS emailProblems30`, iso(30)),
    // is tracking still flowing? when each event was last recorded, and how often it usually is
    all(`SELECT type, MAX(at) AS last, SUM(at >= ?1) AS n7, SUM(at < ?1 AND at >= ?2) AS n28 FROM events WHERE type IN (${quote(HEALTH_TYPES)}) GROUP BY type`, iso(7), iso(35)),
    since ? all(`SELECT type, COUNT(*) AS n, COUNT(DISTINCT card_id) AS cards FROM events WHERE at > ?1 AND type IN ('created','clip','made','opened','finished','failed','replied','reacted') AND ${E} GROUP BY type`, since) : Promise.resolve([]),
    // good moments, newest first, first names only
    all(`SELECT e.type, MAX(e.at) AS at, c.id, c.recipient_name, c.host_name, (SELECT COUNT(*) FROM clips WHERE card_id = c.id AND status = 'ready') AS n
      FROM events e JOIN cards c ON c.id = e.card_id
      WHERE e.type IN ('opened','finished','replied','reacted','posted','saved','made') AND e.at >= ?1 AND ${L}
      GROUP BY e.card_id, e.type ORDER BY at DESC LIMIT 40`, iso(14)),
  ])

  // needs attention: one row per card, every reason with what to do. Urgency depends on whether the card is still in
  // motion. Reasons an admin marked handled (until the card moves on) or snoozed (until a time) are left out.
  const nowMs = Date.now(), hrs = (t) => (t ? (nowMs - Date.parse(t)) / 3600e3 : 0)
  const long = (h) => (h < 1 ? `${Math.round(h * 60)} minutes` : h < 48 ? `${Math.round(h)} hours` : `${Math.round(h / 24)} days`)
  const markOf = new Map(marks.map((m) => [`${m.card_id}|${m.kind}`, m]))
  const byCard = new Map(), handled = []
  let hidden = 0
  for (const k of attention) {
    const active = ACTIVE.includes(k.status)
    const add = (level, kind, why, todo, actions) => {
      const m = markOf.get(`${k.id}|${kind}`)
      if (m && ((m.state === 'handled' && m.status_at === k.status) || (m.state === 'snoozed' && m.until && Date.parse(m.until) > nowMs))) {
        hidden++; handled.push({ id: k.id, recipient: k.recipient_name, host: k.host_name, kind, why, state: m.state, until: m.until, at: m.at, by: (m.by_email || '').split('@')[0], note: m.note }); return
      }
      if (k.reminded) actions = actions.filter((a) => !(kind === 'deleting' && a === 'nudge'))
      let row = byCard.get(k.id)
      if (!row) byCard.set(k.id, (row = { id: k.id, recipient: k.recipient_name, host: k.host_name, hostName: k.host_name, hasEmail: !!k.host_email, status: k.status, email_state: k.email_state, messages: k.messages, level, reasons: [], since: k.asked_at || k.created_at, nudgedAt: k.nudged_at, note: k.note }))
      row.reasons.push({ level, kind, why, todo, actions }); row.level = Math.min(row.level, level)
    }
    if (k.status === 'failed') add(1, 'failed', `Reel failed${k.stitch_error ? `: ${k.stitch_error}` : ''}`, 'Retry it. If it fails again, check the reel maker logs.', ['retry'])
    else if (k.status === 'stitching' && hrs(k.asked_at) > 0.5) add(1, 'stuck', `Being made for ${long(hrs(k.asked_at))}`, 'Check the reel maker is running (Cloud Run logs), then retry.', ['retry'])
    else if (k.status === 'queued' && hrs(k.asked_at) > 0.25) add(1, 'stuck', `Waiting ${long(hrs(k.asked_at))} for the reel maker`, 'The reel maker may be asleep or broken. Check STITCHER_URL and Cloud Run.', ['retry'])
    if (k.email_state === 'bounced' || k.email_state === 'spam report') {
      if (active) add(1, 'email', `Host email ${k.email_state}`, 'They can\'t get their board link or the reel. Look for a message from them in your inbox, then fix the address.', ['inbox', 'fix'])
      else if (k.status === 'ready') add(2, 'email', `Host email ${k.email_state}, reel waiting`, 'They may not know the reel is ready. Look for a message from them, then fix the address.', ['inbox', 'fix'])
      else add(3, 'email', `Host email ${k.email_state} (reel already watched)`, 'Nothing is blocked. Fix it if they make another card.', ['fix'])
    } else if (k.email_state === 'waiting' && k.status === 'open' && hrs(k.created_at) > 24) add(2, 'email', 'Host never confirmed their email', 'They may have a typo or a spam folder. Resend the link, or fix the address.', ['resend', 'fix'])
    if (k.status === 'ready' && hrs(k.sent_at) > 48) add(2, 'unopened', `Made ${long(hrs(k.sent_at))} ago, not watched yet`, `${firstName(k.recipient_name)} hasn't opened it. The host may not have sent the link.`, ['nudge'])
    if (['ready', 'sent'].includes(k.status) && k.expires_at && Date.parse(k.expires_at) < nowMs + 3 * 86400e3 && !k.saved) {
      add(k.status === 'ready' ? 2 : 3, 'deleting', `Deletes ${new Date(k.expires_at).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })}, never saved`, 'Nobody has downloaded it. A 2-day reminder goes out automatically.', ['nudge'])
    }
    // a host who set a last day weeks away is in no hurry: only flag an empty card when its last day is close, or not set
    if (k.status === 'open' && !k.messages && hrs(k.created_at) > 72 && (!k.deadline_at || Date.parse(k.deadline_at) < nowMs + 3 * 86400e3)) add(3, 'empty', `No messages in ${long(hrs(k.created_at))}`, 'The invite may not have gone out. A nudge reminds the host to share it.', ['nudge'])
    if (k.status === 'open' && k.deadline_at && Date.parse(k.deadline_at) < nowMs + 86400e3) add(2, 'deadline', Date.parse(k.deadline_at) < nowMs ? 'Last day has passed, reel not made' : 'Last day is within 24 hours', `${k.messages} message${k.messages === 1 ? '' : 's'} in. The host still needs to press make.`, ['nudge'])
  }
  // problems with churpie itself, not one card: the reel maker not taking jobs, email off, a run of bounces, quiet tracking
  const system = []
  const stuckIds = attention.filter((k) => (k.status === 'queued' && hrs(k.asked_at) > 0.25) || (k.status === 'stitching' && hrs(k.asked_at) > 0.5)).map((k) => k.id)
  if (!env.STITCHER_URL) system.push({ level: 1, kind: 'reelmaker', title: 'The reel maker isn\'t connected', detail: 'STITCHER_URL isn\'t set, so no reels can be made.', cards: stuckIds })
  else if (stuckIds.length) {
    const oldest = Math.max(...attention.filter((k) => stuckIds.includes(k.id)).map((k) => hrs(k.asked_at)))
    system.push({ level: 1, kind: 'reelmaker', title: `The reel maker hasn't finished a job in ${long(oldest)}`, detail: `${stuckIds.length} ${stuckIds.length === 1 ? 'reel is' : 'reels are'} waiting. Check Cloud Run (logs and that the service is running), then retry them all.`, cards: stuckIds })
  }
  if (!emailOn(env)) system.push({ level: 1, kind: 'email', title: 'Email is off', detail: 'RESEND_API_KEY isn\'t set, so hosts aren\'t getting their board links or reel emails.', cards: [] })
  const bounces24 = await db.prepare(`SELECT COUNT(*) AS n FROM events WHERE type IN ('email_bounced','email_complained') AND at >= ?`).bind(iso(1)).first()
  if (bounces24.n >= 3) system.push({ level: 2, kind: 'bounces', title: `${bounces24.n} emails bounced in the last day`, detail: 'That\'s more than usual. Check Resend for a sending problem before fixing cards one by one.', cards: [] })
  const quietSignals = HEALTH_TYPES.filter((type) => { const h = health.find((x) => x.type === type); return h && !h.n7 && (h.n28 || 0) / 4 >= 2 })
  if (quietSignals.length) system.push({ level: 2, kind: 'tracking', title: 'Some tracking went quiet', detail: `Nothing recorded in 7 days for: ${quietSignals.join(', ')}. Check those pages still report in.`, cards: [] })
  const needs = [...byCard.values()]
  for (const n of needs) n.reasons.sort((p, q) => p.level - q.level)
  needs.sort((p, q) => p.level - q.level || String(q.since).localeCompare(String(p.since)))
  const lt = new Date(nowMs + tz * 60e3), midnight = new Date(Date.UTC(lt.getUTCFullYear(), lt.getUTCMonth(), lt.getUTCDate()) - tz * 60e3).toISOString()
  const handledToday = marks.filter((m) => m.state === 'handled' && m.at >= midnight).length

  const gap = (a, b) => (a && b ? (Date.parse(b) - Date.parse(a)) / 3600e3 : null)
  const stat = (xs) => { const v = xs.filter((x) => x != null && Number.isFinite(x) && x >= 0); return { median: median(v), n: v.length } }
  const timing = {
    firstMessage: stat(firsts.map((r) => gap(r.created, r.firstClip))),
    askedForReel: stat(firsts.map((r) => gap(r.created, r.asked))),
    reelMaking: stat(firsts.map((r) => (r.makeSeconds != null ? r.makeSeconds / 3600 : null))),
    firstOpen: stat(firsts.map((r) => gap(r.made, r.opened))),
  }
  // a week is complete once its newest card has had its 14 days
  const weeks = weekly.map((w) => ({ ...w, complete: Date.parse(`${w.week}T00:00:00Z`) - tz * 60e3 + (7 + SETTLE_DAYS) * 86400e3 <= nowMs }))
  // tracking that went quiet: nothing in 7 days when it usually comes in a few times a week
  const healthOut = HEALTH_TYPES.map((type) => { const h = health.find((x) => x.type === type) || { n7: 0, n28: 0, last: null }; const perWeek = (h.n28 || 0) / 4; return { type, last: h.last, n7: h.n7 || 0, perWeek, quiet: !h.n7 && perWeek >= 2 } })
  const seen = new Set(), moments_ = []
  for (const g of good) { const k = `${g.id}|${g.type}`; if (seen.has(k)) continue; seen.add(k); moments_.push({ type: g.type, at: g.at, id: g.id, recipient: firstName(g.recipient_name), host: firstName(g.host_name), n: g.n }); if (moments_.length >= 12) break }
  const byType = (rows) => Object.fromEntries(rows.map((r) => [r.type, { n: r.n, cards: r.cards }]))
  return {
    days, span, tz, settleDays: SETTLE_DAYS, withTest, testRules: { emails: rules.emails.length, domains: rules.domains },
    window: { from, to: new Date().toISOString() },
    cohortWindow: { from: cohortFrom || null, to: cohortTo, inProgress: young.n },
    activity: byType(activity), prev: days ? byType(prev) : null, series, heat,
    cohort, early, weeks, moments, songs, looks, choices, timing, hostMonths, reels,
    needs, hiddenNeeds: hidden, handledToday, now, health: healthOut,
    since: since ? { at: since, ...byType(sinceRows) } : null, good: moments_, system, handled,
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Pages: static HTML from /public with link-preview metadata filled in
// ─────────────────────────────────────────────────────────────────────────────

// private pages (invites, boards, reels) and "not here" pages stay out of search results
const PRIVATE = /^\/((c|h|w)\/|admin)/
async function page(c, file, meta, status = 200) {
  const res = await c.env.ASSETS.fetch(new URL(`/${file}`, c.req.url))
  let body = await res.text()
  const base = c.env.APP_URL
  const m = {
    title: 'churpie.',
    description: 'A video card from everyone who loves them. One link, a few seconds each, one reel to keep.',
    image: `${base}/og/site.png`,
    url: c.req.url,
    ...meta,
  }
  body = body
    .replaceAll('{{og:title}}', escapeHtml(m.title))
    .replaceAll('{{og:description}}', escapeHtml(m.description))
    .replaceAll('{{og:image}}', escapeHtml(m.image))
    .replaceAll('{{og:url}}', escapeHtml(m.url))
  if (status !== 200 || PRIVATE.test(new URL(c.req.url).pathname)) c.header('X-Robots-Tag', 'noindex')
  return c.html(body, status)
}

// the card's own link pictures (refreshOg), or the look's standard one until it exists
app.get('/og/c/:file', async (c) => {
  const id = c.req.param('file').replace(/\.png$/, '')
  const o = await c.env.CLIPS.get(`og/${id}/invite.png`)
  if (o) return new Response(o.body, { headers: { 'content-type': 'image/png', 'cache-control': 'public, max-age=300' } })
  const card = await getCard(c.env.DB, 'id', id)
  return c.redirect(`/og/${card?.vibe || 'site'}.png`, 302)
})
app.get('/og/w/:file', async (c) => {
  const card = await getCard(c.env.DB, 'watch_token', c.req.param('file').replace(/\.png$/, ''))
  const o = card ? await c.env.CLIPS.get(`og/${card.id}/watch.png`) : null
  if (o) return new Response(o.body, { headers: { 'content-type': 'image/png', 'cache-control': 'public, max-age=300' } })
  return c.redirect(`/og/reel-${card?.vibe || 'postcard'}.png`, 302)
})

app.get('/', (c) => page(c, 'index.html', {}))
app.get('/new', (c) => page(c, 'new.html', { title: 'Start a card · churpie.' }))
app.get('/lost', (c) => page(c, 'lost.html', { title: 'Find your card · churpie.' }))
app.get('/cards', (c) => page(c, 'cards.html', { title: 'Your cards · churpie.' }))
app.get('/admin', (c) => page(c, 'admin.html', { title: 'Admin · churpie.' }))

app.get('/c/:id', async (c) => {
  const card = await getCard(c.env.DB, 'id', c.req.param('id'))
  if (!card) return page(c, 'gone.html', { title: "This card isn't here anymore" }, 404)
  const first = firstName(card.recipient_name)
  return page(c, 'contribute.html', {
    title: `${card.host_name} is making a surprise video for ${first}`,
    description: `Add your ${card.clip_seconds} seconds. ${card.prompt}`,
    image: `${c.env.APP_URL}/og/c/${card.id}.png?v=${ogV(card)}`,
  })
})

app.get('/h/:token', async (c) => {
  const card = await getCard(c.env.DB, 'host_token', c.req.param('token'))
  if (!card) return page(c, 'gone.html', { title: "We can't find this card" }, 404)
  return page(c, 'host.html', { title: `Your card for ${card.recipient_name} · churpie.`, description: 'Your private card page. Keep this link to yourself.' })
})

app.get('/w/:token', async (c) => {
  const card = await getCard(c.env.DB, 'watch_token', c.req.param('token'))
  if (!card) return page(c, 'gone.html', { title: "This reel isn't here anymore" }, 404)
  const { count } = await c.env.DB.prepare(`SELECT COUNT(*) AS count FROM clips WHERE card_id = ? AND status = 'ready'`).bind(card.id).first()
  const memorial = card.moment === 'memory'
  return page(c, 'watch.html', {
    title: memorial ? `In memory of ${card.recipient_name}` : card.moment === 'blessing' ? `${card.recipient_name}, ${count} ${count === 1 ? 'person is' : 'people are'} praying for you` : `${card.recipient_name}, ${count} ${count === 1 ? 'person' : 'people'} made you something`,
    description: memorial ? `${count} ${count === 1 ? 'person' : 'people'} shared what they remember. Gathered by ${card.host_name}. Find a quiet moment.` : `From ${card.host_name} and everyone who loves you. Find a quiet moment.`,
    image: `${c.env.APP_URL}/og/w/${card.watch_token}.png?v=${ogV(card)}`,
  })
})

app.notFound((c) => page(c, 'gone.html', { title: "We can't find that page" }, 404))

// ─────────────────────────────────────────────────────────────────────────────
// Nightly sweep: delete what has expired, and raw clips 48h after a reel exists
// ─────────────────────────────────────────────────────────────────────────────

// Deletes every file a card has (messages, intro, reels) and marks it finished. Used by the nightly sweep
// and by the host's "Delete this card".
async function expireCard(env, id, why) {
  const listed = await env.CLIPS.list({ prefix: `clips/${id}/` })
  const finals = await env.CLIPS.list({ prefix: `finals/${id}/` })
  const og = await env.CLIPS.list({ prefix: `og/${id}/` })
  const keys = [...listed.objects, ...finals.objects, ...og.objects].map((o) => o.key)
  if (keys.length) await env.CLIPS.delete(keys)
  // names, notes, the question and every email go too; only the anonymous event log remains (counts, dates)
  await notifyDb(env.DB); await factsDb(env.DB)
  await env.DB.batch([
    env.DB.prepare(`DELETE FROM notify WHERE card_id = ?`).bind(id),
    env.DB.prepare(`DELETE FROM admin_marks WHERE card_id = ?`).bind(id),
    env.DB.prepare(`DELETE FROM admin_notes WHERE card_id = ?`).bind(id),
    env.DB.prepare(`DELETE FROM invite_seen WHERE card_id = ?`).bind(id),
    env.DB.prepare(`DELETE FROM reactions WHERE card_id = ?`).bind(id),
    env.DB.prepare(`DELETE FROM replies WHERE card_id = ?`).bind(id),
    env.DB.prepare(`DELETE FROM clips WHERE card_id = ?`).bind(id),
    env.DB.prepare(`DELETE FROM cards WHERE id = ?`).bind(id),
  ])
  await logEvent(env.DB, id, why)
}

// The original uploads, once the reel exists and has been sent (or after 3 days)
function canRemake(card, clips) {
  return card.status === 'ready' && clips.every((x) => x.kind === 'text' || x.storage_key)
}

async function deleteOriginals(env, id) {
  const listed = await env.CLIPS.list({ prefix: `clips/${id}/` })
  // the cover photo stays until the card itself is deleted: the watch page's cover still shows it
  const keys = listed.objects.map((o) => o.key).filter((k) => !/\/cover\.(jpg|png|webp)$/.test(k))
  if (keys.length) await env.CLIPS.delete(keys)
  await env.DB.prepare(`UPDATE clips SET storage_key = NULL WHERE card_id = ?`).bind(id).run()
}

async function sweep(env) {
  await recoverStale(env.DB)
  const now = nowIso()
  // unfinished cards with nothing new for IDLE_DAYS get a delete date; the existing expiry below does the rest
  const idleCutoff = new Date(Date.now() - IDLE_DAYS * 86400000).toISOString()
  const { results: quiet } = await env.DB.prepare(
    `SELECT c.id FROM cards c
      WHERE c.status IN ('open','failed') AND c.expires_at IS NULL
        AND MAX(c.created_at,
                COALESCE((SELECT MAX(k.created_at) FROM clips k WHERE k.card_id = c.id), ''),
                COALESCE((SELECT MAX(e.at) FROM events e WHERE e.card_id = c.id AND e.type IN ('clip','reopened','kept','deadline')), '')) < ?`
  ).bind(idleCutoff).all()
  const graceUntil = new Date(Date.now() + GRACE_DAYS * 86400000).toISOString()
  for (const { id } of quiet) {
    await env.DB.prepare(`UPDATE cards SET expires_at = ? WHERE id = ? AND expires_at IS NULL`).bind(graceUntil, id).run()
    await logEvent(env.DB, id, 'quiet')
  }
  const { results: expired } = await env.DB.prepare(
    `SELECT id FROM cards WHERE expires_at IS NOT NULL AND expires_at < ? AND status != 'expired'`
  ).bind(now).all()
  for (const { id } of expired) await expireCard(env, id, 'expired')
  // originals: gone once the reel has been sent, or 3 days after it was made
  const cutoff = new Date(Date.now() - 3 * 86400000).toISOString()
  const { results: done } = await env.DB.prepare(
    `SELECT c.id FROM cards c WHERE c.final_key IS NOT NULL AND (c.status = 'sent' OR c.sent_at < ?) AND EXISTS (SELECT 1 FROM clips k WHERE k.card_id = c.id AND k.storage_key IS NOT NULL)`
  ).bind(cutoff).all()
  for (const { id } of done) await deleteOriginals(env, id)

  // a reminder 2 days before the reel is deleted, once
  const soon = new Date(Date.now() + 2 * 86400000).toISOString()
  const { results: remind } = await env.DB.prepare(
    `SELECT c.* FROM cards c WHERE c.status IN ('ready','sent') AND c.host_email IS NOT NULL AND c.expires_at IS NOT NULL AND c.expires_at <= ? AND c.expires_at > ?
       AND NOT EXISTS (SELECT 1 FROM events e WHERE e.card_id = c.id AND e.type = 'reminded')`
  ).bind(soon, now).all()
  for (const card of remind) {
    const first = firstName(card.recipient_name)
    await sendEmail(env, {
      to: card.host_email,
      moment: card.moment,
      subject: `${first}'s reel is deleted in 2 days`,
      lines: [`A reminder: churpie deletes ${first}'s reel and every message in 2 days, as promised.`, `If you haven't yet, download it to keep it forever.`],
      button: { label: 'Open your card to download it', url: `${env.APP_URL}/h/${card.host_token}` },
    })
    await logEvent(env.DB, card.id, 'reminded')
  }
  return { quiet: quiet.length, expired: expired.length, originalsCleared: done.length, reminded: remind.length }
}

app.post('/api/stitch/sweep', async (c) => c.json(await sweep(c.env)))

// Every minute: if a reel is waiting, wake the reel maker in the cloud (Google Cloud Run) and wait while it
// makes it. Nothing waiting = no call at all, so the reel maker stays asleep and free. Waiting on the call
// isn't Worker CPU time, and a cron run may wait up to 15 minutes.
// Link previews: the reel maker draws the card's own cover as the picture a text message shows (stitcher/render.js),
// for friends (invite) and for the person it's for (watch). Kept in R2 beside the card, deleted with it. If the reel
// maker isn't set up or is slow, the page falls back to the look's standard picture, so nothing waits on this.
async function refreshOg(env, cardId, modes = ['invite']) {
  if (!env.STITCHER_URL || !env.STITCH_TOKEN) return
  try {
    const card = await getCard(env.DB, 'id', cardId); if (!card) return
    const { n } = await env.DB.prepare(`SELECT COUNT(*) AS n FROM clips WHERE card_id = ? AND status = 'ready'`).bind(cardId).first()
    let photo = null
    if (card.cover_photo_key) { const o = await env.CLIPS.get(card.cover_photo_key); if (o) photo = `data:${o.httpMetadata?.contentType || 'image/jpeg'};base64,${b64(await o.arrayBuffer())}` }
    const body = { theme: card.vibe, design: parseDesign(card.cover_design), moment: card.moment, first: firstName(card.recipient_name), headline: card.cover_headline, host: firstName(card.host_name), n, prompt: card.prompt, photo, clipSeconds: card.clip_seconds }
    for (const mode of modes) {
      const r = await fetch(`${env.STITCHER_URL.replace(/\/$/, '')}/og`, { method: 'POST', headers: { authorization: `Bearer ${env.STITCH_TOKEN}`, 'content-type': 'application/json' }, body: JSON.stringify({ mode, card: body }) })
      if (r.ok) await env.CLIPS.put(`og/${cardId}/${mode}.png`, await r.arrayBuffer(), { httpMetadata: { contentType: 'image/png' } })
    }
  } catch (e) { console.log('og', cardId, e.message) }
}
const b64 = (buf) => { const u = new Uint8Array(buf); let out = ''; for (let i = 0; i < u.length; i += 0x8000) out += String.fromCharCode.apply(null, u.subarray(i, i + 0x8000)); return btoa(out) }
// changes whenever what the preview shows changes, so apps that cache link pictures fetch the new one
const ogV = (card) => { let h = 7; for (const ch of `${card.vibe}|${card.cover_design || ''}|${card.cover_headline || ''}|${card.cover_photo_key || ''}|${card.status}`) h = (h * 31 + ch.charCodeAt(0)) >>> 0; return h.toString(36) }

async function wakeStitcher(env, scheduledTime = Date.now()) {
  if (!env.STITCHER_URL || !env.STITCH_TOKEN) return { skipped: 'no reel maker set' }
  // kept as small as possible: on the free plan each run gets 10 ms of CPU. One tiny query most minutes;
  // the stuck-reel check only every 10 minutes.
  if (new Date(scheduledTime).getUTCMinutes() % 10 === 0) await recoverStale(env.DB)
  const waiting = await env.DB.prepare(`SELECT 1 FROM cards WHERE status = 'queued' LIMIT 1`).first()
  if (!waiting) return { waiting: 0 }
  const r = await fetch(`${env.STITCHER_URL.replace(/\/$/, '')}/run`, { method: 'POST', headers: { authorization: `Bearer ${env.STITCH_TOKEN}` } })
  return { waiting: 1, status: r.status, body: await r.text().catch(() => '') }
}

export default {
  fetch: app.fetch,
  scheduled: (event, env, ctx) => {
    if (event.cron !== '* * * * *') return ctx.waitUntil(sweep(env).then(() => weeklyDigest(env)).catch((e) => console.error('daily job', e)))
    ctx.waitUntil(wakeStitcher(env, event.scheduledTime))
    ctx.waitUntil(tellContributors(env).catch((e) => console.error('tell contributors failed', e)))
  },
}
