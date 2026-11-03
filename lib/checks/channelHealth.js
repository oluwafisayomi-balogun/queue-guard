// channel_disconnected, channel_paused and post_failed: problems with the
// channel itself, which no edit to a post can fix.
//
// Not built yet: posting_limit. dailyPostingLimits is a separate query whose
// shape we haven't checked (BUFFER_API_NOTES.md), and it would cost a call.
import { issue } from './util.js'

// One issue per channel, not per post: ten posts in a paused queue are one
// problem. postId is null; scan.js decides how to store it.
export function checkChannels(channels, posts) {
  const queued = Map.groupBy(posts.filter((post) => post.status !== 'error'), (post) => post.channelId)
  const issues = []
  for (const channel of channels) {
    const count = queued.get(channel.id)?.length ?? 0
    if (!count) continue
    const name = channel.displayName || channel.name || channel.service
    const where = { id: null, channelId: channel.id }
    const evidence = { channel: name, service: channel.service, queuedPosts: count }
    if (channel.isDisconnected) {
      issues.push(issue(where, 'channel_disconnected', 'error', `${name} is disconnected: ${count} queued post${count === 1 ? '' : 's'} won't publish`, evidence))
    } else if (channel.isQueuePaused) {
      issues.push(issue(where, 'channel_paused', 'warning', `${name}'s queue is paused: ${count} post${count === 1 ? '' : 's'} on hold`, evidence))
    }
  }
  return issues
}

export function checkFailed(post) {
  if (post.status !== 'error') return []
  return [issue(post, 'post_failed', 'error', 'Buffer could not publish this post', {
    reason: post.error?.message ?? null,
    supportUrl: post.error?.supportUrl ?? null,
  })]
}
