// Code that lives in more than one place (the site, the server, the reel maker) must stay identical.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { FRAMES, STANDARD } from '../public/frames.js'
import { MOMENTS, VIBES } from '../src/catalog.js'

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8')

test('the cover code is the same on the site and in the reel maker', () => {
  assert.equal(read('stitcher/cover.js'), read('public/cover.js'), 'copy public/cover.js over stitcher/cover.js')
})

test('the name rules are the same in the page, the server and the reel maker', () => {
  const rules = (p) => read(p).split('\n').filter((l) => /^const (NAME_LEAD|DOUBLE|oneName) =/.test(l)).join('\n')
  const site = rules('public/app.js')
  assert.ok(site.includes('DOUBLE'), 'name rules not found in public/app.js')
  assert.equal(rules('src/lib.js'), site, 'src/lib.js differs from public/app.js')
  assert.equal(rules('stitcher/stitch.js'), site, 'stitcher/stitch.js differs from public/app.js')
})

test('the frame list is the same for the site and the reel maker, and every frame has its pictures', () => {
  const json = JSON.parse(read('stitcher/frames/frames.json'))
  assert.deepEqual(json.frames, FRAMES)
  assert.deepEqual(json.standard, STANDARD)
  for (const f of FRAMES) {
    assert.ok(fs.existsSync(path.join(root, `public/frames/${f.id}.webp`)), `public/frames/${f.id}.webp is missing`)
    assert.ok(fs.existsSync(path.join(root, `stitcher/frames/${f.id}.webp`)), `stitcher/frames/${f.id}.webp is missing`)
    assert.deepEqual(f.window, STANDARD.window, `${f.id} must use the standard window`)
    assert.deepEqual(f.tag, STANDARD.plate, `${f.id} must use the standard name plate`)
  }
})

test('every occasion starts with a real frame, and every theme points at a real cover look', () => {
  // public/framedcard.js imports by site path (/frames.js), so its two tables are read as text here
  const src = read('public/framedcard.js')
  const table = (name) => Function(`return ${src.match(new RegExp(`export const ${name} = (\\{[\\s\\S]*?\\n\\})`))[1]}`)()
  const ids = new Set(FRAMES.map((f) => f.id)), looks = new Set(VIBES.map((v) => v.id))
  const DEFAULT_FRAME = table('DEFAULT_FRAME'), FRAME_LOOK = table('FRAME_LOOK')
  for (const m of MOMENTS) {
    assert.ok(m.id in DEFAULT_FRAME, `no default frame for the occasion "${m.id}"`)
    const f = DEFAULT_FRAME[m.id]
    assert.ok(f === null || ids.has(f), `"${m.id}" starts with an unknown frame "${f}"`)
  }
  for (const [frame, look] of Object.entries(FRAME_LOOK)) {
    assert.ok(ids.has(frame), `FRAME_LOOK names an unknown frame "${frame}"`)
    assert.ok(looks.has(look), `the theme "${frame}" points at an unknown look "${look}"`)
  }
})
