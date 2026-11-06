import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'

process.env.BUFFER_CLIENT_ID = 'test-client'
process.env.SESSION_SECRET = 'a'.repeat(32)
process.env.REDIRECT_URI = 'https://example.test/callback'

const { default: app } = await import('../lib/app.js')
const { waitLabel } = await import('../lib/quota.js')
const { SECURITY_HEADERS } = await import('../lib/headers.js')

let server
let base

test.before(async () => {
  await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve) })
  base = `http://127.0.0.1:${server.address().port}`
})
test.after(() => server.close())

const vercel = JSON.parse(await readFile(new URL('../vercel.json', import.meta.url), 'utf8'))

test('every page and API answer carries the security headers, and Vercel sends the same ones for static files', async () => {
  const [rule] = vercel.headers
  assert.equal(rule.source, '/(.*)')
  assert.deepEqual(rule.headers, SECURITY_HEADERS)
  for (const path of ['/', '/privacy', '/api/session']) {
    const res = await fetch(`${base}${path}`)
    for (const { key, value } of SECURITY_HEADERS) assert.equal(res.headers.get(key), value, `${path}: ${key}`)
    assert.equal(res.headers.get('X-Powered-By'), null)
  }
})

test('the content policy allows only our own scripts and blocks framing', () => {
  const policy = vercel.headers[0].headers.find(({ key }) => key === 'Content-Security-Policy').value
  assert.match(policy, /script-src 'self'(;|$)/)
  assert.match(policy, /frame-ancestors 'none'/)
  assert.doesNotMatch(policy, /unsafe-inline|unsafe-eval/)
})

test('the page has no inline script or style attribute the policy would block', async () => {
  for (const file of ['index.html', 'privacy.html', 'terms.html', '404.html', 'design-system.html']) {
    const html = await readFile(new URL(`../public/${file}`, import.meta.url), 'utf8')
    assert.match(html, /<title>[^<]+<\/title>/, `${file} is blank`)
    assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)[^>]*>/)
    assert.doesNotMatch(html, /\sstyle="/)
  }
})

test('the temporary background switcher is gone', async () => {
  const html = await readFile(new URL('../public/index.html', import.meta.url), 'utf8')
  assert.doesNotMatch(html, /bg-switch/)
})

test('words are never cut in the middle, and text spans its container', async () => {
  const css = await readFile(new URL('../public/styles.css', import.meta.url), 'utf8')
  assert.doesNotMatch(css, /overflow-wrap:\s*anywhere|word-break:\s*break-all|text-wrap:\s*(balance|pretty)/)
  for (const rule of ['.lede', '.try', '.meta']) {
    const block = css.match(new RegExp(`${rule.replace(/[.>]/g, '\\$&')} \\{[^}]*\\}`))
    assert.ok(block, rule)
    assert.doesNotMatch(block[0], /max-width/, rule)
  }
})

test('the landing picture exists and its three files are real images', async () => {
  const css = await readFile(new URL('../public/styles.css', import.meta.url), 'utf8')
  for (const file of ['hero-left.jpg', 'hero-right.jpg', 'hero-phone.jpg']) {
    assert.ok(css.includes(`url("/${file}")`), `styles.css should use ${file}`)
    const image = await readFile(new URL(`../public/${file}`, import.meta.url))
    // A JPEG starts FF D8. An empty or overwritten file would still pass a name check.
    assert.ok(image.length > 10_000 && image[0] === 0xff && image[1] === 0xd8, `${file} is not a real image`)
  }
})

test('every page has the same footer, without the design system link', async () => {
  for (const file of ['index.html', 'privacy.html', 'terms.html', '404.html', 'design-system.html']) {
    const html = await readFile(new URL(`../public/${file}`, import.meta.url), 'utf8')
    const footer = html.match(/<footer class="colophon">[\s\S]*?<\/footer>/)?.[0]
    assert.ok(footer, `${file} has no footer`)
    assert.match(footer, /Built on the Buffer API/)
    assert.match(footer, /href="\/privacy"/)
    assert.match(footer, /href="\/terms"/)
    assert.doesNotMatch(footer, /design-system/)
  }
})

test('an unknown page gets the 404 page, and the terms page loads', async () => {
  const missing = await fetch(`${base}/no-such-page`, { headers: { Accept: 'text/html' } })
  assert.equal(missing.status, 404)
  assert.match(await missing.text(), /Page not found/)
  assert.ok(missing.headers.get('content-security-policy'), 'the 404 page keeps the security headers')
  const api = await fetch(`${base}/api/no-such-route`, { headers: { Accept: 'text/html' } })
  assert.equal(api.status, 404)
  assert.doesNotMatch(await api.text(), /Page not found/)
  const terms = await fetch(`${base}/terms`)
  assert.equal(terms.status, 200)
  const text = await terms.text()
  // Buffer's API Terms, section 3.2: end-user terms must disclaim liability and warranties on Buffer's behalf.
  assert.match(text, /Buffer gives no warranty for Queue Guard and has no liability to you for it/)
})

test('a body we cannot read is a 400, not a 500', async () => {
  const res = await fetch(`${base}/api/scan`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{not json' })
  assert.equal(res.status, 400)
  assert.deepEqual(await res.json(), { error: 'That request could not be read.' })
})

test('a visitor with no session is simply not connected', async () => {
  const res = await fetch(`${base}/api/session`)
  const body = await res.json()
  assert.equal(body.connected, false)
  assert.equal(body.reconnect, false)
})

test('a wait reads in minutes, then hours', () => {
  assert.equal(waitLabel(30), '1 min')
  assert.equal(waitLabel(600), '10 min')
  assert.equal(waitLabel(3600), 'about 1 h')
  assert.equal(waitLabel(13_210), 'about 4 h')
})

test('the social preview points at a real picture', async () => {
  const html = await readFile(new URL('../public/index.html', import.meta.url), 'utf8')
  const image = html.match(/property="og:image" content="https:\/\/queue-guard\.vercel\.app\/([^"]+)"/)?.[1]
  assert.ok(image, 'index.html should set an absolute og:image')
  await readFile(new URL(`../public/${image}`, import.meta.url))
})
