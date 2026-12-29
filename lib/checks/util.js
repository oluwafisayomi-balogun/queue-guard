// Helpers shared by the checks. Every check is a pure function: a post and
// what we learned about its links in, a list of issues out. No network, no
// database, no clock (dates resolve against the post's dueAt), so each one is
// tested against saved pages in test/fixtures/.
import * as chrono from 'chrono-node'

// The shape every check returns; scan.js stores it in the issues table.
// postId is null for a channel-level issue (a paused queue).
export function issue(post, kind, severity, title, evidence = {}) {
  return { postId: post.id ?? null, channelId: post.channelId, kind, severity, title, evidence }
}

/* ------------------------------------------------------------------ links */

// Trailing punctuation belongs to the sentence, not the link: "see example.com/x."
// A loop from the end, because /[.,!?;:)\]]+$/ tries again from every dot: a
// link with 60 KB of dots in the middle took 6 seconds.
const TRAILING = '.,!?;:)]'

function trimLink(link) {
  let end = link.length
  while (end > 0 && TRAILING.includes(link[end - 1])) end--
  return link.slice(0, end)
}

export function linksIn(text = '') {
  return (text.match(/https?:\/\/[^\s<>"']+/g) || []).map(trimLink)
}

const stripLinks = (text = '') => text.replace(/https?:\/\/\S+/g, ' ')

const samePath = (a, b) => {
  try {
    return new URL(a).pathname.replace(/\/$/, '') === new URL(b).pathname.replace(/\/$/, '')
  } catch {
    return false
  }
}

/* ------------------------------------------------------------------- text */

// Postgres refuses NUL characters and half an emoji in JSON, and one refused
// value would fail the whole scan.
export const storable = (text) => (text ?? '').replaceAll('\0', '').toWellFormed()

/* ---------------------------------------------------------------- JSON-LD */

// Text as we can store and show it, or null for anything that isn't text.
const MAX_TEXT = 1_000

export function cleanText(value) {
  if (Number.isFinite(value)) return String(value)
  if (typeof value !== 'string') return null
  return value.replaceAll('\0', '').slice(0, MAX_TEXT).toWellFormed() || null
}

export const typesOf = (node) => [node?.['@type']].flat().map(cleanText).filter(Boolean)
export const isProduct = (node) => typesOf(node).some((type) => type === 'Product' || type === 'ProductGroup')
// MusicEvent, BusinessEvent, EducationEvent… any type ending in Event.
export const isEvent = (node) => typesOf(node).some((type) => type.endsWith('Event'))

// "https://schema.org/OutOfStock", "http://schema.org/OutOfStock" and bare
// "OutOfStock" (Eventbrite) all mean the same thing.
export const schemaValue = (value) => (typeof value === 'string' ? value.split('/').pop() : null)

// A page can describe more than one thing (a product plus "you may also like").
// Use the only match, or the one whose url is the link; otherwise read nothing
// rather than judge the wrong item.
export function mainNode(nodes, isWanted, page) {
  const matches = nodes.filter(isWanted)
  if (matches.length <= 1) return matches[0] ?? null
  return matches.find((node) => [node.url, node['@id']].some((id) => {
    try {
      return id && samePath(new URL(id, page.finalUrl).href, page.finalUrl)
    } catch {
      return false
    }
  })) ?? null
}

/* ------------------------------------------------------------------ dates */

// 'YYYY-MM-DD' for an instant as seen in a timezone. en-CA formats that way.
export function localDay(date, timeZone) {
  const format = (zone) => new Intl.DateTimeFormat('en-CA', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(date)
  try {
    return format(timeZone || 'UTC')
  } catch {
    return format('UTC') // an unknown timezone name
  }
}

// Minutes ahead of UTC for a timezone at an instant (Lagos: 60). chrono needs
// it to resolve "tomorrow at 10am" in the channel's time, not the server's.
function offsetMinutes(date, timeZone) {
  try {
    const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
      timeZone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric',
    }).formatToParts(date).map(({ type, value }) => [type, Number(value)]))
    const asUtc = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute)
    return Math.round((asUtc - Math.floor(date.getTime() / 60_000) * 60_000) / 60_000)
  } catch {
    return 0
  }
}

const pad = (n) => String(n).padStart(2, '0')

// Days the post's text names, resolved against when the post goes out.
//   "ends Nov 30" → 2026-11-30 · "tomorrow at 10am" (due Dec 16) → 2026-12-17
// A weekday alone ("Black Friday", "this weekend") is skipped: chrono guesses
// which week, and a guess is not evidence. Links are removed first, since
// paths like /2026/12/05/ read as dates.
export function datesIn(text, dueAt, timeZone) {
  const results = chrono.parse(stripLinks(text), { instant: dueAt, timezone: offsetMinutes(dueAt, timeZone) })
  return results
    .filter((result) => result.start.isCertain('day') && result.start.isCertain('month'))
    .map((result) => ({
      text: result.text,
      index: result.index,
      day: `${result.start.get('year')}-${pad(result.start.get('month'))}-${pad(result.start.get('day'))}`,
      relative: /\b(today|tonight|tomorrow|yesterday|ago|next|last)\b/i.test(result.text),
    }))
}

// The day an event happens, as its organiser wrote it. A startDate with an
// offset ("2026-12-19T10:00:00+01:00") or no time is taken at its word; only
// a UTC "Z" time is moved into the channel's timezone.
export function eventDay(value, timeZone) {
  if (typeof value !== 'string') return null
  const written = /^\d{4}-\d{2}-\d{2}($|T.*[+-]\d{2}:?\d{2}$)/.test(value)
  const date = new Date(written ? value.slice(0, 10) : value)
  // "2026-99-99" is no day at all, and a year past 9999 is no event.
  if (Number.isNaN(date.getTime()) || date.getUTCFullYear() >= 9999) return null
  return written ? value.slice(0, 10) : localDay(date, timeZone)
}

// "2026-12-17" → "Dec 17", the way the posts write dates.
export function shortDay(day) {
  const [year, month, date] = day.split('-').map(Number)
  return new Date(Date.UTC(year, month - 1, date)).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' })
}
