// event_cancelled, event_changed, event_already_started and
// event_date_mismatch: is the linked event still happening when the post says?
import { datesIn, eventDay, issue, mainNode, schemaValue, shortDay, typesOf } from './util.js'

// MusicEvent, BusinessEvent, EducationEvent… any type ending in Event.
const isEvent = (node) => typesOf(node).some((type) => type.endsWith('Event'))

const CHANGED = {
  EventPostponed: 'has been postponed',
  EventRescheduled: 'has been rescheduled',
  EventMovedOnline: 'has moved online',
}

export function checkEvent(post, link, page, timeZone) {
  const event = mainNode(page.jsonld, isEvent, page)
  if (!event) return []
  const name = event.name || 'The linked event'
  const evidence = { url: link, event: name, startDate: event.startDate, checkedAt: page.fetchedAt }
  const status = schemaValue(event.eventStatus)

  // A cancelled event makes everything else about it beside the point.
  if (status === 'EventCancelled') return [issue(post, 'event_cancelled', 'error', `${name} has been cancelled`, evidence)]

  const issues = []
  if (CHANGED[status]) {
    issues.push(issue(post, 'event_changed', 'warning', `${name} ${CHANGED[status]}`, { ...evidence, status, previousStartDate: event.previousStartDate }))
  }

  const dueAt = new Date(post.dueAt)
  const start = new Date(event.startDate)
  const end = new Date(event.endDate ?? event.startDate)
  if (!Number.isNaN(start.getTime()) && start < dueAt) {
    issues.push(end < dueAt
      ? issue(post, 'event_already_started', 'error', `${name} will be over before this post goes out`, evidence)
      // A multi-day event still running: promoting it can be fine, so warn.
      : issue(post, 'event_already_started', 'warning', `${name} will already have started when this post goes out`, evidence))
  }

  // The post names a day and none of them falls within the event. Any match
  // keeps quiet: "tickets until Dec 18, see you Dec 20" is fine.
  const first = eventDay(event.startDate, timeZone)
  const last = eventDay(event.endDate, timeZone) ?? first
  const mentioned = datesIn(post.text, dueAt, timeZone)
  if (first && mentioned.length && !mentioned.some(({ day }) => day >= first && day <= last)) {
    const said = mentioned[0]
    const was = eventDay(event.previousStartDate, timeZone)
    const title = was === said.day
      ? `The post says ${said.text}, but the event moved to ${shortDay(first)}`
      : `The post says ${said.text} (${shortDay(said.day)}), but the event is on ${shortDay(first)}`
    issues.push(issue(post, 'event_date_mismatch', 'warning', title, { ...evidence, postSays: said.text, postDay: said.day, eventDay: first }))
  }
  return issues
}
