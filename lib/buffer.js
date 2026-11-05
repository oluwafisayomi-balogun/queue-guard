import crypto from 'node:crypto'
import { API_URL, AUTH_URL, CLIENT_ID, HttpError, REDIRECT_URI, SCOPES, withCause } from './config.js'
import { recordQuota, waitLabel } from './quota.js'
import { deleteTokens, withAccessToken } from './tokens.js'

/* ------------------------------------------------------------- oauth flow */

// The verifier is the secret. Its SHA-256 digest is the challenge, and only the
// challenge is ever sent to Buffer — the verifier stays on this server until
// the token exchange, which is what makes a stolen authorization code useless.
export function createPkcePair() {
  const verifier = crypto.randomBytes(32).toString('base64url')
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url')
  return { verifier, challenge }
}

// Random value echoed back by Buffer on the callback. If it doesn't match what
// we handed out, the callback didn't come from a flow we started.
export function createState() {
  return crypto.randomBytes(16).toString('base64url')
}

export function buildAuthorizeUrl({ state, codeChallenge }) {
  const url = new URL(AUTH_URL)
  url.search = new URLSearchParams({
    client_id: CLIENT_ID,
    redirect_uri: REDIRECT_URI,
    response_type: 'code',          // selects the Authorization Code flow
    scope: SCOPES,                  // space-separated
    state,
    code_challenge: codeChallenge,  // the hash — never the verifier
    code_challenge_method: 'S256',  // tells Buffer the challenge is a SHA-256 hash
    prompt: 'consent',
  }).toString()
  return url.toString()
}

/* --------------------------------------------------------------- graphql */
// Everything the app reads or writes goes through one GraphQL endpoint at
// https://api.buffer.com, with the access token in an Authorization header.

// Rate limits are per client, so every user of this app shares one quota. A
// well-behaved client reads Retry-After and backs off rather than hammering.
const MAX_BACKOFF_SECONDS = 5

// Error codes that mean Buffer turned the request away before doing anything.
const REFUSED_BEFORE_RUNNING = new Set(['GRAPHQL_PARSE_FAILED', 'GRAPHQL_VALIDATION_FAILED', 'NOT_FOUND', 'UNAUTHORIZED', 'FORBIDDEN'])

// ctx is { userId, bufferCalls } for one request or one scan. bufferCalls
// counts every call we make to Buffer, so a scan can report what it cost.
export function graphql(ctx, query, variables) {
  return withAccessToken(ctx.userId, (token) => graphqlWithToken(ctx, token, query, variables))
}

// Only the OAuth callback calls this directly: its token was issued a moment
// ago, so it can't need a refresh, and there is no user row to lock yet.
// Everything else goes through graphql() above.
export async function graphqlWithToken(ctx, token, query, variables, { backedOff = false } = {}) {
  ctx.bufferCalls = (ctx.bufferCalls || 0) + 1
  let res
  try {
    res = await fetch(API_URL, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ query, variables }),
    })
  } catch (err) {
    // "fetch failed" alone says nothing; the network reason (DNS, timeout,
    // refused, TLS) is on err.cause, and it's what tells you where to look.
    const reason = err.cause?.code || err.cause?.message || err.message
    console.error(JSON.stringify({ event: 'buffer_api_unreachable', reason }))
    // The request may have reached Buffer before the connection failed, so
    // for a write we can't say whether it happened.
    throw Object.assign(
      new HttpError(502, withCause('Could not reach Buffer. Check your connection and try again.', reason)),
      { outcomeUnknown: true },
    )
  }
  await recordQuota(res.headers)
  const json = await res.json().catch(() => null)

  if (res.status === 401) {
    // The user revoked us, or the grant is gone. Forget it; they reconnect.
    if (ctx.userId) await deleteTokens(ctx.userId)
    throw new HttpError(401, 'Buffer ended this connection. Connect again to continue.')
  }

  if (res.status === 429) {
    const retryAfter = Number(res.headers.get('Retry-After')) || 0
    // Wait out a short reset once. A long one is not worth holding a request
    // open for — serverless functions bill wall-clock time and time out — so
    // it is reported instead, with the wait the API asked for.
    if (!backedOff && retryAfter > 0 && retryAfter <= MAX_BACKOFF_SECONDS) {
      await new Promise((resolve) => setTimeout(resolve, retryAfter * 1000))
      return graphqlWithToken(ctx, token, query, variables, { backedOff: true })
    }
    throw new HttpError(429, `Buffer is busy. Try again in ${retryAfter ? waitLabel(retryAfter) : 'a few minutes'}.`)
  }

  // A GraphQL request that fails still comes back as HTTP 200. The real status
  // is in the `errors` array, under extensions.code.
  if (!res.ok || json?.errors?.length) {
    const failure = json?.errors?.[0]
    const code = failure?.extensions?.code
    console.error(JSON.stringify({ event: 'buffer_api_error', status: res.status, code, message: failure?.message }))
    throw Object.assign(
      new HttpError(502, withCause(
        'Buffer could not complete the request. Please try again.',
        [code, failure?.message].filter(Boolean).join(': ') || `HTTP ${res.status}`,
      )),
      // code lets a caller tell "no such post" (NOT_FOUND) from an outage.
      // outcomeUnknown: Buffer didn't clearly refuse, so a write may have
      // happened. Only these codes mean it stopped before changing anything.
      // (Buffer reports a missing variable as INTERNAL_SERVER_ERROR, Nov 3,
      // so that code proves nothing either way.)
      { code, outcomeUnknown: !REFUSED_BEFORE_RUNNING.has(code) },
    )
  }
  return json.data
}

export const ACCOUNT_QUERY = `
  query Account {
    account {
      id
      email
      name
      organizations { id name }
    }
  }
`

// createPost returns a UNION: either PostActionSuccess or one of several typed
// error types. MutationError is the interface all of those errors implement, so
// a single `... on MutationError` block catches every one of them, and a failed
// operation arrives as data you can show the user rather than as an exception.
export const CREATE_POST = `
  mutation CreatePost($input: CreatePostInput!) {
    createPost(input: $input) {
      ... on PostActionSuccess {
        post { id text status dueAt channelId }
      }
      ... on MutationError { message }
    }
  }
`

// Networks do not all accept the same post. These are the metadata fields the
// schema marks non-null for a service, so a post to that service fails
// validation without them. Every other service needs no metadata at all.
const REQUIRED_METADATA = {
  instagram: { type: 'post', shouldShareToFeed: true },
  facebook: { type: 'post' },
  googlebusiness: { type: 'whats_new' },
}

// PostInputMetaData calls Google Business Profile `google`; every other service
// uses the same name the channel reports.
const METADATA_FIELD = { googlebusiness: 'google' }

const VIDEO_EXTENSIONS = ['.mp4', '.mov', '.m4v', '.webm']

// One hosted URL becomes one asset. Whether it is an image or a video changes
// how the networks treat it, and the extension is all there is to go on.
function assetsFor(mediaUrl) {
  if (!mediaUrl) return []
  const path = new URL(mediaUrl).pathname.toLowerCase()
  const isVideo = VIDEO_EXTENSIONS.some((extension) => path.endsWith(extension))
  return [isVideo ? { video: { url: mediaUrl } } : { image: { url: mediaUrl } }]
}

// Assembles CreatePostInput. Two of its required fields are easy to miss:
// `assets` and `needsApproval` are non-null in the schema, so the mutation
// fails validation without them even when there is nothing to put there.
export function buildPostInput({ channelId, service, text, mediaUrl }) {
  const input = {
    channelId,
    text,
    assets: assetsFor(mediaUrl),
    needsApproval: false,
    mode: 'addToQueue',      // next free slot in the channel's queue
    schedulingType: 'automatic',
    saveToDraft: true,       // keeps it a draft; drop it to publish for real
  }

  const fields = { ...REQUIRED_METADATA[service] }
  // YouTube shows a title rather than the caption, so it gets the first line.
  if (service === 'youtube') fields.title = text.split('\n')[0].slice(0, 100)

  if (Object.keys(fields).length) {
    input.metadata = { [METADATA_FIELD[service] || service]: fields }
  }

  return input
}
