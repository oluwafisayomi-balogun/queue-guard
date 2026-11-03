// Runs every check over a queue. scan.js fetches the pages first and hands
// them in as a Map of link → fetchPage() result, so nothing here waits on the
// network.
import { checkChannels, checkFailed } from './channelHealth.js'
import { checkDuplicates } from './duplicates.js'
import { checkEvent } from './event.js'
import { checkLink } from './link.js'
import { checkProduct } from './product.js'
import { checkTimePhrases } from './timePhrases.js'
import { linksIn } from './util.js'

export { linksIn }

// posts:    [{ id, text, dueAt, channelId, status, error? }]
// channels: [{ id, name, displayName, service, timezone, isDisconnected, isQueuePaused }]
// pages:    Map(link → { url, finalUrl, status, jsonld, error, fetchedAt })
export function runChecks({ posts, channels, pages, accountTimezone = 'UTC' }) {
  const timezones = new Map(channels.map((channel) => [channel.id, channel.timezone]))
  const live = posts.filter((post) => post.status !== 'error')
  const issues = []

  for (const post of posts) {
    if (post.status === 'error') {
      issues.push(...checkFailed(post))
      continue
    }
    const timeZone = timezones.get(post.channelId) || accountTimezone
    for (const link of linksIn(post.text)) {
      const page = pages.get(link)
      if (!page) continue
      issues.push(...checkLink(post, link, page))
      if (page.error || page.status >= 400) continue
      issues.push(...checkProduct(post, link, page), ...checkEvent(post, link, page, timeZone))
    }
    issues.push(...checkTimePhrases(post, timeZone))
  }
  issues.push(...checkDuplicates(live), ...checkChannels(channels, posts))

  // One issue per post per kind (the issues table is UNIQUE on it). With two
  // links that both break, the first one is the evidence.
  const seen = new Set()
  return issues.filter(({ postId, channelId, kind }) => {
    const key = `${postId ?? `channel:${channelId}`}:${kind}`
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}
