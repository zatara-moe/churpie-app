// The Worker itself, with a pretend environment: security headers on every answer, and the rate limits.
// Needs `npm install` (for Hono); CI runs it.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import worker from '../src/index.js'

const env = (extra = {}) => ({ APP_URL: 'https://churpie.me', ...extra })
const call = (path, init = {}, e = env()) => worker.fetch(new Request(`https://churpie.me${path}`, init), e, { waitUntil() {}, passThroughOnException() {} })

test('every answer carries the security headers, and private links cannot leak through Referer', async () => {
  const res = await call('/api/catalog')
  assert.equal(res.status, 200)
  assert.equal(res.headers.get('referrer-policy'), 'strict-origin')
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff')
  assert.match(res.headers.get('strict-transport-security') || '', /max-age=31536000/)
})

test('making a card is refused with 429 once the strict limit is used up', async () => {
  const seen = []
  const STRICT = { limit: async ({ key }) => { seen.push(key); return { success: false } } }
  const res = await call('/api/cards', { method: 'POST', headers: { 'cf-connecting-ip': '203.0.113.9', 'content-type': 'application/json' }, body: '{}' }, env({ STRICT }))
  assert.equal(res.status, 429)
  assert.match((await res.json()).error, /Wait a minute/)
  assert.equal(seen.length, 1); assert.ok(seen[0].includes('203.0.113.9'), 'the limit is per visitor')
})

test('the reel maker and the catalog are never rate limited', async () => {
  const deny = { limit: async () => ({ success: false }) }
  const res = await call('/api/catalog', {}, env({ STRICT: deny, LIMITER: deny }))
  assert.equal(res.status, 200)
  const stitch = await call('/api/stitch/next', { method: 'POST' }, env({ STRICT: deny, LIMITER: deny }))
  assert.notEqual(stitch.status, 429)
})

test('the reel maker secret must match exactly', async () => {
  const res = await call('/api/stitch/next', { method: 'POST', headers: { authorization: 'Bearer wrong' } }, env({ STITCH_TOKEN: 'right-secret' }))
  assert.ok(res.status === 401 || res.status === 403, `expected a refusal, got ${res.status}`)
})
