// link_broken and link_soft404: is the linked page still there?
import { issue } from './util.js'

// Failures that mean the page really can't be reached. Not here on purpose:
// 'blocked' (our own SSRF guard said no) and 'invalid_url'.
const UNREACHABLE = new Set(['dns', 'tls', 'timeout', 'connection', 'too_many_redirects'])

// Event sites delete a cancelled event's page instead of marking it
// EventCancelled (our own Luma test, Nov 3), so a 404 there says more than
// "broken link".
const EVENT_HOST = /(^|\.)(luma\.com|lu\.ma|eventbrite\.[a-z.]+|meetup\.com)$/i

const bareHost = (url) => new URL(url).hostname.replace(/^www\./, '')

export function checkLink(post, link, page) {
  const evidence = { url: link, status: page.status, checkedAt: page.fetchedAt }

  if (page.error) {
    if (!UNREACHABLE.has(page.error.code)) return []
    return [issue(post, 'link_broken', 'error', `The link doesn't load: ${page.error.message.toLowerCase()}`, { ...evidence, reason: page.error.code })]
  }

  // 401, 403 and 429 mean the site turned us away, not that the page is gone.
  // That's "couldn't check": never raise an alarm on a guess.
  if (page.status === 404 || page.status === 410 || page.status >= 500) {
    const title = page.status >= 500
      ? `The linked site is failing (error ${page.status})`
      : EVENT_HOST.test(bareHost(link))
        ? 'This event page is gone. The event may have been cancelled'
        : `The linked page no longer exists (${page.status})`
    return [issue(post, 'link_broken', 'error', title, evidence)]
  }

  // A deep link that now lands on the home page: the product or sale was
  // removed and the shop redirects instead of answering 404.
  const from = new URL(link)
  const to = new URL(page.finalUrl)
  if (from.pathname !== '/' && to.pathname === '/' && bareHost(link) === bareHost(page.finalUrl)) {
    return [issue(post, 'link_soft404', 'warning', 'The link now redirects to the home page', { ...evidence, finalUrl: page.finalUrl })]
  }
  return []
}
