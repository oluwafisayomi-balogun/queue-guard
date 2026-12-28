import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import http from 'node:http'
import test from 'node:test'
import zlib from 'node:zlib'

const TEST_DB = process.env.TEST_DATABASE_URL
const local = TEST_DB && ['localhost', '127.0.0.1'].includes(new URL(TEST_DB).hostname)
if (TEST_DB && !local) throw new Error('TEST_DATABASE_URL must point at localhost; these tests delete data')
if (TEST_DB) process.env.DATABASE_URL = TEST_DB
const skipDb = !TEST_DB && 'set TEST_DATABASE_URL to run the Postgres tests'

const { DEFAULT_POLICY, deleteExpiredPages, extractJsonLd, extractMicrodataProduct, extractProductData, factsFrom, fetchPage, fetchPageUncached, isBlockedAddress } = await import('../lib/fetchPage.js')
const { closeDb, query } = await import('../lib/db.js')

/* ------------------------------------------------------- the SSRF guard */

test('private, loopback, link-local, CGNAT and ULA addresses are blocked', () => {
  for (const address of [
    '127.0.0.1', '10.1.2.3', '172.16.0.1', '192.168.1.1', '169.254.169.254', '100.64.0.1',
    '0.0.0.0', '224.0.0.1', '::1', '::', 'fd00::1', 'fe80::1', '::ffff:127.0.0.1', '::ffff:7f00:1',
    'not-an-ip',
  ]) assert.ok(isBlockedAddress(address), `${address} should be blocked`)
})

test('public addresses are allowed, including IPv4-mapped ones', () => {
  // ::ffff:0:0/96 in a BlockList blocks every IPv4 address.
  for (const address of ['8.8.8.8', '1.1.1.1', '76.76.21.21', '2606:4700::1111', '::ffff:8.8.8.8']) {
    assert.ok(!isBlockedAddress(address), `${address} should be allowed`)
  }
})

test('the guard refuses private hosts, other schemes and other ports before connecting', async () => {
  for (const url of [
    'http://127.0.0.1/',
    'http://169.254.169.254/latest/meta-data/',
    'http://[::1]/',
    'http://2130706433/', // 127.0.0.1 written as one number
    'http://0x7f.1/', // and in hex
    'http://localhost/', // resolves to 127.0.0.1, refused at lookup
    'file:///etc/passwd',
    'ftp://example.com/',
    'https://example.com:8443/',
  ]) {
    const page = await fetchPageUncached(url)
    assert.equal(page.error?.code, 'blocked', `${url} → ${JSON.stringify(page.error)}`)
    assert.equal(page.status, null)
  }
  assert.equal((await fetchPageUncached('not a url')).error.code, 'invalid_url')
})

/* -------------------------------------------- against a local test server */

// The server lives on 127.0.0.1, which the real guard refuses. This policy
// allows that one address and the server's port, and nothing else, so the
// redirect tests still prove that every later hop is checked.
let server
let base
let policy
let hits = 0
const sent = {} // bytes written per path by the routes that never stop
const closed = {} // per path, resolves when our side hung up
const PRODUCT = '<script type="application/ld+json">{"@type":"Product","name":"Mug"}</script>'

test.before(async () => {
  server = http.createServer((req, res) => {
    hits++
    const route = {
      '/page': () => res.writeHead(200, { 'Content-Type': 'text/html' }).end(`<html><head>${PRODUCT}</head></html>`),
      '/to-metadata': () => res.writeHead(302, { Location: 'http://169.254.169.254/latest/meta-data/' }).end(),
      '/to-file': () => res.writeHead(302, { Location: 'file:///etc/passwd' }).end(),
      '/to-page': () => res.writeHead(301, { Location: '/page' }).end(),
      '/loop': () => res.writeHead(302, { Location: '/loop' }).end(),
      '/missing': () => res.writeHead(404, { 'Content-Type': 'text/html' }).end(PRODUCT),
      '/gzip': () => res.writeHead(200, { 'Content-Type': 'text/html', 'Content-Encoding': 'gzip' }).end(zlib.gzipSync(PRODUCT)),
      '/huge': () => {
        res.writeHead(200, { 'Content-Type': 'text/html' })
        res.end(PRODUCT + 'x'.repeat(3 * 1024 * 1024) + PRODUCT.replace('Mug', 'Late'))
      },
      '/slow': () => {}, // never answers
      // Starts a page and then goes quiet, plain and compressed.
      '/stall-plain': () => res.writeHead(200, { 'Content-Type': 'text/html' }).write('<html>'),
      '/stall-gzip': () => stall('gzip', zlib.gzipSync('x'.repeat(100_000))),
      '/stall-br': () => stall('br', zlib.brotliCompressSync('x'.repeat(100_000))),
      '/cut-gzip': () => res.writeHead(200, { 'Content-Type': 'text/html', 'Content-Encoding': 'gzip' }).end(zlib.gzipSync(PRODUCT).subarray(0, 40)),
      '/endless-redirect': () => endless(302, { Location: '/page' }),
      '/endless-video': () => endless(200, { 'Content-Type': 'video/mp4' }),
      '/endless-404': () => endless(404, { 'Content-Type': 'text/html' }),
      '/endless-zstd': () => endless(200, { 'Content-Type': 'text/html', 'Content-Encoding': 'zstd' }),
      '/crowded': () => res.writeHead(200, { 'Content-Type': 'text/html' })
        .end(`<script type="application/ld+json">[${Array(5_000).fill('{"@type":"Product","name":"One of too many"}').join()}]</script>`),
      '/wordy': () => res.writeHead(200, { 'Content-Type': 'text/html' })
        .end(`<script type="application/ld+json">[{"@type":"Product","name":"Mug\\u0000","description":"${'x'.repeat(500_000)}"},{"@type":"Organization","name":"Shop"}]</script>`),
    }[req.url]
    function stall(encoding, body) {
      res.writeHead(200, { 'Content-Type': 'text/html', 'Content-Encoding': encoding }).write(body.subarray(0, 12))
    }
    function endless(status, headers) {
      res.writeHead(status, headers)
      sent[req.url] = 0
      const timer = setInterval(() => { res.write(Buffer.alloc(64 * 1024)); sent[req.url] += 64 * 1024 }, 2)
      closed[req.url] = new Promise((resolve) => res.on('close', () => { clearInterval(timer); resolve() }))
    }
    route ? route() : res.writeHead(500).end()
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  base = `http://127.0.0.1:${server.address().port}`
  policy = {
    ...DEFAULT_POLICY,
    ports: new Set([...DEFAULT_POLICY.ports, String(server.address().port)]),
    isBlocked: (address) => address !== '127.0.0.1' && isBlockedAddress(address),
    // Generous: node --test runs files in parallel, and the 2 MB test failed
    // once at 300ms under that load. Only the timeout test uses a short one.
    timeoutMs: 3_000,
  }
})

test.after(async () => {
  server.closeAllConnections()
  await new Promise((resolve) => server.close(resolve))
  await closeDb()
})

test('a page is fetched and its JSON-LD extracted', async () => {
  const page = await fetchPageUncached(`${base}/page`, policy)
  assert.equal(page.status, 200)
  assert.equal(page.error, null)
  assert.deepEqual(page.jsonld, [{ '@type': 'Product', name: 'Mug' }])
})

test('a redirect to the metadata endpoint is refused', async () => {
  const page = await fetchPageUncached(`${base}/to-metadata`, policy)
  assert.equal(page.error.code, 'blocked')
  assert.match(page.error.message, /169\.254\.169\.254/)
})

test('a redirect to another scheme is refused', async () => {
  assert.equal((await fetchPageUncached(`${base}/to-file`, policy)).error.code, 'blocked')
})

test('redirects are followed by hand and the final URL is kept', async () => {
  const page = await fetchPageUncached(`${base}/to-page`, policy)
  assert.equal(page.status, 200)
  assert.equal(page.finalUrl, `${base}/page`)
  assert.equal(page.jsonld.length, 1)
})

test('a redirect loop stops after 5 hops', async () => {
  assert.equal((await fetchPageUncached(`${base}/loop`, policy)).error.code, 'too_many_redirects')
})

test('a 404 reports its status and is not parsed', async () => {
  const page = await fetchPageUncached(`${base}/missing`, policy)
  assert.equal(page.status, 404)
  assert.deepEqual(page.jsonld, [])
})

test('a gzipped page is decoded', async () => {
  assert.equal((await fetchPageUncached(`${base}/gzip`, policy)).jsonld[0].name, 'Mug')
})

test('the body is cut at 2 MB but what came first is still read', async () => {
  const page = await fetchPageUncached(`${base}/huge`, policy)
  assert.deepEqual(page.jsonld.map((node) => node.name), ['Mug'])
})

test('a page that never answers times out', async () => {
  assert.equal((await fetchPageUncached(`${base}/slow`, { ...policy, timeoutMs: 200 })).error.code, 'timeout')
})

test('a page that starts and then stalls times out too, compressed or not', async () => {
  for (const path of ['/stall-plain', '/stall-gzip', '/stall-br']) {
    const started = Date.now()
    const page = await Promise.race([
      fetchPageUncached(`${base}${path}`, { ...policy, timeoutMs: 200 }),
      new Promise((resolve) => { setTimeout(resolve, 3_000, 'still waiting') }),
    ])
    assert.equal(page.error?.code, 'timeout', `${path}: ${JSON.stringify(page)}`)
    assert.ok(Date.now() - started < 1_500, path)
  }
})

test('a compressed page cut off halfway is an error, not a hang', async () => {
  assert.equal((await fetchPageUncached(`${base}/cut-gzip`, policy)).error.code, 'connection')
})

test('a body we do not need is dropped, not downloaded', async () => {
  for (const [path, status] of [['/endless-redirect', 200], ['/endless-video', 200], ['/endless-404', 404], ['/endless-zstd', 200]]) {
    const page = await fetchPageUncached(`${base}${path}`, policy)
    assert.equal(page.error, null, path)
    assert.equal(page.status, status, path)
    const hungUp = await Promise.race([closed[path].then(() => true), new Promise((resolve) => { setTimeout(resolve, 2_000, false) })])
    assert.ok(hungUp, `${path} was still downloading after ${sent[path]} bytes`)
  }
})

test('a domain that does not exist is a dns failure', async () => {
  // .invalid is reserved and never resolves (RFC 6761).
  const page = await fetchPageUncached('https://queue-guard-test.invalid/', DEFAULT_POLICY)
  assert.ok(['dns', 'connection'].includes(page.error.code), JSON.stringify(page.error))
})

test('a second fetch within the hour comes from url_cache', { skip: skipDb }, async () => {
  await query(await readFile(new URL('../db/schema.sql', import.meta.url), 'utf8'))
  await query('TRUNCATE url_cache')
  const before = hits
  const first = await fetchPage(`${base}/page#reviews`, policy)
  const second = await fetchPage(`${base}/page`, policy)
  assert.equal(hits - before, 1, 'the second fetch should not reach the server')
  assert.deepEqual(second.jsonld, first.jsonld)
  assert.equal(second.status, 200)
})

test('only the fields the checks read are kept, whatever size the page is', async () => {
  const page = await fetchPageUncached(`${base}/wordy`, policy)
  assert.deepEqual(page.jsonld, [{ '@type': 'Product', name: 'Mug' }])
})

test('a page with too much to keep counts as unchecked, never as half a list', async () => {
  const page = await fetchPageUncached(`${base}/crowded`, policy)
  assert.equal(page.error.code, 'too_large')
  assert.deepEqual(page.jsonld, [])
})

test('expired pages are deleted and fresh ones stay', { skip: skipDb }, async () => {
  await query(await readFile(new URL('../db/schema.sql', import.meta.url), 'utf8'))
  await query('TRUNCATE url_cache')
  await query(`INSERT INTO url_cache (url, fetched_at) VALUES
    ('https://fresh.test/', now() - interval '59 minutes'), ('https://old.test/', now() - interval '61 minutes')`)
  await deleteExpiredPages()
  assert.deepEqual((await query('SELECT url FROM url_cache')).rows, [{ url: 'https://fresh.test/' }])
})

/* ---------------------------------------------------------- crafted pages */

// Each of these took seconds to hours when the parsing was done with regexes
// that rescanned the page from every starting point.
test('no crafted page can hold the parser up', () => {
  const ld = (body) => `<script type="application/ld+json">${body}</script>`
  const shapes = {
    'spaces inside a block': (n) => ld(`x${' '.repeat(n)}x`),
    'spaces before a CDATA end': (n) => ld(`x${' '.repeat(n)}]]>x`),
    'comment slashes': (n) => ld('// '.repeat(n / 3)),
    'script tags that never close': (n) => '<script '.repeat(n / 8),
    'blocks that never end': (n) => '<script type="application/ld+json">'.repeat(n / 35),
    'blocks with one end between them': (n) => `${'<script type="application/ld+json">'.repeat(n / 35)}</script>`,
    'end tags that never close': (n) => `<script type="application/ld+json">${'</script '.repeat(n / 9)}`,
    'div tags that never close': (n) => '<div '.repeat(n / 5),
    'spaces inside a tag': (n) => `<div itemprop${' '.repeat(n)}>`,
    'quotes inside a tag': (n) => `<div ${'itemprop="'.repeat(n / 10)}>`,
    'deep arrays': (n) => ld('['.repeat(n / 2) + ']'.repeat(n / 2)),
    'deep variants': (n) => ld(`${'{"@type":"Product","hasVariant":'.repeat(n / 34)}1${'}'.repeat(n / 34)}`),
  }
  // Small first: if one is slow again, it fails here instead of hanging at 2 MB.
  for (const [size, limitMs] of [[32 * 1024, 100], [2 * 1024 * 1024, 1_000]]) {
    for (const [name, page] of Object.entries(shapes)) {
      const html = page(size)
      const started = performance.now()
      factsFrom(extractProductData(html))
      const ms = performance.now() - started
      assert.ok(ms < limitMs, `${name} at ${size} bytes took ${Math.round(ms)} ms`)
    }
  }
})

/* ---------------------------------------------------------------- JSON-LD */

test('JSON-LD: @graph and top-level arrays are flattened', () => {
  const html = `
    <script type="application/ld+json">{"@context":"https://schema.org","@graph":[{"@type":"WebSite"},{"@type":"Event","name":"A"}]}</script>
    <script type='application/ld+json'>[{"@type":"Product","name":"B"},{"no":"type"}]</script>`
  assert.deepEqual(extractJsonLd(html).map((node) => node['@type']), ['WebSite', 'Event', 'Product'])
})

test('JSON-LD: sloppy blocks still parse, and a broken one does not hide the rest', () => {
  const html = `
    <script type="application/ld+json"><!-- {"@type":"Event","name":"Line
break"} --></script>
    <script type="application/ld+json">{ not json </script>
    <SCRIPT TYPE="application/ld+json">//<![CDATA[
{"@type":["Product","Thing"]}
//]]></SCRIPT>`
  const nodes = extractJsonLd(html)
  assert.equal(nodes.length, 2)
  assert.equal(nodes[0].name, 'Line break')
  assert.deepEqual(nodes[1]['@type'], ['Product', 'Thing'])
})

test('JSON-LD: every demo product page yields a node', async () => {
  const html = await readFile(new URL('../public/demo/shop/midnight-runner.html', import.meta.url), 'utf8')
  assert.equal(extractJsonLd(html)[0]['@type'], 'Product')
})

test('JSON-LD: real Luma and Eventbrite pages each yield their event', async () => {
  const expected = {
    'luma-past-online.html': ['Event', '2026-06-05T19:30:00.000+01:00'],
    'luma-upcoming.html': ['Event', '2026-11-07T06:00:00.000+01:00'],
    'eventbrite-upcoming.html': ['Event', '2026-11-20T22:00:00+01:00'],
    'eventbrite-past-business.html': ['BusinessEvent', '2026-03-18T15:00:00+01:00'],
  }
  for (const [file, [type, startDate]] of Object.entries(expected)) {
    const html = await readFile(new URL(`./fixtures/${file}`, import.meta.url), 'utf8')
    const events = extractJsonLd(html).filter((node) => String(node['@type']).endsWith('Event'))
    assert.equal(events.length, 1, file)
    assert.equal(events[0]['@type'], type, file)
    assert.equal(events[0].startDate, startDate, file)
  }
})

test('JSON-LD: Shopify ProductGroups keep their variants, and a microdata-only page yields none', async () => {
  const fixture = (file) => readFile(new URL(`./fixtures/${file}`, import.meta.url), 'utf8')
  const group = (html) => extractJsonLd(html).find((node) => node['@type'] === 'ProductGroup')
  const stock = (html) => group(html).hasVariant.map((variant) => variant.offers.availability.split('/').pop())

  assert.deepEqual(stock(await fixture('shopify-calma-blush.html')), ['OutOfStock', 'OutOfStock', 'OutOfStock', 'OutOfStock'])
  assert.deepEqual(stock(await fixture('shopify-calma-cashmere.html')), ['InStock', 'OutOfStock', 'OutOfStock'])
  // Older themes use microdata instead; extractJsonLd must not invent a node.
  assert.deepEqual(extractJsonLd(await fixture('shopify-mollyjogger.html')), [])
})

/* -------------------------------------------------------------- microdata */

test('microdata: an older Shopify theme yields its product, stock and price', async () => {
  const html = await readFile(new URL('./fixtures/shopify-mollyjogger.html', import.meta.url), 'utf8')
  assert.deepEqual(extractProductData(html), [{
    '@type': 'Product',
    name: 'Bear & Son Knife + Scrimshaw Kit',
    offers: { '@type': 'Offer', availability: 'http://schema.org/InStock', price: '94.00', priceCurrency: 'USD' },
    source: 'microdata',
  }])
})

test('microdata: attribute order does not matter, and content= works like href=', () => {
  const html = '<meta content="https://schema.org/OutOfStock" itemprop="availability">'
  assert.equal(extractMicrodataProduct(html).offers.availability, 'https://schema.org/OutOfStock')
})

test('microdata: several availability tags (a product grid) are ambiguous, so nothing is read', () => {
  const html = '<link itemprop="availability" href="http://schema.org/InStock"><link itemprop="availability" href="http://schema.org/OutOfStock">'
  assert.equal(extractMicrodataProduct(html), null)
})

test('microdata is ignored when the JSON-LD already has a product', async () => {
  const html = await readFile(new URL('./fixtures/shopify-calma-blush.html', import.meta.url), 'utf8')
  assert.ok(extractProductData(html).every((node) => node.source !== 'microdata'))
})

test('JSON-LD: a moved Luma event carries no sign that it moved', async () => {
  const html = await readFile(new URL('./fixtures/luma-moved.html', import.meta.url), 'utf8')
  const [event] = extractJsonLd(html).filter((node) => node['@type'] === 'Event')
  // Only the date in the post can reveal the move (event_date_mismatch).
  assert.equal(event.eventStatus, 'https://schema.org/EventScheduled')
  assert.equal(event.startDate, '2026-12-05T20:00:00.000+01:00')
  assert.equal(event.previousStartDate, undefined)
})
