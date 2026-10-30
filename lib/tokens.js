// Everything about a user's Buffer tokens: getting them from Buffer, keeping
// them encrypted in Postgres, and refreshing them without ever sending the same
// refresh token twice. See docs/decisions/0002.
import crypto from 'node:crypto'
import { CLIENT_ID, CLIENT_SECRET, HttpError, REDIRECT_URI, TOKEN_URL } from './config.js'
import { query, transaction } from './db.js'

/* ------------------------------------------------------- token endpoint */

// What the token endpoint's error codes usually mean in practice. Naming the
// likely cause saves the reader a trip through the OAuth spec.
const TOKEN_ERROR_HINTS = {
  invalid_client: 'set BUFFER_CLIENT_SECRET for a confidential client, or omit it entirely for a public one',
  invalid_grant: 'the code was already used or has expired, or redirect_uri differs from the authorize request',
  invalid_scope: 'a requested scope is not enabled on this app client',
  unsupported_grant_type: 'this client is not allowed to use that grant type',
}

// A refresh runs while holding the token row's lock, so it must not hang: every
// other request for this user is waiting behind it.
const TOKEN_TIMEOUT_MS = 10_000

// The authorization server advertises only "none" and "client_secret_post", so
// the secret always goes in the form body — never HTTP Basic.
export async function requestTokens(params, previous = null) {
  const body = new URLSearchParams({ client_id: CLIENT_ID, ...params })
  if (CLIENT_SECRET) body.set('client_secret', CLIENT_SECRET)

  const res = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body,
    signal: AbortSignal.timeout(TOKEN_TIMEOUT_MS),
  })
  const json = await res.json().catch(() => ({}))

  if (!res.ok || json.error) {
    const detail = json.error_description || json.error || `HTTP ${res.status}`
    const hint = TOKEN_ERROR_HINTS[json.error]
    const error = new Error(hint ? `${detail} — ${hint}` : detail)
    error.oauthError = json.error
    throw error
  }

  return {
    accessToken: json.access_token,
    // Buffer replaces a refresh token when it is used. Never retain the old
    // value after a successful refresh.
    refreshToken: json.refresh_token || null,
    scope: json.scope || previous?.scope,
    expiresAt: Date.now() + (Number(json.expires_in) || 3600) * 1000 - 30_000,
    connectedAt: previous?.connectedAt || Date.now(),
  }
}

// Trade the one-time code for tokens. This is where the code_verifier is
// finally revealed: Buffer re-hashes it, compares it to the challenge from the
// authorize step, and only trusts us if they match.
export async function exchangeCodeForTokens({ code, codeVerifier }) {
  const tokens = await requestTokens({
    grant_type: 'authorization_code',
    code,
    redirect_uri: REDIRECT_URI,   // must byte-match the authorize request
    code_verifier: codeVerifier,
  })
  if (!tokens.refreshToken) throw new Error('Buffer did not return a refresh token; enable offline_access for this app client')
  return tokens
}

export async function refreshTokens(previous) {
  const replacement = await requestTokens({
    grant_type: 'refresh_token',
    refresh_token: previous.refreshToken,
  }, previous)

  // A replacement is required for a rotating-token flow. Continuing with the
  // old token would make a later failure hard to diagnose and unsafe to retry.
  if (!replacement.refreshToken) throw new Error('Buffer did not return a replacement refresh token')
  return replacement
}

/* ------------------------------------------------------------ encryption */

// AES-256-GCM: encrypts and also detects tampering, because decrypt() fails
// unless the auth tag matches. The key lives only in the environment, so a
// leaked database dump holds nothing usable.
const IV_BYTES = 12
const TAG_BYTES = 16

function tokenKey() {
  const hex = process.env.TOKEN_KEY?.trim()
  if (!/^[0-9a-f]{64}$/i.test(hex || '')) {
    throw new Error('TOKEN_KEY must be 64 hex characters (32 bytes). Generate one with `openssl rand -hex 32`. Changing it later disconnects every user.')
  }
  return Buffer.from(hex, 'hex')
}

// `context` is authenticated but not stored (GCM's "additional data"). We pass
// the user id and the field name, so a ciphertext copied onto another user's
// row, or swapped between the two token columns, fails to decrypt.
export function encrypt(plaintext, context) {
  const iv = crypto.randomBytes(IV_BYTES)
  const cipher = crypto.createCipheriv('aes-256-gcm', tokenKey(), iv)
  cipher.setAAD(Buffer.from(context))
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()])
  return Buffer.concat([iv, cipher.getAuthTag(), ciphertext])
}

export function decrypt(blob, context) {
  const decipher = crypto.createDecipheriv('aes-256-gcm', tokenKey(), blob.subarray(0, IV_BYTES))
  decipher.setAAD(Buffer.from(context))
  decipher.setAuthTag(blob.subarray(IV_BYTES, IV_BYTES + TAG_BYTES))
  return Buffer.concat([decipher.update(blob.subarray(IV_BYTES + TAG_BYTES)), decipher.final()]).toString('utf8')
}

const accessContext = (userId) => `user:${userId}:access`
const refreshContext = (userId) => `user:${userId}:refresh`

/* --------------------------------------------------------------- storage */

// `db` is a transaction's client, or the pool when no transaction is needed.
export async function saveTokens(db, userId, tokens) {
  await db.query(
    `INSERT INTO tokens (user_id, access_ct, refresh_ct, expires_at, scope)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (user_id) DO UPDATE SET
       access_ct = EXCLUDED.access_ct, refresh_ct = EXCLUDED.refresh_ct,
       expires_at = EXCLUDED.expires_at, scope = EXCLUDED.scope, updated_at = now()`,
    [
      userId,
      encrypt(tokens.accessToken, accessContext(userId)),
      encrypt(tokens.refreshToken, refreshContext(userId)),
      new Date(tokens.expiresAt),
      tokens.scope,
    ],
  )
}

// Forgetting the grant is how we stop using it: after a failed refresh, a 401,
// or a disconnect. The user connects again to get a new one.
export async function deleteTokens(userId) {
  await query('DELETE FROM tokens WHERE user_id = $1', [userId])
}

const RECONNECT = 'Your Buffer session expired. Connect again to continue.'

// The only way to use a user's token. It hands fn a valid access token,
// refreshing first if needed, and returns whatever fn returns.
//
// Buffer refresh tokens are single-use: sending one twice looks like a replay
// and revokes the whole grant. The browser and the daily cron can both find
// the token expired at the same moment, so the refresh happens under a row
// lock. The second caller waits, then re-reads the row and finds the token the
// first one saved.
export async function withAccessToken(userId, fn) {
  if (!userId) throw new HttpError(401, 'Not connected to Buffer')

  let refreshed = false
  let outcome
  try {
    outcome = await transaction(async (client) => {
      // Fail rather than queue forever behind a refresh that hangs.
      await client.query("SET LOCAL lock_timeout = '15s'")
      const { rows: [row] } = await client.query(
        'SELECT access_ct, refresh_ct, expires_at, scope FROM tokens WHERE user_id = $1 FOR UPDATE',
        [userId],
      )
      if (!row) return { reconnect: 'Not connected to Buffer. Connect again to continue.' }

      // Checked again under the lock: the request that held it before us may
      // have just refreshed.
      if (Date.now() < row.expires_at.getTime()) {
        return { accessToken: decrypt(row.access_ct, accessContext(userId)) }
      }

      let fresh
      try {
        fresh = await refreshTokens({ refreshToken: decrypt(row.refresh_ct, refreshContext(userId)), scope: row.scope })
      } catch (err) {
        // Whether or not Buffer spent that refresh token, sending it again is
        // unsafe. Forget the grant inside this transaction, so it commits.
        console.warn(JSON.stringify({ event: 'buffer_token_refresh_failed', userId, code: err.oauthError || err.name }))
        await client.query('DELETE FROM tokens WHERE user_id = $1', [userId])
        return { reconnect: RECONNECT }
      }
      refreshed = true
      // Saved before COMMIT releases the lock, so the next caller reads it.
      await saveTokens(client, userId, fresh)
      return { accessToken: fresh.accessToken }
    })
  } catch (err) {
    // Buffer rotated the pair but our save rolled back, so the row still holds
    // the spent refresh token. Delete it, or the next request would replay it.
    if (refreshed) await deleteTokens(userId).catch(() => {})
    throw err
  }

  if (outcome.reconnect) throw new HttpError(401, outcome.reconnect)
  // The lock is released before fn runs, so a slow API call never blocks
  // another request for the same user.
  return fn(outcome.accessToken)
}
