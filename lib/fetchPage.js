// The only place Queue Guard fetches an outside URL. Every link in a post is
// user input, fetched from our own server, so without a guard a post holding
// http://169.254.169.254/ would make us read our host's metadata endpoint
// (SSRF).
//
// Built on node:http rather than fetch() for one reason: http.request takes a
// `lookup` function, so the address we check is the address we connect to.
// Checking DNS first and then letting fetch() resolve again would leave a gap
// (DNS rebinding: public IP for the check, 127.0.0.1 for the connect).
import dns from 'node:dns'
import http from 'node:http'
import https from 'node:https'
import net from 'node:net'
import { pipeline } from 'node:stream'
import zlib from 'node:zlib'
import { cleanText, isEvent, isProduct, typesOf } from './checks/util.js'
import { query } from './db.js'

const MAX_BYTES = 2 * 1024 * 1024
// What one page may take up in url_cache. Real pages keep 1 to 4 KB; this is
// room for a product with several hundred variants.
const MAX_STORED_BYTES = 128 * 1024
const MAX_REDIRECTS = 5
// Honest on purpose. Shopify answered 429 to curl posing as Chrome and 200 to
// this name (Nov 3): a faked browser looks like a scraper. Never spoof one.
const USER_AGENT = 'QueueGuard/1.0 (+https://queue-guard.vercel.app)'
const REDIRECTS = new Set([301, 302, 303, 307, 308])

// Private, loopback, link-local, CGNAT, documentation and reserved ranges.
// Node checks IPv4 rules against IPv4-mapped IPv6 too (::ffff:127.0.0.1), so
// the mapped range itself must NOT be listed: Node stores every IPv4 address
// as mapped internally, and ::ffff:0:0/96 would block the whole internet.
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
  if (!decoder && encoding !== 'identity') return ''
  // pipeline, not res.pipe(): pipe() doesn't pass an error on, so when the
  // timeout killed a stalled gzip page the decoder went on waiting forever.
  // The callback is empty because the loop below throws the same error.
  const stream = decoder ? pipeline(res, decoder(), () => {}) : res
  const chunks = []
  let size = 0
  for await (const chunk of stream) {
    chunks.push(chunk)
    size += chunk.length
    if (size >= MAX_BYTES) break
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
//   { url, finalUrl, status, jsonld: [...facts], error: null | { code, message }, fetchedAt }
export async function fetchPageUncached(rawUrl, policy = DEFAULT_POLICY) {
  const signal = AbortSignal.timeout(policy.timeoutMs)
  const lookup = guardedLookup(policy.isBlocked)
  const result = { url: rawUrl, finalUrl: rawUrl, status: null, jsonld: [], error: null, fetchedAt: new Date() }

  try {
    let url = checkUrl(rawUrl, policy)
    for (let hop = 0; ; hop++) {
      result.finalUrl = url.href
      const res = await get(url, { lookup, signal })
      try {
        const location = res.headers.location
        if (REDIRECTS.has(res.statusCode) && location) {
          if (hop === MAX_REDIRECTS) throw new FetchError('too_many_redirects', `More than ${MAX_REDIRECTS} redirects`)
          url = checkUrl(new URL(location, url).href, policy)
          continue
        }
        result.status = res.statusCode
        const type = res.headers['content-type'] || ''
        // Only a successful HTML page can describe a product or event.
        if (res.statusCode >= 200 && res.statusCode < 300 && (!type || /html/i.test(type))) {
          result.jsonld = factsFrom(extractProductData(await readBody(res)))
        }
        return result
      } finally {
        // Hang up whatever happened. A redirect or a video link has a body we
        // never read, and draining it could download gigabytes.
        res.destroy()
      }
    }
  } catch (err) {
    result.error = classify(err, signal)
    return result
  }
}

/* ------------------------------------------------------------ reading HTML */

// Everything below runs on a page someone else wrote, up to 2 MB of it, on the
// one thread that serves every request. So each step moves forward through the
// text once. No regex here may rescan the same stretch from many starting
// points: /<div\b[^>]*>/ does, on a page of "<div <div <div" with no ">".

// The next whole tag that `opening` (a /g regex) starts, or null. It leaves
// opening.lastIndex after the tag, so the next call carries on from there.
function nextTag(html, opening) {
  const match = opening.exec(html)
  if (!match) return null
  const end = html.indexOf('>', opening.lastIndex)
  if (end === -1) return null // no ">" from here on, so no later tag closes either
  opening.lastIndex = end + 1
  return html.slice(match.index, end + 1)
}

/* ---------------------------------------------------------------- JSON-LD */

const JSONLD_TYPE = /\btype\s*=\s*["']?application\/ld\+json/i

// Takes off the <!-- --> or CDATA wrapper (often behind a //) that some sites
// put around their JSON-LD.
function unwrap(text) {
  let body = text.trim()
  if (body.startsWith('<!--')) body = body.slice(4).trimStart()
  if (body.endsWith('-->')) body = body.slice(0, -3).trimEnd()

  const start = body.startsWith('//') ? body.slice(2).trimStart() : body
  if (start.startsWith('<![CDATA[')) body = start.slice(9)
  if (body.endsWith(']]>')) {
    body = body.slice(0, -3).trimEnd()
    if (body.endsWith('//')) body = body.slice(0, -2)
  }
  return body
}

// Real sites ship sloppy JSON-LD: wrapped blocks, and raw newlines inside
// strings, which JSON.parse rejects. Control characters become spaces, which
// is harmless outside strings too. A block that still won't parse is skipped:
// one broken block mustn't hide the others.
function parseLoose(text) {
  try {
    return JSON.parse(unwrap(text).replace(/[\u0000-\u001f]+/g, ' '))
  } catch {
    return undefined
  }
}

// Flattens top-level arrays and @graph into one list of typed nodes. Nested
// nodes (a Product's offers, an Event's location) stay where they are.
// Real pages nest two or three deep; the limit stops a page of 100,000 "["
// from overflowing the stack.
const MAX_DEPTH = 10

function collect(data, nodes, depth = 0) {
  if (depth > MAX_DEPTH) return
  if (Array.isArray(data)) {
    for (const item of data) collect(item, nodes, depth + 1)
    return
  }
  if (!data || typeof data !== 'object') return
  if (Array.isArray(data['@graph'])) collect(data['@graph'], nodes, depth + 1)
  if (data['@type']) nodes.push(data)
}

export function extractJsonLd(html) {
  const nodes = []
  const opening = /<script\b/gi
  const closing = /<\/script\s*>/gi
  for (let tag = nextTag(html, opening); tag; tag = nextTag(html, opening)) {
    if (!JSONLD_TYPE.test(tag)) continue
    const start = opening.lastIndex
    closing.lastIndex = start
    const close = closing.exec(html)
    if (!close) break // nothing after this closes, so no later block does either
    collect(parseLoose(html.slice(start, close.index)), nodes)
    opening.lastIndex = closing.lastIndex
  }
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
//
// Attribute values are HTML-escaped ("Bear &amp; Son"); undo the common ones.
const ENTITIES = { amp: '&', quot: '"', '#39': "'", apos: "'", lt: '<', gt: '>' }
const unescape = (value) => value?.replace(/&(amp|quot|#39|apos|lt|gt);/g, (_, name) => ENTITIES[name])
const ATTRIBUTES = Object.fromEntries(['itemprop', 'property', 'href', 'content']
  .map((name) => [name, new RegExp(`\\b${name}\\s*=\\s*["']([^"']*)["']`, 'i')]))
const attr = (tag, name) => unescape(tag.match(ATTRIBUTES[name])?.[1])

export function extractMicrodataProduct(html) {
  let availability = null
  const meta = new Map() // the first tag for each property wins
  const opening = /<(?:link|meta|span|div)\b/gi
  for (let tag = nextTag(html, opening); tag; tag = nextTag(html, opening)) {
    if (attr(tag, 'itemprop') === 'availability') {
      if (availability) return null
      availability = tag
    }
    const property = attr(tag, 'property')
    if (property?.startsWith('og:') && !meta.has(property)) meta.set(property, attr(tag, 'content'))
  }
  if (!availability) return null
  const status = attr(availability, 'href') ?? attr(availability, 'content')
  if (!status) return null
  const offer = { '@type': 'Offer', availability: status }
  const price = meta.get('og:price:amount')
  const currency = meta.get('og:price:currency')
  if (price) offer.price = price
  if (currency) offer.priceCurrency = currency
  return { '@type': 'Product', name: meta.get('og:title'), offers: offer, source: 'microdata' }
}

// The page's JSON-LD, plus a product read from microdata when the JSON-LD has
// none.
export function extractProductData(html) {
  const nodes = extractJsonLd(html)
  if (nodes.some(isProduct)) return nodes
  const product = extractMicrodataProduct(html)
  return product ? [...nodes, product] : nodes
}

/* -------------------------------------------------------- what we keep */

// A page can put anything in its JSON-LD: a number where a URL belongs, an
// object as a name, a megabyte of description. We keep the few fields the
// checks read, as plain text or numbers, and leave out whatever is neither.
// The checks then never meet an odd value, and url_cache never stores one.
const PRODUCT_FIELDS = ['name', 'url', '@id', 'source']
const OFFER_FIELDS = ['availability', 'price', 'priceCurrency', 'url']
const EVENT_FIELDS = ['name', 'url', '@id', 'startDate', 'endDate', 'previousStartDate', 'eventStatus']

function pick(node, fields) {
  const kept = {}
  for (const field of fields) {
    const value = Number.isFinite(node[field]) ? node[field] : cleanText(node[field])
    if (value != null) kept[field] = value
  }
  return kept
}

// One object or a list of them, kept in the shape it came in. Something that
// isn't an object (an offer given as a bare URL) stays as an empty one: it
// still counts as an offer we know nothing about.
const each = (value, fn) => (Array.isArray(value) ? value.filter(Boolean).map(fn) : fn(value))

function pickOffer(offer) {
  const kept = pick(offer, OFFER_FIELDS)
  if (offer.offers) kept.offers = each(offer.offers, (inner) => pick(inner, OFFER_FIELDS))
  return kept
}

function pickProduct(node) {
  const kept = pick(node, PRODUCT_FIELDS)
  if (node.offers) kept.offers = each(node.offers, pickOffer)
  return kept
}

export function factsFrom(nodes) {
  const facts = nodes.filter((node) => isProduct(node) || isEvent(node)).map((node) => {
    const types = typesOf(node)
    const kept = { '@type': types.length > 1 ? types : types[0] }
    if (isEvent(node)) Object.assign(kept, pick(node, EVENT_FIELDS))
    if (isProduct(node)) Object.assign(kept, pickProduct(node))
    if (isProduct(node) && node.hasVariant) kept.hasVariant = each(node.hasVariant, pickProduct)
    return kept
  })
  // Keeping only part of the list could judge the wrong product, so a page
  // over the limit counts as one we couldn't check.
  if (Buffer.byteLength(JSON.stringify(facts)) > MAX_STORED_BYTES) {
    throw new FetchError('too_large', 'The page lists more products or events than Queue Guard can check')
  }
  return facts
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

// Rows past the hour are never read again, so they go. Called by the daily run
// and by every scan, so the table holds little more than what's in use.
export async function deleteExpiredPages() {
  await query(`DELETE FROM url_cache WHERE fetched_at <= now() - interval '1 hour'`)
}
