import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { seedPosts } from '../scripts/seed-posts.js'
import { extractProductData, factsFrom } from '../lib/fetchPage.js'
import { runChecks } from '../lib/checks/index.js'
import { checkLink } from '../lib/checks/link.js'
import { checkProduct, pricesIn } from '../lib/checks/product.js'
import { checkEvent } from '../lib/checks/event.js'
import { cleanText, datesIn, eventDay, linksIn } from '../lib/checks/util.js'
import { checkTimePhrases } from '../lib/checks/timePhrases.js'
import { checkDuplicates } from '../lib/checks/duplicates.js'

const LAGOS = 'Africa/Lagos'
const CHECKED = new Date('2026-11-03T12:00:00Z')

// A page as fetchPage() would return it, built from a saved file.
async function pageFrom(path, url, extra = {}) {
  const html = await readFile(new URL(path, import.meta.url), 'utf8')
  return { url, finalUrl: url, status: 200, jsonld: extractProductData(html), error: null, fetchedAt: CHECKED, ...extra }
}
const fixture = (file, url) => pageFrom(`./fixtures/${file}`, url)
const post = (text, dueAt, extra = {}) => ({ id: 'p1', channelId: 'c1', status: 'scheduled', text, dueAt, ...extra })

/* ------------------------------------------- the exam: the seeded queue */

// Every seed post lists the issues a scan should raise (scripts/seed-posts.js).
// The pages are the real demo files; the three planted failures are what
// fetchPage reports for them.
test('the seeded queue raises exactly the planted issues', async () => {
  const BASE = 'https://queue-guard.vercel.app'
  const posts = seedPosts(BASE).map((seed, i) => ({
    id: `post-${i}`, channelId: seed.channel, status: 'scheduled', text: seed.text, dueAt: new Date(seed.dueAt).toISOString(), expect: seed.expect,
  }))

  const pages = new Map()
  for (const { text } of posts) {
    for (const link of text.match(/https?:\/\/\S+/g) || []) {
      const path = link.slice(BASE.length)
      if (path === '/demo/shop/limited-scarf') pages.set(link, { url: link, finalUrl: link, status: 404, jsonld: [], error: null, fetchedAt: CHECKED })
      else if (path === '/demo/shop/winter-sale') pages.set(link, { url: link, finalUrl: `${BASE}/`, status: 200, jsonld: [], error: null, fetchedAt: CHECKED })
      else if (!link.startsWith(BASE)) pages.set(link, { url: link, finalUrl: link, status: null, jsonld: [], error: { code: 'dns', message: 'The domain does not exist or could not be looked up' }, fetchedAt: CHECKED })
      else pages.set(link, await pageFrom(`../public${path}.html`, link))
    }
  }

  const channels = ['bluesky', 'instagram'].map((id) => ({ id, name: id, service: id, timezone: LAGOS, isDisconnected: false, isQueuePaused: true }))
  const issues = runChecks({ posts, channels, pages })

  for (const p of posts) {
    const raised = issues.filter((found) => found.postId === p.id).map((found) => found.kind).sort()
    assert.deepEqual(raised, [...p.expect].sort(), `${p.channelId} ${p.dueAt}: ${p.text}\n${JSON.stringify(issues.filter((found) => found.postId === p.id), null, 1)}`)
  }
  // Both test queues are paused on purpose: one issue per channel, not per post.
  assert.deepEqual(issues.filter((found) => found.postId === null).map((found) => `${found.channelId}:${found.kind}`).sort(),
    ['bluesky:channel_paused', 'instagram:channel_paused'])
})

// Never seeded: a real disconnected channel can't be planted from a script.
test('a disconnected channel is one error, and outranks being paused', () => {
  const channels = [{ id: 'c1', name: 'Harbor', service: 'bluesky', timezone: LAGOS, isDisconnected: true, isQueuePaused: true }]
  const posts = [post('First', '2026-12-01T10:00:00Z'), post('Second', '2026-12-02T10:00:00Z', { id: 'p2' })]
  const found = runChecks({ posts, channels, pages: new Map() })
  assert.deepEqual(found.map((issue) => [issue.postId, issue.kind, issue.severity]), [[null, 'channel_disconnected', 'error']])
  assert.match(found[0].title, /2 queued posts won't publish/)
})

/* --------------------------------------------------------- real pages */

test('Shopify: an all-sold-out product is flagged, in its own currency', async () => {
  const link = 'https://calmabybejhay.com/products/blush-softwear-set?variant=44941765902471'
  const page = await fixture('shopify-calma-blush.html', link)
  const issues = checkProduct(post(`Blush set, just ₦35,000 ${link}`, '2026-12-01T10:00:00Z'), link, page)
  assert.deepEqual(issues.map((found) => found.kind), ['product_unavailable'])
})

test('Shopify: a link to an in-stock size stays quiet while other sizes are sold out', async () => {
  const link = 'https://calmabybejhay.com/products/cashmere-serenity-set?variant=44942036566151' // size M
  const page = await fixture('shopify-calma-cashmere.html', link)
  assert.deepEqual(checkProduct(post(`Cashmere set ${link}`, '2026-12-01T10:00:00Z'), link, page), [])

  // The same page linked at size L, which is sold out.
  const sizeL = 'https://calmabybejhay.com/products/cashmere-serenity-set?variant=44942036598919'
  assert.deepEqual(checkProduct(post(`Cashmere set ${sizeL}`, '2026-12-01T10:00:00Z'), sizeL, { ...page, url: sizeL }).map((found) => found.kind), ['product_unavailable'])

  // No size in the link: some sizes are left, so it's not sold out.
  const plain = 'https://calmabybejhay.com/products/cashmere-serenity-set'
  assert.deepEqual(checkProduct(post(`Cashmere set ${plain}`, '2026-12-01T10:00:00Z'), plain, page), [])
})

test('Shopify microdata: the price is checked on an older theme too', async () => {
  const link = 'https://www.mollyjogger.com/products/bear-son-lock-back-scrimshaw-kit'
  const page = await fixture('shopify-mollyjogger.html', link)
  assert.deepEqual(checkProduct(post(`Scrimshaw kit, $94 ${link}`, '2026-12-01T10:00:00Z'), link, page), [])
  const [changed] = checkProduct(post(`Scrimshaw kit, $80 ${link}`, '2026-12-01T10:00:00Z'), link, page)
  assert.equal(changed.kind, 'product_price_changed')
  assert.equal(changed.title, 'The post says $80, the price is now $94')
})

test('Luma and Eventbrite: events that are over are flagged', async () => {
  const luma = 'https://luma.com/tfltpt3f'
  const [over] = checkEvent(post(`Join our mentorship session ${luma}`, '2026-12-01T10:00:00Z'), luma, await fixture('luma-past-online.html', luma), LAGOS)
  assert.equal(over.kind, 'event_already_started')
  assert.equal(over.severity, 'error')

  const eventbrite = 'https://www.eventbrite.com/e/great-grace-conference-africa-2026-online-tickets-1983364023184'
  const issues = checkEvent(post(`Great Grace ${eventbrite}`, '2026-12-01T10:00:00Z'), eventbrite, await fixture('eventbrite-past-business.html', eventbrite), LAGOS)
  assert.deepEqual(issues.map((found) => found.kind), ['event_already_started'])
})

test('Luma: a moved event is caught by the date in the post, and only by that', async () => {
  const link = 'https://luma.com/7p5fg8hm'
  const page = await fixture('luma-moved.html', link) // moved Dec 1 → Dec 5
  const issues = checkEvent(post(`See you Dec 1! ${link}`, '2026-11-25T10:00:00Z'), link, page, LAGOS)
  assert.deepEqual(issues.map((found) => found.kind), ['event_date_mismatch'])
  assert.equal(issues[0].title, 'The post says Dec 1 (Dec 1), but the event is on Dec 5')
  assert.deepEqual(checkEvent(post(`See you Dec 5! ${link}`, '2026-11-25T10:00:00Z'), link, page, LAGOS), [])
})

test('Eventbrite: an upcoming event with the right date is quiet', async () => {
  const link = 'https://www.eventbrite.com/e/finest-worship-2026-tickets-1997146634345'
  const page = await fixture('eventbrite-upcoming.html', link)
  assert.deepEqual(checkEvent(post(`Finest Worship, Nov 20. ${link}`, '2026-11-15T10:00:00Z'), link, page, LAGOS), [])
})

/* ---------------------------------------------------------- the traps */

test('a site that turns us away (403, 429) or our own guard is never "broken"', () => {
  const link = 'https://shop.example.com/products/x'
  for (const page of [
    { status: 403, error: null }, { status: 429, error: null }, { status: 401, error: null },
    { status: null, error: { code: 'blocked', message: 'private address' } },
  ]) {
    assert.deepEqual(checkLink(post(link, '2026-12-01T10:00:00Z'), link, { url: link, finalUrl: link, fetchedAt: CHECKED, ...page }), [])
  }
})

test('a 404 on an event site says the event may have been cancelled', () => {
  const link = 'https://luma.com/hwrvlxag' // our own cancelled test event
  const [gone] = checkLink(post(link, '2026-12-01T10:00:00Z'), link, { url: link, finalUrl: link, status: 404, error: null, fetchedAt: CHECKED })
  assert.equal(gone.kind, 'link_broken')
  assert.match(gone.title, /may have been cancelled/)
})

test('time phrases: a past deadline is an error, past history is a warning, vague days are ignored', () => {
  const due = '2026-12-02T09:00:00Z'
  assert.equal(checkTimePhrases(post('Sale ends Nov 30!', due), LAGOS)[0].severity, 'error')
  assert.equal(checkTimePhrases(post('We opened our doors on Nov 3. Thanks for a great month', due), LAGOS)[0].severity, 'warning')
  assert.deepEqual(checkTimePhrases(post('Black Friday deals all weekend', due), LAGOS), [])
  assert.deepEqual(checkTimePhrases(post('Doors open tomorrow at 10am', due), LAGOS), [])
  assert.deepEqual(checkTimePhrases(post('Sale ends Dec 2. Last day!', due), LAGOS), [], 'the same day is not past')
  assert.deepEqual(checkTimePhrases(post('Sale ends Jan 5', '2026-12-20T09:00:00Z'), LAGOS), [], 'Jan 5 in December means next year')
  assert.deepEqual(checkTimePhrases(post('Read it at https://blog.example.com/2026/11/01/recap', due), LAGOS), [], 'dates in links are not dates in the text')
})

test('time phrases: the day is the channel\'s day, not the server\'s', () => {
  // 23:30 UTC on Dec 1 is already Dec 2 in Lagos.
  assert.equal(checkTimePhrases(post('Offer ends Dec 1', '2026-12-01T23:30:00Z'), LAGOS).length, 1)
  assert.equal(checkTimePhrases(post('Offer ends Dec 1', '2026-12-01T23:30:00Z'), 'UTC').length, 0)
})

test('prices: discounts and thresholds are not the product price', () => {
  assert.deepEqual(pricesIn('Now $24, was $40').map((p) => p.amount), [24, 40])
  assert.deepEqual(pricesIn('$5 off, free shipping over $50, spend $100'), [])
  assert.deepEqual(pricesIn('Just ₦35,000 or USD 25').map((p) => [p.amount, p.currency]), [[35000, 'NGN'], [25, 'USD']])
  assert.deepEqual(pricesIn('25% off everything'), [])
})

test('links: punctuation after a link is dropped, inside it is kept', () => {
  assert.deepEqual(linksIn('See https://a.test/x. (Or https://a.test/y?b=1,2)!'), ['https://a.test/x', 'https://a.test/y?b=1,2'])
  assert.deepEqual(linksIn('https://a.test/a...b?!;:)].,'), ['https://a.test/a...b'])
  assert.deepEqual(linksIn('No links here.'), [])
})

test('long post text is read in linear time', () => {
  const shapes = {
    'dots in a link': (n) => `https://a.test/${'.'.repeat(n)}a`,
    'many links': (n) => 'https://a.test/ '.repeat(n / 16),
    'links run together': (n) => 'https://'.repeat(n / 8),
    'commas in a price': (n) => `$1${','.repeat(n)}a`,
    'digits in a price': (n) => `$${'1'.repeat(n)}a`,
    'currency signs': (n) => '$'.repeat(n),
    'currency codes': (n) => 'USD '.repeat(n / 4),
    spaces: (n) => `a${' '.repeat(n)}a`,
  }
  const readers = { linksIn, pricesIn, datesIn: (text) => datesIn(text, new Date('2026-12-15T10:00:00Z'), LAGOS) }
  for (const [shape, make] of Object.entries(shapes)) {
    const text = make(60_000)
    for (const [name, read] of Object.entries(readers)) {
      const started = performance.now()
      read(text)
      const ms = performance.now() - started
      assert.ok(ms < 1_000, `${name}, ${shape}: ${Math.round(ms)} ms`)
    }
  }
})

test('a failed post says why, with Buffer\'s help link', () => {
  const failed = post('Hello', '2026-12-01T10:00:00Z', { status: 'error', error: { message: 'The access token expired', supportUrl: 'https://support.buffer.com/x' } })
  const [found] = runChecks({ posts: [failed], channels: [], pages: new Map() })
  assert.equal(found.kind, 'post_failed')
  assert.deepEqual(found.evidence, { reason: 'The access token expired', supportUrl: 'https://support.buffer.com/x' })
})

test('duplicates: only in the same channel, and a shared link alone is not enough', () => {
  const link = 'https://shop.example.com/hoodie'
  const a = { id: 'a', channelId: 'c1', text: `Cosy season sorted. Our hoodie comes in four colours. ${link}`, dueAt: '2026-12-04T11:00:00Z' }
  const b = { ...a, id: 'b', text: `Cosy season, sorted! Our hoodie now comes in four colours. ${link}`, dueAt: '2026-12-10T19:00:00Z' }
  assert.deepEqual(checkDuplicates([a, b]).map((found) => found.postId), ['a', 'b'])
  assert.deepEqual(checkDuplicates([a, { ...b, channelId: 'c2' }]), [])

  // A countdown links the same page on purpose (similarity ~0.5).
  const countdown = { id: 'c', channelId: 'c1', text: `Doors open tomorrow at 10am, see the hoodie in person. ${link}`, dueAt: '2026-12-04T20:00:00Z' }
  assert.deepEqual(checkDuplicates([a, countdown]), [], 'same link, different message')
  // 70–85% alike counts only with the same link within a day.
  // 70–85% alike (0.74 here) counts only with the same link within a day.
  const close = { id: 'd', channelId: 'c1', text: `Cosy season is here. The hoodie now comes in four colours. ${link}`, dueAt: '2026-12-04T20:00:00Z' }
  assert.equal(checkDuplicates([a, close]).length, 2, 'same link, 9 hours apart')
  assert.deepEqual(checkDuplicates([a, { ...close, dueAt: '2026-12-08T20:00:00Z' }]), [], 'same link, days apart')
  assert.deepEqual(checkDuplicates([a, { ...close, text: close.text.replace(link, 'https://shop.example.com/other') }]), [], 'different link')
})

/* ---------------------------------------------------------- odd values */

test('no JSON-LD value can make a check throw, or leave something Postgres refuses', () => {
  const odd = [null, true, 0, 7, -1, 1e999, '', ' ', '\u0000', '\ud83d', 'x'.repeat(5_000), '2026-99-99', '+275760-09-13T00:00:00Z', [], {}, [null], [[]], ['x'], [{}],
    JSON.parse('{"toString":1,"valueOf":1}'), JSON.parse('[{"toString":1}]')]
  const link = 'https://shop.test/mug?variant=1'
  const base = {
    product: { '@type': 'Product', name: 'Mug', url: link, offers: { availability: 'OutOfStock', price: '18', priceCurrency: 'USD', url: link } },
    group: { '@type': 'ProductGroup', name: 'Mug', hasVariant: [{ '@id': link, url: link, offers: [{ availability: 'BackOrder', price: 18, priceCurrency: 'USD', url: link }] }] },
    event: { '@type': 'Event', name: 'Fair', startDate: '2026-12-10', endDate: '2026-12-11', previousStartDate: '2026-12-12', eventStatus: 'EventRescheduled' },
  }
  const twin = { '@type': ['Product', 'Event'], url: 'https://shop.test/other' }
  // Every copy of the node with one value, at any depth, swapped for an odd one.
  function* swaps(node) {
    for (const key of Object.keys(node)) {
      for (const value of odd) yield Array.isArray(node) ? Object.assign([...node], { [key]: value }) : { ...node, [key]: value }
      if (node[key] && typeof node[key] === 'object') {
        for (const inner of swaps(node[key])) yield Array.isArray(node) ? Object.assign([...node], { [key]: inner }) : { ...node, [key]: inner }
      }
    }
  }
  let tried = 0
  for (const node of Object.values(base).flatMap((node) => [...swaps(node)])) {
    for (const nodes of [[node], [node, twin]]) {
      // As the scan sees it, and raw, as a row cached by an older version.
      for (const jsonld of [factsFrom(nodes), nodes]) {
        const page = { url: link, finalUrl: link, status: 200, jsonld, error: null, fetchedAt: CHECKED }
        const issues = runChecks({ posts: [post(`Only $20, Dec 12 ${link}`, '2026-12-15T10:00:00Z')], channels: [], pages: new Map([[link, page]]) })
        const saved = JSON.stringify(issues)
        assert.ok(!/\\u0000|\\ud83d|NaN|object Object/.test(saved), saved)
        tried++
      }
    }
  }
  assert.ok(tried > 1_000, `only ${tried} tried`)
})

test('a price that is not a number is not compared', () => {
  const link = 'https://shop.test/mug'
  const page = { finalUrl: link, fetchedAt: CHECKED, jsonld: [{ '@type': 'Product', name: 'Mug', offers: { price: 'from 20', priceCurrency: 'USD' } }] }
  assert.deepEqual(checkProduct(post(`Mugs, $18 ${link}`, '2026-12-01T10:00:00Z'), link, page), [])
})

test('text is cleaned for storage, and a day that does not exist is no day', () => {
  assert.equal(cleanText('Caf\u00e9 \u{1F600}'), 'Caf\u00e9 \u{1F600}')
  assert.equal(cleanText('a\u0000b\ud83d'), 'ab\ufffd')
  assert.equal(cleanText(1984), '1984')
  for (const value of ['', null, undefined, {}, [], true, NaN]) assert.equal(cleanText(value), null)
  assert.equal(eventDay('2026-99-99', LAGOS), null)
  assert.equal(eventDay('2026-12-19T10:00:00+01:00', LAGOS), '2026-12-19')
})
