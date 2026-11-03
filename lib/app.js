import express from 'express'
import path from 'node:path'
import { HttpError, REDIRECT_URI, loginUnavailableReason, withCause } from './config.js'
import { readSession } from './session.js'
import {
  ACCOUNT_QUERY,
  CHANNELS_QUERY,
  CREATE_POST,
  buildAuthorizeUrl,
  buildPostInput,
  createPkcePair,
  createState,
  graphql,
  graphqlWithToken,
} from './buffer.js'
import { exchangeCodeForTokens } from './tokens.js'
import { connectUser, deleteUser, getConnectedUser } from './users.js'
import { openIssues, runScan } from './scan.js'

const app = express()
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

app.get('/auth/login', wrap(async (req, res) => {
  const unavailable = loginUnavailableReason(req.get('host'))
  if (unavailable) return res.redirect(`/?error=${encodeURIComponent(unavailable)}`)

  const { verifier, challenge } = createPkcePair()
  const state = createState()

  // Note the asymmetry: we keep the verifier and the state, and send out only
  // the challenge (the hash) and the state.
  req.session.pkce = { codeVerifier: verifier, state }
  await req.session.save()

  res.redirect(buildAuthorizeUrl({ state, codeChallenge: challenge }))
}))

app.get('/callback', wrap(async (req, res) => {
  const { code, state, error, error_description: description } = req.query
  const pkce = req.session.pkce
  req.session.pkce = null   // one-time values — discard either way

  if (error) {
    await req.session.save()
    return res.redirect(`/?error=${encodeURIComponent(description || error)}`)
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

  let tokens
  try {
    // The code is short-lived, so exchange it immediately.
    tokens = await exchangeCodeForTokens({ code, codeVerifier: pkce.codeVerifier })
  } catch (err) {
    // As in graphql(): "fetch failed" hides the network reason on err.cause.
    const reason = [err.message, err.cause?.code || err.cause?.message].filter(Boolean).join(': ')
    console.error(JSON.stringify({ event: 'oauth_token_exchange_failed', code: err.oauthError, message: reason }))
    await req.session.save()
    const message = withCause('Buffer could not complete the connection. Check your client configuration.', reason)
    return res.redirect(`/?error=${encodeURIComponent(message)}`)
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
    const message = withCause('Connected to Buffer, but could not save the connection. Please try again.', err.message)
    return res.redirect(`/?error=${encodeURIComponent(message)}`)
  }

  // The cookie carries only the id. The tokens stay encrypted in the database.
  req.session.userId = userId
  await req.session.save()
  res.redirect('/')
}))

// Disconnect deletes everything we hold about the user, the grant included.
app.post('/auth/logout', wrap(async (req, res) => {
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
    if (req.session.userId) {
      req.session.userId = null
      await req.session.save()
    }
    return res.json({ connected: false, redirectUri: REDIRECT_URI })
  }

  // Answered from the database: loading the page costs no Buffer call.
  res.json({
    connected: true,
    account: { id: user.buffer_account_id, email: user.email, name: user.name, organizations: user.organizations },
    scope: user.scope,
    redirectUri: REDIRECT_URI,
    connectedAt: user.connected_at.getTime(),
  })
}))

app.get('/api/channels', wrap(async (req, res) => {
  const organizationId = req.query.organizationId
  if (!organizationId) throw new HttpError(400, 'organizationId is required')

  const data = await graphql(req.ctx, CHANNELS_QUERY, { organizationId })
  res.json({ channels: data.channels.filter((c) => !c.isDisconnected) })
}))

// Scan the queue: 1–3 Buffer calls, plus a visit to every linked page.
// POST because it writes (scans, issues) and spends quota. The SameSite=Lax
// session cookie isn't sent on a cross-site POST, so another site can't
// trigger a scan for a signed-in user.
app.post('/api/scan', wrap(async (req, res) => {
  if (!req.session.userId) throw new HttpError(401, 'Not connected to Buffer')
  res.json(await runScan(req.session.userId))
}))

// The open issues from the last scan. Costs no Buffer call.
app.get('/api/issues', wrap(async (req, res) => {
  if (!req.session.userId) throw new HttpError(401, 'Not connected to Buffer')
  res.json({ issues: await openIssues(req.session.userId) })
}))

// The one feature: add a post to a channel's queue.
app.post('/api/posts', wrap(async (req, res) => {
  const { channelId, organizationId, text, mediaUrl } = req.body || {}
  if (!channelId) throw new HttpError(400, 'channelId is required')
  if (!organizationId) throw new HttpError(400, 'organizationId is required')
  if (!text?.trim()) throw new HttpError(400, 'text is required')
  // Buffer fetches the file when the post publishes, so the URL has to be
  // public and served over https.
  if (mediaUrl?.trim() && !/^https:\/\//i.test(mediaUrl.trim())) {
    throw new HttpError(400, 'mediaUrl must be a public https URL')
  }

  // `service` controls required metadata, so do not trust it from the browser.
  const channels = (await graphql(req.ctx, CHANNELS_QUERY, { organizationId })).channels
  const channel = channels.find((candidate) => candidate.id === channelId && !candidate.isDisconnected)
  if (!channel) throw new HttpError(400, 'Select a connected channel in the chosen organization')

  const result = (await graphql(req.ctx, CREATE_POST, {
    input: buildPostInput({
      channelId,
      service: channel.service,
      text: text.trim(),
      mediaUrl: mediaUrl?.trim() || null,
    }),
  })).createPost

  // A typed error comes back as data, not as a thrown exception — the union
  // member tells us the operation failed even though the request succeeded.
  if (!result?.post) {
    console.warn(JSON.stringify({ event: 'buffer_post_rejected', message: result?.message }))
    // The union's error member carries Buffer's own reason — too long for the
    // network, channel not found, limit reached — which is what a builder needs.
    throw new HttpError(400, withCause('Buffer could not create that draft.', result?.message))
  }

  res.json({ post: result.post })
}))

// Misconfiguration (a missing SESSION_SECRET, for instance) should read as a
// clear message instead of an opaque platform 500.
app.use((err, _req, res, next) => {
  // Too late for a clean response; let Express close the connection.
  if (res.headersSent) return next(err)
  console.error(JSON.stringify({ event: 'unhandled_request_error', name: err.name, message: err.message, cause: err.cause?.code || err.cause?.message }))
  res.status(500).json({ error: withCause('Something went wrong. Please try again.', err.message) })
})

export default app
