// A scan: read the queue from Buffer (1 call, at most 3), open every link in
// it, run the checks, and save what they find. Linked pages cost no Buffer
// quota.
import { HttpError } from './config.js'
import { graphql as bufferGraphql } from './buffer.js'
import { linksIn, runChecks } from './checks/index.js'
import { storable } from './checks/util.js'
import { query, transaction } from './db.js'
import { deleteExpiredPages, fetchPage as realFetchPage } from './fetchPage.js'
import { limitUser } from './limits.js'
import { guardQuota } from './quota.js'
import { getConnectedUser } from './users.js'

const MAX_PAGES = 3          // 300 posts. A free plan holds 10 per channel.
const CONCURRENCY = 8        // pages fetched at once
const FETCH_BUDGET_MS = 15_000 // stop starting new fetches after this; the function has 30s
// More than 15 seconds of fetching gets through at a normal page's speed. It
// stops a queue stuffed with links from filling url_cache.
const MAX_LINKS = 200

// Flat fields only, and nothing we haven't seen work: one unknown field fails
// the whole query. needs_approval posts publish too once approved, so they
// count. Post.error is a PostPublishingError (introspected Nov 3); rawError is
// left out, since it's Buffer's internal detail and never shown.
//
// One status per filter. `status: [scheduled, needs_approval]` returns NO
// posts (seen Nov 3: 0, while [scheduled] alone returned 20), so each status
// gets its own alias in the same query. Still one call.
const POST_FIELDS = 'id text status dueAt channelId channelService allowedActions schedulingType error { message supportUrl }'

const SCAN_QUERY = `
  query Scan($organizationId: OrganizationId!) {
    channels(input: { organizationId: $organizationId }) {
      id name displayName service timezone isDisconnected isQueuePaused
    }
    queued: posts(first: 100, input: { organizationId: $organizationId, filter: { status: [scheduled] } }) {
      edges { node { ${POST_FIELDS} } }
      pageInfo { hasNextPage endCursor }
    }
    awaitingApproval: posts(first: 100, input: { organizationId: $organizationId, filter: { status: [needs_approval] } }) {
      edges { node { ${POST_FIELDS} } }
    }
    failed: posts(first: 20, input: { organizationId: $organizationId, filter: { status: [error] } }) {
      edges { node { ${POST_FIELDS} } }
    }
  }
`

// Later pages only. The cursor is inlined as a JSON string literal rather than
// declared as a variable, because we haven't confirmed the cursor's type name.
const nextPageQuery = (cursor) => `
  query ScanMore($organizationId: OrganizationId!) {
    queued: posts(first: 100, after: ${JSON.stringify(cursor)}, input: { organizationId: $organizationId, filter: { status: [scheduled] } }) {
      edges { node { ${POST_FIELDS} } }
      pageInfo { hasNextPage endCursor }
    }
  }
`

const nodes = (connection) => (connection?.edges ?? []).map((edge) => edge.node)

export async function readQueue(ctx, organizationId, graphql = bufferGraphql) {
  const data = await graphql(ctx, SCAN_QUERY, { organizationId })
  const posts = [...nodes(data.queued), ...nodes(data.awaitingApproval), ...nodes(data.failed)]
  let pageInfo = data.queued?.pageInfo
  for (let page = 1; page < MAX_PAGES && pageInfo?.hasNextPage && pageInfo.endCursor; page++) {
    const more = await graphql(ctx, nextPageQuery(pageInfo.endCursor), { organizationId })
    posts.push(...nodes(more.queued))
    pageInfo = more.queued?.pageInfo
  }
  // Cleaned here, because more than the preview is stored: a link from the text
  // ends up in an issue. A fix reads the post again, so Buffer never gets this
  // copy back.
  for (const post of posts) post.text = storable(post.text)
  return { channels: data.channels ?? [], posts, truncated: Boolean(pageInfo?.hasNextPage) }
}

// Fetches each link once, 8 at a time. Links not started before the budget
// runs out, or past the first 200, are left out of the map; the scan reports
// them as unchecked.
export async function fetchAll(links, fetchPage = realFetchPage, { concurrency = CONCURRENCY, budgetMs = FETCH_BUDGET_MS } = {}) {
  const pages = new Map()
  const deadline = Date.now() + budgetMs
  let next = 0
  const last = Math.min(links.length, MAX_LINKS)
  async function worker() {
    while (next < last && Date.now() < deadline) {
      const link = links[next++]
      pages.set(link, await fetchPage(link))
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, last) }, worker))
  return pages
}

// Why a link produced no verdict. Not an issue, so the user isn't alarmed,
// but the dashboard says "couldn't check" rather than implying all is well.
function uncheckedReason(page) {
  if (!page) return 'Ran out of time before checking it'
  if (['blocked', 'invalid_url', 'too_large'].includes(page.error?.code)) return page.error.message
  if ([401, 403, 429].includes(page.status)) return `The site turned our checker away (${page.status})`
  return null
}

/* --------------------------------------------------------------- storage */

// One scan per user at a time: a double click must not spend the quota twice.
// The user row lock makes "is one running?" and "start one" a single step.
async function startScan({ id: userId, buffer_account_id: accountId }, trigger) {
  return transaction(async (client) => {
    await client.query('SELECT 1 FROM users WHERE id = $1 FOR UPDATE', [userId])
    const { rows: [running] } = await client.query(
      `SELECT id FROM scans WHERE user_id = $1 AND finished_at IS NULL AND started_at > now() - interval '2 minutes'`,
      [userId],
    )
    if (running) throw new HttpError(409, 'A scan is already running. It takes a few seconds.')
    // The daily check doesn't count against the person's own scans.
    if (trigger === 'manual') await limitUser('scan', accountId, client)
    const { rows: [scan] } = await client.query('INSERT INTO scans (user_id, trigger) VALUES ($1, $2) RETURNING id', [userId, trigger])
    return scan.id
  })
}

// Inserts or updates issues for one scan. A dismissed issue stays dismissed
// when it comes back.
async function upsertIssues(client, userId, scanId, issues) {
  const rows = issues.map((found) => ({
    post_id: found.postId ?? `channel:${found.channelId}`,
    channel_id: found.channelId,
    kind: found.kind,
    severity: found.severity,
    title: found.title,
    evidence: found.evidence,
  }))
  await client.query(
    `INSERT INTO issues (scan_id, user_id, post_id, channel_id, kind, severity, title, evidence)
     SELECT $1, $2, i.post_id, i.channel_id, i.kind, i.severity, i.title, i.evidence
       FROM jsonb_to_recordset($3::jsonb)
         AS i(post_id text, channel_id text, kind text, severity text, title text, evidence jsonb)
     ON CONFLICT (user_id, post_id, kind) DO UPDATE SET
       scan_id = EXCLUDED.scan_id, channel_id = EXCLUDED.channel_id, severity = EXCLUDED.severity,
       title = EXCLUDED.title, evidence = EXCLUDED.evidence, updated_at = now(),
       status = CASE WHEN issues.status = 'dismissed' THEN 'dismissed' ELSE 'open' END`,
    [scanId, userId, JSON.stringify(rows)],
  )
}

// Saves a whole scan. Open issues this scan didn't raise are marked fixed:
// the user (or a fix) dealt with them, or the post is gone. Except posts
// whose link we couldn't check this time: no evidence either way, so they
// stay as they were.
export async function saveIssues(userId, scanId, issues, uncheckedPostIds = []) {
  await transaction(async (client) => {
    await upsertIssues(client, userId, scanId, issues)
    await client.query(
      `UPDATE issues SET status = 'fixed', updated_at = now()
        WHERE user_id = $1 AND status = 'open' AND scan_id <> $2 AND NOT (post_id = ANY($3::text[]))`,
      [userId, scanId, uncheckedPostIds],
    )
  })
}

export async function openIssues(userId) {
  const { rows } = await query(
    `SELECT id, post_id, channel_id, kind, severity, title, evidence, created_at, updated_at
       FROM issues WHERE user_id = $1 AND status = 'open'
      ORDER BY (severity = 'error') DESC, updated_at DESC`,
    [userId],
  )
  return rows
}

// Problems the user hid, for the Hidden filter. Only those still in the queue:
// a hidden problem on a post that has since gone is nothing to bring back.
export async function hiddenIssues(userId, snapshot) {
  const { rows } = await query(
    `SELECT id, post_id, channel_id, kind, severity, title, evidence, created_at, updated_at
       FROM issues WHERE user_id = $1 AND status = 'dismissed'
      ORDER BY updated_at DESC`,
    [userId],
  )
  const live = new Set((snapshot?.posts ?? []).map((post) => post.id))
  for (const channel of snapshot?.channels ?? []) live.add(`channel:${channel.id}`)
  return rows.filter((issue) => live.has(issue.post_id))
}

// The latest scan that finished cleanly, with what it saw. Scans from before
// snapshots existed (Nov 3) don't count: the dashboard needs the snapshot.
export async function latestScan(userId) {
  const { rows: [scan] } = await query(
    `SELECT id, trigger, started_at, finished_at, posts_seen, buffer_calls, snapshot
       FROM scans WHERE user_id = $1 AND finished_at IS NOT NULL AND error IS NULL AND snapshot IS NOT NULL
      ORDER BY started_at DESC LIMIT 1`,
    [userId],
  )
  return scan ?? null
}

// What the scan keeps about the queue: enough for the dashboard and the
// timeline, and only a preview of each post's text: 300 characters, all of a
// Bluesky post and the opening of a longer one.
const PREVIEW_LENGTH = 300

// An emoji is two characters to slice(), so a cut can leave its first half.
// That half goes too.
function previewOf(text) {
  const clean = storable(text)
  if (clean.length <= PREVIEW_LENGTH) return clean
  return `${clean.slice(0, PREVIEW_LENGTH - 1).replace(/[\ud800-\udbff]$/, '')}…`
}

export function snapshotOf({ channels, posts, unchecked, truncated, linksChecked }) {
  return {
    channels: channels.map(({ id, name, displayName, service, timezone, isDisconnected, isQueuePaused }) =>
      ({ id, name: displayName || name, service, timezone, isDisconnected, isQueuePaused })),
    posts: posts.map(postSummary),
    unchecked,
    truncated,
    linksChecked,
  }
}

export function postSummary(post) {
  return {
    id: post.id,
    channelId: post.channelId,
    service: post.channelService,
    status: post.status,
    dueAt: post.dueAt,
    preview: previewOf(post.text),
  }
}

// After a fix: swap one post in the latest snapshot (null removes it), so
// the dashboard shows the queue as it now is without another Buffer call.
export async function updateSnapshotPost(userId, postId, post) {
  await transaction(async (client) => {
    const { rows: [scan] } = await client.query(
      `SELECT id, snapshot FROM scans WHERE user_id = $1 AND finished_at IS NOT NULL AND error IS NULL AND snapshot IS NOT NULL
        ORDER BY started_at DESC LIMIT 1 FOR UPDATE`,
      [userId],
    )
    if (!scan) return
    const posts = scan.snapshot.posts.flatMap((old) => (old.id !== postId ? [old] : post ? [postSummary(post)] : []))
    await client.query('UPDATE scans SET snapshot = $2 WHERE id = $1', [scan.id, { ...scan.snapshot, posts }])
  })
}

// The checks that look at one post on its own. Duplicates compare posts with
// each other and post_failed comes from Buffer, so a recheck leaves them be.
const SINGLE_POST_KINDS = [
  'link_broken', 'link_soft404', 'product_unavailable', 'product_backorder', 'product_price_changed',
  'event_cancelled', 'event_changed', 'event_already_started', 'event_date_mismatch', 'stale_time_phrase',
]

// Runs the single-post checks again on a post a fix just changed. Its links
// usually come from url_cache, so this is fast and costs no Buffer call.
// Returns the issues the post still has.
export async function recheckPost(userId, fixedPost, channel, fetchPage = realFetchPage) {
  const post = { ...fixedPost, text: storable(fixedPost.text) }
  const links = linksIn(post.text)
  const pages = await fetchAll(links, fetchPage)
  const found = runChecks({ posts: [post], channels: channel ? [channel] : [], pages })
    .filter((issue) => issue.postId === post.id && SINGLE_POST_KINDS.includes(issue.kind))
  // A link we couldn't check proves nothing, so its issues stay as they were.
  const unsure = links.some((link) => uncheckedReason(pages.get(link)))

  await transaction(async (client) => {
    const { rows: [scan] } = await client.query('SELECT id FROM scans WHERE user_id = $1 ORDER BY started_at DESC LIMIT 1', [userId])
    if (found.length) await upsertIssues(client, userId, scan.id, found)
    if (!unsure) {
      await client.query(
        `UPDATE issues SET status = 'fixed', updated_at = now()
          WHERE user_id = $1 AND post_id = $2 AND status = 'open' AND kind = ANY($3::text[]) AND NOT (kind = ANY($4::text[]))`,
        [userId, post.id, SINGLE_POST_KINDS, found.map((issue) => issue.kind)],
      )
    }
  })
  return found
}

/* ------------------------------------------------------------------ scan */

// deps lets the tests stand in for Buffer and the web; nothing else passes it.
export async function runScan(userId, { trigger = 'manual', graphql = bufferGraphql, fetchPage = realFetchPage } = {}) {
  const user = await getConnectedUser(userId)
  if (!user) throw new HttpError(401, 'Not connected to Buffer. Connect again to continue.')
  if (!user.organization_id) throw new HttpError(400, 'Your Buffer account has no organization to scan.')

  await guardQuota()

  const scanId = await startScan(user, trigger)
  const ctx = { userId, bufferCalls: 0 }
  const started = Date.now()
  try {
    const { channels, posts, truncated } = await readQueue(ctx, user.organization_id, graphql)
    // The posts going out first get their links checked first, in case there
    // are more links than one scan can open.
    const live = posts.filter((post) => post.status !== 'error')
      .sort((a, b) => (a.dueAt ?? '9999').localeCompare(b.dueAt ?? '9999'))
    const links = [...new Set(live.flatMap((post) => linksIn(post.text)))]
    // Only tidying up: the scan goes on without it.
    await deleteExpiredPages().catch((err) => console.warn(JSON.stringify({ event: 'url_cache_cleanup_failed', message: err.message })))
    const pages = await fetchAll(links, fetchPage)

    const unchecked = links
      .map((url, i) => ({ url, reason: i < MAX_LINKS ? uncheckedReason(pages.get(url)) : `Past the ${MAX_LINKS} links one scan can check` }))
      .filter((link) => link.reason)
    const uncheckedUrls = new Set(unchecked.map((link) => link.url))
    const uncheckedPostIds = posts.filter((post) => linksIn(post.text).some((link) => uncheckedUrls.has(link))).map((post) => post.id)

    const issues = runChecks({ posts, channels, pages })
    await saveIssues(userId, scanId, issues, uncheckedPostIds)
    const snapshot = snapshotOf({ channels, posts, unchecked, truncated, linksChecked: links.length - unchecked.length })
    await query(
      'UPDATE scans SET finished_at = now(), posts_seen = $2, buffer_calls = $3, snapshot = $4 WHERE id = $1',
      [scanId, posts.length, ctx.bufferCalls, snapshot],
    )

    // Counts only: post text and links stay out of the logs.
    console.log(JSON.stringify({
      event: 'scan_finished', userId, scanId, trigger, posts: posts.length, links: links.length,
      unchecked: unchecked.length, issues: issues.length, bufferCalls: ctx.bufferCalls, ms: Date.now() - started,
    }))
    return { scanId, postsSeen: posts.length, linksChecked: links.length - unchecked.length, unchecked, truncated, bufferCalls: ctx.bufferCalls, issues: await openIssues(userId) }
  } catch (err) {
    await query('UPDATE scans SET finished_at = now(), buffer_calls = $2, error = $3 WHERE id = $1', [scanId, ctx.bufferCalls, err.message])
      .catch(() => {})
    console.error(JSON.stringify({ event: 'scan_failed', userId, scanId, bufferCalls: ctx.bufferCalls, message: err.message }))
    throw err
  }
}
