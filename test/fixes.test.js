import assert from 'node:assert/strict'
import test from 'node:test'

process.env.BUFFER_CLIENT_ID = 'test-client'
process.env.SESSION_SECRET = 'a'.repeat(32)
process.env.REDIRECT_URI = 'https://example.test/callback'
process.env.TOKEN_KEY = 'b'.repeat(64)

// Same guard as scan.test.js: the database tests below wipe tables.
const TEST_DB = process.env.TEST_DATABASE_URL
const local = TEST_DB && ['localhost', '127.0.0.1'].includes(new URL(TEST_DB).hostname)
if (TEST_DB && !local) throw new Error('TEST_DATABASE_URL must point at localhost; these tests delete data')
if (TEST_DB) process.env.DATABASE_URL = TEST_DB
const skipDb = !TEST_DB && 'set TEST_DATABASE_URL to run the Postgres tests'

const { ACTIONS, applyFix, availableFixes, buildEdit, copyPost, dismissIssue, ideaInput, recommendFix, restoreIssue, reviewFix, suggestTime } = await import('../lib/fixes.js')
const { hiddenIssues, latestScan } = await import('../lib/scan.js')
const { describeTime, fromWallTime, toWallTime } = await import('../lib/time.js')
const { csrfMatches } = await import('../lib/csrf.js')
const { graphqlWithToken } = await import('../lib/buffer.js')
const { closeDb, query } = await import('../lib/db.js')
const { readFile } = await import('node:fs/promises')

const NOW = new Date('2026-11-03T12:00:00Z')
const ALL_ACTIONS = ['publishPostNow', 'updatePost', 'movePostToDraft', 'publishPostNext', 'updatePostSchedule', 'deletePost']

// Shaped like the real seeded Instagram post read on Nov 3.
const instagramPost = () => ({
  id: 'ig-1',
  text: 'Last call for holiday orders: order by Dec 6 for delivery.',
  status: 'scheduled',
  dueAt: '2026-12-09T11:00:00.000Z',
  channelId: 'ch-ig',
  channelService: 'instagram',
  allowedActions: ALL_ACTIONS,
  schedulingType: 'notification',
  isCustomScheduled: true,
  tags: [{ id: 'tag-1' }],
  assets: [{ __typename: 'ImageAsset', source: 'https://cdn.example.test/post.png', image: { altText: 'A candle', userTags: null } }],
  metadata: { __typename: 'InstagramPostMetadata', type: 'post', shouldShareToFeed: true, firstComment: null, link: null, isAiGenerated: false, geolocation: null, stickerFields: null },
})

const blueskyPost = () => ({
  id: 'bs-1',
  text: 'Our Black Friday deal ends Nov 30. Last chance!',
  status: 'scheduled',
  dueAt: '2026-12-02T09:00:00.000Z',
  channelId: 'ch-bs',
  channelService: 'bluesky',
  allowedActions: ALL_ACTIONS,
  schedulingType: 'automatic',
  isCustomScheduled: true,
  tags: [],
  assets: [],
  metadata: { __typename: 'BlueskyPostMetadata', threadCount: 0, linkAttachment: null },
})

/* ------------------------------------------------------- copying a post */

test('an Instagram edit resends the whole post: image, alt text, type, reminder and tags', () => {
  const { input } = copyPost(instagramPost())
  assert.deepEqual(input, {
    id: 'ig-1',
    text: 'Last call for holiday orders: order by Dec 6 for delivery.',
    assets: [{ image: { url: 'https://cdn.example.test/post.png', metadata: { altText: 'A candle' } } }],
    tagIds: ['tag-1'],
    mode: 'customScheduled',
    dueAt: '2026-12-09T11:00:00.000Z',
    schedulingType: 'notification',
    metadata: { instagram: { type: 'post', shouldShareToFeed: true, isAiGenerated: false } },
  })
})

test('a Bluesky edit resends text, time and scheduling type, with no metadata', () => {
  const { input } = copyPost(blueskyPost())
  assert.equal(input.metadata, undefined)
  assert.deepEqual(input.assets, [])
  assert.equal(input.schedulingType, 'automatic')
})

test('a post with anything we cannot copy back is never edited', () => {
  const cases = [
    [{ ...blueskyPost(), channelService: 'linkedin' }, /only edit Bluesky and Instagram/],
    [{ ...blueskyPost(), metadata: { threadCount: 3 } }, /thread/],
    [{ ...blueskyPost(), metadata: { threadCount: 0, linkAttachment: { url: 'https://x.test' } } }, /link preview card/],
    [{ ...instagramPost(), metadata: { ...instagramPost().metadata, geolocation: { id: 'g' } } }, /location/],
    [{ ...instagramPost(), metadata: null }, /Instagram settings/],
    [{ ...instagramPost(), assets: [{ __typename: 'VideoAsset', source: 'https://x.test/v.mp4' }] }, /video or document/],
    [{ ...instagramPost(), assets: [{ __typename: 'ImageAsset', source: 'https://x.test/a.png', image: { altText: '', userTags: [{}] } }] }, /people tagged/],
  ]
  for (const [post, reason] of cases) {
    assert.match(copyPost(post).reason, reason)
    assert.throws(() => buildEdit(post, { text: 'new' }, NOW), { status: 422 })
    const fixes = availableFixes(post, NOW)
    assert.equal(fixes.edit_text.ok, false)
    assert.equal(fixes.reschedule.ok, false)
    assert.equal(fixes.delete.ok, true, 'delete and park still work')
  }
})

test('a reschedule changes only the time', () => {
  const post = instagramPost()
  const input = buildEdit(post, { dueAt: new Date('2026-12-05T11:00:00Z') }, NOW)
  assert.deepEqual(input, { ...copyPost(post).input, dueAt: '2026-12-05T11:00:00.000Z' })
})

test('no fix ever publishes now, jumps the queue or picks a time in the past', () => {
  const post = blueskyPost()
  const inputs = [buildEdit(post, { text: 'changed' }, NOW), buildEdit(post, { dueAt: new Date('2026-11-20T09:00:00Z') }, NOW)]
  for (const input of inputs) {
    assert.equal(input.mode, 'customScheduled')
    assert.doesNotMatch(JSON.stringify(input), /shareNow|shareNext/)
  }
  assert.throws(() => buildEdit(post, { dueAt: new Date(NOW.getTime() + 5 * 60_000) }, NOW), { status: 422, message: /at least 10 minutes/ })
  assert.throws(() => buildEdit(post, { dueAt: new Date('2026-01-01T00:00:00Z') }, NOW), { status: 422 })
  // Editing the text of a post already past its time would publish it at once.
  assert.throws(() => buildEdit({ ...post, dueAt: '2026-11-01T00:00:00Z' }, { text: 'x' }, NOW), { status: 422, message: /Reschedule it first/ })
  assert.deepEqual(ACTIONS, ['edit_text', 'reschedule', 'park', 'delete'])
})

test('only the fixes Buffer lists in allowedActions are offered', () => {
  const fixes = availableFixes({ ...blueskyPost(), allowedActions: ['deletePost'] }, NOW)
  assert.equal(fixes.edit_text.ok, false)
  assert.equal(fixes.reschedule.ok, false)
  assert.equal(fixes.delete.ok, true)
  assert.equal(availableFixes({ ...blueskyPost(), allowedActions: [] }, NOW).delete.ok, false)
})

/* ------------------------------------------------------ suggested times */

test('a reschedule suggests the day before the event, at the post\'s usual time, in the channel\'s timezone', () => {
  const issue = { kind: 'event_already_started', evidence: { event: 'Candle workshop', startDate: '2026-12-08T18:00:00+01:00' } }
  // Due Dec 9 at 12:00 in Lagos.
  const suggestion = suggestTime(issue, instagramPost(), 'Africa/Lagos', NOW)
  assert.equal(suggestion.dueLocal, '2026-12-07T12:00')
  assert.equal(suggestion.why, 'The day before Candle workshop')
})

test('a past deadline in the text suggests the day before it; a mere mention suggests nothing', () => {
  const deadline = { kind: 'stale_time_phrase', severity: 'error', evidence: { phrase: 'Nov 30', day: '2026-11-30' } }
  assert.equal(suggestTime(deadline, blueskyPost(), 'Africa/Lagos', NOW).dueLocal, '2026-11-29T10:00')
  assert.equal(suggestTime({ ...deadline, severity: 'warning' }, blueskyPost(), 'Africa/Lagos', NOW), null)
  // The day before has already gone: no suggestion.
  assert.equal(suggestTime(deadline, blueskyPost(), 'Africa/Lagos', new Date('2026-11-29T12:00:00Z')), null)
  assert.equal(suggestTime({ kind: 'product_unavailable', evidence: {} }, blueskyPost(), 'UTC', NOW), null)
})

test('a park as Idea keeps the words, the network, the media and the day', () => {
  assert.deepEqual(ideaInput('org-1', instagramPost()), {
    organizationId: 'org-1',
    content: {
      text: 'Last call for holiday orders: order by Dec 6 for delivery.',
      services: ['instagram'],
      media: [{ url: 'https://cdn.example.test/post.png', type: 'image', alt: 'A candle' }],
      date: '2026-12-09T11:00:00.000Z',
    },
  })
})

test('the suggested fix is the one that makes the words true, and only one Buffer allows', () => {
  const all = availableFixes(blueskyPost(), NOW)
  // Moving a post that names the wrong day leaves the words wrong.
  assert.equal(recommendFix({ kind: 'event_date_mismatch' }, all, { dueLocal: 'x' }).action, 'edit_text')
  assert.equal(recommendFix({ kind: 'stale_time_phrase' }, all, { dueLocal: 'x' }).action, 'reschedule')
  assert.equal(recommendFix({ kind: 'stale_time_phrase' }, all, null).action, 'edit_text')
  assert.equal(recommendFix({ kind: 'product_unavailable' }, all, null).action, 'park')
  // LinkedIn can't be edited here, so a price problem falls back to what can be done.
  const linkedin = availableFixes({ ...blueskyPost(), channelService: 'linkedin' }, NOW)
  assert.deepEqual(recommendFix({ kind: 'product_price_changed' }, linkedin, null), { action: 'park', why: null })
  assert.equal(recommendFix({ kind: 'link_broken' }, availableFixes({ ...blueskyPost(), allowedActions: [] }, NOW), null), null)
})

test('a review takes the channel and its timezone from the post itself', { skip: skipDb }, async () => {
  const { userId, staleIssue } = await setup()
  await query('UPDATE scans SET snapshot = NULL')
  const post = { ...blueskyPost(), channel: { name: 'pearl', displayName: 'Pearl', timezone: 'America/New_York' } }
  const review = await reviewFix(userId, staleIssue, { graphql: fakeBuffer({ 'bs-1': post }).graphql, now: NOW })
  assert.equal(review.timeZone, 'America/New_York')
  assert.equal(review.post.channel, 'Pearl')
  assert.equal(review.post.dueLocal, '2026-12-02T04:00')
})

/* ------------------------------------------------------------- time.js */

test('wall-clock times convert both ways in the channel\'s timezone, across daylight saving', () => {
  assert.equal(fromWallTime('2026-12-08T09:00', 'Africa/Lagos').toISOString(), '2026-12-08T08:00:00.000Z')
  assert.equal(toWallTime(new Date('2026-12-08T08:00:00Z'), 'Africa/Lagos'), '2026-12-08T09:00')
  // New York: EDT (UTC-4) in October, EST (UTC-5) in December.
  assert.equal(fromWallTime('2026-10-20T09:00', 'America/New_York').toISOString(), '2026-10-20T13:00:00.000Z')
  assert.equal(fromWallTime('2026-12-20T09:00', 'America/New_York').toISOString(), '2026-12-20T14:00:00.000Z')
  for (const zone of ['UTC', 'Asia/Kolkata', 'Australia/Sydney', 'America/Los_Angeles']) {
    const at = new Date('2026-12-24T17:30:00Z')
    assert.equal(fromWallTime(toWallTime(at, zone), zone).toISOString(), at.toISOString(), zone)
  }
  for (const bad of ['', 'tomorrow', '2026-02-30T09:00', '2026-12-08T25:00', '2026-12-08 09:00', null]) {
    assert.equal(fromWallTime(bad, 'UTC'), null, String(bad))
  }
  assert.match(describeTime(new Date('2026-12-08T08:00:00Z'), 'Africa/Lagos'), /8 Dec.*09:00/)
})

/* ------------------------------------------------------- csrf, graphql */

test('the CSRF check needs the exact token', () => {
  assert.equal(csrfMatches('abc123', 'abc123'), true)
  assert.equal(csrfMatches('abc123', 'abc124'), false)
  assert.equal(csrfMatches('abc123', 'abc'), false)
  assert.equal(csrfMatches(undefined, undefined), false)
  assert.equal(csrfMatches('abc123', undefined), false)
})

test('graphql() says when a write may or may not have happened', async () => {
  const originalFetch = globalThis.fetch
  const answer = (body, status = 200) => async () => new Response(JSON.stringify(body), { status })
  try {
    globalThis.fetch = async () => { throw new TypeError('fetch failed', { cause: { code: 'ECONNRESET' } }) }
    await assert.rejects(graphqlWithToken({}, 't', 'mutation {}'), { outcomeUnknown: true })

    globalThis.fetch = answer({ errors: [{ message: 'Post not found', extensions: { code: 'NOT_FOUND' } }] })
    await assert.rejects(graphqlWithToken({}, 't', 'query {}'), { code: 'NOT_FOUND', outcomeUnknown: false })

    globalThis.fetch = answer({ errors: [{ message: 'boom', extensions: { code: 'INTERNAL_SERVER_ERROR' } }] })
    await assert.rejects(graphqlWithToken({}, 't', 'mutation {}'), { outcomeUnknown: true })

    globalThis.fetch = answer({}, 503)
    await assert.rejects(graphqlWithToken({}, 't', 'mutation {}'), { outcomeUnknown: true })
  } finally {
    globalThis.fetch = originalFetch
  }
})

/* -------------------------------------------- against a real Postgres */

// A user with a finished scan whose snapshot holds both posts, and one open
// issue on each.
async function setup() {
  await query(await readFile(new URL('../db/schema.sql', import.meta.url), 'utf8'))
  await query('TRUNCATE users, quota, call_limits RESTART IDENTITY CASCADE')
  const user = async (account) => (await query(`INSERT INTO users (buffer_account_id, organization_id) VALUES ($1, 'org-1') RETURNING id`, [account])).rows[0].id
  const userId = await user('acct')
  const otherId = await user('other')
  for (const id of [userId, otherId]) {
    await query(`INSERT INTO tokens (user_id, access_ct, refresh_ct, expires_at) VALUES ($1, '\\x00', '\\x00', now() + interval '1 hour')`, [id])
  }
  const snapshot = {
    channels: [{ id: 'ch-bs', name: 'pearl', service: 'bluesky', timezone: 'Africa/Lagos' }, { id: 'ch-ig', name: 'bljk', service: 'instagram', timezone: 'Africa/Lagos' }],
    posts: [
      { id: 'bs-1', channelId: 'ch-bs', service: 'bluesky', status: 'scheduled', dueAt: blueskyPost().dueAt, preview: 'Our Black Friday…' },
      { id: 'ig-1', channelId: 'ch-ig', service: 'instagram', status: 'scheduled', dueAt: instagramPost().dueAt, preview: 'Last call…' },
    ],
    unchecked: [],
  }
  const { rows: [scan] } = await query(
    `INSERT INTO scans (user_id, trigger, finished_at, posts_seen, buffer_calls, snapshot) VALUES ($1, 'manual', now(), 2, 1, $2) RETURNING id`,
    [userId, snapshot],
  )
  const issue = async (postId, channelId, kind, severity, evidence) => (await query(
    `INSERT INTO issues (scan_id, user_id, post_id, channel_id, kind, severity, title, evidence) VALUES ($1, $2, $3, $4, $5, $6, 'title', $7) RETURNING id`,
    [scan.id, userId, postId, channelId, kind, severity, evidence],
  )).rows[0].id
  return {
    userId,
    otherId,
    staleIssue: await issue('bs-1', 'ch-bs', 'stale_time_phrase', 'error', { phrase: 'Nov 30', day: '2026-11-30', dueDay: '2026-12-02' }),
    eventIssue: await issue('ig-1', 'ch-ig', 'event_already_started', 'error', { event: 'Candle workshop', startDate: '2026-12-08T18:00:00+01:00' }),
  }
}

// Stands in for Buffer: answers the post read from `posts`, records every
// call, and answers each mutation from `replies` (default: success).
function fakeBuffer(posts, replies = {}) {
  const calls = []
  const graphql = async (ctx, text, variables) => {
    ctx.bufferCalls++
    const name = text.match(/(?:query|mutation)\s+(\w+)/)[1]
    calls.push({ name, variables })
    if (replies[name]) return replies[name](variables)
    if (name === 'Post') return { post: posts[variables.id] ?? null }
    if (name === 'EditPost') return { editPost: { __typename: 'PostActionSuccess', post: { id: variables.input.id } } }
    if (name === 'DeletePost') return { deletePost: { __typename: 'DeletePostSuccess', id: variables.id } }
    if (name === 'CreateIdea') return { createIdea: { __typename: 'Idea', id: 'idea-1' } }
    throw new Error(`unexpected ${name}`)
  }
  return { graphql, calls }
}
const posts = () => ({ 'bs-1': blueskyPost(), 'ig-1': instagramPost() })
const noFetch = async (link) => { throw new Error(`no fetch expected: ${link}`) }
const logRows = async (userId) => (await query('SELECT action, ok, message, request_id FROM action_log WHERE user_id = $1 ORDER BY id', [userId])).rows

test.after(() => closeDb())

test('a reschedule: review reads the post once, apply sends the whole post once, then rechecks it', { skip: skipDb }, async () => {
  const { userId, staleIssue } = await setup()
  const buffer = fakeBuffer(posts())

  const review = await reviewFix(userId, staleIssue, { graphql: buffer.graphql, now: NOW })
  assert.equal(review.bufferCalls, 1)
  assert.equal(review.timeZone, 'Africa/Lagos')
  assert.equal(review.post.dueLocal, '2026-12-02T10:00')
  assert.equal(review.suggestion.dueLocal, '2026-11-29T10:00')
  assert.equal(review.fixes.reschedule.ok, true)
  assert.doesNotMatch(review.review, /Black Friday/, 'the sealed copy is encrypted')

  const result = await applyFix(userId, staleIssue, { action: 'reschedule', review: review.review, dueLocal: '2026-11-29T10:00' }, { graphql: buffer.graphql, fetchPage: noFetch, now: NOW })
  assert.equal(result.outcome, 'done')
  assert.equal(result.bufferCalls, 1)
  assert.match(result.message, /checked the post again: no problems left/)
  assert.deepEqual(result.remaining, [])

  const edit = buffer.calls.find((call) => call.name === 'EditPost').variables.input
  assert.deepEqual(edit, { ...copyPost(blueskyPost()).input, dueAt: '2026-11-29T09:00:00.000Z' })

  const { rows: [issue] } = await query('SELECT status FROM issues WHERE id = $1', [staleIssue])
  assert.equal(issue.status, 'fixed', 'Nov 30 is no longer past, so the recheck closed it')
  const { rows: [scan] } = await query('SELECT snapshot FROM scans WHERE user_id = $1', [userId])
  assert.equal(scan.snapshot.posts.find((post) => post.id === 'bs-1').dueAt, '2026-11-29T09:00:00.000Z')
  assert.deepEqual((await logRows(userId)).map(({ action, ok }) => [action, ok]), [['reschedule', true]])
})

test('a user can open 20 fixes in 15 minutes; more are refused before any Buffer call, even all at once', { skip: skipDb }, async () => {
  const { userId, otherId, staleIssue } = await setup()
  const buffer = fakeBuffer(posts())
  const open = () => reviewFix(userId, staleIssue, { graphql: buffer.graphql, now: NOW })
  const results = await Promise.allSettled(Array.from({ length: 30 }, open))
  assert.equal(results.filter((result) => result.status === 'fulfilled').length, 20)
  assert.equal(buffer.calls.length, 20)
  const { reason } = results.find((result) => result.status === 'rejected')
  assert.equal(reason.status, 429)
  assert.match(reason.message, /20 fixes opened in 15 minutes.*Try again in \d+ min/)

  // The same Buffer account under a new user row, as after a disconnect.
  await query(`UPDATE users SET buffer_account_id = 'gone' WHERE id = $1`, [userId])
  await query(`UPDATE users SET buffer_account_id = 'acct' WHERE id = $1`, [otherId])
  await query('UPDATE issues SET user_id = $1', [otherId])
  await assert.rejects(reviewFix(otherId, staleIssue, { graphql: buffer.graphql, now: NOW }), { status: 429 })
  assert.equal(buffer.calls.length, 20)

  await query(`UPDATE call_limits SET resets_at = now() - interval '1 second'`)
  await reviewFix(otherId, staleIssue, { graphql: buffer.graphql, now: NOW })
  assert.equal(buffer.calls.length, 21)
})

test('the same review applied twice sends one write', { skip: skipDb }, async () => {
  const { userId, eventIssue } = await setup()
  const buffer = fakeBuffer(posts())
  const { review } = await reviewFix(userId, eventIssue, { graphql: buffer.graphql, now: NOW })
  await applyFix(userId, eventIssue, { action: 'delete', review }, { graphql: buffer.graphql, now: NOW })
  await assert.rejects(applyFix(userId, eventIssue, { action: 'delete', review }, { graphql: buffer.graphql, now: NOW }), { status: 409 })
  assert.equal(buffer.calls.filter((call) => call.name === 'DeletePost').length, 1)
})

test('another user\'s issue, or a review that was tampered with, is refused before any write', { skip: skipDb }, async () => {
  const { userId, otherId, staleIssue, eventIssue } = await setup()
  const buffer = fakeBuffer(posts())
  await assert.rejects(reviewFix(otherId, staleIssue, { graphql: buffer.graphql, now: NOW }), { status: 404 })

  const { review } = await reviewFix(userId, staleIssue, { graphql: buffer.graphql, now: NOW })
  await assert.rejects(applyFix(otherId, staleIssue, { action: 'delete', review }, { graphql: buffer.graphql, now: NOW }), { status: 404 })
  // A review for one issue can't be spent on another.
  await assert.rejects(applyFix(userId, eventIssue, { action: 'delete', review }, { graphql: buffer.graphql, now: NOW }), { status: 409 })
  await assert.rejects(applyFix(userId, staleIssue, { action: 'delete', review: `${review.slice(0, -4)}AAAA` }, { graphql: buffer.graphql, now: NOW }), { status: 409 })
  await assert.rejects(applyFix(userId, staleIssue, { action: 'shareNow', review }, { graphql: buffer.graphql, now: NOW }), { status: 400 })
  assert.deepEqual(buffer.calls.map((call) => call.name), ['Post'])
  assert.deepEqual(await logRows(userId), [])
})

test('park as Idea: if the delete fails after the Idea is made, both steps are logged and the user is told', { skip: skipDb }, async () => {
  const { userId, eventIssue } = await setup()
  const buffer = fakeBuffer(posts(), {
    DeletePost: () => ({ deletePost: { __typename: 'VoidMutationError', message: 'Post is being sent' } }),
  })
  const { review } = await reviewFix(userId, eventIssue, { graphql: buffer.graphql, now: NOW })
  const result = await applyFix(userId, eventIssue, { action: 'park', review }, { graphql: buffer.graphql, now: NOW })

  assert.equal(result.outcome, 'partial')
  assert.match(result.message, /Saved as an Idea, but the post is still scheduled: Post is being sent/)
  assert.deepEqual((await logRows(userId)).map(({ action, ok }) => [action, ok]), [['park_idea', true], ['park_delete', false]])
  const { rows: [issue] } = await query('SELECT status FROM issues WHERE id = $1', [eventIssue])
  assert.equal(issue.status, 'open', 'the post is still queued, so the issue stays')
  const idea = buffer.calls.find((call) => call.name === 'CreateIdea').variables.input
  assert.deepEqual(idea.content.services, ['instagram'])
})

test('a write whose answer never arrived is logged as unknown, not as failed', { skip: skipDb }, async () => {
  const { userId, staleIssue } = await setup()
  const buffer = fakeBuffer(posts(), {
    EditPost: () => { throw Object.assign(new Error('Could not reach Buffer'), { status: 502, outcomeUnknown: true }) },
  })
  const { review } = await reviewFix(userId, staleIssue, { graphql: buffer.graphql, now: NOW })
  const result = await applyFix(userId, staleIssue, { action: 'edit_text', review, text: 'Our Black Friday deal is over. Thanks!' }, { graphql: buffer.graphql, now: NOW })
  assert.equal(result.outcome, 'unknown')
  assert.match(result.message, /Check the post in Buffer before trying again/)
  assert.deepEqual((await logRows(userId)).map(({ action, ok }) => [action, ok]), [['edit_text', null]])
  assert.equal(buffer.calls.filter((call) => call.name === 'EditPost').length, 1, 'never retried')
})

test('Buffer refusing an edit is a failed outcome, and nothing is marked fixed', { skip: skipDb }, async () => {
  const { userId, eventIssue } = await setup()
  const buffer = fakeBuffer(posts(), {
    EditPost: () => ({ editPost: { __typename: 'InvalidInputError', message: 'Instagram posts require at least one image or video.' } }),
  })
  const { review } = await reviewFix(userId, eventIssue, { graphql: buffer.graphql, now: NOW })
  const result = await applyFix(userId, eventIssue, { action: 'reschedule', review, dueLocal: '2026-12-07T12:00' }, { graphql: buffer.graphql, now: NOW })
  assert.equal(result.outcome, 'failed')
  assert.match(result.message, /require at least one image/)
  const { rows: [issue] } = await query('SELECT status FROM issues WHERE id = $1', [eventIssue])
  assert.equal(issue.status, 'open')
})

test('a post that is gone from Buffer closes its issues at review time', { skip: skipDb }, async () => {
  const { userId, staleIssue } = await setup()
  const buffer = fakeBuffer({})
  await assert.rejects(reviewFix(userId, staleIssue, { graphql: buffer.graphql, now: NOW }), { status: 410 })
  const { rows: [issue] } = await query('SELECT status FROM issues WHERE id = $1', [staleIssue])
  assert.equal(issue.status, 'fixed')
  const { rows: [scan] } = await query('SELECT snapshot FROM scans WHERE user_id = $1', [userId])
  assert.deepEqual(scan.snapshot.posts.map((post) => post.id), ['ig-1'])
})

test('dismiss hides the issue, logs it and costs no Buffer call', { skip: skipDb }, async () => {
  const { userId, otherId, eventIssue } = await setup()
  await assert.rejects(dismissIssue(otherId, eventIssue), { status: 404 })
  const result = await dismissIssue(userId, eventIssue)
  assert.equal(result.outcome, 'done')
  const { rows: [issue] } = await query('SELECT status FROM issues WHERE id = $1', [eventIssue])
  assert.equal(issue.status, 'dismissed')
  assert.deepEqual((await logRows(userId)).map(({ action, ok }) => [action, ok]), [['dismiss', true]])
})

test('a hidden problem can be brought back, by its owner only, for no Buffer call', { skip: skipDb }, async () => {
  const { userId, otherId, eventIssue } = await setup()
  await dismissIssue(userId, eventIssue)
  await assert.rejects(restoreIssue(otherId, eventIssue), { status: 404 })
  assert.equal((await restoreIssue(userId, eventIssue)).outcome, 'done')
  const { rows: [issue] } = await query('SELECT status FROM issues WHERE id = $1', [eventIssue])
  assert.equal(issue.status, 'open')
  assert.deepEqual((await logRows(userId)).map(({ action }) => action), ['dismiss', 'restore'])
})

test('the Hidden list leaves out problems on posts no longer in the queue', { skip: skipDb }, async () => {
  const { userId, staleIssue, eventIssue } = await setup()
  await dismissIssue(userId, staleIssue)
  await dismissIssue(userId, eventIssue)
  const { snapshot } = await latestScan(userId)
  assert.equal((await hiddenIssues(userId, snapshot)).length, 2)
  const hidden = await hiddenIssues(userId, { ...snapshot, posts: snapshot.posts.filter((post) => post.id === 'ig-1') })
  assert.deepEqual(hidden.map((issue) => issue.post_id), ['ig-1'])
})

test('an edit Buffer accepted stays done even if the check afterwards fails', { skip: skipDb }, async () => {
  const { userId, staleIssue } = await setup()
  const { graphql, calls } = fakeBuffer(posts())
  const { review } = await reviewFix(userId, staleIssue, { graphql, now: NOW })
  const result = await applyFix(userId, staleIssue, { action: 'edit_text', review, text: 'New words https://shop.example.test/a' }, { graphql, fetchPage: noFetch, now: NOW })
  assert.equal(result.outcome, 'done')
  assert.match(result.message, /couldn't check the post again/)
  assert.equal(calls.filter((call) => call.name === 'EditPost').length, 1)
  assert.deepEqual((await logRows(userId)).map(({ action, ok }) => [action, ok]), [['edit_text', true]])
})
