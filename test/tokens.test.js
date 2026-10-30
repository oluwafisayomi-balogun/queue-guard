import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'

process.env.BUFFER_CLIENT_ID = 'test-client'
process.env.SESSION_SECRET = 'a'.repeat(32)
process.env.REDIRECT_URI = 'https://example.test/callback'
process.env.TOKEN_KEY = 'b'.repeat(64)

// The lock tests need a real Postgres: a mock can't prove that a second
// transaction waits for the first one's row lock. They wipe the tables, so
// they refuse any database that isn't on this machine (CI's service container
// is localhost too).
const TEST_DB = process.env.TEST_DATABASE_URL
const local = TEST_DB && ['localhost', '127.0.0.1'].includes(new URL(TEST_DB).hostname)
if (TEST_DB && !local) throw new Error('TEST_DATABASE_URL must point at localhost; these tests delete data')
if (TEST_DB) process.env.DATABASE_URL = TEST_DB
const skipDb = !TEST_DB && 'set TEST_DATABASE_URL to run the Postgres tests'

const { decrypt, encrypt, saveTokens, withAccessToken } = await import('../lib/tokens.js')
const { parseRateLimit } = await import('../lib/quota.js')
const { closeDb, query } = await import('../lib/db.js')
const { TOKEN_URL } = await import('../lib/config.js')

/* ------------------------------------------------------------ pure tests */

test('tokens round-trip through AES-256-GCM', () => {
  const blob = encrypt('secret-token', 'user:1:access')
  assert.ok(!blob.includes(Buffer.from('secret-token')))
  assert.equal(decrypt(blob, 'user:1:access'), 'secret-token')
})

test('a ciphertext moved to another user or column fails to decrypt', () => {
  const blob = encrypt('secret-token', 'user:1:access')
  assert.throws(() => decrypt(blob, 'user:2:access'))
  assert.throws(() => decrypt(blob, 'user:1:refresh'))
})

test('a tampered ciphertext fails to decrypt', () => {
  const blob = encrypt('secret-token', 'user:1:access')
  blob[blob.length - 1] ^= 1
  assert.throws(() => decrypt(blob, 'user:1:access'))
})

// Real headers from a dev-client response on Oct 30.
const RATE_LIMIT = '"110-in-15min"; r=106; t=791, "525-in-1day"; r=503; t=13210, "15100-in-30days"; r=15078; t=2518810'
const RATE_LIMIT_POLICY = '"110-in-15min"; q=110; w=900; pk=:M2Q1ZWVkZjFiMDgy:, "525-in-1day"; q=525; w=86400; pk=:M2Q1ZWVkZjFiMDgy:, "15100-in-30days"; q=15100; w=2592000; pk=:M2Q1ZWVkZjFiMDgy:'

test('RateLimit headers parse into the window closest to running out', () => {
  // 15 min: 96% left, 1 day: 95.8% left, 30 days: 99.9% left → the daily window.
  assert.deepEqual(parseRateLimit(RATE_LIMIT, RATE_LIMIT_POLICY), {
    name: '525-in-1day', remaining: 503, resetSeconds: 13210, limit: 525, windowSeconds: 86400,
  })
  // A burst drains the 15-minute window first.
  const burst = RATE_LIMIT.replace('r=106', 'r=4')
  assert.equal(parseRateLimit(burst, RATE_LIMIT_POLICY).name, '110-in-15min')
  assert.equal(parseRateLimit(null, null), null)
})

test('only lib/tokens.js touches the token ciphertext', async () => {
  // Every other module must go through the lock. A grep is crude, but it
  // catches the shortcut that would reintroduce refresh-token replays.
  for (const file of ['app.js', 'buffer.js', 'users.js', 'quota.js']) {
    const source = await readFile(new URL(`../lib/${file}`, import.meta.url), 'utf8')
    assert.doesNotMatch(source, /refresh_ct|access_ct/, `${file} touches token columns directly`)
  }
})

/* -------------------------------------------------------- postgres tests */

// Stands in for Buffer's token endpoint. Each refresh takes a moment, so two
// callers overlap the way a browser request and the cron would.
function fakeTokenEndpoint(respond) {
  const original = globalThis.fetch
  const calls = []
  globalThis.fetch = async (url, options) => {
    assert.equal(String(url), TOKEN_URL)
    calls.push(new URLSearchParams(options.body).get('refresh_token'))
    await new Promise((resolve) => setTimeout(resolve, 150))
    return respond(calls.length)
  }
  return { calls, restore: () => { globalThis.fetch = original } }
}

async function userWithExpiredToken() {
  await query(await readFile(new URL('../db/schema.sql', import.meta.url), 'utf8'))
  await query('TRUNCATE users RESTART IDENTITY CASCADE')
  const { rows: [user] } = await query("INSERT INTO users (buffer_account_id) VALUES ('acct-1') RETURNING id")
  await saveTokens({ query }, user.id, {
    accessToken: 'access-1', refreshToken: 'refresh-1', scope: 'posts:read', expiresAt: Date.now() - 1000,
  })
  return user.id
}

test('two concurrent refreshes make exactly one token exchange', { skip: skipDb }, async () => {
  const userId = await userWithExpiredToken()
  const endpoint = fakeTokenEndpoint((n) => Response.json({
    access_token: `access-${n + 1}`, refresh_token: `refresh-${n + 1}`, expires_in: 3600,
  }))
  try {
    const tokens = await Promise.all([
      withAccessToken(userId, (token) => token),
      withAccessToken(userId, (token) => token),
    ])
    assert.deepEqual(endpoint.calls, ['refresh-1'])
    assert.deepEqual(tokens, ['access-2', 'access-2'])

    // The rotated pair was saved, so the next refresh will send refresh-2.
    const { rows: [row] } = await query('SELECT refresh_ct FROM tokens WHERE user_id = $1', [userId])
    assert.equal(decrypt(row.refresh_ct, `user:${userId}:refresh`), 'refresh-2')
  } finally {
    endpoint.restore()
  }
})

test('a failed refresh is never retried and forgets the grant', { skip: skipDb }, async () => {
  const userId = await userWithExpiredToken()
  const endpoint = fakeTokenEndpoint(() => Response.json({ error: 'invalid_grant' }, { status: 400 }))
  try {
    const results = await Promise.allSettled([
      withAccessToken(userId, (token) => token),
      withAccessToken(userId, (token) => token),
    ])
    // The second caller waited for the lock, found no row, and sent nothing.
    assert.deepEqual(endpoint.calls, ['refresh-1'])
    for (const result of results) {
      assert.equal(result.status, 'rejected')
      assert.equal(result.reason.status, 401)
    }
    const { rowCount } = await query('SELECT 1 FROM tokens WHERE user_id = $1', [userId])
    assert.equal(rowCount, 0)
  } finally {
    endpoint.restore()
  }
})

test.after(() => closeDb())
