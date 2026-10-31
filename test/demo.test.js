import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { seedPosts } from '../scripts/seed-posts.js'

const BASE = 'https://demo.example.test'
// The two seeded links that are meant to fail.
const NO_PAGE = new Set(['shop/limited-scarf', 'shop/winter-sale'])

const pagePath = (url) => new URL(`../public/demo/${url.slice(`${BASE}/demo/`.length)}.html`, import.meta.url)
const demoLinks = (text) => (text.match(/https?:\/\/\S+/g) || []).filter((url) => url.startsWith(`${BASE}/demo/`))

function jsonLd(html) {
  return [...html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)].map((m) => JSON.parse(m[1]))
}

test('every seeded demo link points at a page with valid JSON-LD, except the planted failures', async () => {
  for (const post of seedPosts(BASE)) {
    for (const url of demoLinks(post.text)) {
      const path = url.slice(`${BASE}/demo/`.length)
      if (NO_PAGE.has(path)) continue
      const blocks = jsonLd(await readFile(pagePath(url), 'utf8'))
      assert.equal(blocks.length, 1, `${path} should carry one JSON-LD block`)
    }
  }
})

test('the planted 404 really has no page', async () => {
  await assert.rejects(readFile(new URL('../public/demo/shop/limited-scarf.html', import.meta.url)), { code: 'ENOENT' })
})

test('seed posts fit Bluesky, are dated December 2026 and never publish before judging ends', () => {
  for (const post of seedPosts(BASE)) {
    assert.ok([...post.text].length <= 300, `too long for Bluesky: ${post.text}`)
    assert.match(post.dueAt, /^2026-12-/)
    assert.ok(Array.isArray(post.expect))
  }
})

test('no channel gets more than the free plan limit of 10 scheduled posts', () => {
  const perChannel = {}
  for (const post of seedPosts(BASE)) perChannel[post.channel] = (perChannel[post.channel] || 0) + 1
  for (const [channel, count] of Object.entries(perChannel)) assert.ok(count <= 10, `${channel} has ${count} seeded posts`)
})

test('every check in the design has at least one seeded post, except those a seed cannot cause', () => {
  const planted = new Set(seedPosts(BASE).flatMap((post) => post.expect))
  // post_failed needs Buffer to fail a publish; posting_limit needs a full
  // day of posts; channel_* come from the paused channels themselves.
  for (const kind of ['link_broken', 'link_soft404', 'product_unavailable', 'product_backorder', 'product_price_changed',
    'event_cancelled', 'event_changed', 'event_already_started', 'event_date_mismatch', 'stale_time_phrase', 'duplicate_post']) {
    assert.ok(planted.has(kind), `no seeded post plants ${kind}`)
  }
})
