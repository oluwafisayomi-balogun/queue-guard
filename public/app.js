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

const state = { session: null, data: null, filter: 'all', windowStart: null, windowNote: null }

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

// replaceChildren, skipping the null/false that conditional parts leave.
const fill = (element, ...children) => element.replaceChildren(...children.flat().filter((child) => child != null && child !== false))

function showError(message) {
  $('banner').textContent = message || ''
  $('banner').hidden = !message
}

/* ------------------------------------------------------------- formatting */

const SERVICE = { bluesky: 'Bluesky', instagram: 'Instagram', linkedin: 'LinkedIn', twitter: 'X', facebook: 'Facebook', threads: 'Threads', mastodon: 'Mastodon', tiktok: 'TikTok', pinterest: 'Pinterest', youtube: 'YouTube', googlebusiness: 'Google Business' }
const service = (name) => SERVICE[name] || name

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
function when(value, timeZone) {
  if (!value) return 'No time set'
  try {
    return new Intl.DateTimeFormat('en-GB', { timeZone, weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', timeZoneName: 'short' }).format(new Date(value))
  } catch {
    return new Date(value).toLocaleString()
  }
}

// "2026-11-29T10:00" (a wall time in the channel's zone) → "Sun 29 Nov, 10:00".
function wallLabel(local) {
  const [day, clock] = local.split('T')
  const date = new Date(`${day}T00:00:00Z`)
  return `${date.toLocaleDateString('en-GB', { timeZone: 'UTC', weekday: 'short', day: 'numeric', month: 'short' })}, ${clock}`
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

// The line under an issue: what we saw, and when.
function evidenceLine(issue) {
  const e = issue.evidence || {}
  const parts = []
  if (e.url) parts.push(safeLink(e.url))
  if (issue.kind === 'product_price_changed' && e.postPrice) parts.push(`post says ${e.postPrice}, page says ${e.pagePrice} ${e.currency || ''}`.trim())
  if (e.startDate && issue.kind.startsWith('event_')) parts.push(`starts ${when(e.startDate, zoneOf(issue.channel_id))}`)
  if (issue.kind === 'post_failed' && e.message) parts.push(e.message)
  if (issue.kind === 'post_failed' && e.supportUrl) parts.push(safeLink(e.supportUrl, 'Buffer help'))
  if (e.checkedAt) parts.push(`checked ${ago(e.checkedAt)}`)
  if (!parts.length) return null
  return h('p', { class: 'evidence' }, parts.flatMap((part, i) => (i ? [' · ', part] : [part])))
}

/* ------------------------------------------------------------ dashboard */

function render() {
  renderSummary()
  renderIssues()
  renderTimeline()
  renderActivity()
}

function renderSummary() {
  const { scan, issues } = state.data
  const errors = issues.filter((issue) => issue.severity === 'error').length
  const warnings = issues.length - errors
  const unchecked = scan?.unchecked?.length || 0
  const tile = (label, value, tone, note) => h('div', { class: `tile ${tone || ''}` }, h('dt', {}, label), h('dd', {}, String(value)), note ? h('span', { class: 'tile-note' }, note) : null)
  fill($('summary'),
    tile('Errors', scan ? errors : '–', errors ? 'err' : 'ok'),
    tile('Warnings', scan ? warnings : '–', warnings ? 'warn' : 'ok'),
    tile('Posts checked', scan?.postsSeen ?? '–'),
    tile('Links opened', scan?.linksChecked ?? '–', null, unchecked ? `${unchecked} couldn't be checked` : null),
  )
  renderScanMeta()
}

function renderScanMeta() {
  const { scan } = state.data || {}
  $('scan-meta').textContent = scan
    ? `Last scan ${ago(scan.finishedAt)} · ${scan.bufferCalls} Buffer call${scan.bufferCalls === 1 ? '' : 's'}${scan.truncated ? ' · first 300 posts only' : ''}`
    : 'Not scanned yet. A scan costs 1 Buffer call.'
}

// Issues grouped by post, worst first, then soonest. Channel issues on top.
function renderIssues() {
  const { scan, issues, posts } = state.data
  const box = $('issues')
  if (!scan) {
    box.replaceChildren(empty('Run your first scan', 'Queue Guard reads your queue, opens every link in it and checks the dates in each post against when it goes out.'))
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
    // Errors before warnings; within each, channel problems first (they
    // hold up every post on the channel).
    const rank = (id, list) => (list.some((issue) => issue.severity === 'error') ? 0 : 2) + (id.startsWith('channel:') ? 0 : 1)
    return rank(a, x) - rank(b, y) || String(postById.get(a)?.dueAt).localeCompare(String(postById.get(b)?.dueAt))
  })

  const children = ordered.map(([postId, list]) => (postId.startsWith('channel:') ? channelCard(list) : postCard(postById.get(postId), postId, list)))
  if (scan.unchecked?.length) children.push(uncheckedCard(scan.unchecked))
  if (!ordered.length) {
    children.unshift(issues.length
      ? empty('Nothing here', 'No issues of this kind. Try another filter.')
      : empty('All clear', `Nothing in your ${scan.postsSeen} queued post${scan.postsSeen === 1 ? '' : 's'} will be wrong when it goes out. Scan again before a busy week.`, 'ok'))
  }
  fill(box, children)
}

function empty(title, text, tone) {
  return h('div', { class: `empty ${tone || ''}` }, h('p', { class: 'empty-title' }, title), h('p', {}, text))
}

function issueRow(issue, { fixable }) {
  return h('li', { class: `issue ${issue.severity}` },
    h('span', { class: 'sev', 'aria-label': issue.severity === 'error' ? 'Error' : 'Warning' }),
    h('div', { class: 'issue-main' }, h('p', { class: 'issue-title' }, issue.title), evidenceLine(issue)),
    h('div', { class: 'issue-actions' },
      fixable ? h('button', { type: 'button', class: issue.severity === 'error' ? 'btn small' : 'btn small quiet', onclick: () => openFix(issue) }, 'Fix…') : null,
      h('button', { type: 'button', class: 'link small', onclick: () => dismiss(issue) }, 'Dismiss')),
  )
}

function postCard(post, postId, issues) {
  const channel = channelOf(post?.channelId || issues[0].channel_id)
  return h('article', { class: 'post', id: `post-${postId}` },
    h('header', { class: 'post-head' },
      h('span', { class: `badge ${channel?.service || ''}` }, service(channel?.service || post?.service || '')),
      h('span', { class: 'post-channel' }, channel?.name || ''),
      h('span', { class: 'post-when' }, post ? `${when(post.dueAt, channel?.timezone)} · ${post.status === 'error' ? 'failed' : until(post.dueAt)}` : '')),
    post ? h('p', { class: 'post-text' }, post.preview) : null,
    h('ul', { class: 'issue-list' }, issues.map((issue) => issueRow(issue, { fixable: true }))),
  )
}

function channelCard(issues) {
  const channel = channelOf(issues[0].channel_id)
  return h('article', { class: 'post channel-issue' },
    h('header', { class: 'post-head' },
      h('span', { class: `badge ${channel?.service || ''}` }, service(channel?.service || '')),
      h('span', { class: 'post-channel' }, channel?.name || 'Channel'),
      h('span', { class: 'post-when' }, 'Fix this in Buffer')),
    h('ul', { class: 'issue-list' }, issues.map((issue) => issueRow(issue, { fixable: false }))),
  )
}

function uncheckedCard(unchecked) {
  return h('details', { class: 'unchecked' },
    h('summary', {}, `${unchecked.length} link${unchecked.length === 1 ? '' : 's'} couldn't be checked`),
    h('p', { class: 'hint' }, "Some sites turn automated visitors away. These links aren't marked as broken: we just can't vouch for them."),
    h('ul', {}, unchecked.map((link) => h('li', {}, safeLink(link.url), h('span', { class: 'muted' }, ` · ${link.reason}`)))),
  )
}

/* --------------------------------------------------------------- timeline */

const DAY = 86_400_000
const WINDOW_DAYS = 14

function todayKey() {
  return new Date().toISOString().slice(0, 10)
}

const addDays = (key, n) => new Date(Date.parse(`${key}T00:00:00Z`) + n * DAY).toISOString().slice(0, 10)

function renderTimeline() {
  const { posts, channels, issues, scan } = state.data
  const box = $('timeline')
  const note = $('timeline-note')
  if (!scan) {
    box.replaceChildren(h('p', { class: 'hint' }, 'Your queued posts appear here after a scan, one lane per channel.'))
    $('range').textContent = ''
    return
  }

  const live = posts.filter((post) => post.dueAt && post.status !== 'error')
  const keyed = live.map((post) => ({ ...post, day: dayKey(post.dueAt, channelOf(post.channelId)?.timezone) }))
  // The window opens on today. If today's fortnight is empty but posts come
  // later, jump to the first of them, and say so.
  if (!state.windowStart) {
    state.windowStart = todayKey()
    const first = keyed.map((post) => post.day).filter((day) => day >= state.windowStart).sort()[0]
    state.windowNote = null
    if (first && first >= addDays(state.windowStart, WINDOW_DAYS)) {
      state.windowStart = first
      state.windowNote = 'Nothing is scheduled in the next 14 days, so this starts at your first queued post.'
    }
  }
  note.textContent = state.windowNote || ''
  note.hidden = !state.windowNote
  const start = state.windowStart
  const days = Array.from({ length: WINDOW_DAYS }, (_, i) => addDays(start, i))
  const last = days[days.length - 1]
  $('range').textContent = `${wallLabel(`${start}T`).replace(/, $/, '')} – ${wallLabel(`${last}T`).replace(/, $/, '')}`

  const worst = new Map()
  for (const issue of issues) {
    if (worst.get(issue.post_id) !== 'error') worst.set(issue.post_id, issue.severity)
  }

  const today = todayKey()
  const head = h('div', { class: 'tl-row tl-head' }, h('div', { class: 'tl-lane-name' }),
    days.map((day) => {
      const date = new Date(`${day}T00:00:00Z`)
      return h('div', { class: `tl-day ${day === today ? 'today' : ''} ${[0, 6].includes(date.getUTCDay()) ? 'weekend' : ''}` },
        h('span', {}, date.toLocaleDateString('en-GB', { timeZone: 'UTC', weekday: 'narrow' })),
        h('b', {}, String(date.getUTCDate())))
    }))

  const lanes = channels.map((channel) => {
    const mine = keyed.filter((post) => post.channelId === channel.id)
    const later = mine.filter((post) => post.day > last).length
    return h('div', { class: 'tl-row' },
      h('div', { class: 'tl-lane-name', title: channel.name },
        h('span', { class: `badge ${channel.service}` }, service(channel.service)),
        later ? h('span', { class: 'tl-later' }, `+${later} later`) : null),
      days.map((day) => h('div', { class: `tl-cell ${day === today ? 'today' : ''}` },
        mine.filter((post) => post.day === day).map((post) => {
          const tone = worst.get(post.id) || 'clear'
          const label = `${when(post.dueAt, channel.timezone)}: ${post.preview}${tone === 'clear' ? '' : ` (${tone})`}`
          return h('button', { type: 'button', class: `tl-post ${tone}`, title: label, 'aria-label': label, onclick: () => focusPost(post.id) })
        }))))
  })
  box.replaceChildren(head, ...(lanes.length ? lanes : [h('p', { class: 'hint' }, 'No channels found.')]),
    h('div', { class: 'tl-legend' }, h('span', { class: 'tl-post error' }), 'error', h('span', { class: 'tl-post warning' }), 'warning', h('span', { class: 'tl-post clear' }), 'no issues'))
}

function focusPost(postId) {
  const card = $(`post-${postId}`)
  if (!card) {
    toast('No open issues on this post.')
    return
  }
  if (state.filter !== 'all') setFilter('all')
  card.scrollIntoView({ behavior: 'smooth', block: 'center' })
  card.classList.remove('flash')
  void card.offsetWidth // restart the animation
  card.classList.add('flash')
}

function shiftWindow(days) {
  state.windowStart = addDays(state.windowStart || todayKey(), days)
  state.windowNote = null
  renderTimeline()
}

/* --------------------------------------------------------------- activity */

const ACTION = { edit_text: 'Edited text', reschedule: 'Rescheduled', park_idea: 'Saved as Idea', park_delete: 'Removed from queue', delete: 'Deleted', dismiss: 'Dismissed' }

function renderActivity() {
  const { actions } = state.data
  if (!actions.length) {
    $('activity').replaceChildren(h('li', { class: 'hint' }, 'Fixes you apply show up here, with what Buffer said.'))
    return
  }
  $('activity').replaceChildren(...actions.map((action) => {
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
let current = null // { issue, review, action, text, dueLocal }

const FIXES = {
  edit_text: { label: 'Edit text', hint: 'Change the words; everything else stays.' },
  reschedule: { label: 'Reschedule', hint: 'Move it to a time when it will be true.' },
  park: { label: 'Park as Idea', hint: 'Keep it in Buffer as an Idea, off the queue.' },
  delete: { label: 'Delete', hint: 'Remove it from Buffer for good.' },
}

async function openFix(issue) {
  current = { issue }
  $('fix-title').textContent = 'Fix this post'
  fixBody.replaceChildren(h('p', { class: 'loading' }, 'Reading the post from Buffer…'))
  if (!dialog.open) dialog.showModal()
  try {
    current.review = await api(`/api/issues/${issue.id}/review`, { method: 'POST' })
    const first = Object.entries(current.review.fixes).find(([, fix]) => fix.ok)?.[0]
    // A suggested time makes reschedule the natural first choice.
    current.action = current.review.suggestion && current.review.fixes.reschedule.ok ? 'reschedule' : first || null
    current.text = current.review.post.text
    current.dueLocal = current.review.suggestion?.dueLocal || current.review.post.dueLocal
    chooseStep()
  } catch (err) {
    if (err.status === 410) await refresh()
    fixBody.replaceChildren(h('p', { class: 'result bad' }, err.message), closeRow())
  }
}

function closeRow(label = 'Close') {
  return h('div', { class: 'dlg-actions' }, h('button', { type: 'button', class: 'btn', onclick: () => dialog.close() }, label))
}

function postSummary(post) {
  const facts = [post.channel ? `${service(post.service)} · ${post.channel}` : service(post.service), post.dueLabel || 'No time set']
  if (post.images) facts.push(`${post.images} image${post.images === 1 ? '' : 's'}`)
  if (post.schedulingType === 'notification') facts.push('reminder post')
  return h('p', { class: 'muted small' }, facts.join(' · '))
}

function chooseStep() {
  const { issue, review } = current
  const options = Object.entries(FIXES).map(([key, fix]) => {
    const offer = review.fixes[key]
    return h('label', { class: `option ${offer.ok ? '' : 'disabled'}` },
      h('input', { type: 'radio', name: 'fix', value: key, checked: current.action === key, disabled: !offer.ok, onchange: () => { current.action = key; chooseStep() } }),
      h('span', { class: 'option-text' }, h('b', {}, fix.label), h('span', {}, offer.ok ? fix.hint : offer.reason)))
  })

  let form = null
  if (current.action === 'edit_text') {
    const area = h('textarea', { rows: 6, 'aria-label': 'Post text', oninput: (event) => { current.text = event.target.value } })
    area.value = current.text
    form = h('div', { class: 'fix-form' }, area)
  } else if (current.action === 'reschedule') {
    const input = h('input', { type: 'datetime-local', min: review.minLocal, value: current.dueLocal || '', required: true, oninput: (event) => { current.dueLocal = event.target.value } })
    form = h('div', { class: 'fix-form' },
      h('label', {}, `New time (${review.timeZone}, the channel's timezone)`, input),
      review.suggestion
        ? h('p', { class: 'suggest' }, 'Suggested: ', h('b', {}, review.suggestion.label), ` · ${review.suggestion.why}. `,
          h('button', { type: 'button', class: 'link', onclick: () => { current.dueLocal = review.suggestion.dueLocal; chooseStep() } }, 'Use it'))
        : null)
  }

  const error = h('p', { class: 'result bad', hidden: true, role: 'alert' })
  fill(fixBody,
    h('div', { class: `issue-banner ${issue.severity}` }, issue.title),
    postSummary(review.post),
    h('blockquote', { class: 'quote' }, review.post.text),
    current.action ? null : h('p', { class: 'result bad' }, "Buffer doesn't allow any change to this post from here. You can dismiss the issue or fix it in Buffer."),
    h('fieldset', { class: 'options' }, h('legend', {}, 'What should happen?'), options),
    form,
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
  let change
  if (action === 'edit_text') {
    change = [
      h('div', { class: 'diff' },
        h('div', { class: 'before' }, h('span', { class: 'diff-label' }, 'Now'), h('p', {}, review.post.text)),
        h('div', { class: 'after' }, h('span', { class: 'diff-label' }, 'After'), h('p', {}, current.text.trim()))),
      h('p', { class: 'muted small' }, `It still goes out ${review.post.dueLabel}. ${kept}`),
    ]
  } else if (action === 'reschedule') {
    change = [
      h('div', { class: 'diff times' },
        h('div', { class: 'before' }, h('span', { class: 'diff-label' }, 'Now'), h('p', {}, review.post.dueLabel || 'No time set')),
        h('div', { class: 'after' }, h('span', { class: 'diff-label' }, 'After'), h('p', {}, `${wallLabel(current.dueLocal)} (${review.timeZone})`))),
      h('p', { class: 'muted small' }, `The text stays the same. ${kept}`),
    ]
  } else if (action === 'park') {
    change = [h('p', {}, 'Buffer gets a new Idea with this text', review.post.images ? ' and its images' : '', '. Then the post is deleted from the queue, so it won\'t go out.')]
  } else {
    change = [h('p', {}, 'This deletes the post from Buffer. ', h('b', {}, "It can't be undone."))]
  }

  const apply = h('button', { type: 'button', class: action === 'delete' ? 'btn danger' : 'btn', onclick: () => applyStep(apply) },
    action === 'delete' ? 'Delete in Buffer' : 'Apply in Buffer')
  fixBody.replaceChildren(
    h('p', { class: 'step' }, `${FIXES[action].label}: here is exactly what will change.`),
    ...change,
    h('div', { class: 'dlg-actions' },
      h('button', { type: 'button', class: 'link', onclick: chooseStep }, 'Back'),
      apply),
  )
  apply.focus()
}

async function applyStep(button) {
  button.disabled = true
  button.textContent = 'Sending…'
  const { issue, review, action } = current
  try {
    const { result, ...data } = await api(`/api/issues/${issue.id}/fix`, {
      method: 'POST',
      body: { action, review: review.review, text: action === 'edit_text' ? current.text : undefined, dueLocal: action === 'reschedule' ? current.dueLocal : undefined },
    })
    setData(data)
    resultStep(result)
  } catch (err) {
    // Refused before anything was sent: say so plainly.
    fixBody.replaceChildren(h('p', { class: 'result bad' }, err.message), h('p', { class: 'muted small' }, 'Nothing was sent to Buffer.'), closeRow())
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
  $('fix-title').textContent = heading
  fixBody.replaceChildren(
    h('p', { class: `result ${tone}` }, result.message),
    h('p', { class: 'muted small' }, `${result.bufferCalls} Buffer call${result.bufferCalls === 1 ? '' : 's'}. It's in the activity log.`),
    closeRow('Done'),
  )
}

async function dismiss(issue) {
  try {
    const { result, ...data } = await api(`/api/issues/${issue.id}/dismiss`, { method: 'POST' })
    setData(data)
    toast(result.message)
  } catch (err) {
    showError(err.message)
  }
}

$('fix-close').addEventListener('click', () => dialog.close())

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
  render()
}

async function refresh() {
  setData(await api('/api/dashboard'))
}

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
  button.textContent = 'Scanning…'
  $('scan-meta').textContent = 'Reading your queue and opening every link. This takes a few seconds.'
  try {
    const { scanned, ...data } = await api('/api/scan', { method: 'POST' })
    state.windowStart = null
    setData(data)
    toast(`Scanned ${scanned.postsSeen} post${scanned.postsSeen === 1 ? '' : 's'} for ${scanned.bufferCalls} Buffer call${scanned.bufferCalls === 1 ? '' : 's'}.`)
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
