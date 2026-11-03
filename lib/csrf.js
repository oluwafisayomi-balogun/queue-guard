// A per-session CSRF token for the routes that change things. SameSite=Lax
// already keeps the cookie off cross-site POSTs; this is the second lock, for
// the browsers and edge cases where Lax isn't enough. The token lives in the
// sealed session cookie and the page sends it back in a header, which a page
// on another site can neither read nor set.
import crypto from 'node:crypto'

export function csrfToken(session) {
  if (!session.csrf) session.csrf = crypto.randomBytes(24).toString('base64url')
  return session.csrf
}

export function csrfMatches(expected, sent) {
  if (typeof expected !== 'string' || typeof sent !== 'string') return false
  const a = Buffer.from(expected)
  const b = Buffer.from(sent)
  return a.length === b.length && crypto.timingSafeEqual(a, b)
}

export function requireCsrf(req, res, next) {
  if (csrfMatches(req.session?.csrf, req.get('X-CSRF-Token'))) return next()
  res.status(403).json({ error: 'Your session has changed since this page loaded. Reload the page and try again.' })
}
