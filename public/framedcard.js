// The Churpie card standard, drawn in the page: one message set in the host's frame, the same window and name plate
// the reel uses (public/frames.js). The builder, the design panel and the host page show the card exactly as it will be.
import { frameById, STANDARD } from '/frames.js'
import { DEMO_PEOPLE, personSVG } from '/people.js'

// the frame each occasion starts with, until the host picks another (null: full screen)
export const DEFAULT_FRAME = {
  birthday: 'airmail', holiday: 'christmas-window', newyear: 'nutcracker', baby: 'alice-everyday', congrats: 'oz',
  anniversary: 'pride', wedding: 'pride', welcome: 'airmail', getwell: 'whitenights', retirement: 'wuthering',
  thankyou: 'alice-everyday', team: 'airmail', missyou: 'airmail', blessing: 'memorial', memory: 'memorial', brand: null,
}
export const HOLIDAY_BIRTHDAY_FRAME = 'christmas-window'

const pct = (v, of) => `${((v / of) * 100).toFixed(2)}%`
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]))
const [WX, WY, WW, WH] = STANDARD.window, [PX, PY, PW, PH] = STANDARD.plate

const CSS = `
.fc { position: relative; aspect-ratio: 9 / 16; width: 100%; container-type: inline-size; overflow: hidden; border-radius: 3cqw; background: #F5F0E8; }
.fc-win { position: absolute; left: ${pct(WX, 720)}; top: ${pct(WY, 1280)}; width: ${pct(WW, 720)}; height: ${pct(WH, 1280)}; border-radius: 3.9cqw; overflow: hidden; background: #2B2116; }
.fc.full .fc-win { inset: 0; width: 100%; height: 100%; border-radius: 0; }
.fc-win svg { width: 100%; height: 100%; }
.fc-art { position: absolute; inset: 0; width: 100%; height: 100%; pointer-events: none; }
.fc-plate { position: absolute; left: ${pct(PX, 720)}; top: ${pct(PY, 1280)}; width: ${pct(PW, 720)}; height: ${pct(PH, 1280)}; display: flex; flex-direction: column; justify-content: center; padding: 0 4% 0 7.5%; background: #FFFCF4; color: var(--fink, #3A2A1E); border-radius: 2.5cqw; transform: rotate(-2deg); transform-origin: left center; box-shadow: 0 0 0 .5cqw rgba(58,42,30,.18), 0 1.4cqw 3cqw rgba(26,20,16,.22); }
.fc-plate::before { content: ''; position: absolute; left: 2.6%; top: 50%; width: 2.6cqw; height: 2.6cqw; margin-top: -1.3cqw; border-radius: 50%; background: currentColor; opacity: .55; }
.fc-plate b { font: 700 6.2cqw/1 'Caveat', cursive; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.fc-plate i { font: 700 2.1cqw/1.2 'DM Sans', sans-serif; font-style: normal; letter-spacing: .1em; text-transform: uppercase; opacity: .7; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.fc.full .fc-plate { top: 15%; left: 5%; width: auto; height: auto; padding: 1.4cqw 3.4cqw; transform: none; background: #fff; border-radius: 2cqw; color: #1A1410; }
.fc.full .fc-plate::before { display: none; }
.fc.full .fc-plate b { font: 700 5cqw/1.1 'DM Sans', sans-serif; }
.fc-swap { animation: fc-swap .35s cubic-bezier(.3,1.4,.5,1); }
@keyframes fc-swap { from { transform: translateY(3%) rotate(-2deg) scale(.97); opacity: .5; } }
@media (prefers-reduced-motion: reduce) { .fc-swap { animation: none; } }
`
let cssIn = false
export function framedCss() { if (cssIn || typeof document === 'undefined') return; cssIn = true; document.head.insertAdjacentHTML('beforeend', `<style id="fc-css">${CSS}</style>`) }

// one message in the frame: a sample person (or `person` = an index into DEMO_PEOPLE), their name on the plate
export function framedMessage({ frame = null, person = 0 } = {}) {
  framedCss()
  const f = frameById(frame)
  const p = DEMO_PEOPLE[((person % DEMO_PEOPLE.length) + DEMO_PEOPLE.length) % DEMO_PEOPLE.length]
  return `<div class="fc${f ? '' : ' full'}" style="--fink:${f?.ink || '#3A2A1E'}">
    <div class="fc-win">${personSVG(p, { w: 100, h: 156 })}</div>
    ${f ? `<img class="fc-art" src="/frames/${f.id}.webp" alt="">` : ''}
    <div class="fc-plate"><b>${esc(p.name)}</b>${p.where ? `<i>${esc(p.where)}</i>` : ''}</div>
  </div>`
}

// the cover look that goes with each frame, so one tap on a theme sets both (only where the occasion allows that look)
export const FRAME_LOOK = {
  airmail: 'airmail', 'christmas-window': 'kraft', nutcracker: 'kraft', 'alice-holiday': 'kraft', 'alice-everyday': 'postcard',
  pride: 'milestonegold', odyssey: 'milestonegold', oz: 'confettipop', wuthering: 'quietnote', whitenights: 'quietnote', memorial: 'pressedflower',
}

const ASK_CSS = `
.fc-ask { position: absolute; inset: 0; background: #FFFCF4; display: flex; flex-direction: column; align-items: center; text-align: center; padding: 13% 9% 8%; color: #1A1410; }
.fc-ask small { font: 700 2.6cqw/1.3 'DM Sans', sans-serif; letter-spacing: .14em; text-transform: uppercase; color: #6B5D50; }
.fc-ask q { quotes: none; font: 400 6.4cqw/1.15 'DM Serif Display', Georgia, serif; margin-top: 4%; overflow: hidden; display: -webkit-box; -webkit-line-clamp: 6; -webkit-box-orient: vertical; }
.fc-ask .tone { margin-top: 5%; font: 700 2.8cqw/1 'DM Sans', sans-serif; background: #F4C0D1; color: #6E1036; padding: 1.6cqw 3.2cqw; border-radius: 999px; }
.fc-ask .rec { margin-top: auto; width: 17cqw; height: 17cqw; border-radius: 50%; background: #D4266A; box-shadow: 0 0 0 1.6cqw #fff, 0 0 0 2.2cqw #EDE5D0; }
.fc-ask .secs { margin-top: 3.2%; font: 700 2.6cqw/1 'DM Sans', sans-serif; color: #6B5D50; }
`
let askIn = false
// what every guest sees before they record: the question in the frame, with the Record button
export function framedAsk({ frame = null, prompt = '', host = '', tone = '', secs = 15 } = {}) {
  framedCss()
  if (!askIn && typeof document !== 'undefined') { askIn = true; document.head.insertAdjacentHTML('beforeend', `<style id="fc-ask-css">${ASK_CSS}</style>`) }
  const f = frameById(frame)
  return `<div class="fc${f ? '' : ' full'}" style="--fink:${f?.ink || '#3A2A1E'}">
    <div class="fc-win"><div class="fc-ask"><small>${esc(host ? `${host} asks` : 'Everyone is asked')}</small><q>${esc(prompt || 'Your question goes here')}</q>${tone ? `<span class="tone">${esc(tone)}</span>` : ''}<span class="rec"></span><span class="secs">Record ${secs} seconds</span></div></div>
    ${f ? `<img class="fc-art" src="/frames/${f.id}.webp" alt="">` : ''}
    <div class="fc-plate"><b>You</b></div>
  </div>`
}
