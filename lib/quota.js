// Buffer's quota is shared by every user of this app client, judges included,
// so we keep the latest count it reports. Watch mode reads it before each run
// and skips the run when quota is low. See docs/decisions/0003.
import { CLIENT_ID, HttpError } from './config.js'
import { query } from './db.js'

// Reads `key=<number>` out of a structured header value.
function field(header, key) {
  const match = header?.match(new RegExp(`(?:^|[\\s,;])${key}=(\\d+)`))
  return match ? Number(match[1]) : null
}

// Splits a header into its named windows: '"110-in-15min"; r=106, …' →
// Map { '110-in-15min' → '"110-in-15min"; r=106' }.
function windows(header) {
  const byName = new Map()
  for (const part of header?.split(',') ?? []) {
    byName.set(part.match(/"([^"]*)"/)?.[1] ?? '', part)
  }
  return byName
}

const shareLeft = (window) => (window.limit ? window.remaining / window.limit : 1)

// Buffer reports three windows in every response (seen Oct 30):
//   RateLimit:        "110-in-15min"; r=106; t=791, "525-in-1day"; r=503; t=13210, "15100-in-30days"; …
//   RateLimit-Policy: "110-in-15min"; q=110; w=900; pk=…, "525-in-1day"; q=525; w=86400; …, …
// A call is refused when any one of them runs out, so we keep the tightest:
// the window with the smallest share left.
export function parseRateLimit(rateLimit, policy) {
  if (!rateLimit) return null
  const policies = windows(policy)
  const all = [...windows(rateLimit)].map(([name, part]) => ({
    name,
    remaining: field(part, 'r'),
    resetSeconds: field(part, 't'),
    limit: field(policies.get(name), 'q'),
    windowSeconds: field(policies.get(name), 'w'),
  }))
  return all.sort((a, b) => shareLeft(a) - shareLeft(b))[0]
}

// Called after every Buffer response. A failure here is logged, never thrown:
// losing one quota reading must not fail the user's request.
export async function recordQuota(headers) {
  const rateLimit = headers.get('RateLimit')
  const policy = headers.get('RateLimit-Policy')
  const parsed = parseRateLimit(rateLimit, policy)
  if (!parsed) return

  try {
    await query(
      `INSERT INTO quota (client_id, remaining, quota_limit, window_seconds, reset_at, raw, updated_at)
       VALUES ($1, $2, $3, $4, now() + make_interval(secs => $5), $6, now())
       ON CONFLICT (client_id) DO UPDATE SET
         remaining = EXCLUDED.remaining, quota_limit = EXCLUDED.quota_limit,
         window_seconds = EXCLUDED.window_seconds, reset_at = EXCLUDED.reset_at,
         raw = EXCLUDED.raw, updated_at = now()`,
      [CLIENT_ID, parsed.remaining, parsed.limit, parsed.windowSeconds, parsed.resetSeconds ?? 0, [rateLimit, policy].filter(Boolean).join(' | ')],
    )
  } catch (err) {
    console.warn(JSON.stringify({ event: 'quota_record_failed', message: err.message }))
  }
}

// Seconds to wait before spending more quota, or 0 to go ahead. Below 10% of
// the tightest window (and never fewer than 3 calls, a whole scan's worth) we
// stop: the quota is shared by every user and judge of this client.
export async function quotaWaitSeconds() {
  const { rows: [row] } = await query(
    `SELECT remaining, quota_limit, GREATEST(0, EXTRACT(EPOCH FROM reset_at - now()))::int AS wait
       FROM quota WHERE client_id = $1`,
    [CLIENT_ID],
  )
  if (!row || row.remaining == null || row.wait === 0) return 0
  const floor = Math.max(3, Math.ceil((row.quota_limit ?? 0) * 0.1))
  return row.remaining < floor ? row.wait : 0
}

// 90 seconds → "2 min"; the daily window can be hours away.
export function waitLabel(seconds) {
  const minutes = Math.ceil(seconds / 60)
  return minutes < 60 ? `${minutes} min` : `about ${Math.ceil(minutes / 60)} h`
}

// Called before spending quota on someone's behalf. Nothing has been sent.
export async function guardQuota() {
  const wait = await quotaWaitSeconds()
  if (wait) throw new HttpError(429, `Buffer's API limit for Queue Guard is nearly used up. Try again in ${waitLabel(wait)}.`)
}
