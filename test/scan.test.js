import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'

process.env.BUFFER_CLIENT_ID = 'test-client'
process.env.SESSION_SECRET = 'a'.repeat(32)
process.env.REDIRECT_URI = 'https://example.test/callback'
process.env.TOKEN_KEY = 'b'.repeat(64)

// Same guard as tokens.test.js: these tests wipe tables.
const TEST_DB = process.env.TEST_DATABASE_URL
const local = TEST_DB && ['localhost', '127.0.0.1'].includes(new URL(TEST_DB).hostname)
if (TEST_DB && !local) throw new Error('TEST_DATABASE_URL must point at localhost; these tests delete data')
if (TEST_DB) process.env.DATABASE_URL = TEST_DB
const skipDb = !TEST_DB && 'set TEST_DATABASE_URL to run the Postgres tests'

const { fetchAll, postSummary, readQueue, recheckPost, runScan, updateSnapshotPost } = await import('../lib/scan.js')
const { extractProductData, factsFrom } = await import('../lib/fetchPage.js')
const { connectUser, deleteUser } = await import('../lib/users.js')
const { closeDb, query } = await import('../lib/db.js')
const { seedPosts } = await import('../scripts/seed-posts.js')

const BASE = 'https://queue-guard.vercel.app'
const edges = (posts) => ({ edges: posts.map((node) => ({ node })), pageInfo: { hasNextPage: false, endCursor: null } })

/* ---------------------------------------------------------- no database */

test('fetchAll fetches each link once, at most 8 at a time', async () => {
  let inFlight = 0
  let most = 0
  const fetched = []
  const fake = async (link) => {
    inFlight++
    most = Math.max(most, inFlight)
    fetched.push(link)
    await new Promise((resolve) => setTimeout(resolve, 5))
    inFlight--
    return { url: link }
  }
  const links = Array.from({ length: 30 }, (_, i) => `https://example.com/${i}`)
  const pages = await fetchAll(links, fake)
  assert.equal(pages.size, 30)
  assert.equal(fetched.length, 30)
  assert.equal(most, 8)
})

test('fetchAll stops starting new fetches when its time budget runs out', async () => {
  const slow = (link) => new Promise((resolve) => setTimeout(() => resolve({ url: link }), 30))
  const links = Array.from({ length: 20 }, (_, i) => `https://example.com/${i}`)
  const pages = await fetchAll(links, slow, { concurrency: 2, budgetMs: 50 })
  assert.ok(pages.size < 20 && pages.size >= 2, `fetched ${pages.size}`)
})

test('readQueue follows the cursor for at most 3 pages and says when it stopped early', async () => {
  const ctx = { bufferCalls: 0 }
  const queries = []
  const fake = async (c, text) => {
    c.bufferCalls++
    queries.push(text)
    const page = queries.length
    return {
      channels: [{ id: 'c1' }],
      queued: { edges: [{ node: { id: `p${page}`, status: 'scheduled' } }], pageInfo: { hasNextPage: true, endCursor: `cursor-"${page}"` } },
      failed: edges([]),
    }
  }
  const { posts, truncated } = await readQueue(ctx, 'org', fake)
  assert.deepEqual(posts.map((post) => post.id), ['p1', 'p2', 'p3'])
  assert.equal(ctx.bufferCalls, 3)
  assert.equal(truncated, true)
  // The cursor is inlined as an escaped string literal, never raw.
  assert.ok(queries[1].includes('after: "cursor-\\"1\\""'))
})

test('the queue query asks for one status per filter', async () => {
  // Buffer returns nothing for status: [scheduled, needs_approval] (Nov 3).
  const texts = []
  const capture = async (ctx, text) => {
    texts.push(text)
    return { channels: [], queued: { edges: [], pageInfo: { hasNextPage: true, endCursor: 'c' } }, awaitingApproval: edges([]), failed: edges([]) }
  }
  await readQueue({ bufferCalls: 0 }, 'org', capture)
  for (const text of texts) {
    for (const [, list] of text.matchAll(/status:\s*\[([^\]]*)\]/g)) assert.doesNotMatch(list, /,/, `several statuses in one filter: [${list}]`)
  }
})

test('readQueue merges scheduled, awaiting-approval and failed posts', async () => {
  const fake = async () => ({
    channels: [],
    queued: edges([{ id: 'a', status: 'scheduled' }]),
    awaitingApproval: edges([{ id: 'b', status: 'needs_approval' }]),
    failed: edges([{ id: 'c', status: 'error' }]),
  })
  const { posts } = await readQueue({ bufferCalls: 0 }, 'org', fake)
  assert.deepEqual(posts.map((post) => post.id), ['a', 'b', 'c'])
})

test('fetchAll opens at most 200 links', async () => {
  const links = Array.from({ length: 500 }, (_, i) => `https://example.com/${i}`)
  const pages = await fetchAll(links, async (link) => ({ url: link }))
  assert.equal(pages.size, 200)
  assert.ok(pages.has(links[199]) && !pages.has(links[200]))
})

test('a preview is cut on a whole character, and holds nothing Postgres refuses', () => {
  const preview = (text) => postSummary({ id: 'p', text }).preview
  assert.equal(preview(`${'a'.repeat(298)}\u{1F600}${'b'.repeat(20)}`), `${'a'.repeat(298)}…`)
  assert.equal(preview(`${'a'.repeat(297)}\u{1F600}${'b'.repeat(20)}`), `${'a'.repeat(297)}\u{1F600}…`)
  assert.equal(preview('a'.repeat(300)), 'a'.repeat(300))
  assert.equal(preview('a\0b \ud83d c'), 'ab \ufffd c')
  assert.equal(preview(null), '')
})

/* -------------------------------------------- against a real Postgres */

// Buffer and the web are faked: Buffer returns the seeded queue, and every
// demo link returns its real page from public/demo.
function fakeBuffer(posts, channels) {
  return async (ctx) => {
    ctx.bufferCalls++
    const only = (status) => edges(posts.filter((post) => post.status === status))
    return { channels, queued: only('scheduled'), awaitingApproval: only('needs_approval'), failed: only('error') }
  }
}

async function fakeFetch(link) {
  const path = link.slice(BASE.length)
  const base = { url: link, finalUrl: link, status: 200, jsonld: [], error: null, fetchedAt: new Date() }
  if (path === '/demo/shop/limited-scarf') return { ...base, status: 404 }
  if (path === '/demo/shop/winter-sale') return { ...base, finalUrl: `${BASE}/` }
  if (!link.startsWith(BASE)) return { ...base, status: null, error: { code: 'dns', message: 'The domain does not exist or could not be looked up' } }
  return { ...base, jsonld: extractProductData(await readFile(new URL(`../public${path}.html`, import.meta.url), 'utf8')) }
}

const seeded = () => seedPosts(BASE).map((seed, i) => ({
  id: `post-${i}`, text: seed.text, status: 'scheduled', dueAt: new Date(seed.dueAt).toISOString(), channelId: seed.channel, channelService: seed.channel,
}))
const CHANNELS = ['bluesky', 'instagram'].map((id) => ({ id, name: id, service: id, timezone: 'Africa/Lagos', isDisconnected: false, isQueuePaused: true }))

async function freshUser() {
  await query(await readFile(new URL('../db/schema.sql', import.meta.url), 'utf8'))
  await query('TRUNCATE users, quota, call_limits, url_cache RESTART IDENTITY CASCADE')
  const { rows: [user] } = await query(`INSERT INTO users (buffer_account_id, organization_id) VALUES ('acct', 'org') RETURNING id`)
  // The scan never decrypts these: the fake Buffer stands in for graphql().
  await query(`INSERT INTO tokens (user_id, access_ct, refresh_ct, expires_at) VALUES ($1, '\\x00', '\\x00', now() + interval '1 hour')`, [user.id])
  return user.id
}

test.after(() => closeDb())

test('a scan of the seeded queue saves every planted issue, for one Buffer call', { skip: skipDb }, async () => {
  const userId = await freshUser()
  const posts = seeded()
  const result = await runScan(userId, { graphql: fakeBuffer(posts, CHANNELS), fetchPage: fakeFetch })

  assert.equal(result.bufferCalls, 1)
  assert.equal(result.postsSeen, 20)
  assert.deepEqual(result.unchecked, [])

  const expected = seedPosts(BASE).flatMap((seed, i) => seed.expect.map((kind) => `post-${i}:${kind}`))
  expected.push('channel:bluesky:channel_paused', 'channel:instagram:channel_paused')
  assert.deepEqual(result.issues.map((found) => `${found.post_id}:${found.kind}`).sort(), expected.sort())

  const { rows: [scan] } = await query('SELECT posts_seen, buffer_calls, finished_at, error FROM scans WHERE id = $1', [result.scanId])
  assert.deepEqual({ ...scan, finished_at: Boolean(scan.finished_at) }, { posts_seen: 20, buffer_calls: 1, finished_at: true, error: null })
})

test('a rescan updates issues in place, closes the ones that are gone and keeps dismissals', { skip: skipDb }, async () => {
  const userId = await freshUser()
  const posts = seeded()
  const first = await runScan(userId, { graphql: fakeBuffer(posts, CHANNELS), fetchPage: fakeFetch })

  // The user dismisses the sneaker issue and deletes the Black Friday post.
  const sneaker = first.issues.find((found) => found.kind === 'product_unavailable')
  await query(`UPDATE issues SET status = 'dismissed' WHERE id = $1`, [sneaker.id])
  const blackFriday = posts.find((post) => post.text.startsWith('Our Black Friday'))

  const second = await runScan(userId, { graphql: fakeBuffer(posts.filter((post) => post !== blackFriday), CHANNELS), fetchPage: fakeFetch })
  const { rows } = await query('SELECT post_id, kind, status FROM issues WHERE user_id = $1', [userId])
  const status = (postId, kind) => rows.find((row) => row.post_id === postId && row.kind === kind)?.status

  assert.equal(rows.length, first.issues.length, 'no duplicate rows')
  assert.equal(status(sneaker.post_id, 'product_unavailable'), 'dismissed')
  assert.equal(status(blackFriday.id, 'stale_time_phrase'), 'fixed')
  assert.equal(second.issues.length, first.issues.length - 2)
})

test('a post whose link could not be checked keeps its earlier issues', { skip: skipDb }, async () => {
  const userId = await freshUser()
  const posts = seeded()
  await runScan(userId, { graphql: fakeBuffer(posts, CHANNELS), fetchPage: fakeFetch })

  // Next time the shop turns us away.
  const blocked = (link) => (link.endsWith('midnight-runner')
    ? { url: link, finalUrl: link, status: 429, jsonld: [], error: null, fetchedAt: new Date() }
    : fakeFetch(link))
  const second = await runScan(userId, { graphql: fakeBuffer(posts, CHANNELS), fetchPage: blocked })

  assert.equal(second.unchecked.length, 1)
  assert.match(second.unchecked[0].reason, /turned our checker away \(429\)/)
  const { rows } = await query(`SELECT status FROM issues WHERE user_id = $1 AND kind = 'product_unavailable'`, [userId])
  assert.deepEqual(rows.map((row) => row.status), ['open', 'open'])
})

test('a second scan while one is running is refused', { skip: skipDb }, async () => {
  const userId = await freshUser()
  await query(`INSERT INTO scans (user_id, trigger) VALUES ($1, 'manual')`, [userId])
  await assert.rejects(runScan(userId, { graphql: fakeBuffer([], CHANNELS), fetchPage: fakeFetch }), { status: 409 })
})

test('a scan is refused when the shared quota is nearly gone, before any Buffer call', { skip: skipDb }, async () => {
  const userId = await freshUser()
  await query(`INSERT INTO quota (client_id, remaining, quota_limit, reset_at) VALUES ('test-client', 5, 110, now() + interval '10 minutes')`)
  let calls = 0
  const counting = async (ctx) => { calls++; return fakeBuffer([], CHANNELS)(ctx) }
  await assert.rejects(runScan(userId, { graphql: counting, fetchPage: fakeFetch }), { status: 429, message: /Try again in 10 min/ })
  assert.equal(calls, 0)
})

test('a failed scan records why and lets the next one start', { skip: skipDb }, async () => {
  const userId = await freshUser()
  const broken = async (ctx) => { ctx.bufferCalls++; throw new Error('Buffer is down') }
  await assert.rejects(runScan(userId, { graphql: broken, fetchPage: fakeFetch }), /Buffer is down/)
  const { rows: [scan] } = await query('SELECT error, buffer_calls, finished_at FROM scans WHERE user_id = $1', [userId])
  assert.equal(scan.error, 'Buffer is down')
  assert.equal(scan.buffer_calls, 1)
  assert.ok(scan.finished_at)
  await runScan(userId, { graphql: fakeBuffer([], CHANNELS), fetchPage: fakeFetch })
})

test('a user can scan six times in 15 minutes; the seventh is refused before any Buffer call', { skip: skipDb }, async () => {
  const userId = await freshUser()
  const graphql = fakeBuffer([], CHANNELS)
  for (let i = 0; i < 6; i++) await runScan(userId, { graphql, fetchPage: fakeFetch })
  let called = false
  const counting = (ctx) => { called = true; return graphql(ctx) }
  await assert.rejects(runScan(userId, { graphql: counting, fetchPage: fakeFetch }), { status: 429, message: /Try again in \d+ min/ })
  assert.equal(called, false)
  // The daily check doesn't count against it, and isn't blocked by it.
  await runScan(userId, { trigger: 'cron', graphql, fetchPage: fakeFetch })
  // The count starts again when the window ends.
  await query(`UPDATE call_limits SET resets_at = now() - interval '1 second'`)
  await runScan(userId, { graphql, fetchPage: fakeFetch })
})

test('disconnecting and connecting again does not reset the scan limit', { skip: skipDb }, async () => {
  await freshUser()
  const graphql = fakeBuffer([], CHANNELS)
  const connect = () => connectUser({ id: 'acct-2', organizations: [{ id: 'org', name: 'Org' }] }, { accessToken: 'a', refreshToken: 'r', expiresAt: Date.now() + 3_600_000 })
  const before = await connect()
  for (let i = 0; i < 6; i++) await runScan(before, { graphql, fetchPage: fakeFetch })
  await deleteUser(before)
  const after = await connect()
  assert.notEqual(after, before)
  await assert.rejects(runScan(after, { graphql, fetchPage: fakeFetch }), { status: 429 })
})

test('links past the first 200 are reported as unchecked, latest posts last', { skip: skipDb }, async () => {
  const userId = await freshUser()
  // Listed latest first, so the order has to come from dueAt.
  const posts = Array.from({ length: 205 }, (_, i) => ({
    id: `p${i}`, text: `See https://example.com/${i}`, status: 'scheduled', channelId: 'bluesky', dueAt: new Date(Date.UTC(2027, 0, 1) - i * 86_400_000).toISOString(),
  }))
  const result = await runScan(userId, { graphql: fakeBuffer(posts, CHANNELS), fetchPage: async (link) => ({ url: link, finalUrl: link, status: 200, jsonld: [], error: null, fetchedAt: new Date() }) })
  assert.equal(result.linksChecked, 200)
  assert.deepEqual(result.unchecked.map((link) => link.url).sort(), [0, 1, 2, 3, 4].map((i) => `https://example.com/${i}`))
  assert.match(result.unchecked[0].reason, /200 links/)
})

test('a scan survives a page whose JSON-LD holds odd values, and deletes expired pages', { skip: skipDb }, async () => {
  const userId = await freshUser()
  await query(`INSERT INTO url_cache (url, fetched_at) VALUES ('https://old.test/', now() - interval '2 hours')`)
  const odd = JSON.parse(`[
    {"@type":"Product","name":"Mug \\u0000 \\ud83d","@id":7,"offers":{"availability":"OutOfStock","price":{"toString":1},"priceCurrency":"USD"}},
    {"@type":"Event","name":{"toString":1},"startDate":{"valueOf":1,"toString":1},"endDate":[],"eventStatus":5}
  ]`)
  const post = { id: 'p1', text: 'Mugs, $20 https://odd.test/mug', status: 'scheduled', dueAt: '2027-01-05T10:00:00.000Z', channelId: 'bluesky' }
  const result = await runScan(userId, {
    graphql: fakeBuffer([post], CHANNELS),
    fetchPage: async (link) => ({ url: link, finalUrl: link, status: 200, jsonld: factsFrom(odd), error: null, fetchedAt: new Date() }),
  })
  assert.deepEqual(result.issues.filter((found) => found.post_id === 'p1').map((found) => found.kind), ['product_unavailable'])
  assert.equal((await query('SELECT 1 FROM url_cache')).rowCount, 0)
})

// Each of these failed the whole scan. The last two are past the preview: the
// link itself is what gets stored.
const ODD_TEXTS = {
  'an emoji across the preview cut': `${'a'.repeat(298)}\u{1F600}${'b'.repeat(20)}`,
  'a NUL': 'Mugs\0 are back',
  'half an emoji': 'Mugs \ud83d are back',
  'a NUL in a link': `${'a'.repeat(320)} https://a.test/x\0y`,
  'half an emoji in a link': `${'a'.repeat(320)} https://a.test/\ud83d`,
}

for (const [name, text] of Object.entries(ODD_TEXTS)) {
  test(`a scan and a recheck survive a post with ${name}`, { skip: skipDb }, async () => {
    const userId = await freshUser()
    const post = { id: 'p1', text, status: 'scheduled', dueAt: '2027-01-05T10:00:00.000Z', channelId: 'bluesky' }
    const gone = async (link) => ({ url: link, finalUrl: link, status: 404, jsonld: [], error: null, fetchedAt: new Date() })
    const kinds = text.includes('https://') ? ['link_broken'] : []

    const result = await runScan(userId, { graphql: fakeBuffer([{ ...post }], CHANNELS), fetchPage: gone })
    assert.deepEqual(result.issues.filter((found) => found.post_id === 'p1').map((found) => found.kind), kinds)

    // What a fix does once Buffer has taken the new text.
    await updateSnapshotPost(userId, 'p1', post)
    assert.deepEqual((await recheckPost(userId, post, CHANNELS[0], gone)).map((found) => found.kind), kinds)
    assert.equal(post.text, text, 'the post handed in is left as it was')
  })
}
