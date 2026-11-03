// duplicate_post: two posts in the same channel that say nearly the same
// thing. Followers see both.
//
// Sharing a link isn't enough on its own: a countdown ("Market on Dec 19",
// then "Doors open tomorrow") links the same event on purpose. Those score
// about 0.5; a lightly reworded copy scores above 0.9. So the same link within
// a day needs the words to be 70% alike too, and words 85% alike count at
// any distance.
import { issue, linksIn } from './util.js'

const DAY_MS = 24 * 60 * 60 * 1000
const SIMILAR = 0.85
const SIMILAR_WITH_LINK = 0.7

const normalise = (text = '') => text.replace(/https?:\/\/\S+/g, ' ').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()

function bigrams(text) {
  const counts = new Map()
  for (let i = 0; i < text.length - 1; i++) {
    const pair = text.slice(i, i + 2)
    counts.set(pair, (counts.get(pair) || 0) + 1)
  }
  return counts
}

// Sørensen–Dice on character pairs: 1 is identical, 0 shares nothing. Robust
// to small edits ("Cosy season sorted." vs "Cosy season, sorted!").
export function similarity(a, b) {
  if (a.length < 2 || b.length < 2) return a === b ? 1 : 0
  const left = bigrams(a)
  const right = bigrams(b)
  let shared = 0
  for (const [pair, count] of left) shared += Math.min(count, right.get(pair) || 0)
  return (2 * shared) / (a.length - 1 + b.length - 1)
}

const hours = (ms) => Math.round(ms / 3_600_000)

export function checkDuplicates(posts) {
  const issues = []
  const flagged = new Set()
  const byChannel = Map.groupBy(posts, (post) => post.channelId)

  for (const channelPosts of byChannel.values()) {
    const items = channelPosts.map((post) => ({ post, text: normalise(post.text), links: new Set(linksIn(post.text)), at: new Date(post.dueAt).getTime() }))
    for (let i = 0; i < items.length; i++) {
      for (let j = i + 1; j < items.length; j++) {
        const [a, b] = [items[i], items[j]]
        const gap = Math.abs(a.at - b.at)
        const sharedLink = [...a.links].find((link) => b.links.has(link))
        // Very short texts (a bare link) say nothing about the words.
        const score = a.text.length >= 10 && b.text.length >= 10 ? similarity(a.text, b.text) : 0
        const sameLinkSoon = sharedLink && gap <= DAY_MS && score >= SIMILAR_WITH_LINK
        if (score < SIMILAR && !sameLinkSoon) continue

        const reason = `${Math.round(score * 100)}% the same text${sameLinkSoon ? ', same link' : ''}`
        for (const [self, other] of [[a, b], [b, a]]) {
          if (flagged.has(self.post.id)) continue
          flagged.add(self.post.id)
          issues.push(issue(self.post, 'duplicate_post', 'warning',
            `Nearly the same as another post ${hours(gap)}h ${other.at > self.at ? 'later' : 'earlier'} (${reason})`,
            { otherPostId: other.post.id, otherDueAt: other.post.dueAt, similarity: Math.round(score * 100) / 100, sharedLink: sharedLink ?? null }))
        }
      }
    }
  }
  return issues
}
