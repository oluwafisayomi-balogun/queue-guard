// How often one person may do the things that spend Buffer's API quota, which
// every user of this app shares. The counts are kept apart from the user row
// on purpose: disconnecting deletes that row and everything under it, and a
// limit that went with it could be reset by disconnecting and connecting again.
import crypto from 'node:crypto'
import net from 'node:net'
import { HttpError, SESSION_SECRET } from './config.js'
import { query } from './db.js'
import { waitLabel } from './quota.js'

const WINDOW_MINUTES = 15

const LIMITS = {
  // Plenty for a demo, and one person pressing Scan can't spend it all.
  scan: { max: 6, done: 'scans' },
  // Opening a fix reads the post from Buffer. Enough to work through a
  // free plan's whole queue.
  review: { max: 20, done: 'fixes opened' },
  // Logins finished from one network. An office can share an address.
  connect: { max: 10 },
  // A login's state value works once. lib/app.js refuses a login older than
  // the window, so a state can't come back after its count is deleted.
  state: { max: 1 },
}
export const LOGIN_TTL_MS = WINDOW_MINUTES * 60_000

// Who is being counted is stored as a keyed hash, never as the account id or
// the IP address itself.
const keyFor = (action, who) =>
  crypto.createHmac('sha256', SESSION_SECRET).update(`${action}:${who}`).digest('base64url')

// Counts one use. Returns 0 to go ahead, or the seconds to wait. One statement,
// so two requests at the same moment can't both take the last place. `db` is a
// transaction's client, or the pool when there is none.
export async function countUse(action, who, db = { query }) {
  const { max } = LIMITS[action]
  const { rows: [row] } = await db.query(
    `INSERT INTO call_limits AS l (key, uses, resets_at) VALUES ($1, 1, now() + make_interval(mins => $2))
     ON CONFLICT (key) DO UPDATE SET
       uses = CASE WHEN l.resets_at <= now() THEN 1 ELSE LEAST(l.uses, $3) + 1 END,
       resets_at = CASE WHEN l.resets_at <= now() THEN EXCLUDED.resets_at ELSE l.resets_at END
     RETURNING uses, CEIL(EXTRACT(EPOCH FROM resets_at - now()))::int AS wait`,
    [keyFor(action, who), WINDOW_MINUTES, max],
  )
  return row.uses > max ? Math.max(1, row.wait) : 0
}

// The same, for a signed-in user: refuses with a message that says when to try
// again. `accountId` is the Buffer account id, which outlives a disconnect.
export async function limitUser(action, accountId, db) {
  const wait = await countUse(action, accountId, db)
  const { max, done } = LIMITS[action]
  if (wait) throw new HttpError(429, `That's ${max} ${done} in ${WINDOW_MINUTES} minutes, and Buffer's API is shared. Try again in ${waitLabel(wait)}.`)
}

// Called by the daily run. A window that has ended counts for nothing.
export async function deleteExpiredLimits() {
  await query('DELETE FROM call_limits WHERE resets_at <= now()')
}

// The network a request came from. Vercel sets x-forwarded-for itself and
// replaces what the visitor sent; anywhere else a visitor could write the
// header, so only the connection's own address counts. An IPv6 customer owns a
// whole /64, so they are counted by its first four groups.
export function networkOf(req, onVercel = Boolean(process.env.VERCEL_ENV)) {
  const forwarded = onVercel ? req.get('x-forwarded-for')?.split(',').pop().trim() : null
  const ip = (forwarded || req.socket.remoteAddress || '').replace(/^::ffff:(?=\d+\.)/i, '')
  if (net.isIP(ip) !== 6) return ip
  const [head, tail] = ip.split('::').map((half) => (half ? half.split(':') : []))
  const groups = tail ? [...head, ...Array(Math.max(0, 8 - head.length - tail.length)).fill('0'), ...tail] : head
  return groups.slice(0, 4).map((group) => parseInt(group, 16).toString(16)).join(':')
}
