// A scan: read the queue from Buffer (1 call, at most 3), open every link in
// it, run the checks, and save what they find. Linked pages cost no Buffer
// quota. See docs/DESIGN.md and docs/decisions/0003.
import { HttpError } from './config.js'
import { graphql as bufferGraphql } from './buffer.js'
import { linksIn, runChecks } from './checks/index.js'
import { query, transaction } from './db.js'
import { fetchPage as realFetchPage } from './fetchPage.js'
import { quotaWaitSeconds } from './quota.js'
import { getConnectedUser } from './users.js'

const MAX_PAGES = 3          // 300 posts. A free plan holds 10 per channel.
const CONCURRENCY = 8        // pages fetched at once
const FETCH_BUDGET_MS = 15_000 // stop starting new fetches after this; the function has 30s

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
  return { channels: data.channels ?? [], posts, truncated: Boolean(pageInfo?.hasNextPage) }
}

// Fetches each link once, 8 at a time. Links not started before the budget
// runs out are left out of the map; the scan reports them as unchecked.
export async function fetchAll(links, fetchPage = realFetchPage, { concurrency = CONCURRENCY, budgetMs = FETCH_BUDGET_MS } = {}) {
  const pages = new Map()
  const deadline = Date.now() + budgetMs
  let next = 0
  async function worker() {
    while (next < links.length && Date.now() < deadline) {
      const link = links[next++]
      pages.set(link, await fetchPage(link))
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, links.length) }, worker))
  return pages
}

// Why a link produced no verdict. Not an issue, so the user isn't alarmed,
// but the dashboard says "couldn't check" rather than implying all is well.
function uncheckedReason(page) {
  if (!page) return 'Ran out of time before checking it'
  if (['blocked', 'invalid_url'].includes(page.error?.code)) return page.error.message
  if ([401, 403, 429].includes(page.status)) return `The site turned our checker away (${page.status})`
  return null
}

/* --------------------------------------------------------------- storage */

// One scan per user at a time: a double click must not spend the quota twice.
// The user row lock makes "is one running?" and "start one" a single step.
async function startScan(userId, trigger) {
  return transaction(async (client) => {
    await client.query('SELECT 1 FROM users WHERE id = $1 FOR UPDATE', [userId])
    const { rows: [running] } = await client.query(
      `SELECT id FROM scans WHERE user_id = $1 AND finished_at IS NULL AND started_at > now() - interval '2 minutes'`,
      [userId],
    )
    if (running) throw new HttpError(409, 'A scan is already running. It takes a few seconds.')
    const { rows: [scan] } = await client.query('INSERT INTO scans (user_id, trigger) VALUES ($1, $2) RETURNING id', [userId, trigger])
    return scan.id
  })
}

// Upserts this scan's issues. A dismissed issue stays dismissed when it comes
// back. Open issues this scan didn't raise are marked fixed: the user (or a
// fix) dealt with them, or the post is gone. Except posts whose link we
// couldn't check this time: no evidence either way, so they stay as they were.
export async function saveIssues(userId, scanId, issues, uncheckedPostIds = []) {
  const rows = issues.map((found) => ({
    post_id: found.postId ?? `channel:${found.channelId}`,
    channel_id: found.channelId,
    kind: found.kind,
    severity: found.severity,
    title: found.title,
    evidence: found.evidence,
  }))
  await transaction(async (client) => {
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
    await client.query(
      `UPDATE issues SET status = 'fixed', updated_at = now()
        WHERE user_id = $1 AND status = 'open' AND scan_id <> $2 AND NOT (post_id = ANY($3::text[]))`,
      [userId, scanId, uncheckedPostIds],
    )
  })
}

export async function openIssues(userId) {
  const { rows } = await query(
    `SELECT id, post_id, channel_id, kind, severity, title, evidence, updated_at
       FROM issues WHERE user_id = $1 AND status = 'open'
      ORDER BY (severity = 'error') DESC, updated_at DESC`,
    [userId],
  )
  return rows
}

/* ------------------------------------------------------------------ scan */

// deps lets the tests stand in for Buffer and the web; nothing else passes it.
export async function runScan(userId, { trigger = 'manual', graphql = bufferGraphql, fetchPage = realFetchPage } = {}) {
  const user = await getConnectedUser(userId)
  if (!user) throw new HttpError(401, 'Not connected to Buffer. Connect again to continue.')
  if (!user.organization_id) throw new HttpError(400, 'Your Buffer account has no organization to scan.')

  const wait = await quotaWaitSeconds()
  if (wait) throw new HttpError(429, `Buffer's API limit for Queue Guard is nearly used up. Try again in ${Math.ceil(wait / 60)} min.`)

  const scanId = await startScan(userId, trigger)
  const ctx = { userId, bufferCalls: 0 }
  const started = Date.now()
  try {
    const { channels, posts, truncated } = await readQueue(ctx, user.organization_id, graphql)
    const links = [...new Set(posts.filter((post) => post.status !== 'error').flatMap((post) => linksIn(post.text)))]
    const pages = await fetchAll(links, fetchPage)

    const unchecked = links.map((url) => ({ url, reason: uncheckedReason(pages.get(url)) })).filter((link) => link.reason)
    const uncheckedUrls = new Set(unchecked.map((link) => link.url))
    const uncheckedPostIds = posts.filter((post) => linksIn(post.text).some((link) => uncheckedUrls.has(link))).map((post) => post.id)

    const issues = runChecks({ posts, channels, pages })
    await saveIssues(userId, scanId, issues, uncheckedPostIds)
    await query('UPDATE scans SET finished_at = now(), posts_seen = $2, buffer_calls = $3 WHERE id = $1', [scanId, posts.length, ctx.bufferCalls])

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
