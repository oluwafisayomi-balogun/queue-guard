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

const { cronAuthorized, dueUsers, markSeen, newIssueIds, runWatch, setWatch } = await import('../lib/watch.js')
const { runScan } = await import('../lib/scan.js')
const { closeDb, query } = await import('../lib/db.js')

/* ---------------------------------------------------------- no database */

test('the cron route takes only the exact bearer secret', () => {
  const secret = 'c'.repeat(64)
  assert.equal(cronAuthorized(`Bearer ${secret}`, secret), true)
  assert.equal(cronAuthorized(secret, secret), false, 'no Bearer prefix')
  assert.equal(cronAuthorized(`Bearer ${secret}x`, secret), false)
  assert.equal(cronAuthorized(undefined, secret), false)
  // Unset secret: nothing gets in, not even an empty bearer.
  assert.equal(cronAuthorized('Bearer ', null), false)
  assert.equal(cronAuthorized('Bearer null', null), false)
})

test('new since last visit: only issues first raised after it, and nothing on a first visit', () => {
  const since = new Date('2026-11-04T10:00:00Z')
  const issues = [
    { id: 1, created_at: new Date('2026-11-04T09:00:00Z') },
    { id: 2, created_at: new Date('2026-11-05T06:01:00Z') },
  ]
  assert.deepEqual(newIssueIds(issues, since), [2])
  assert.deepEqual(newIssueIds(issues, null), [])
})

/* -------------------------------------------- against a real Postgres */

// An empty queue with one paused channel: one issue per scan, one call.
const CHANNELS = [{ id: 'bluesky', name: 'bluesky', service: 'bluesky', timezone: 'UTC', isDisconnected: false, isQueuePaused: true }]
const empty = { edges: [], pageInfo: { hasNextPage: false, endCursor: null } }
function fakeScan(calls) {
  const graphql = async (ctx) => {
    ctx.bufferCalls++
    calls.push(ctx.userId)
    return { channels: CHANNELS, queued: empty, awaitingApproval: empty, failed: empty }
  }
  return (userId, options) => runScan(userId, { ...options, graphql, fetchPage: async () => null })
}

async function reset() {
  await query(await readFile(new URL('../db/schema.sql', import.meta.url), 'utf8'))
  await query('TRUNCATE users, quota, call_limits, url_cache RESTART IDENTITY CASCADE')
}

// A connected user. The scan never decrypts the tokens: the fake stands in.
async function user(name, { watch = true, seen = '1 hour', connected = true, lastScan = null } = {}) {
  const { rows: [row] } = await query(
    `INSERT INTO users (buffer_account_id, organization_id, watch_enabled, last_seen_at)
     VALUES ($1, 'org', $2, now() - $3::interval) RETURNING id`,
    [name, watch, seen],
  )
  if (connected) await query(`INSERT INTO tokens (user_id, access_ct, refresh_ct, expires_at) VALUES ($1, '\\x00', '\\x00', now() + interval '1 hour')`, [row.id])
  if (lastScan) await query(`INSERT INTO scans (user_id, trigger, started_at, finished_at) VALUES ($1, 'manual', now() - $2::interval, now() - $2::interval)`, [row.id, lastScan])
  return row.id
}

test.after(() => closeDb())

test('due: opted in, connected, visited in 14 days, not scanned in 20 hours; oldest scan first', { skip: skipDb }, async () => {
  await reset()
  const yesterday = await user('yesterday', { lastScan: '23 hours' })
  const never = await user('never')
  const lastWeek = await user('last-week', { lastScan: '7 days' })
  await user('this-morning', { lastScan: '3 hours' })
  await user('opted-out', { watch: false })
  await user('disconnected', { connected: false })
  await user('gone-quiet', { seen: '15 days' })

  assert.deepEqual(await dueUsers(), [never, lastWeek, yesterday])
  assert.deepEqual(await dueUsers(2), [never, lastWeek])
})

test('a daily run scans each due user once, as a cron scan, for one Buffer call each', { skip: skipDb }, async () => {
  await reset()
  const a = await user('a')
  const b = await user('b')
  const calls = []

  const first = await runWatch({ scan: fakeScan(calls) })
  assert.deepEqual({ ...first }, { due: 2, scanned: 2, failed: 0, notStarted: 0, stoppedFor: null })
  assert.deepEqual(calls.sort(), [a, b].sort())
  const { rows } = await query(`SELECT user_id, trigger, buffer_calls FROM scans ORDER BY user_id`)
  assert.deepEqual(rows, [{ user_id: a, trigger: 'cron', buffer_calls: 1 }, { user_id: b, trigger: 'cron', buffer_calls: 1 }])

  // The cron firing twice in a day (or a retry from Vercel) scans nobody.
  const second = await runWatch({ scan: fakeScan(calls) })
  assert.equal(second.due, 0)
  assert.equal(calls.length, 2)
})

test('a daily run is skipped when the shared quota is low, before any Buffer call', { skip: skipDb }, async () => {
  await reset()
  await user('a')
  await query(`INSERT INTO quota (client_id, remaining, quota_limit, reset_at) VALUES ('test-client', 40, 525, now() + interval '5 hours')`)
  const calls = []
  const result = await runWatch({ scan: fakeScan(calls) })
  assert.equal(result.stoppedFor, 'quota')
  assert.equal(calls.length, 0)
  assert.equal((await query('SELECT count(*)::int AS n FROM scans')).rows[0].n, 0)
})

test('the daily run deletes expired pages and limits, even on a day it scans nobody', { skip: skipDb }, async () => {
  await reset()
  await query(`INSERT INTO quota (client_id, remaining, quota_limit, reset_at) VALUES ('test-client', 40, 525, now() + interval '5 hours')`)
  await query(`INSERT INTO url_cache (url, fetched_at) VALUES ('https://old.test/', now() - interval '2 hours'), ('https://fresh.test/', now())`)
  await query(`INSERT INTO call_limits (key, uses, resets_at) VALUES ('old', 1, now() - interval '1 minute'), ('fresh', 1, now() + interval '1 minute')`)
  assert.equal((await runWatch({ scan: fakeScan([]) })).stoppedFor, 'quota')
  assert.deepEqual((await query('SELECT url FROM url_cache')).rows, [{ url: 'https://fresh.test/' }])
  assert.deepEqual((await query('SELECT key FROM call_limits')).rows, [{ key: 'fresh' }])
})

test('one user failing does not stop the others, and a quota refusal stops the run', { skip: skipDb }, async () => {
  await reset()
  const ids = [await user('a'), await user('b'), await user('c')]
  const tried = []
  const flaky = async (userId) => {
    tried.push(userId)
    if (userId === ids[0]) throw new Error('Buffer is down')
  }
  const result = await runWatch({ scan: flaky, concurrency: 1 })
  assert.deepEqual({ ...result }, { due: 3, scanned: 2, failed: 1, notStarted: 0, stoppedFor: null })

  await reset()
  const more = [await user('a'), await user('b'), await user('c')]
  const refused = async (userId) => {
    if (userId === more[0]) throw Object.assign(new Error('nearly used up'), { status: 429 })
  }
  const stopped = await runWatch({ scan: refused, concurrency: 1 })
  assert.deepEqual({ ...stopped }, { due: 3, scanned: 0, failed: 1, notStarted: 2, stoppedFor: 'quota' })
})

test('no scan starts after the time budget', { skip: skipDb }, async () => {
  await reset()
  await user('a')
  await user('b')
  // The cleanup and the "who's due" query run on the same clock, so the budget
  // leaves them room on a busy machine.
  const slow = () => new Promise((resolve) => setTimeout(resolve, 600))
  const result = await runWatch({ scan: slow, concurrency: 1, startBudgetMs: 500 })
  assert.deepEqual({ ...result }, { due: 2, scanned: 1, failed: 0, notStarted: 1, stoppedFor: 'time' })
})

test('the toggle stamps a visit, and markSeen hands back the visit before', { skip: skipDb }, async () => {
  await reset()
  const id = await user('a', { watch: false, seen: '2 days' })
  assert.equal(await setWatch(id, 'yes'), null, 'only a real boolean')
  assert.equal(await setWatch(id, true), true)

  const { rows: [{ last_seen_at: stamped }] } = await query('SELECT last_seen_at FROM users WHERE id = $1', [id])
  const first = await markSeen(id)
  assert.deepEqual(first, { since: stamped, watchEnabled: true })
  const second = await markSeen(id)
  assert.ok(second.since >= first.since)
})
