import express from 'express'
import path from 'node:path'
import { HttpError, REDIRECT_URI, loginUnavailableReason, withCause } from './config.js'
import { readSession } from './session.js'
import { ACCOUNT_QUERY, buildAuthorizeUrl, createPkcePair, createState, graphqlWithToken } from './buffer.js'
import { csrfToken, requireCsrf } from './csrf.js'
import { SECURITY_HEADERS } from './headers.js'
import { applyFix, dismissIssue, recentActions, restoreIssue, reviewFix } from './fixes.js'
import { LOGIN_TTL_MS, countUse, networkOf } from './limits.js'
import { exchangeCodeForTokens } from './tokens.js'
import { connectUser, deleteUser, getConnectedUser } from './users.js'
import { hiddenIssues, latestScan, openIssues, runScan } from './scan.js'
import { cronAuthorized, lastWatchRun, markSeen, newIssueIds, runWatch, setWatch } from './watch.js'

const app = express()
app.disable('x-powered-by')

app.use((_req, res, next) => {
  for (const { key, value } of SECURITY_HEADERS) res.set(key, value)
  next()
})

app.use(express.json())

// Every route gets the session up front; routes that change it save explicitly.
app.use(async (req, res, next) => {
  try {
    req.session = await readSession(req, res)
    // What graphql() needs: whose token to use, and a counter for the calls.
    req.ctx = { userId: req.session.userId || null, bufferCalls: 0 }
    next()
  } catch (err) {
    next(err)
  }
})

// A sale page that ended and now bounces to the home page: the "soft 404"
// case. Real shops do this instead of returning 404. Registered before the
// static files, so it can't be shadowed by one.
app.get('/demo/shop/winter-sale', (_req, res) => res.redirect(301, '/'))

// `extensions` serves /demo/shop/midnight-runner from midnight-runner.html,
// matching Vercel's cleanUrls, so the demo links work the same in both places.
app.use(express.static(path.join(import.meta.dirname, '..', 'public'), { extensions: ['html'] }))

// Account data and authentication cookies must never be stored by a shared cache.
app.use(['/api', '/auth', '/callback'], (_req, res, next) => {
  res.set('Cache-Control', 'no-store, private')
  next()
})

// Lets a route throw HttpError and have it become a real response.
const wrap = (handler) => async (req, res, next) => {
  try {
    await handler(req, res)
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message })
    next(err)
  }
}

// Back to the landing page with what went wrong. Only a code travels in the
// address; public/connect-errors.js has the words. The detail goes to the log.
const connectFailed = (res, code) => res.redirect(`/?error=${code}`)

app.get('/auth/login', wrap(async (req, res) => {
  const unavailable = loginUnavailableReason(req.get('host'))
  if (unavailable) {
    console.warn(JSON.stringify({ event: 'login_unavailable', message: unavailable }))
    return connectFailed(res, REDIRECT_URI ? 'wrong_host' : 'disabled')
  }

  const { verifier, challenge } = createPkcePair()
  const state = createState()

  // Note the asymmetry: we keep the verifier and the state, and send out only
  // the challenge (the hash) and the state.
  req.session.pkce = { codeVerifier: verifier, state, startedAt: Date.now() }
  await req.session.save()

  res.redirect(buildAuthorizeUrl({ state, codeChallenge: challenge }))
}))

app.get('/callback', wrap(async (req, res) => {
  const { code, state, error } = req.query
  const pkce = req.session.pkce
  req.session.pkce = null   // one-time values — discard either way

  if (error) {
    await req.session.save()
    return connectFailed(res, error === 'access_denied' ? 'cancelled' : 'refused')
  }
  // CSRF check: only a callback this app started carries the state we stored.
  // A missing session and a mismatched state have different causes, so they get
  // different messages.
  if (!pkce) {
    await req.session.save()
    return res.status(403).send(
      'Session lost: this callback carries no record of the login that started it. ' +
        'Usually the server restarted between Connect and coming back here (a SESSION_SECRET that changes ' +
        'invalidates every session cookie), or the flow started on a different origin than ' +
        `${REDIRECT_URI} — localhost and 127.0.0.1 are separate cookie origins. Start again from the connect screen.`,
    )
  }
  if (state !== pkce.state) {
    await req.session.save()
    return res.status(403).send('Invalid state parameter: this callback did not come from a login this app started.')
  }

  // Everything past here calls Buffer, for someone who hasn't signed in. The
  // values above came out of a cookie, and a cookie can be sent again after we
  // clear it, so the database remembers which logins are used up, and how many
  // one network has tried.
  if (!(Date.now() - pkce.startedAt < LOGIN_TTL_MS) || typeof code !== 'string' || await countUse('state', pkce.state)) {
    return connectFailed(res, 'expired')
  }
  if (await countUse('connect', networkOf(req))) return connectFailed(res, 'busy')

  let tokens
  try {
    // The code is short-lived, so exchange it immediately.
    tokens = await exchangeCodeForTokens({ code, codeVerifier: pkce.codeVerifier })
  } catch (err) {
    // As in graphql(): "fetch failed" hides the network reason on err.cause.
    const reason = [err.message, err.cause?.code || err.cause?.message].filter(Boolean).join(': ')
    console.error(JSON.stringify({ event: 'oauth_token_exchange_failed', code: err.oauthError, message: reason }))
    await req.session.save()
    return connectFailed(res, 'exchange')
  }

  // The one Buffer call a connect costs: who is this, and which organizations?
  // The answer is kept on the user row, so page loads don't ask again.
  let userId
  try {
    const { account } = await graphqlWithToken(req.ctx, tokens.accessToken, ACCOUNT_QUERY)
    userId = await connectUser(account, tokens)
  } catch (err) {
    console.error(JSON.stringify({ event: 'connect_user_failed', message: err.message }))
    await req.session.save()
    return connectFailed(res, 'save')
  }

  // The cookie carries only the id. The tokens stay encrypted in the database.
  req.session.userId = userId
  await req.session.save()
  res.redirect('/')
}))

// Disconnect deletes everything we hold about the user, the grant included.
app.post('/auth/logout', requireCsrf, wrap(async (req, res) => {
  if (req.session.userId) await deleteUser(req.session.userId)
  await req.session.destroy()
  res.json({ connected: false })
}))

app.get('/api/session', wrap(async (req, res) => {
  // redirectUri is echoed back for debugging: curl this endpoint to see the
  // exact callback the app will send, rather than guessing from Buffer's
  // generic error page.
  const user = req.session.userId ? await getConnectedUser(req.session.userId) : null
  if (!user) {
    // The grant is gone (failed refresh, a 401, or never connected), so the
    // cookie's user id is no use either.
    const reconnect = Boolean(req.session.userId)
    if (reconnect) {
      req.session.userId = null
      await req.session.save()
    }
    return res.json({ connected: false, reconnect, redirectUri: REDIRECT_URI })
  }

  // The page sends this back on every change (lib/csrf.js).
  if (!req.session.csrf) {
    csrfToken(req.session)
    await req.session.save()
  }

  // Answered from the database: loading the page costs no Buffer call.
  res.json({
    connected: true,
    csrfToken: req.session.csrf,
    account: { id: user.buffer_account_id, email: user.email, name: user.name, organizations: user.organizations },
    scope: user.scope,
    redirectUri: REDIRECT_URI,
    connectedAt: user.connected_at.getTime(),
  })
}))

const signedIn = (req) => {
  if (!req.session.userId) throw new HttpError(401, 'Not connected to Buffer')
  return req.session.userId
}

// Scan the queue: 1–3 Buffer calls, plus a visit to every linked page.
// POST because it writes (scans, issues) and spends quota; the CSRF token and
// the SameSite=Lax cookie keep another site from starting one.
app.post('/api/scan', requireCsrf, wrap(async (req, res) => {
  const userId = signedIn(req)
  const scan = await runScan(userId)
  res.json({ scanned: { postsSeen: scan.postsSeen, bufferCalls: scan.bufferCalls }, ...(await dashboard(userId)) })
}))

// Everything the dashboard shows, from the database. Costs no Buffer call.
// Every response stamps the visit (lib/watch.js); only the page load
// (`visit`) says which problems turned up since the one before.
async function dashboard(userId, { visit = false } = {}) {
  const [scan, issues, actions, seen, lastWatch] = await Promise.all([
    latestScan(userId), openIssues(userId), recentActions(userId), markSeen(userId), lastWatchRun(userId),
  ])
  const hidden = await hiddenIssues(userId, scan?.snapshot)
  return {
    scan: scan && {
      id: scan.id,
      trigger: scan.trigger,
      finishedAt: scan.finished_at,
      postsSeen: scan.posts_seen,
      bufferCalls: scan.buffer_calls,
      linksChecked: scan.snapshot?.linksChecked ?? null,
      unchecked: scan.snapshot?.unchecked ?? [],
      truncated: Boolean(scan.snapshot?.truncated),
    },
    channels: scan?.snapshot?.channels ?? [],
    posts: scan?.snapshot?.posts ?? [],
    issues,
    hidden,
    actions,
    watch: { enabled: seen.watchEnabled, lastRunAt: lastWatch },
    newIssueIds: visit ? newIssueIds(issues, seen.since) : [],
  }
}

app.get('/api/dashboard', wrap(async (req, res) => {
  res.json(await dashboard(signedIn(req), { visit: true }))
}))

// Watch mode on or off. Costs no Buffer call until the next daily run.
app.post('/api/watch', requireCsrf, wrap(async (req, res) => {
  const enabled = await setWatch(signedIn(req), req.body?.enabled)
  if (enabled == null) throw new HttpError(400, 'Send { "enabled": true } or { "enabled": false }.')
  res.json({ watch: { enabled } })
}))

// The daily run, called by Vercel Cron (vercel.json). GET because that's what
// Vercel sends; the bearer secret is the only way in, and the answer holds
// counts only. Locally: curl -k -H "Authorization: Bearer $CRON_SECRET" https://localhost:3000/api/cron/watch
app.get('/api/cron/watch', wrap(async (req, res) => {
  if (!cronAuthorized(req.get('Authorization'))) throw new HttpError(401, 'Not authorized')
  res.json(await runWatch())
}))

// Step 1 of a fix: read the post fresh (1 Buffer call) and say what can change.
app.post('/api/issues/:id/review', requireCsrf, wrap(async (req, res) => {
  res.json(await reviewFix(signedIn(req), req.params.id))
}))

// Step 2: apply the reviewed fix (1 call; park as Idea: 2). Only the action,
// the sealed review and the one changed value are read from the body.
app.post('/api/issues/:id/fix', requireCsrf, wrap(async (req, res) => {
  const userId = signedIn(req)
  const { action, review, text, dueLocal } = req.body || {}
  const result = await applyFix(userId, req.params.id, { action, review, text, dueLocal })
  res.json({ result, ...(await dashboard(userId)) })
}))

app.post('/api/issues/:id/dismiss', requireCsrf, wrap(async (req, res) => {
  const userId = signedIn(req)
  const result = await dismissIssue(userId, req.params.id)
  res.json({ result, ...(await dashboard(userId)) })
}))

// Bring back a problem hidden by mistake. Costs no Buffer call.
app.post('/api/issues/:id/restore', requireCsrf, wrap(async (req, res) => {
  const userId = signedIn(req)
  const result = await restoreIssue(userId, req.params.id)
  res.json({ result, ...(await dashboard(userId)) })
}))

// A page nobody can find gets a real page, with a 404 status. API callers keep
// the plain response: they read the status, not a web page.
app.use((req, res, next) => {
  if (req.method !== 'GET' || req.path.startsWith('/api/') || !req.accepts('html')) return next()
  res.status(404).sendFile(path.join(import.meta.dirname, '..', 'public', '404.html'))
})

// Misconfiguration (a missing SESSION_SECRET, for instance) should read as a
// clear message instead of an opaque platform 500.
app.use((err, _req, res, next) => {
  // Too late for a clean response; let Express close the connection.
  if (res.headersSent) return next(err)
  // A body we couldn't read (bad JSON, too large) is the caller's mistake.
  if (err.status >= 400 && err.status < 500) return res.status(err.status).json({ error: 'That request could not be read.' })
  console.error(JSON.stringify({ event: 'unhandled_request_error', name: err.name, message: err.message, cause: err.cause?.code || err.cause?.message }))
  res.status(500).json({ error: withCause('Something went wrong. Please try again.', err.message) })
})

export default app
