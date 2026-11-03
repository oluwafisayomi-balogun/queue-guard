// stale_time_phrase: the post names a day that will have passed by the time
// it goes out ("deal ends Nov 30", due Dec 2).
import { datesIn, issue, localDay, shortDay } from './util.js'

// Words that make a date a deadline or an invitation, so a past one is
// clearly wrong. "We opened on Nov 3" is history, not a mistake: it only
// gets a warning.
const DEADLINE = /\b(ends?|ending|until|till|by|before|through|thru|deadline|last (day|chance)|starts?|starting|opens?|join|see you|happening|live|on sale)\b[^.!?\n]{0,25}$/i

export function checkTimePhrases(post, timeZone) {
  const dueAt = new Date(post.dueAt)
  const dueDay = localDay(dueAt, timeZone)
  // "tomorrow" and "tonight" resolve against dueAt, so they can't be past.
  // "yesterday" and "last week" are past on purpose.
  const past = datesIn(post.text, dueAt, timeZone).find((date) => !date.relative && date.day < dueDay)
  if (!past) return []

  const deadline = DEADLINE.test(post.text.slice(0, past.index))
  return [issue(post, 'stale_time_phrase', deadline ? 'error' : 'warning',
    `"${past.text}" will have passed: this post goes out on ${shortDay(dueDay)}`,
    { phrase: past.text, day: past.day, dueDay })]
}
