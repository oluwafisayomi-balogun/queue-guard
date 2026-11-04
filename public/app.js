// The dashboard. It talks only to this app's own endpoints; the server holds
// the Buffer tokens. Post text, channel names and Buffer's messages are remote
// data, so every element is built with DOM APIs and textContent, never
// innerHTML. A test enforces this.
const $ = (id) => document.getElementById(id)

// h('p', { class: 'x' }, 'text', child) → <p class="x">text…</p>
function h(tag, attrs = {}, ...children) {
  const element = document.createElement(tag)
  for (const [key, value] of Object.entries(attrs)) {
    if (value == null || value === false) continue
    if (key.startsWith('on')) element.addEventListener(key.slice(2), value)
    else if (key === 'class') element.className = value
    else element.setAttribute(key, value === true ? '' : value)
  }
  for (const child of children.flat()) {
    if (child == null || child === false) continue
    element.append(typeof child === 'string' || typeof child === 'number' ? document.createTextNode(String(child)) : child)
  }
  return element
}

// replaceChildren, skipping the null/false that conditional parts leave.
const fill = (element, ...children) => element.replaceChildren(...children.flat().filter((child) => child != null && child !== false))

const spinner = () => h('span', { class: 'spinner', 'aria-hidden': 'true' })

// newIds: problems that turned up since the last visit (watch mode). Only the
// page load reports them, so they're kept here for as long as the page is open.
const state = { session: null, data: null, filter: 'all', windowStart: null, newIds: new Set(), newsClosed: false }

/* ------------------------------------------------------------------ api */

async function api(path, { method = 'GET', body } = {}) {
  const headers = { 'Content-Type': 'application/json' }
  // Every change carries the session's CSRF token (lib/csrf.js).
  if (method !== 'GET' && state.session?.csrfToken) headers['X-CSRF-Token'] = state.session.csrfToken
  const res = await fetch(path, { method, headers, body: body && JSON.stringify(body) })
  const json = await res.json().catch(() => ({}))
  if (!res.ok) throw Object.assign(new Error(json.error || `Request failed (${res.status})`), { status: res.status })
  return json
}

function showError(message) {
  $('banner').textContent = message || ''
  $('banner').hidden = !message
}

/* ------------------------------------------------------------- formatting */

const SERVICE = { bluesky: 'Bluesky', instagram: 'Instagram', linkedin: 'LinkedIn', twitter: 'X', facebook: 'Facebook', threads: 'Threads', mastodon: 'Mastodon', tiktok: 'TikTok', pinterest: 'Pinterest', youtube: 'YouTube', googlebusiness: 'Google Business' }
const service = (name) => SERVICE[name] || name || 'Channel'
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`

function ago(value) {
  const minutes = Math.round((Date.now() - new Date(value).getTime()) / 60_000)
  if (minutes < 1) return 'just now'
  if (minutes < 60) return `${minutes} min ago`
  const hours = Math.round(minutes / 60)
  if (hours < 24) return `${hours} h ago`
  return `${Math.round(hours / 24)} d ago`
}

function until(value) {
  const days = Math.round((new Date(value).getTime() - Date.now()) / 86_400_000)
  if (days < 0) return 'past due'
  if (days === 0) return 'today'
  if (days === 1) return 'tomorrow'
  return `in ${days} days`
}

const channelOf = (id) => state.data.channels.find((channel) => channel.id === id)
const zoneOf = (channelId) => channelOf(channelId)?.timezone || undefined

// A post's time as its channel's audience sees it.
function when(value, timeZone, options = {}) {
  if (!value) return 'no time set'
  try {
    return new Intl.DateTimeFormat('en-GB', { timeZone, weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', ...options }).format(new Date(value))
  } catch {
    return new Date(value).toLocaleString()
  }
}

const clock = (value, timeZone) => when(value, timeZone, { weekday: undefined, day: undefined, month: undefined })

// "2026-11-29T10:00" (a wall time in the channel's zone) → "Sun 29 Nov, 10:00".
function wallLabel(local) {
  const [day, time] = local.split('T')
  const date = new Date(`${day}T00:00:00Z`).toLocaleDateString('en-GB', { timeZone: 'UTC', weekday: 'short', day: 'numeric', month: 'short' })
  return time ? `${date}, ${time}` : date
}

const dayKey = (value, timeZone) => {
  try {
    return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(value))
  } catch {
    return new Date(value).toISOString().slice(0, 10)
  }
}

function safeLink(url, label) {
  try {
    const parsed = new URL(url)
    if (!['http:', 'https:'].includes(parsed.protocol)) return h('span', {}, label || url)
    return h('a', { href: parsed.href, target: '_blank', rel: 'noopener noreferrer' }, label || `${parsed.hostname}${parsed.pathname}`.replace(/\/$/, ''))
  } catch {
    return h('span', {}, label || String(url))
  }
}

// What we looked at to find the problem.
function evidenceLine(issue) {
  const e = issue.evidence || {}
  const parts = []
  if (e.url) parts.push(h('span', {}, 'We opened ', safeLink(e.url)))
  if (issue.kind === 'product_price_changed' && e.postPrice) parts.push(`post says ${e.postPrice}, shop says ${e.pagePrice} ${e.currency || ''}`.trim())
  if (e.startDate && issue.kind.startsWith('event_')) parts.push(`event starts ${when(e.startDate, zoneOf(issue.channel_id))}`)
  if (issue.kind === 'post_failed' && e.message) parts.push(`Buffer says: ${e.message}`)
  if (issue.kind === 'post_failed' && e.supportUrl) parts.push(safeLink(e.supportUrl, 'Buffer help'))
  if (!parts.length) return null
  return h('p', { class: 'evidence' }, parts.flatMap((part, i) => (i ? [' · ', part] : [part])))
}

const severityPill = (severity) => h('span', { class: `pill ${severity}` }, severity === 'error' ? 'Error' : 'Warning')

/* ------------------------------------------------------------ dashboard */

function counts() {
  const issues = state.data?.issues ?? []
  const errors = issues.filter((issue) => issue.severity === 'error').length
  return { errors, warnings: issues.length - errors }
}

function render() {
  $('tab-count').textContent = state.data.scan ? String(state.data.issues.length) : ''
  renderNews()
  renderWatch()
  renderSummary()
  renderIssues()
  renderTimeline()
  renderActivity()
}

function renderSummary() {
  const { scan } = state.data
  const { errors, warnings } = counts()
  const tile = (label, value, tone, note) => h('div', { class: `tile ${tone || ''}` }, h('dt', {}, label), h('dd', {}, String(value)), note ? h('span', { class: 'tile-note' }, note) : null)
  fill($('summary'),
    tile('Errors', scan ? errors : '–', scan && errors ? 'err' : '', 'wrong when they go out'),
    tile('Warnings', scan ? warnings : '–', scan && warnings ? 'warn' : '', 'worth a look'),
    tile('Posts checked', scan?.postsSeen ?? '–'),
  )
  renderScanMeta()
}

function renderScanMeta() {
  const { scan } = state.data || {}
  const text = scan
    ? `Last scan ${ago(scan.finishedAt)}${scan.trigger === 'cron' ? ', by the daily check' : ''}${scan.truncated ? ' · first 300 posts only' : ''}`
    : 'Not scanned yet'
  // Two copies: beside "Issues" on a laptop, beside Scan queue on a phone
  // (CSS shows one). Only the line beside "Issues" has the dot in front.
  $('scan-meta').textContent = text
  $('scan-meta-bar').textContent = text
}

// Issues grouped by post. Errors first; within each, channel problems first
// (they hold up every post on the channel), then the soonest post.
function renderIssues() {
  const { scan, issues, posts } = state.data
  const box = $('issues')
  if (!scan) {
    fill(box, empty('Run your first scan', 'Queue Guard reads your queue, opens every link in it and checks the dates in each post against when it goes out.'))
    return
  }
  const shown = issues.filter((issue) => state.filter === 'all' || issue.severity === state.filter)
  const groups = new Map()
  for (const issue of shown) {
    if (!groups.has(issue.post_id)) groups.set(issue.post_id, [])
    groups.get(issue.post_id).push(issue)
  }
  const postById = new Map(posts.map((post) => [post.id, post]))
  const ordered = [...groups.entries()].sort(([a, x], [b, y]) => {
    const rank = (id, list) => (list.some((issue) => issue.severity === 'error') ? 0 : 2) + (id.startsWith('channel:') ? 0 : 1)
    return rank(a, x) - rank(b, y) || String(postById.get(a)?.dueAt).localeCompare(String(postById.get(b)?.dueAt))
  })

  const children = ordered.map(([postId, list]) => (postId.startsWith('channel:') ? channelCard(list) : postCard(postById.get(postId), postId, list)))
  if (scan.unchecked?.length) children.push(uncheckedCard(scan.unchecked))
  if (!ordered.length) {
    children.unshift(issues.length
      ? empty('Nothing here', 'No problems of this kind. Try another filter.')
      : empty('All clear', `Nothing in your ${plural(scan.postsSeen, 'queued post')} will be wrong when it goes out. Scan again before a busy week.`, 'ok'))
  }
  fill(box, children)
}

function empty(title, text, tone) {
  return h('div', { class: `empty ${tone || ''}` }, h('p', { class: 'empty-title' }, title), h('p', {}, text))
}

function issueRow(issue, { fixable }) {
  return h('li', { class: 'issue' },
    severityPill(issue.severity),
    h('div', { class: 'issue-main' },
      h('p', { class: 'issue-title' }, state.newIds.has(issue.id) ? h('span', { class: 'new' }, 'New') : null, issue.title),
      evidenceLine(issue)),
    issueActions(issue, fixable),
  )
}

// Fix and Dismiss. Dismiss is for good, so it asks first (askDismiss).
function issueActions(issue, fixable) {
  return h('div', { class: 'issue-actions' },
    // Quiet: the one filled button on the page is Scan queue.
    fixable ? h('button', { type: 'button', class: 'btn small quiet', onclick: () => openFix(issue) }, 'Fix') : null,
    h('button', { type: 'button', class: 'link small', onclick: () => askDismiss(issue) }, 'Dismiss'))
}

// A small box over the page: one stray click mustn't hide a real problem.
const confirmBox = $('confirm')
let pendingDismiss = null

function askDismiss(issue) {
  pendingDismiss = issue
  $('confirm-issue').textContent = issue.title
  // The box itself takes the focus (autofocus in the HTML), not a button: no
  // ring on "Keep it", and a stray Enter does nothing.
  confirmBox.showModal()
}

$('confirm-keep').addEventListener('click', () => confirmBox.close())
$('confirm-hide').addEventListener('click', () => {
  const issue = pendingDismiss
  confirmBox.close()
  if (issue) dismiss(issue)
})
confirmBox.addEventListener('close', () => { pendingDismiss = null })

function channelBadge(serviceName) {
  return h('span', { class: 'network' }, service(serviceName))
}

function postCard(post, postId, issues) {
  const channel = channelOf(post?.channelId || issues[0].channel_id)
  const card = h('article', { class: 'post fixable', id: `post-${postId}` },
    h('header', { class: 'post-head' },
      channelBadge(channel?.service || post?.service),
      channel?.name ? h('span', { class: 'sep', 'aria-hidden': 'true' }, '·') : null,
      h('span', { class: 'post-channel' }, channel?.name || ''),
      h('span', { class: 'post-when' }, post
        ? post.status === 'error' ? `Failed · was due ${when(post.dueAt, channel?.timezone)}` : `Goes out ${when(post.dueAt, channel?.timezone)} · ${until(post.dueAt)}`
        : '')),
    post ? h('p', { class: 'post-text' }, post.preview) : null,
    h('ul', { class: 'issue-list' }, issues.map((issue) => issueRow(issue, { fixable: true }))),
  )
  // A click anywhere on the card opens the fix for its worst problem. Links
  // and buttons inside keep their own job. Keyboard users have the Fix button.
  card.addEventListener('click', (event) => {
    if (event.target.closest('a, button, .issue-actions')) return
    openFix(issues.find((issue) => issue.severity === 'error') || issues[0])
  })
  return card
}

function channelCard(issues) {
  const channel = channelOf(issues[0].channel_id)
  return h('article', { class: 'post channel-issue' },
    h('header', { class: 'post-head' },
      channelBadge(channel?.service),
      h('span', { class: 'sep', 'aria-hidden': 'true' }, '·'),
      h('span', { class: 'post-channel' }, channel?.name || 'Channel'),
      h('span', { class: 'post-when' }, 'The whole channel · fix it in Buffer')),
    h('ul', { class: 'issue-list' }, issues.map((issue) => issueRow(issue, { fixable: false }))),
  )
}

function uncheckedCard(unchecked) {
  return h('details', { class: 'unchecked' },
    h('summary', {}, `${plural(unchecked.length, 'link')} couldn't be checked`),
    h('p', { class: 'hint' }, "Some sites turn automated visitors away. These links aren't marked as broken: we just can't vouch for them."),
    h('ul', {}, unchecked.map((link) => h('li', {}, safeLink(link.url), h('span', { class: 'muted' }, ` · ${link.reason}`)))),
  )
}

/* --------------------------------------------------------------- timeline */

// One week, Sunday to Saturday, one lane per channel: when each post goes
// out, and which ones have problems. A chip per post, coloured by its worst
// problem.
const DAY = 86_400_000
const WINDOW_DAYS = 7

const todayKey = () => dayKey(new Date())
const addDays = (key, n) => new Date(Date.parse(`${key}T00:00:00Z`) + n * DAY).toISOString().slice(0, 10)
const sundayOf = (key) => addDays(key, -new Date(`${key}T00:00:00Z`).getUTCDay())

function renderTimeline() {
  const { posts, channels, issues, scan } = state.data
  const box = $('timeline')
  if (!scan) {
    fill(box, h('p', { class: 'hint' }, 'After a scan, this shows the week ahead: when each post goes out, one row per channel.'))
    $('range').textContent = ''
    return
  }

  const live = posts.filter((post) => post.dueAt && post.status !== 'error')
  const keyed = live.map((post) => ({ ...post, day: dayKey(post.dueAt, channelOf(post.channelId)?.timezone) }))
  // Opens on this week. If nothing goes out in the rest of it but posts come
  // later, open on the week of the next one.
  if (!state.windowStart) {
    const today = todayKey()
    state.windowStart = sundayOf(today)
    const next = keyed.map((post) => post.day).filter((day) => day >= today).sort()[0]
    if (next && next >= addDays(state.windowStart, WINDOW_DAYS)) state.windowStart = sundayOf(next)
  }

  const start = state.windowStart
  const days = Array.from({ length: WINDOW_DAYS }, (_, i) => addDays(start, i))
  const last = days[days.length - 1]
  $('range').textContent = `${wallLabel(start)} – ${wallLabel(last)}`

  const worst = new Map()
  for (const issue of issues) {
    if (worst.get(issue.post_id) !== 'error') worst.set(issue.post_id, issue.severity)
  }

  const today = todayKey()
  const head = h('div', { class: 'tl-row tl-head' }, h('div'),
    days.map((day) => {
      const date = new Date(`${day}T00:00:00Z`)
      return h('div', { class: `tl-day ${day === today ? 'today' : ''}` },
        h('span', {}, date.toLocaleDateString('en-GB', { timeZone: 'UTC', weekday: 'short' })),
        h('b', {}, String(date.getUTCDate())))
    }))

  const lanes = channels.map((channel) => {
    const mine = keyed.filter((post) => post.channelId === channel.id)
    return h('div', { class: 'tl-row' },
      h('div', { class: 'tl-lane-name', title: channel.name }, service(channel.service)),
      days.map((day) => h('div', { class: `tl-cell ${day === today ? 'today' : ''}` },
        mine.filter((post) => post.day === day).sort((a, b) => a.dueAt.localeCompare(b.dueAt)).map((post) => {
          const tone = worst.get(post.id) || 'clear'
          const label = `${when(post.dueAt, channel.timezone)}: ${post.preview}${tone === 'clear' ? ' (no problems)' : ` (${tone})`}`
          return h('button', { type: 'button', class: `tl-post ${tone}`, title: label, 'aria-label': label, onclick: () => focusPost(post.id) }, clock(post.dueAt, channel.timezone))
        }))))
  })
  fill(box, head, lanes.length ? lanes : h('p', { class: 'hint' }, 'No channels found.'))
}

function focusPost(postId) {
  // Clear the filter first: a filter hides cards, and looking for the card
  // before clearing it said "no problems" about a post that had one.
  if (state.filter !== 'all' && state.data.issues.some((issue) => issue.post_id === postId)) setFilter('all')
  const card = $(`post-${postId}`)
  if (!card) {
    toast('This post has no problems.')
    return
  }
  setTab('issues')
  card.classList.remove('flash')
  card.scrollIntoView({ behavior: 'smooth', block: 'center' })
  // Highlight once the scroll has finished, so the whole highlight is seen
  // even when the card was far away. "Finished" = the card hasn't moved for
  // a few frames (works for the panel's scroll and the page's, in every
  // browser), with a 1.5s cap in case something keeps it moving.
  let last = null
  let still = 0
  const started = performance.now()
  const settle = () => {
    const top = card.getBoundingClientRect().top
    still = top === last ? still + 1 : 0
    last = top
    if (still < 4 && performance.now() - started < 1500) return requestAnimationFrame(settle)
    void card.offsetWidth // restart the animation if it was mid-way
    card.classList.add('flash')
  }
  requestAnimationFrame(settle)
}

function shiftWindow(days) {
  state.windowStart = addDays(state.windowStart || todayKey(), days)
  renderTimeline()
}

/* --------------------------------------------------------------- activity */

const ACTION = { edit_text: 'Edited text', reschedule: 'Rescheduled', park_idea: 'Saved as Idea', park_delete: 'Removed from queue', delete: 'Deleted', dismiss: 'Dismissed' }

function renderActivity() {
  const { actions } = state.data
  if (!actions.length) {
    fill($('activity'), h('li', { class: 'hint' }, 'Fixes you apply show up here, with what Buffer said.'))
    return
  }
  fill($('activity'), actions.map((action) => {
    const [tone, mark] = action.ok === true ? ['ok', '✓'] : action.ok === false ? ['err', '✕'] : ['warn', '?']
    return h('li', { class: `act ${tone}` },
      h('span', { class: 'act-mark', 'aria-hidden': 'true' }, mark),
      h('div', {},
        h('p', { class: 'act-title' }, ACTION[action.action] || action.action, action.issue_title ? h('span', { class: 'muted' }, ` · ${action.issue_title}`) : null),
        h('p', { class: 'act-meta' }, [action.ok === null ? 'Outcome unknown. Check Buffer.' : action.message, ago(action.created_at)].filter(Boolean).join(' · '))))
  }))
}

/* -------------------------------------------------------------- fix flow */

const dialog = $('fix')
const fixBody = $('fix-body')
let current = null // { issue, review, action, text, dueLocal, before }

const FIXES = {
  edit_text: { label: 'Edit text', hint: 'Change the words. Everything else stays.' },
  reschedule: { label: 'Reschedule', hint: 'Move it to a time when it will be true.' },
  park: { label: 'Park as Idea', hint: 'Keep it in Buffer as an Idea, off the queue.' },
  delete: { label: 'Delete', hint: 'Remove it from Buffer for good.' },
}

function loading(text) {
  fill(fixBody, h('div', { class: 'loading' }, spinner(), h('p', {}, text)))
}

async function openFix(issue) {
  current = { issue }
  // The problem is the title: one heading instead of a title plus a banner.
  fill($('fix-title'), severityPill(issue.severity), h('span', {}, issue.title))
  fixBody.className = 'dlg-body'
  loading('Reading the post from Buffer…')
  if (!dialog.open) dialog.showModal()
  try {
    const review = await api(`/api/issues/${issue.id}/review`, { method: 'POST' })
    if (current?.issue !== issue) return // closed, or another fix opened meanwhile
    current.review = review
    current.action = review.recommended?.action || null
    current.text = review.post.text
    current.dueLocal = review.suggestion?.dueLocal || review.post.dueLocal
    chooseStep()
  } catch (err) {
    if (err.status === 410) await refresh()
    fill(fixBody, h('p', { class: 'result bad' }, err.message), closeRow())
  }
}

function closeRow(label = 'Close') {
  return h('div', { class: 'dlg-actions' }, h('button', { type: 'button', class: 'btn', onclick: () => dialog.close() }, label))
}

function postFacts(post) {
  const facts = [service(post.service), post.channel, post.dueLocal ? `goes out ${wallLabel(post.dueLocal)}` : 'no time set'].filter(Boolean)
  return h('p', { class: 'muted small' }, facts.join(' · '))
}

// The part below the options. It always has the same height, so switching
// options doesn't make the dialog jump.
function detailFor(action) {
  const { review } = current
  if (action === 'edit_text') {
    const area = h('textarea', { 'aria-label': 'Post text', oninput: (event) => { current.text = event.target.value } })
    area.value = current.text
    return area
  }
  if (action === 'reschedule') {
    // The time is in the channel's timezone (the server converts it), so the
    // field needs no timezone label.
    const suggest = h('p', { class: 'suggest' })
    const showSuggestion = () => {
      const s = review.suggestion
      if (!s) return fill(suggest)
      const why = s.why.charAt(0).toLowerCase() + s.why.slice(1)
      // The box opens on this time already, so the line only says why.
      fill(suggest, 'Suggested: ', h('b', {}, wallLabel(s.dueLocal)), `, ${why}.`)
    }
    const input = h('input', {
      type: 'datetime-local', 'aria-label': 'New time', min: review.minLocal, value: current.dueLocal || '', required: true,
      oninput: (event) => { current.dueLocal = event.target.value },
    })
    showSuggestion()
    return h('div', { class: 'fix-form' }, input, suggest)
  }
  if (action === 'park') return h('p', { class: 'explain' }, 'The post becomes an Idea in Buffer, with its words', review.post.images ? ' and images' : '', ', then leaves the queue so it won\'t go out. You can schedule it again from Ideas later.')
  if (action === 'delete') return h('p', { class: 'explain' }, 'The post is deleted from Buffer. ', h('b', {}, "It can't be undone."))
  return h('p', { class: 'explain' }, "Buffer doesn't allow any change to this post from here. You can dismiss the problem, or fix it in Buffer.")
}

function chooseStep() {
  const { issue, review } = current
  const detail = h('div', { class: 'detail' }, detailFor(current.action))
  const error = h('p', { class: 'result bad', hidden: true, role: 'alert' })
  const options = Object.entries(FIXES).map(([key, fix]) => {
    const offer = review.fixes[key]
    const recommended = review.recommended?.action === key
    return h('label', { class: `option ${offer.ok ? '' : 'disabled'}` },
      h('input', {
        type: 'radio', name: 'fix', value: key, checked: current.action === key, disabled: !offer.ok,
        onchange: () => {
          current.action = key
          fill(detail, detailFor(key))
          error.hidden = true
        },
      }),
      h('span', { class: 'option-text' },
        h('b', {}, fix.label, recommended ? h('span', { class: 'rec' }, 'Suggested') : null),
        h('span', {}, offer.ok ? fix.hint : offer.reason)))
  })

  fixBody.className = 'dlg-body choose'
  fill(fixBody,
    postFacts(review.post),
    h('blockquote', { class: 'quote' }, review.post.text),
    h('fieldset', { class: 'options' }, h('legend', {}, 'What should happen?'), options),
    detail,
    error,
    h('div', { class: 'dlg-actions' },
      h('button', { type: 'button', class: 'link', onclick: () => dialog.close() }, 'Cancel'),
      h('button', {
        type: 'button', class: 'btn', disabled: !current.action,
        onclick: () => {
          const problem = validate()
          if (problem) {
            error.textContent = problem
            error.hidden = false
          } else {
            confirmStep()
          }
        },
      }, 'Review change')),
  )
}

function validate() {
  const { review, action } = current
  if (action === 'edit_text') {
    if (!current.text.trim()) return 'The post needs some text.'
    if (current.text.trim() === review.post.text.trim()) return 'The text is the same as before.'
  }
  if (action === 'reschedule') {
    if (!current.dueLocal) return 'Pick a date and time.'
    if (current.dueLocal < review.minLocal) return 'Pick a time at least 10 minutes from now.'
    if (current.dueLocal === review.post.dueLocal) return 'That is the time it already has.'
  }
  return null
}

// Exactly what will change, before anything is sent.
function confirmStep() {
  const { review, action } = current
  const kept = review.post.images || review.post.schedulingType === 'notification'
    ? 'Everything else (images, tags, the reminder setting) is sent back as it is.'
    : 'Everything else is sent back as it is.'
  const diff = (before, after) => h('div', { class: 'diff' },
    h('div', { class: 'before' }, h('span', { class: 'diff-label' }, 'Before'), h('p', {}, before)),
    h('div', { class: 'after' }, h('span', { class: 'diff-label' }, 'After'), h('p', {}, after)))
  let change
  if (action === 'edit_text') {
    change = [diff(review.post.text, current.text.trim()), h('p', { class: 'muted small' }, `It still goes out ${review.post.dueLocal ? wallLabel(review.post.dueLocal) : 'with no time set'}. ${kept}`)]
  } else if (action === 'reschedule') {
    change = [diff(review.post.dueLocal ? wallLabel(review.post.dueLocal) : 'No time set', wallLabel(current.dueLocal)), h('p', { class: 'muted small' }, `The words stay the same. ${kept}`)]
  } else {
    change = [detailFor(action)]
  }

  const back = h('button', { type: 'button', class: 'link', onclick: chooseStep }, 'Back')
  const apply = h('button', { type: 'button', class: action === 'delete' ? 'btn danger' : 'btn', onclick: () => applyStep(apply, back) },
    action === 'delete' ? 'Delete in Buffer' : 'Apply in Buffer')
  fixBody.className = 'dlg-body'
  fill(fixBody,
    h('p', { class: 'step' }, `${FIXES[action].label}: this is exactly what will change in Buffer.`),
    change,
    h('p', { id: 'apply-status', class: 'muted small', 'aria-live': 'polite' }),
    h('div', { class: 'dlg-actions' }, back, apply),
  )
  apply.focus()
}

async function applyStep(button, back) {
  button.disabled = true
  back.disabled = true
  fill(button, spinner(), 'Sending…')
  $('apply-status').textContent = current.action === 'edit_text' || current.action === 'reschedule'
    ? 'Saving in Buffer, then checking the post again. This takes a few seconds.'
    : 'Saving in Buffer…'
  const { issue, review, action } = current
  current.before = counts()
  try {
    const { result, ...data } = await api(`/api/issues/${issue.id}/fix`, {
      method: 'POST',
      body: { action, review: review.review, text: action === 'edit_text' ? current.text : undefined, dueLocal: action === 'reschedule' ? current.dueLocal : undefined },
    })
    setData(data)
    resultStep(result)
  } catch (err) {
    // Refused before anything was sent: say so plainly.
    fill(fixBody, h('p', { class: 'result bad' }, err.message), h('p', { class: 'muted small' }, 'Nothing was sent to Buffer.'), closeRow())
  }
}

const OUTCOME = {
  done: ['ok', 'Done'],
  failed: ['bad', 'Buffer said no. Nothing changed.'],
  unknown: ['warn', 'Outcome unknown'],
  partial: ['warn', 'Half done'],
}

function resultStep(result) {
  const [tone, heading] = OUTCOME[result.outcome] || OUTCOME.failed
  const before = current?.before ?? counts()
  const after = counts()
  const change = (label, a, b) => `${label} ${a}${a === b ? '' : ` → ${b}`}`
  $('fix-title').textContent = heading
  fill(fixBody,
    h('p', { class: `result ${tone}` }, result.message),
    result.remaining?.length
      ? h('div', { class: 'still' }, h('p', { class: 'small' }, h('b', {}, 'Still flagged on this post:')),
        h('ul', {}, result.remaining.map((title) => h('li', {}, title))),
        h('p', { class: 'muted small' }, 'Open it again to try another fix, or dismiss the problem if it’s fine.'))
      : null,
    result.outcome === 'done' ? h('p', { class: 'muted small' }, `${change('Errors', before.errors, after.errors)} · ${change('Warnings', before.warnings, after.warnings)}`) : null,
    h('p', { class: 'muted small' }, "It's in the activity log."),
    closeRow('Done'),
  )
}

// Dismiss shows at once, then saves. If saving fails, the problem comes back.
async function dismiss(issue) {
  const previous = state.data
  setData({ ...state.data, issues: state.data.issues.filter((other) => other.id !== issue.id) })
  toast("Hidden. Queue Guard won't flag it again.")
  try {
    const { result: _result, ...data } = await api(`/api/issues/${issue.id}/dismiss`, { method: 'POST' })
    setData(data)
  } catch (err) {
    setData(previous)
    showError(`Couldn't dismiss it: ${err.message}`)
  }
}

$('fix-close').addEventListener('click', () => dialog.close())
dialog.addEventListener('close', () => { current = null })

/* ------------------------------------------------------------ the page */


let toastTimer
function toast(message) {
  let element = $('toast')
  if (!element) {
    element = h('div', { id: 'toast', class: 'toast', role: 'status' })
    document.body.append(element)
  }
  element.textContent = message
  element.classList.add('show')
  clearTimeout(toastTimer)
  toastTimer = setTimeout(() => element.classList.remove('show'), 3500)
}

function setData(data) {
  state.data = data
  if (data.newIssueIds?.length) state.newIds = new Set(data.newIssueIds)
  render()
}

/* ------------------------------------------------------------ watch mode */

// "2 new problems since your last visit". Counts only the ones still open,
// so it shrinks as they're fixed and goes away when none are left.
function renderNews() {
  const { issues, watch } = state.data
  const count = issues.filter((issue) => state.newIds.has(issue.id)).length
  $('news').hidden = !count || state.newsClosed
  if (!count) return
  fill($('news-text'),
    h('b', {}, `${plural(count, 'new problem')}`),
    ' since your last visit',
    watch?.lastRunAt ? `, found by the daily check ${ago(watch.lastRunAt)}.` : '.')
}

$('news-close').addEventListener('click', () => {
  state.newsClosed = true
  $('news').hidden = true
})

function renderWatch() {
  $('watch').checked = Boolean(state.data.watch?.enabled)
}

$('watch').addEventListener('change', async () => {
  const input = $('watch')
  const enabled = input.checked
  input.disabled = true
  showError('')
  try {
    const { watch } = await api('/api/watch', { method: 'POST', body: { enabled } })
    state.data.watch = { ...state.data.watch, enabled: watch.enabled }
    toast(watch.enabled
      ? 'Daily check on. Queue Guard will scan your queue once a day and show what\'s new when you come back.'
      : 'Daily check off.')
  } catch (err) {
    showError(err.message)
  } finally {
    input.disabled = false
    renderWatch()
  }
})

async function refresh() {
  setData(await api('/api/dashboard'))
}

// Phones show one section at a time (CSS hides the others); on a laptop the
// tabs are hidden and this changes nothing you can see.
function setTab(tab) {
  $('app').dataset.tab = tab
  for (const button of document.querySelectorAll('#tabs [role="tab"]')) {
    button.setAttribute('aria-selected', String(button.dataset.tab === tab))
  }
}

$('tabs').addEventListener('click', (event) => {
  const button = event.target.closest('[role="tab"]')
  if (button) setTab(button.dataset.tab)
})

function setFilter(filter) {
  state.filter = filter
  for (const chip of document.querySelectorAll('#filters .chip')) chip.setAttribute('aria-pressed', String(chip.dataset.filter === filter))
  renderIssues()
}

$('filters').addEventListener('click', (event) => {
  const chip = event.target.closest('.chip')
  if (chip) setFilter(chip.dataset.filter)
})
$('prev').addEventListener('click', () => shiftWindow(-WINDOW_DAYS))
$('next').addEventListener('click', () => shiftWindow(WINDOW_DAYS))

$('scan').addEventListener('click', async () => {
  const button = $('scan')
  showError('')
  button.disabled = true
  fill(button, spinner(), 'Scanning…')
  try {
    const { scanned, ...data } = await api('/api/scan', { method: 'POST' })
    state.windowStart = null
    setData(data)
    toast(`Scanned ${plural(scanned.postsSeen, 'post')}`)
  } catch (err) {
    showError(err.message)
    renderScanMeta()
  } finally {
    button.disabled = false
    button.textContent = 'Scan queue'
  }
})

$('logout').addEventListener('click', async () => {
  await api('/auth/logout', { method: 'POST' }).catch(() => {})
  location.reload()
})

// An OAuth error that came back on the redirect: show it, then clean the URL.
const params = new URLSearchParams(location.search)
if (params.get('error')) {
  showError(params.get('error'))
  history.replaceState({}, '', location.pathname)
}

async function start() {
  state.session = await api('/api/session')
  if (!state.session.connected) {
    $('connect').hidden = false
    return
  }
  const { account } = state.session
  $('account').textContent = account.name || account.email
  $('who').hidden = false
  $('app').hidden = false
  document.body.classList.add('dashboard')
  await refresh()
  // Keep "checked 4 min ago" honest without reloading anything.
  setInterval(() => state.data && render(), 60_000)
}

start().catch((err) => {
  showError(err.message)
  if (!state.session?.connected) $('connect').hidden = false
})
