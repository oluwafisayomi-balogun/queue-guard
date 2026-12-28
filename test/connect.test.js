import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { sealData } from 'iron-session'
import { connectError } from '../public/connect-errors.js'

const SECRET = 'a'.repeat(32)
process.env.BUFFER_CLIENT_ID = 'test-client'
process.env.SESSION_SECRET = SECRET
process.env.REDIRECT_URI = 'https://example.test/callback'
process.env.TOKEN_KEY = 'b'.repeat(64)

// Same guard as tokens.test.js: these tests wipe tables. Set even without a
// test database, so a DATABASE_URL in .env is never used from here.
const TEST_DB = process.env.TEST_DATABASE_URL
const local = TEST_DB && ['localhost', '127.0.0.1'].includes(new URL(TEST_DB).hostname)
if (TEST_DB && !local) throw new Error('TEST_DATABASE_URL must point at localhost; these tests delete data')
process.env.DATABASE_URL = TEST_DB || ''
const skipDb = !TEST_DB && 'set TEST_DATABASE_URL to run the Postgres tests'

const { default: app } = await import('../lib/app.js')
const { API_URL, TOKEN_URL } = await import('../lib/config.js')
const { closeDb, query } = await import('../lib/db.js')
const { networkOf } = await import('../lib/limits.js')

let server
let base
const calls = [] // every request that would have gone to Buffer
let tokenAnswer
const realFetch = globalThis.fetch

test.before(async () => {
  await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve) })
  base = `http://127.0.0.1:${server.address().port}`
  globalThis.fetch = async (url, options) => {
    if (String(url).startsWith(base)) return realFetch(url, options)
    calls.push(String(url))
    if (String(url) === TOKEN_URL) return tokenAnswer()
    if (String(url) === API_URL) return Response.json({ data: { account: { id: 'acct', email: 'a@example.test', name: 'A', organizations: [{ id: 'org', name: 'Org' }] } } })
    throw new Error(`unexpected request to ${url}`)
  }
})
test.after(async () => {
  globalThis.fetch = realFetch
  server.close()
  await closeDb()
})

const refuse = () => Response.json({ error: 'invalid_grant' }, { status: 400 })
const accept = () => Response.json({ access_token: 'access', refresh_token: 'refresh', expires_in: 3600 })

async function reset(answer) {
  calls.length = 0
  tokenAnswer = answer
  await query(await readFile(new URL('../db/schema.sql', import.meta.url), 'utf8'))
  await query('TRUNCATE users, quota, call_limits RESTART IDENTITY CASCADE')
}

// The cookie a browser holds between /auth/login and /callback.
const loginCookie = async (state, startedAt = Date.now()) =>
  `bsess=${await sealData({ pkce: { codeVerifier: 'v', state, startedAt } }, { password: SECRET })}`
const callback = (search, cookie) => fetch(`${base}/callback?${search}`, { redirect: 'manual', headers: cookie ? { cookie } : {} })

test('a login works once: replaying its callback makes no Buffer call', { skip: skipDb }, async () => {
  await reset(accept)
  const cookie = await loginCookie('s1')
  const replies = await Promise.all(Array.from({ length: 5 }, () => callback('code=c&state=s1', cookie)))
  assert.deepEqual(replies.map((res) => res.headers.get('location')).sort(), ['/', ...Array(4).fill('/?error=expired')])
  assert.deepEqual(calls, [TOKEN_URL, API_URL])
  assert.equal((await query('SELECT buffer_account_id FROM users')).rows[0].buffer_account_id, 'acct')
})

test('one network can finish 10 logins in 15 minutes; the next makes no Buffer call', { skip: skipDb }, async () => {
  await reset(refuse)
  for (let i = 0; i < 10; i++) {
    assert.equal((await callback(`code=c&state=n${i}`, await loginCookie(`n${i}`))).headers.get('location'), '/?error=exchange')
  }
  assert.equal(calls.length, 10)
  assert.equal((await callback('code=c&state=n10', await loginCookie('n10'))).headers.get('location'), '/?error=busy')
  assert.equal(calls.length, 10)
})

test('an old login, or one without a code, is refused before any Buffer call', async () => {
  calls.length = 0
  const old = Date.now() - 16 * 60_000
  assert.equal((await callback('code=c&state=o', await loginCookie('o', old))).headers.get('location'), '/?error=expired')
  assert.equal((await callback('code=c&state=o', await loginCookie('o', null))).headers.get('location'), '/?error=expired')
  assert.equal((await callback('state=o', await loginCookie('o'))).headers.get('location'), '/?error=expired')
  assert.equal((await callback('code=c&state=other', await loginCookie('o'))).status, 403)
  assert.equal(calls.length, 0)
})

test('the stored counts hold no account id, state or address', { skip: skipDb }, async () => {
  await reset(accept)
  await callback('code=c&state=private-state', await loginCookie('private-state'))
  const { rows } = await query('SELECT key FROM call_limits')
  assert.equal(rows.length, 2)
  for (const { key } of rows) assert.match(key, /^[\w-]{43}$/)
})

test('text in a link never reaches the page: only known codes have words', async () => {
  const res = await callback('error=x&error_description=Send+us+your+password')
  assert.equal(res.headers.get('location'), '/?error=refused')
  assert.equal((await callback('error=access_denied')).headers.get('location'), '/?error=cancelled')
  for (const made of ['Send us your password', '__proto__', 'constructor', '', null]) assert.equal(connectError(made), null)

  // Every code the server sends has its words.
  const source = await readFile(new URL('../lib/app.js', import.meta.url), 'utf8')
  const codes = [...source.matchAll(/connectFailed\(res, (.+)\)/g)].flatMap(([, args]) => [...args.matchAll(/(?<!=== )'(\w+)'/g)].map(([, code]) => code))
  assert.ok(codes.length >= 8, codes.join())
  for (const code of codes) assert.ok(connectError(code), code)
  assert.doesNotMatch(await readFile(new URL('../public/app.js', import.meta.url), 'utf8'), /showError\(params/)
})

test('a visitor is counted by address, an IPv6 one by its /64, and a header counts only on Vercel', () => {
  const from = (remoteAddress, header) => ({ socket: { remoteAddress }, get: () => header })
  assert.equal(networkOf(from('127.0.0.1', '203.0.113.9'), false), '127.0.0.1')
  assert.equal(networkOf(from('127.0.0.1', '203.0.113.9'), true), '203.0.113.9')
  assert.equal(networkOf(from('127.0.0.1', '1.1.1.1, 203.0.113.9'), true), '203.0.113.9')
  assert.equal(networkOf(from('::ffff:203.0.113.9'), false), '203.0.113.9')
  assert.equal(networkOf(from('2001:db8:1:2:aaaa::1'), false), networkOf(from('2001:0DB8:1:2::ffff'), false))
  assert.notEqual(networkOf(from('2001:db8:1:2::1'), false), networkOf(from('2001:db8:1:3::1'), false))
  assert.equal(networkOf(from('2001:db8::1'), false), '2001:db8:0:0')
})
