// The only place Queue Guard fetches an outside URL. Every link in a post is
// user input, fetched from our own server, so without a guard a post holding
// http://169.254.169.254/ would make us read our host's metadata endpoint
// (SSRF). See docs/DESIGN.md#security.
//
// Built on node:http rather than fetch() for one reason: http.request takes a
// `lookup` function, so the address we check is the address we connect to.
// Checking DNS first and then letting fetch() resolve again would leave a gap
// (DNS rebinding: public IP for the check, 127.0.0.1 for the connect).
import dns from 'node:dns'
import http from 'node:http'
import https from 'node:https'
import net from 'node:net'
import zlib from 'node:zlib'
import { query } from './db.js'

const MAX_BYTES = 2 * 1024 * 1024
const MAX_REDIRECTS = 5
// Honest on purpose. Shopify answered 429 to curl posing as Chrome and 200 to
// this name (Nov 3): a faked browser looks like a scraper. Never spoof one.
const USER_AGENT = 'QueueGuard/1.0 (+https://queue-guard.vercel.app)'
const REDIRECTS = new Set([301, 302, 303, 307, 308])

// Private, loopback, link-local, CGNAT, documentation and reserved ranges.
// Node checks IPv4 rules against IPv4-mapped IPv6 too (::ffff:127.0.0.1), so
// the mapped range itself must NOT be listed: Node stores every IPv4 address
// as mapped internally, and ::ffff:0:0/96 would block the whole internet.
// See internal/TROUBLESHOOTING.md #7.
const BLOCKED = new net.BlockList()
for (const [prefix, bits] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24],
  ['224.0.0.0', 4], ['240.0.0.0', 4],
]) BLOCKED.addSubnet(prefix, bits, 'ipv4')
for (const [prefix, bits] of [
  ['::', 128], ['::1', 128], ['64:ff9b::', 96], ['100::', 64], ['2001:db8::', 32],
  ['fc00::', 7], ['fe80::', 10], ['ff00::', 8],
]) BLOCKED.addSubnet(prefix, bits, 'ipv6')

export function isBlockedAddress(address) {
  const family = net.isIP(address)
  if (family === 4) return BLOCKED.check(address, 'ipv4')
  if (family === 6) return BLOCKED.check(address, 'ipv6')
  return true // not an IP at all: refuse rather than guess
}

// Tests swap the policy to reach a server on 127.0.0.1; nothing else should.
export const DEFAULT_POLICY = {
  ports: new Set(['', '80', '443']), // '' is the scheme's default port
  isBlocked: isBlockedAddress,
  timeoutMs: 5_000,
}

class FetchError extends Error {
  constructor(code, message) {
    super(message)
    this.code = code
  }
}

// Throws unless the URL is http(s) on an allowed port. An IP literal is checked
// here because Node skips `lookup` when the host is already an IP.
function checkUrl(raw, policy) {
  let url
  try {
    url = new URL(raw)
  } catch {
    throw new FetchError('invalid_url', 'Not a valid URL')
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new FetchError('blocked', `Only http and https links are checked, not ${url.protocol}`)
  }
  if (!policy.ports.has(url.port)) {
    throw new FetchError('blocked', `Only ports 80 and 443 are checked, not ${url.port}`)
  }
  const host = url.hostname.replace(/^\[|\]$/g, '')
  if (net.isIP(host) && policy.isBlocked(host)) {
    throw new FetchError('blocked', `${host} is a private address`)
  }
  url.hash = ''
  return url
}

// Resolves every address for the host and refuses the lot if any one is
// private: a public site has no reason to publish a 10.x record.
function guardedLookup(isBlocked) {
  return (hostname, options, callback) => {
    dns.lookup(hostname, { ...options, all: true }, (err, addresses) => {
      if (err) return callback(err)
      const bad = addresses.find(({ address }) => isBlocked(address))
      if (bad) return callback(new FetchError('blocked', `${hostname} resolves to a private address (${bad.address})`))
      if (options.all) return callback(null, addresses)
      callback(null, addresses[0].address, addresses[0].family)
    })
  }
}

function get(url, { lookup, signal }) {
  return new Promise((resolve, reject) => {
    const client = url.protocol === 'https:' ? https : http
    // agent: false gives every hop a fresh socket, so a pooled connection can't
    // carry us somewhere the lookup above never approved.
    client.get(url, {
      agent: false,
      lookup,
      signal,
      headers: {
        'User-Agent': USER_AGENT,
        Accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.5',
        'Accept-Encoding': 'gzip, deflate, br',
      },
    }, resolve).on('error', reject)
  })
}

const DECODERS = { gzip: zlib.createGunzip, 'x-gzip': zlib.createGunzip, deflate: zlib.createInflate, br: zlib.createBrotliDecompress }

// Reads at most MAX_BYTES of the decoded body. The cap counts decoded bytes, so
// a small gzip bomb can't expand past it. A page cut short is still parsed:
// JSON-LD usually sits in <head>, well inside the first 2 MB.
async function readBody(res) {
  const encoding = (res.headers['content-encoding'] || 'identity').trim().toLowerCase()
  const decoder = DECODERS[encoding]
  if (!decoder && encoding !== 'identity') {
    res.resume()
    return ''
  }
  const stream = decoder ? res.pipe(decoder()) : res
  const chunks = []
  let size = 0
  try {
    for await (const chunk of stream) {
      chunks.push(chunk)
      size += chunk.length
      if (size >= MAX_BYTES) break
    }
  } finally {
    res.destroy()
  }
  return Buffer.concat(chunks).subarray(0, MAX_BYTES).toString('utf8')
}

// Turns a low-level failure into the reason a check can show the user.
function classify(err, signal) {
  if (err instanceof FetchError) return { code: err.code, message: err.message }
  if (signal.aborted) return { code: 'timeout', message: 'The page took more than 5 seconds to answer' }
  const code = err.code || ''
  if (['ENOTFOUND', 'EAI_AGAIN', 'EAI_FAIL', 'ENODATA'].includes(code)) {
    return { code: 'dns', message: 'The domain does not exist or could not be looked up' }
  }
  if (/CERT|SSL|TLS|UNABLE_TO_VERIFY|HOSTNAME_MISMATCH/.test(code)) {
    return { code: 'tls', message: `The site's HTTPS certificate is not valid (${code})` }
  }
  return { code: 'connection', message: `Could not connect (${code || err.message})` }
}

// Fetches one page through the guard, following up to 5 redirects by hand and
// checking every hop again. Never throws: a failure is part of the result,
// because "the link is dead" is exactly what a check wants to know.
//   { url, finalUrl, status, jsonld: [...nodes], error: null | { code, message }, fetchedAt }
export async function fetchPageUncached(rawUrl, policy = DEFAULT_POLICY) {
  const signal = AbortSignal.timeout(policy.timeoutMs)
  const lookup = guardedLookup(policy.isBlocked)
  const result = { url: rawUrl, finalUrl: rawUrl, status: null, jsonld: [], error: null, fetchedAt: new Date() }

  try {
    let url = checkUrl(rawUrl, policy)
    for (let hop = 0; ; hop++) {
      result.finalUrl = url.href
      const res = await get(url, { lookup, signal })
      const location = res.headers.location
      if (REDIRECTS.has(res.statusCode) && location) {
        res.resume()
        if (hop === MAX_REDIRECTS) throw new FetchError('too_many_redirects', `More than ${MAX_REDIRECTS} redirects`)
        url = checkUrl(new URL(location, url).href, policy)
        continue
      }
      result.status = res.statusCode
      const type = res.headers['content-type'] || ''
      // Only a successful HTML page can describe a product or event.
      if (res.statusCode >= 200 && res.statusCode < 300 && (!type || /html/i.test(type))) {
        result.jsonld = extractProductData(await readBody(res))
      } else {
        res.resume()
      }
      return result
    }
  } catch (err) {
    result.error = classify(err, signal)
    return result
  }
}

/* ---------------------------------------------------------------- JSON-LD */

const JSONLD_SCRIPT = /<script\b[^>]*\btype\s*=\s*["']?application\/ld\+json["']?[^>]*>([\s\S]*?)<\/script\s*>/gi

// Real sites ship sloppy JSON-LD: blocks wrapped in <!-- --> or CDATA, and raw
// newlines inside strings, which JSON.parse rejects. Control characters become
// spaces, which is harmless outside strings too. A block that still won't
// parse is skipped: one broken block mustn't hide the others.
function parseLoose(text) {
  const cleaned = text.trim()
    .replace(/^<!--|-->$/g, '')
    .replace(/^\s*(\/\/)?\s*<!\[CDATA\[|(\/\/)?\s*\]\]>\s*$/g, '')
    .replace(/[\u0000-\u001f]+/g, ' ')
  try {
    return JSON.parse(cleaned)
  } catch {
    return undefined
  }
}

// Flattens top-level arrays and @graph into one list of typed nodes. Nested
// nodes (a Product's offers, an Event's location) stay where they are.
function collect(data, nodes) {
  if (Array.isArray(data)) {
    for (const item of data) collect(item, nodes)
    return
  }
  if (!data || typeof data !== 'object') return
  if (Array.isArray(data['@graph'])) collect(data['@graph'], nodes)
  if (data['@type']) nodes.push(data)
}

export function extractJsonLd(html) {
  const nodes = []
  for (const [, body] of html.matchAll(JSONLD_SCRIPT)) collect(parseLoose(body), nodes)
  return nodes
}

/* -------------------------------------------------------------- microdata */

// Older Shopify themes have no JSON-LD. They tag the offer in the HTML instead
// (microdata), and put the price in Open Graph meta tags:
//   <link itemprop="availability" href="http://schema.org/InStock">
//   <meta property="og:price:amount" content="94.00">
// We read only these few tags, into the same shape JSON-LD gives, so the
// checks don't care where the data came from. If the page tags more than one
// availability (a grid of related products), we can't tell which is the
// linked one, so we read nothing: never guess.
const TAG = /<(?:link|meta|span|div)\b[^>]*>/gi
// Attribute values are HTML-escaped ("Bear &amp; Son"); undo the common ones.
const ENTITIES = { amp: '&', quot: '"', '#39': "'", apos: "'", lt: '<', gt: '>' }
const unescape = (value) => value?.replace(/&(amp|quot|#39|apos|lt|gt);/g, (_, name) => ENTITIES[name])
const attr = (tag, name) => unescape(tag.match(new RegExp(`\\b${name}\\s*=\\s*["']([^"']*)["']`, 'i'))?.[1])

function tagsWith(html, name, value) {
  return (html.match(TAG) || []).filter((tag) => attr(tag, name) === value)
}

export function extractMicrodataProduct(html) {
  const availability = tagsWith(html, 'itemprop', 'availability')
  if (availability.length !== 1) return null
  const status = attr(availability[0], 'href') ?? attr(availability[0], 'content')
  if (!status) return null
  const meta = (property) => attr(tagsWith(html, 'property', property)[0] ?? '', 'content')
  const offer = { '@type': 'Offer', availability: status }
  const price = meta('og:price:amount')
  const currency = meta('og:price:currency')
  if (price) offer.price = price
  if (currency) offer.priceCurrency = currency
  return { '@type': 'Product', name: meta('og:title'), offers: offer, source: 'microdata' }
}

const isProduct = (node) => [node['@type']].flat().some((type) => type === 'Product' || type === 'ProductGroup')

// What fetchPage stores as `jsonld`: the page's JSON-LD, plus a product read
// from microdata when the JSON-LD has none.
export function extractProductData(html) {
  const nodes = extractJsonLd(html)
  if (nodes.some(isProduct)) return nodes
  const product = extractMicrodataProduct(html)
  return product ? [...nodes, product] : nodes
}

/* ------------------------------------------------------------------ cache */

// A linked page is the same page whoever posted it, so the cache is shared by
// every user. An hour is long enough that a rescan or a busy cron run doesn't
// hit the same shop twice, and short enough that "checked N min ago" is fresh.
// Failures are cached too, so a slow site isn't hammered; refusals by the
// guard are not, since they cost nothing to repeat.
export async function fetchPage(link, policy = DEFAULT_POLICY) {
  // The #fragment never reaches the server, so it mustn't split the cache.
  const rawUrl = link.split('#')[0]
  try {
    const { rows } = await query(
      `SELECT final_url, http_status, jsonld, error, fetched_at FROM url_cache
       WHERE url = $1 AND fetched_at > now() - interval '1 hour'`,
      [rawUrl],
    )
    if (rows[0]) {
      const row = rows[0]
      return { url: rawUrl, finalUrl: row.final_url, status: row.http_status, jsonld: row.jsonld ?? [], error: row.error, fetchedAt: row.fetched_at }
    }
  } catch (err) {
    // A cache miss is only slower; never fail a scan over it.
    console.warn(JSON.stringify({ event: 'url_cache_read_failed', message: err.message }))
  }

  const page = await fetchPageUncached(rawUrl, policy)
  if (['blocked', 'invalid_url'].includes(page.error?.code)) return page

  try {
    await query(
      `INSERT INTO url_cache (url, final_url, http_status, jsonld, error, fetched_at)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (url) DO UPDATE SET final_url = EXCLUDED.final_url, http_status = EXCLUDED.http_status,
         jsonld = EXCLUDED.jsonld, error = EXCLUDED.error, fetched_at = EXCLUDED.fetched_at`,
      [rawUrl, page.finalUrl, page.status, JSON.stringify(page.jsonld), page.error && JSON.stringify(page.error), page.fetchedAt],
    )
  } catch (err) {
    console.warn(JSON.stringify({ event: 'url_cache_write_failed', message: err.message }))
  }
  return page
}
