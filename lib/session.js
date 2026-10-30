// Sessions live in a cookie sealed by iron-session, not in server memory: a
// serverless deploy gets a fresh process per invocation, so an in-memory store
// would lose the PKCE verifier between /auth/login and /callback.
//
// The cookie holds two things: the one-time PKCE values during login, and the
// user's id after it. Never tokens: those are encrypted in Postgres
// (lib/tokens.js), where the daily cron can use them too.
import { getIronSession } from 'iron-session'
import { SESSION_SECRET } from './config.js'

const options = {
  password: SESSION_SECRET,
  cookieName: 'bsess',
  // How long the browser stays signed in. The Buffer grant itself lives in
  // the database and outlasts this.
  ttl: 30 * 24 * 60 * 60,
  cookieOptions: {
    httpOnly: true,   // out of reach of JavaScript
    secure: true,     // HTTPS only — we run TLS locally too
    sameSite: 'lax',  // fine: our callback is a plain top-level GET
    path: '/',
  },
}

// Returns the session for this request. Mutate it, then `await session.save()`
// to write the cookie back; `await session.destroy()` clears it.
export function readSession(req, res) {
  return getIronSession(req, res, options)
}
