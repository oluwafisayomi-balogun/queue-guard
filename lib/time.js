// Wall-clock time in a timezone, both ways. A reschedule is chosen and shown
// in the channel's timezone (when its audience sees it), never the server's
// or the browser's, so the browser sends "2026-12-08T09:00" and the server
// turns it into an instant here.
const pad = (n) => String(n).padStart(2, '0')

// An instant → "YYYY-MM-DDTHH:mm" as a clock in `timeZone` shows it. The same
// shape an <input type="datetime-local"> reads and writes.
export function toWallTime(date, timeZone) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric',
  }).formatToParts(date).map(({ type, value }) => [type, Number(value)]))
  return `${parts.year}-${pad(parts.month)}-${pad(parts.day)}T${pad(parts.hour)}:${pad(parts.minute)}`
}

const WALL_TIME = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/

// "YYYY-MM-DDTHH:mm" in `timeZone` → the instant (a Date), or null if the
// text isn't that shape or names a time that doesn't exist.
//
// Guess the instant as if the zone were UTC, see how far off the zone's clock
// is at that guess, and correct once. A second pass catches a guess that
// landed on the other side of a daylight-saving change. A time skipped by the
// spring-forward gap (02:30 in New York on Mar 8) comes out an hour later,
// as a clock that jumped would show it.
export function fromWallTime(text, timeZone) {
  const match = WALL_TIME.exec(text ?? '')
  if (!match) return null
  const [year, month, day, hour, minute] = match.slice(1).map(Number)
  const wanted = Date.UTC(year, month - 1, day, hour, minute)
  const check = new Date(wanted)
  if (check.getUTCMonth() !== month - 1 || check.getUTCDate() !== day || hour > 23 || minute > 59) return null

  let guess = wanted
  for (let pass = 0; pass < 2; pass++) {
    const shown = new Date(`${toWallTime(new Date(guess), timeZone)}:00Z`).getTime()
    guess += wanted - shown
  }
  return new Date(guess)
}

// "Tue, Dec 8, 09:00 WAT": how the dashboard and the confirm step name a time.
export function describeTime(date, timeZone) {
  return new Intl.DateTimeFormat('en-GB', {
    timeZone, weekday: 'short', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', timeZoneName: 'short',
  }).format(date)
}

// A timezone name we can't use (missing, or unknown to Intl) falls back to UTC.
export function safeTimeZone(timeZone) {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone })
    return timeZone || 'UTC'
  } catch {
    return 'UTC'
  }
}
