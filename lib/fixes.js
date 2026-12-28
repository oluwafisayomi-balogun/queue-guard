// The fixes: edit text, reschedule, park as Idea, delete, dismiss. Each one
// is a fixed shape built here; nothing from the browser reaches Buffer except
// the new text or the new time. Never shareNow or shareNext: every edit is
// mode customScheduled, with a time at least 10 minutes away.
//
// A fix is two steps, so the user sees exactly what will change:
//   1. review: read the post fresh from Buffer (1 call) and seal what we read.
//   2. apply:  send one write built from that sealed copy (1 call; park: 2).
// Writes are never retried: Buffer writes have no idempotency key.
import crypto from 'node:crypto'
import { sealData, unsealData } from 'iron-session'
import { graphql as bufferGraphql } from './buffer.js'
import { HttpError, SESSION_SECRET } from './config.js'
import { eventDay } from './checks/util.js'
import { query } from './db.js'
import { fetchPage as realFetchPage } from './fetchPage.js'
import { limitUser } from './limits.js'
import { guardQuota } from './quota.js'
import { latestScan, recheckPost, updateSnapshotPost } from './scan.js'
import { describeTime, fromWallTime, safeTimeZone, toWallTime } from './time.js'
import { getConnectedUser } from './users.js'

export const ACTIONS = ['edit_text', 'reschedule', 'park', 'delete']
const MIN_LEAD_MS = 10 * 60_000     // never schedule a post sooner than this
const REVIEW_TTL_SECONDS = 15 * 60  // a review older than this is read again

/* ------------------------------------------------------- Buffer documents */

// Everything editPost needs to send the post back unchanged. Buffer reads a
// field we leave out as empty (text, Nov 3; Instagram's image and type, Nov 3),
// so we read every field we resend, plus the ones that tell us a post has
// something we can't resend (a thread, a link card, a location).
const POST_FIELDS = `
  id text status dueAt channelId channelService allowedActions schedulingType isCustomScheduled
  channel { name displayName timezone }
  tags { id }
  assets { __typename source ... on ImageAsset { image { altText userTags { __typename } } } }
  metadata {
    __typename
    ... on BlueskyPostMetadata { threadCount linkAttachment { url } }
    ... on InstagramPostMetadata { type shouldShareToFeed firstComment link isAiGenerated geolocation { id } stickerFields { __typename } }
  }
`
const POST_QUERY = `query Post($id: PostId!) { post(input: { id: $id }) { ${POST_FIELDS} } }`

// Each mutation selects its success member and MutationError's message.
const EDIT_POST = `
  mutation EditPost($input: EditPostInput!) {
    editPost(input: $input) {
      __typename
      ... on PostActionSuccess { post { id text dueAt status } }
      ... on MutationError { message }
    }
  }
`
const DELETE_POST = `
  mutation DeletePost($id: PostId!) {
    deletePost(input: { id: $id }) {
      __typename
      ... on DeletePostSuccess { id }
      ... on MutationError { message }
    }
  }
`
const CREATE_IDEA = `
  mutation CreateIdea($input: CreateIdeaInput!) {
    createIdea(input: $input) {
      __typename
      ... on Idea { id }
      ... on IdeaResponse { idea { id } }
      ... on MutationError { message }
    }
  }
`

/* --------------------------------------------- copying a post faithfully */

// The networks whose extras we know how to send back, each returning
// { metadata } or { reason } (something on the post we'd lose). Bluesky and
// Instagram are the two we've tested against real posts. Adding a network is
// one entry here, once its read and input shapes are checked.
const COPY_METADATA = {
  bluesky(meta) {
    if (meta?.threadCount > 0) return { reason: 'it is a thread' }
    if (meta?.linkAttachment) return { reason: 'it has a link preview card' }
    return { metadata: null }
  },
  instagram(meta) {
    if (meta?.__typename !== 'InstagramPostMetadata') return { reason: 'its Instagram settings could not be read' }
    if (meta.geolocation) return { reason: 'it has a location' }
    if (meta.stickerFields) return { reason: 'it has stickers' }
    const instagram = { type: meta.type, shouldShareToFeed: meta.shouldShareToFeed, isAiGenerated: meta.isAiGenerated }
    if (meta.firstComment) instagram.firstComment = meta.firstComment
    if (meta.link) instagram.link = meta.link
    return { metadata: { instagram } }
  },
}

const NETWORK_NAMES = { bluesky: 'Bluesky', instagram: 'Instagram' }

function copyAssets(assets = []) {
  const copied = []
  for (const asset of assets) {
    if (asset.__typename !== 'ImageAsset') return { reason: 'it has a video or document' }
    if (asset.image?.userTags?.length) return { reason: 'its image has people tagged' }
    const image = { url: asset.source }
    if (asset.image?.altText) image.metadata = { altText: asset.image.altText }
    copied.push({ image })
  }
  return { assets: copied }
}

// The post as an EditPostInput that changes nothing, or why we can't build one.
export function copyPost(post) {
  const copyMetadata = COPY_METADATA[post.channelService]
  if (!copyMetadata) {
    return { reason: `Queue Guard can only edit ${Object.values(NETWORK_NAMES).join(' and ')} posts so far. Edit this one in Buffer, or park or delete it here.` }
  }
  const metadata = copyMetadata(post.metadata)
  const assets = copyAssets(post.assets)
  const lost = metadata.reason || assets.reason
  if (lost) return { reason: `Queue Guard can't edit this post safely: ${lost}, which it can't copy back yet. Edit it in Buffer.` }

  const input = {
    id: post.id,
    text: post.text,
    assets: assets.assets,
    tagIds: (post.tags ?? []).map((tag) => tag.id),
    // An exact time keeps the post where it was. A queue-slot post gets
    // pinned to the time it already had, rather than sliding to a new slot.
    mode: 'customScheduled',
    dueAt: post.dueAt,
  }
  if (post.schedulingType) input.schedulingType = post.schedulingType
  if (metadata.metadata) input.metadata = metadata.metadata
  return { input }
}

const tooSoon = (dueAt, now) => !dueAt || new Date(dueAt).getTime() - now.getTime() < MIN_LEAD_MS

// The whole post with one change. customScheduled with a time in the past
// could publish the post at once, so every edit checks the time first.
export function buildEdit(post, change, now = new Date()) {
  const { input, reason } = copyPost(post)
  if (reason) throw new HttpError(422, reason)
  if (change.text !== undefined) input.text = change.text
  if (change.dueAt !== undefined) input.dueAt = change.dueAt.toISOString()
  if (tooSoon(input.dueAt, now)) {
    throw new HttpError(422, change.dueAt
      ? 'Pick a time at least 10 minutes from now.'
      : 'This post is due in under 10 minutes, or is already past its time. Reschedule it first.')
  }
  return input
}

/* ------------------------------------------------- what can be offered */

const yes = { ok: true }
const no = (reason) => ({ ok: false, reason })
const NOT_ALLOWED = "Buffer doesn't allow this for this post"

// Which fixes this post can take, and why not when it can't. Buffer's
// allowedActions are UI names; we only offer a fix
// Buffer lists.
export function availableFixes(post, now = new Date()) {
  const allowed = new Set(post.allowedActions ?? [])
  const copy = copyPost(post)
  return {
    edit_text: !allowed.has('updatePost') ? no(NOT_ALLOWED)
      : copy.reason ? no(copy.reason)
        : tooSoon(post.dueAt, now) ? no('This post is due in under 10 minutes, or is already past its time. Reschedule it first.')
          : yes,
    reschedule: !allowed.has('updatePostSchedule') ? no(NOT_ALLOWED) : copy.reason ? no(copy.reason) : yes,
    park: allowed.has('deletePost') ? yes : no(NOT_ALLOWED),
    delete: allowed.has('deletePost') ? yes : no(NOT_ALLOWED),
  }
}

// The fix most likely to make the post true again, and why. Rescheduling a
// post that names the wrong day moves it but leaves the words wrong, so for
// those the words come first.
const RECOMMEND = {
  stale_time_phrase: (s) => (s ? ['reschedule', 'Moving it to before that day makes the words true again.'] : ['edit_text', 'Take the passed day out of the words.']),
  event_already_started: (s) => (s ? ['reschedule', 'Move it to before the event starts.'] : ['park', "The event will be underway, so keep the post as an Idea for next time."]),
  event_date_mismatch: () => ['edit_text', "The words name the wrong day. Moving the post won't change them."],
  event_changed: () => ['edit_text', 'Update the words to match the new plans.'],
  event_cancelled: () => ['park', 'The event is off. Keep the post as an Idea in case it comes back.'],
  product_unavailable: () => ['park', "Buyers can't get it now. Keep the post as an Idea for when it's back."],
  product_backorder: () => ['edit_text', 'Tell buyers about the wait.'],
  product_price_changed: () => ['edit_text', 'Put the current price in the words.'],
  link_broken: () => ['edit_text', 'Swap in a link that works.'],
  link_soft404: () => ['edit_text', 'Swap in the page the post means.'],
  duplicate_post: () => ['delete', 'One copy is enough.'],
  post_failed: () => ['reschedule', 'Give Buffer a new time to try again.'],
}
const ORDER = ['edit_text', 'reschedule', 'park', 'delete']

export function recommendFix(issue, fixes, suggestion) {
  const [action, why] = RECOMMEND[issue.kind]?.(suggestion) ?? []
  if (action && fixes[action]?.ok) return { action, why }
  const fallback = ORDER.find((key) => fixes[key]?.ok)
  return fallback ? { action: fallback, why: null } : null
}

const dayBefore = (day) => new Date(Date.parse(`${day}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10)

// A time to offer for a reschedule: the day before the event, or before the
// deadline in the text, at the post's usual time of day. The user always
// confirms the exact time. null when we have nothing better than "now".
export function suggestTime(issue, post, timeZone, now = new Date()) {
  const evidence = issue.evidence ?? {}
  let day = null
  let why = null
  if (['event_already_started', 'event_changed'].includes(issue.kind) ||
      (issue.kind === 'event_date_mismatch' && /\b(today|tonight|tomorrow)\b/i.test(evidence.postSays ?? ''))) {
    const starts = eventDay(evidence.startDate, timeZone)
    if (starts) [day, why] = [dayBefore(starts), `The day before ${evidence.event || 'the event'}`]
  } else if (issue.kind === 'stale_time_phrase' && issue.severity === 'error' && evidence.day) {
    [day, why] = [dayBefore(evidence.day), `The day before "${evidence.phrase}"`]
  }
  if (!day || !post.dueAt) return null

  const clock = toWallTime(new Date(post.dueAt), timeZone).slice(11)
  const at = fromWallTime(`${day}T${clock}`, timeZone)
  // A suggestion in the past is no suggestion. An hour of slack, so it's
  // still valid by the time the user has read it.
  if (!at || at.getTime() - now.getTime() < MIN_LEAD_MS + 60 * 60_000) return null
  return { dueLocal: toWallTime(at, timeZone), label: describeTime(at, timeZone), why }
}

/* --------------------------------------------------------------- storage */

async function ownIssue(userId, issueId) {
  const id = Number(issueId)
  if (!Number.isSafeInteger(id) || id <= 0) throw new HttpError(404, 'No such issue')
  // user_id in the WHERE: an issue id from someone else's dashboard is "not found".
  const { rows: [issue] } = await query(
    'SELECT id, post_id, channel_id, kind, severity, title, evidence, status FROM issues WHERE id = $1 AND user_id = $2',
    [id, userId],
  )
  if (!issue) throw new HttpError(404, 'No such issue')
  return issue
}

// Claims a reviewed change before the write goes out. The unique index on
// (user_id, request_id) turns a second click into a 409 with no Buffer call.
async function claim(userId, issueId, action, postId, requestId) {
  try {
    const { rows: [row] } = await query(
      'INSERT INTO action_log (user_id, issue_id, action, post_id, request_id) VALUES ($1, $2, $3, $4, $5) RETURNING id',
      [userId, issueId, action, postId, requestId],
    )
    return row.id
  } catch (err) {
    if (err.code === '23505') throw new HttpError(409, 'This change was already sent. Open the post again to see where it stands.')
    throw err
  }
}

const finish = (logId, ok, message = null) =>
  query('UPDATE action_log SET ok = $2, message = $3 WHERE id = $1', [logId, ok, message])

const markPostFixed = (userId, postId) =>
  query(`UPDATE issues SET status = 'fixed', updated_at = now() WHERE user_id = $1 AND post_id = $2 AND status = 'open'`, [userId, postId])

export async function recentActions(userId, limit = 20) {
  const { rows } = await query(
    `SELECT a.id, a.action, a.post_id, a.ok, a.message, a.created_at, i.title AS issue_title
       FROM action_log a LEFT JOIN issues i ON i.id = a.issue_id
      WHERE a.user_id = $1 ORDER BY a.created_at DESC, a.id DESC LIMIT $2`,
    [userId, limit],
  )
  return rows
}

/* ------------------------------------------------------------ Buffer I/O */

export async function readPost(ctx, postId, graphql = bufferGraphql) {
  try {
    return (await graphql(ctx, POST_QUERY, { id: postId })).post
  } catch (err) {
    if (err.code === 'NOT_FOUND') return null
    throw err
  }
}

// One write, never retried. ok: true (done), false (Buffer said no, nothing
// changed) or null (we can't tell: check Buffer before trying again).
const UNKNOWN = "Queue Guard couldn't tell whether Buffer saved this change. Check the post in Buffer before trying again."

async function write(ctx, graphql, mutation, variables, field) {
  try {
    const result = (await graphql(ctx, mutation, variables))[field]
    if (!result || typeof result.message === 'string') return { ok: false, message: result?.message || 'Buffer refused the change.' }
    return { ok: true, result }
  } catch (err) {
    return err.outcomeUnknown ? { ok: null, message: UNKNOWN } : { ok: false, message: err.message }
  }
}

/* ------------------------------------------------------------ the steps */

// Step 1: read the post as it is in Buffer now and say what can be done.
// The sealed `review` is our own copy of what we read, encrypted and signed
// with the session secret: the browser carries it to step 2, which can
// trust it without reading the post again (or storing its text).
export async function reviewFix(userId, issueId, { graphql = bufferGraphql, now = new Date() } = {}) {
  const issue = await ownIssue(userId, issueId)
  if (issue.status !== 'open') throw new HttpError(409, 'This issue is already closed. Run a scan to refresh the list.')
  if (issue.post_id.startsWith('channel:')) throw new HttpError(400, 'This is about the channel, not a post. Fix it in Buffer, or dismiss it here.')
  const user = await getConnectedUser(userId)
  if (!user) throw new HttpError(401, 'Not connected to Buffer. Connect again to continue.')
  await guardQuota()
  await limitUser('review', user.buffer_account_id)

  const ctx = { userId, bufferCalls: 0 }
  const post = await readPost(ctx, issue.post_id, graphql)
  if (!post) {
    await markPostFixed(userId, issue.post_id)
    await updateSnapshotPost(userId, issue.post_id, null)
    throw new HttpError(410, 'This post is no longer in Buffer, so its issues are closed. Run a scan to update the rest of the list.')
  }

  const channel = await channelOf(userId, post)
  const timeZone = safeTimeZone(channel?.timezone)
  const fixes = availableFixes(post, now)
  const suggestion = suggestTime(issue, post, timeZone, now)
  const review = await sealData(
    { userId, issueId: issue.id, requestId: crypto.randomUUID(), post },
    { password: SESSION_SECRET, ttl: REVIEW_TTL_SECONDS },
  )
  return {
    post: {
      id: post.id,
      text: post.text,
      status: post.status,
      service: post.channelService,
      channel: channel?.name ?? null,
      dueAt: post.dueAt,
      dueLocal: post.dueAt ? toWallTime(new Date(post.dueAt), timeZone) : null,
      dueLabel: post.dueAt ? describeTime(new Date(post.dueAt), timeZone) : null,
      images: (post.assets ?? []).filter((asset) => asset.__typename === 'ImageAsset').length,
      schedulingType: post.schedulingType,
    },
    timeZone,
    minLocal: toWallTime(new Date(now.getTime() + MIN_LEAD_MS), timeZone),
    fixes,
    suggestion,
    recommended: recommendFix(issue, fixes, suggestion),
    review,
    bufferCalls: ctx.bufferCalls,
  }
}

// Step 2: apply one reviewed fix. Problems found before the write throw
// (nothing was sent). Once the write is sent, the answer is an outcome, never
// a throw: { outcome: 'done' | 'failed' | 'unknown' | 'partial', message }.
export async function applyFix(userId, issueId, body = {}, { graphql = bufferGraphql, fetchPage = realFetchPage, now = new Date() } = {}) {
  const { action, review, text, dueLocal } = body
  if (!ACTIONS.includes(action)) throw new HttpError(400, 'Unknown fix')

  const sealed = typeof review === 'string' ? await unsealData(review, { password: SESSION_SECRET, ttl: REVIEW_TTL_SECONDS }) : {}
  const issue = await ownIssue(userId, issueId)
  if (!sealed.post || sealed.userId !== userId || sealed.issueId !== issue.id || sealed.post.id !== issue.post_id) {
    throw new HttpError(409, 'This review has expired. Open the fix again to see the post as it is now.')
  }
  const post = sealed.post
  const offer = availableFixes(post, now)[action]
  if (!offer.ok) throw new HttpError(422, offer.reason)

  const user = await getConnectedUser(userId)
  if (!user) throw new HttpError(401, 'Not connected to Buffer. Connect again to continue.')
  const channel = await channelOf(userId, post)
  const timeZone = safeTimeZone(channel?.timezone)

  // Build the write before claiming it, so a bad input costs nothing.
  let input = null
  let summary = null
  if (action === 'edit_text') {
    const newText = typeof text === 'string' ? text.trim() : ''
    if (!newText) throw new HttpError(400, 'The post needs some text.')
    if (newText === post.text.trim()) throw new HttpError(400, 'The text is the same as before.')
    input = buildEdit(post, { text: newText }, now)
    summary = 'Text updated'
  } else if (action === 'reschedule') {
    const at = fromWallTime(dueLocal, timeZone)
    if (!at) throw new HttpError(400, 'Pick a date and time.')
    if (post.dueAt && at.getTime() === new Date(post.dueAt).getTime()) throw new HttpError(400, 'That is the time it already has.')
    input = buildEdit(post, { dueAt: at }, now)
    summary = `Moved to ${describeTime(at, timeZone)}`
  }
  await guardQuota()

  const ctx = { userId, bufferCalls: 0 }
  const logId = await claim(userId, issue.id, action === 'park' ? 'park_idea' : action, post.id, sealed.requestId)

  if (input) {
    const sent = await write(ctx, graphql, EDIT_POST, { input }, 'editPost')
    await finish(logId, sent.ok, sent.ok ? summary : sent.message)
    if (!sent.ok) return outcome(sent, ctx)

    // The write worked, so whatever goes wrong from here is ours to report,
    // never a failed fix: the page must not tell the user to send it again.
    const changed = { ...post, text: input.text, dueAt: input.dueAt }
    let remaining
    try {
      await updateSnapshotPost(userId, post.id, changed)
      remaining = await recheckPost(userId, changed, { id: post.channelId, timezone: timeZone }, fetchPage)
    } catch (err) {
      console.error(JSON.stringify({ event: 'recheck_failed', userId, message: err.message }))
      return { outcome: 'done', message: `${summary}. We couldn't check the post again, so scan to see where it stands.`, remaining: [], bufferCalls: ctx.bufferCalls }
    }
    return {
      outcome: 'done',
      message: remaining.length
        ? `${summary}. We checked the post again: it still has ${remaining.length === 1 ? 'a problem' : `${remaining.length} problems`}.`
        : `${summary}. We checked the post again: no problems left.`,
      remaining: remaining.map((found) => found.title),
      bufferCalls: ctx.bufferCalls,
    }
  }

  if (action === 'park') {
    const idea = await write(ctx, graphql, CREATE_IDEA, { input: ideaInput(user.organization_id, post) }, 'createIdea')
    await finish(logId, idea.ok, idea.ok ? 'Saved as an Idea' : idea.message)
    if (!idea.ok) return outcome(idea, ctx)
    // The Idea exists now. The delete is its own write with its own row, so
    // the log shows both steps even if only the first one worked.
    const deleteLog = await claim(userId, issue.id, 'park_delete', post.id, `${sealed.requestId}:delete`)
    const removed = await write(ctx, graphql, DELETE_POST, { id: post.id }, 'deletePost')
    await finish(deleteLog, removed.ok, removed.ok ? 'Removed from the queue' : removed.message)
    if (!removed.ok) {
      return {
        outcome: 'partial',
        message: removed.ok === null
          ? `Saved as an Idea, but ${UNKNOWN.charAt(0).toLowerCase()}${UNKNOWN.slice(1)}`
          : `Saved as an Idea, but the post is still scheduled: ${removed.message}`,
        bufferCalls: ctx.bufferCalls,
      }
    }
    await closePost(userId, post.id)
    return { outcome: 'done', message: 'Saved as an Idea in Buffer and removed from the queue.', bufferCalls: ctx.bufferCalls }
  }

  // delete
  const removed = await write(ctx, graphql, DELETE_POST, { id: post.id }, 'deletePost')
  await finish(logId, removed.ok, removed.ok ? 'Deleted' : removed.message)
  if (!removed.ok) return outcome(removed, ctx)
  await closePost(userId, post.id)
  return { outcome: 'done', message: 'Deleted from Buffer.', bufferCalls: ctx.bufferCalls }
}

// The post's channel: what Buffer said with the post, else the last scan's.
async function channelOf(userId, post) {
  if (post.channel?.timezone) return { name: post.channel.displayName || post.channel.name, timezone: post.channel.timezone }
  return (await latestScan(userId))?.snapshot?.channels?.find((c) => c.id === post.channelId) ?? null
}

const outcome = (sent, ctx) => ({ outcome: sent.ok === null ? 'unknown' : 'failed', message: sent.message, bufferCalls: ctx.bufferCalls })

// Runs after a delete that worked: a failure here is stale data the next
// scan clears, not a failed fix.
async function closePost(userId, postId) {
  try {
    await markPostFixed(userId, postId)
    await updateSnapshotPost(userId, postId, null)
  } catch (err) {
    console.error(JSON.stringify({ event: 'close_post_failed', userId, message: err.message }))
  }
}

// An Idea keeps the words, the networks, the images and the planned day.
const MEDIA_TYPES = { ImageAsset: 'image', VideoAsset: 'video', DocumentAsset: 'document' }

export function ideaInput(organizationId, post) {
  const media = (post.assets ?? [])
    .filter((asset) => MEDIA_TYPES[asset.__typename])
    .map((asset) => ({ url: asset.source, type: MEDIA_TYPES[asset.__typename], ...(asset.image?.altText ? { alt: asset.image.altText } : {}) }))
  const content = { text: post.text, services: [post.channelService], media }
  if (post.dueAt) content.date = post.dueAt
  return { organizationId, content }
}

// Dismiss: the user says "this is fine". Stays dismissed through rescans.
export async function dismissIssue(userId, issueId) {
  const issue = await ownIssue(userId, issueId)
  if (issue.status !== 'open') return { outcome: 'done', message: 'Already closed.' }
  await query(`UPDATE issues SET status = 'dismissed', updated_at = now() WHERE id = $1`, [issue.id])
  await query(
    'INSERT INTO action_log (user_id, issue_id, action, post_id, ok, message) VALUES ($1, $2, $3, $4, true, $5)',
    [userId, issue.id, 'dismiss', issue.post_id, 'Dismissed'],
  )
  return { outcome: 'done', message: 'Hidden. You can bring it back from the Hidden filter.' }
}

// The way back from a dismiss. The problem is open again until the next scan,
// which keeps it or closes it on today's evidence.
export async function restoreIssue(userId, issueId) {
  const issue = await ownIssue(userId, issueId)
  if (issue.status !== 'dismissed') return { outcome: 'done', message: 'Already back.' }
  await query(`UPDATE issues SET status = 'open', updated_at = now() WHERE id = $1`, [issue.id])
  await query(
    'INSERT INTO action_log (user_id, issue_id, action, post_id, ok, message) VALUES ($1, $2, $3, $4, true, $5)',
    [userId, issue.id, 'restore', issue.post_id, 'Back on the list'],
  )
  return { outcome: 'done', message: 'Back on the list.' }
}
