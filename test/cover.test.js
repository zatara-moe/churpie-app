// The cover and the ending: plain, and inside a frame (the Churpie card standard).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { coverHtml, endHtml } from '../public/cover.js'

const base = { first: 'Rosa', theme: 'postcard', moment: 'birthday', host: 'Maria', prompt: 'A memory?', n: 12 }

test('without a frame, the cover and ending fill the screen', () => {
  for (const html of [coverHtml(base), endHtml({ ...base, faces: [] })]) {
    assert.match(html, /^<!doctype html>/i)
    assert.ok(!html.includes('z-index:60'), 'no frame art expected')
  }
})

test('with a frame, the art sits on top and long names fit the window', () => {
  const html = coverHtml({ ...base, frameSrc: '/frames/oz.webp' })
  assert.ok(html.includes('src="/frames/oz.webp"') && html.includes('z-index:60'))
  assert.ok(html.includes('scrollWidth>540'), 'name should shrink to the window')
  assert.ok(endHtml({ ...base, faces: [], frameSrc: '/frames/oz.webp' }).includes('src="/frames/oz.webp"'))
})

test('names and questions are escaped', () => {
  const html = coverHtml({ ...base, first: '<img src=x onerror=alert(1)>', prompt: '"><script>alert(1)</script>' })
  assert.ok(!html.includes('<img src=x'), 'name must be escaped')
  assert.ok(!html.includes('<script>alert(1)'), 'question must be escaped')
})
