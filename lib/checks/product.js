// product_unavailable, product_backorder and product_price_changed: does the
// linked product still match what the post promises?
import { cleanText, isProduct, issue, mainNode, schemaValue, typesOf } from './util.js'

const UNAVAILABLE = new Set(['OutOfStock', 'SoldOut', 'Discontinued'])
const LATER = new Set(['BackOrder', 'PreOrder', 'PreSale'])

const list = (value) => [value].flat().filter(Boolean)

// Offers can be one object, a list, or an AggregateOffer holding a list.
const offersOf = (node) => list(node?.offers).flatMap((offer) => (offer.offers ? list(offer.offers) : [offer]))

// The offers this link is about. A Shopify link can name a variant
// (?variant=123); then only that variant counts, so a post about size M isn't
// flagged because size L sold out. Without one, every variant counts.
function offersFor(product, link) {
  if (!typesOf(product).includes('ProductGroup')) return offersOf(product)
  const variants = list(product.hasVariant)
  const id = new URL(link).searchParams.get('variant')
  const named = id && variants.find((variant) =>
    [variant['@id'], variant.url, ...offersOf(variant).map((offer) => offer.url)].some((ref) => cleanText(ref)?.includes(`variant=${id}`)))
  return named ? offersOf(named) : variants.flatMap(offersOf)
}

/* ------------------------------------------------------------------ price */

const SYMBOLS = { $: 'USD', '£': 'GBP', '€': 'EUR', '₦': 'NGN' }
const DOLLARS = new Set(['USD', 'CAD', 'AUD', 'NZD', 'SGD', 'HKD'])
const PRICE = /(\$|£|€|₦|\b(?:USD|GBP|EUR|NGN)\s?)(\d[\d,]*(?:\.\d{1,2})?)/gi

// "$18" counts; "$5 off", "free shipping over $50" and "spend $100" don't:
// they're not the product's price.
export function pricesIn(text = '') {
  const prices = []
  for (const match of text.replace(/https?:\/\/\S+/g, ' ').matchAll(PRICE)) {
    const before = text.slice(Math.max(0, match.index - 12), match.index)
    const after = text.slice(match.index + match[0].length, match.index + match[0].length + 5)
    if (/^\s*off\b/i.test(after) || /\b(over|under|above|spend|save)\s*$/i.test(before)) continue
    const currency = SYMBOLS[match[1]] ?? match[1].trim().toUpperCase()
    prices.push({ text: match[0], amount: Number(match[2].replace(/,/g, '')), currency })
  }
  return prices
}

// "$" is written for every dollar currency, so it matches any of them.
const sameCurrency = (a, b) => a === b || (a === 'USD' && DOLLARS.has(b))

// "$24", not "$24.00": posts write whole prices without cents, and the title
// puts the two side by side. "$24.50" keeps its cents.
const money = (amount, currency) => {
  try {
    const whole = Number.isInteger(amount)
    return new Intl.NumberFormat('en-US', { style: 'currency', currency, minimumFractionDigits: whole ? 0 : 2, maximumFractionDigits: 2 }).format(amount)
  } catch {
    return `${amount} ${currency}`
  }
}

export function checkProduct(post, link, page) {
  const product = mainNode(page.jsonld, isProduct, page)
  if (!product) return []
  const offers = offersFor(product, link)
  if (!offers.length) return []

  const name = cleanText(product.name) ?? 'The linked product'
  const evidence = { url: link, product: name, checkedAt: page.fetchedAt, source: product.source ?? 'json-ld' }
  const issues = []

  const states = offers.map((offer) => schemaValue(offer.availability))
  if (states.every((state) => UNAVAILABLE.has(state))) {
    issues.push(issue(post, 'product_unavailable', 'error', `${name} is sold out`, { ...evidence, availability: states[0] }))
  } else if (states.every((state) => UNAVAILABLE.has(state) || LATER.has(state)) && states.some((state) => LATER.has(state))) {
    issues.push(issue(post, 'product_backorder', 'warning', `${name} is on back-order: buyers will wait`, { ...evidence, availability: states.find((state) => LATER.has(state)) }))
  }

  // Compare only prices in the same currency, and stay quiet if any price in
  // the text matches: "was $40, now $24" is fine when the page says $24.
  // A price we can't read as a number ("from 20") is no price to compare.
  const pagePrices = offers
    .map((offer) => ({ amount: Number(cleanText(offer.price) ?? NaN), currency: cleanText(offer.priceCurrency)?.toUpperCase() }))
    .filter((price) => Number.isFinite(price.amount) && price.currency)
  const comparable = pricesIn(post.text).filter((price) => pagePrices.some((p) => sameCurrency(price.currency, p.currency)))
  const matches = comparable.some((price) => pagePrices.some((p) => sameCurrency(price.currency, p.currency) && Math.abs(p.amount - price.amount) < 0.005))
  if (comparable.length && !matches) {
    const now = pagePrices.find((p) => sameCurrency(comparable[0].currency, p.currency))
    issues.push(issue(post, 'product_price_changed', 'warning', `The post says ${comparable[0].text}, the price is now ${money(now.amount, now.currency)}`, {
      ...evidence, postPrice: comparable[0].text, pagePrice: now.amount, currency: now.currency,
    }))
  }
  return issues
}
