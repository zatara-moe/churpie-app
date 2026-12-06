-- churpie · lasting facts for the admin page: the anonymous shape of each card (moment, look, song, how many
-- messages, how long the reel took), with no names, emails, words or videos. Kept after a card is deleted so the
-- numbers stay true over time. src/index.js (factsDb) makes all of this on first use, so running it by hand is optional.
CREATE TABLE IF NOT EXISTS card_facts (
  card_id      TEXT PRIMARY KEY,
  created_at   TEXT NOT NULL,
  moment       TEXT,                 -- NULL for cards deleted before facts were kept
  vibe         TEXT,
  song         TEXT,                 -- NULL = the reel maker picked
  clip_seconds INTEGER,
  business     INTEGER NOT NULL DEFAULT 0,
  google       INTEGER NOT NULL DEFAULT 0,
  photo        INTEGER NOT NULL DEFAULT 0,
  design       INTEGER NOT NULL DEFAULT 0,
  messages     INTEGER,              -- set when the reel is made
  videos       INTEGER,
  notes        INTEGER,
  hidden       INTEGER,
  seconds      REAL,                 -- total length of the video messages
  made_at      TEXT,
  make_seconds REAL,                 -- from "make the reel" to the reel being done
  host_key     TEXT,                 -- one-way key per host email (SHA-256, shortened): "do hosts come back" without keeping emails
  host_domain  TEXT                  -- the part after @, so the team's own test cards can be left out of the numbers
);
CREATE INDEX IF NOT EXISTS card_facts_created_idx ON card_facts(created_at);
CREATE INDEX IF NOT EXISTS events_card_idx ON events(card_id, type);
CREATE INDEX IF NOT EXISTS events_type_idx ON events(type, at);
-- what an admin marked handled or snoozed on "needs attention", and the phones that opened an invite (deleted with the card)
CREATE TABLE IF NOT EXISTS admin_marks (card_id TEXT NOT NULL, kind TEXT NOT NULL, state TEXT NOT NULL, until TEXT, status_at TEXT, at TEXT NOT NULL, by_email TEXT, note TEXT, PRIMARY KEY (card_id, kind));
CREATE TABLE IF NOT EXISTS invite_seen (card_id TEXT NOT NULL, fp TEXT NOT NULL, PRIMARY KEY (card_id, fp));
-- the admin page's own bits: who handled what (and a note), team notes on a card, and "since you last looked" per admin
CREATE TABLE IF NOT EXISTS admin_notes (id INTEGER PRIMARY KEY AUTOINCREMENT, card_id TEXT NOT NULL, by_email TEXT NOT NULL, text TEXT NOT NULL, at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS admin_notes_card_idx ON admin_notes(card_id);
CREATE TABLE IF NOT EXISTS admin_seen (email TEXT PRIMARY KEY, last_at TEXT NOT NULL, prev_at TEXT);
