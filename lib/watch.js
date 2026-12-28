// Watch mode: once a day, Vercel Cron calls /api/cron/watch and we scan the
// queue of every user who opted in, so problems that appear while they're
// away are waiting for them next visit. Buffer has no webhooks, and we never
// poll: one scan per user per day, 1 Buffer call each, inside the quota
// guard.
import { CRON_SECRET } from './config.js'
import { csrfMatches } from './csrf.js'
import { query } from './db.js'
import { deleteExpiredPages } from './fetchPage.js'
import { deleteExpiredLimits } from './limits.js'
import { quotaWaitSeconds } from './quota.js'
import { runScan } from './scan.js'

// Vercel's Hobby cron fires once a day, somewhere inside the hour it's set
// for. "Not scanned in 20 hours" rather than 24 keeps a run that fires at
// 6:05 from skipping someone scanned at 6:50 the day before.
const SCANNED_WITHIN = '20 hours'
// Nobody reads the results of a user who stopped visiting; their daily call
// is quota the judges could use.
const VISITED_WITHIN = '14 days'

// The function has 30 seconds and one scan takes up to ~17 (15 s of page
// fetches, plus the Buffer call and saving). So: at most 6 users a run, 3 at
// a time, and no new scan starts after 8 seconds. Anyone left over is first
// in line tomorrow (oldest scan first).
const MAX_USERS = 6
const CONCURRENCY = 3
const START_BUDGET_MS = 8_000

// The cron's only credential. Timing-safe, and an unset secret matches nothing.
export function cronAuthorized(authorization, secret = CRON_SECRET) {
  if (!secret) return false
  return csrfMatches(`Bearer ${secret}`, authorization)
}

// Who the daily run should scan, longest-unscanned first. Only users with a
// grant (a tokens row) and an organization: anyone else would just fail.
export async function dueUsers(limit = MAX_USERS) {
  const { rows } = await query(
    `SELECT u.id
       FROM users u JOIN tokens t ON t.user_id = u.id
       LEFT JOIN LATERAL (SELECT max(started_at) AS last FROM scans s WHERE s.user_id = u.id) s ON true
      WHERE u.watch_enabled AND u.organization_id IS NOT NULL
        AND u.last_seen_at > now() - $2::interval
        AND (s.last IS NULL OR s.last < now() - $3::interval)
      ORDER BY s.last ASC NULLS FIRST, u.id
      LIMIT $1`,
    [limit, VISITED_WITHIN, SCANNED_WITHIN],
  )
  return rows.map((row) => row.id)
}

// Deletes what has expired. A failure is logged and left for tomorrow: it
// mustn't cost anyone their daily scan.
async function cleanUp() {
  for (const result of await Promise.allSettled([deleteExpiredPages(), deleteExpiredLimits()])) {
    if (result.status === 'rejected') console.warn(JSON.stringify({ event: 'cleanup_failed', message: result.reason.message }))
  }
}

// One daily run. Never retries: a scan that fails waits for tomorrow, and a
// quota refusal stops the whole run. `scan` lets the tests stand in for Buffer.
export async function runWatch({ scan = runScan, limit = MAX_USERS, concurrency = CONCURRENCY, startBudgetMs = START_BUDGET_MS } = {}) {
  const started = Date.now()
  const summary = { due: 0, scanned: 0, failed: 0, notStarted: 0, stoppedFor: null }
  const finish = () => {
    console.log(JSON.stringify({ event: 'watch_run', ...summary, ms: Date.now() - started }))
    return summary
  }

  // First, so a day with no quota or nobody due still cleans up.
  await cleanUp()

  // Low quota: skip the run before spending anything, even a database scan
  // of who's due. Tomorrow's run tries again.
  if (await quotaWaitSeconds()) {
    summary.stoppedFor = 'quota'
    return finish()
  }

  const queue = await dueUsers(limit)
  summary.due = queue.length
  let next = 0
  async function worker() {
    while (next < queue.length && !summary.stoppedFor) {
      if (Date.now() - started > startBudgetMs) {
        summary.stoppedFor = 'time'
        break
      }
      const userId = queue[next++]
      try {
        await scan(userId, { trigger: 'cron' })
        summary.scanned++
      } catch (err) {
        // runScan has already logged it and recorded it on the scan row.
        summary.failed++
        console.warn(JSON.stringify({ event: 'watch_scan_failed', userId, status: err.status ?? null, message: err.message }))
        if (err.status === 429) summary.stoppedFor = 'quota'
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, queue.length) }, worker))
  summary.notStarted = queue.length - next
  return finish()
}

/* ------------------------------------------------------------ the toggle */

export async function setWatch(userId, enabled) {
  if (typeof enabled !== 'boolean') return null
  // Stamping the visit too: turning it on is a visit, and a user who has
  // never loaded the dashboard since last_seen_at existed would otherwise
  // never be due.
  const { rows: [user] } = await query(
    'UPDATE users SET watch_enabled = $2, last_seen_at = now() WHERE id = $1 RETURNING watch_enabled',
    [userId, enabled],
  )
  return user ? user.watch_enabled : null
}

/* ------------------------------------------------- new since last visit */

// Called whenever the dashboard is sent. Stamps this visit and returns the
// one before it. Every dashboard response stamps it (after a scan, a fix, a
// dismiss), so problems the user raised themselves are never "new"; only
// what turned up while they were away is.
export async function markSeen(userId) {
  const { rows: [row] } = await query(
    `UPDATE users u SET last_seen_at = now()
       FROM (SELECT last_seen_at FROM users WHERE id = $1) old
      WHERE u.id = $1
      RETURNING old.last_seen_at AS since, u.watch_enabled`,
    [userId],
  )
  return { since: row?.since ?? null, watchEnabled: Boolean(row?.watch_enabled) }
}

// Open issues first raised after the last visit. A first visit has nothing
// to compare against, so nothing is new.
export function newIssueIds(issues, since) {
  if (!since) return []
  return issues.filter((issue) => new Date(issue.created_at) > new Date(since)).map((issue) => issue.id)
}

// When the daily check last finished, for the "daily check on" line.
export async function lastWatchRun(userId) {
  const { rows: [row] } = await query(
    `SELECT max(finished_at) AS at FROM scans WHERE user_id = $1 AND trigger = 'cron' AND error IS NULL`,
    [userId],
  )
  return row?.at ?? null
}
