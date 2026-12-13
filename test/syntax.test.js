// Every script parses: the server, the reel maker, the shared modules, and the scripts inside each page.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')
const check = (file) => spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' })
const list = (dir, ext) => fs.readdirSync(path.join(root, dir)).filter((f) => f.endsWith(ext)).map((f) => path.join(root, dir, f))

for (const file of [...list('src', '.js'), ...list('stitcher', '.js'), ...list('public', '.js')]) {
  test(`${path.relative(root, file)} parses`, () => { const r = check(file); assert.equal(r.status, 0, r.stderr) })
}
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'churpie-pages-'))
for (const page of list('public', '.html')) {
  const scripts = [...fs.readFileSync(page, 'utf8').matchAll(/<script type="module">([\s\S]*?)<\/script>/g)].map((m) => m[1])
  scripts.forEach((code, i) => {
    test(`${path.relative(root, page)} script ${i + 1} parses`, () => {
      const f = path.join(tmp, `${path.basename(page, '.html')}-${i}.mjs`); fs.writeFileSync(f, code)
      const r = check(f); assert.equal(r.status, 0, r.stderr)
    })
  })
}
