// Fills the paused test queues with the posts in seed-posts.js, or removes
// them again. Uses the personal key (BUFFER_PERSONAL_KEY), which has its own
// quota, so seeding never spends the app client's quota the judges share.
//
//   npm run seed                      # dry run: shows what it would do
//   npm run seed -- --yes             # creates the posts
//   npm run seed -- --remove --yes    # deletes the seeded posts
//   npm run seed -- --channels bluesky --yes
//
// Safe to run again: posts already in the queue (same channel, same text) are
// skipped. Remove them before Dec 2, when the first one is due.
import { API_URL, withCause } from '../lib/config.js'
import { buildPostInput } from '../lib/buffer.js'
import { seedPosts } from './seed-posts.js'

const args = process.argv.slice(2)
const confirmed = args.includes('--yes')
const removing = args.includes('--remove')
const channelsAt = args.indexOf('--channels')
const services = (channelsAt >= 0 ? args[channelsAt + 1] : 'bluesky,instagram').split(',')

const KEY = process.env.BUFFER_PERSONAL_KEY?.trim()
if (!KEY) fail('BUFFER_PERSONAL_KEY is not set. Create one in Buffer → Settings → API and put it in .env.')

// The pages must be live for the scan (and Instagram) to fetch them, so this
// defaults to the deployed app, never localhost.
const BASE_URL = (process.env.DEMO_BASE_URL || 'https://queue-guard.vercel.app').replace(/\/$/, '')
const IMAGE_URL = `${BASE_URL}/demo/img/post.png`

function fail(message) {
  console.error(`\n  ✗ ${message}\n`)
  process.exit(1)
}

async function call(query, variables) {
  const res = await fetch(API_URL, {
    method: 'POST',
    headers: { Authorization: `Bearer ${KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ query, variables }),
  })
  const json = await res.json().catch(() => null)
  const failure = json?.errors?.[0]
  if (!res.ok || failure) {
    throw new Error(withCause(`Buffer returned HTTP ${res.status}`, [failure?.extensions?.code, failure?.message].filter(Boolean).join(': ')))
  }
  return json.data
}

// Writes have no idempotency key, so a failed create is never retried here:
// it may have gone through. The run stops, and the next run skips whatever
// did get created.
const CREATE_POST = `
  mutation SeedPost($input: CreatePostInput!) {
    createPost(input: $input) {
      ... on PostActionSuccess { post { id dueAt } }
      ... on MutationError { message }
    }
  }
`
const DELETE_POST = `
  mutation UnseedPost($id: PostId!) {
    deletePost(input: { id: $id }) {
      ... on DeletePostSuccess { id }
      ... on MutationError { message }
    }
  }
`

/* ------------------------------------------------- 1. find the channels */

const { account } = await call('query { account { organizations { id name } } }')
const organization = account.organizations[0]
if (!organization) fail('This Buffer account has no organization.')

const { channels } = await call(`
  query SeedChannels($organizationId: OrganizationId!) {
    channels(input: { organizationId: $organizationId }) { id name service isQueuePaused isDisconnected }
  }
`, { organizationId: organization.id })

const targets = {}
for (const service of services) {
  const channel = channels.find((c) => c.service === service && !c.isDisconnected)
  if (!channel) {
    console.warn(`  – ${service}: no connected channel, skipped`)
  } else if (!channel.isQueuePaused) {
    // The one rule this script must never break: a live queue would publish
    // these posts to a real audience.
    console.warn(`  ✗ ${service} (${channel.name}): queue is NOT paused, refusing to touch it. Pause it in Buffer first.`)
  } else {
    targets[service] = channel
  }
}
if (!Object.keys(targets).length) fail('No paused channel to seed.')

/* --------------------------------------------- 2. what's already queued */

const { posts } = await call(`
  query SeededPosts($organizationId: OrganizationId!, $channelIds: [ChannelId!]) {
    posts(first: 100, input: { organizationId: $organizationId, filter: { status: [scheduled], channelIds: $channelIds } }) {
      edges { node { id text channelId } }
      pageInfo { hasNextPage }
    }
  }
`, { organizationId: organization.id, channelIds: Object.values(targets).map((c) => c.id) })
if (posts.pageInfo.hasNextPage) console.warn('  ! More than 100 scheduled posts; only the first 100 were checked for duplicates.')

const queued = posts.edges.map((edge) => edge.node)
const seeds = seedPosts(BASE_URL).filter((seed) => targets[seed.channel])
const key = (channelId, text) => `${channelId}\n${text}`
const seedKeys = new Set(seeds.map((seed) => key(targets[seed.channel].id, seed.text)))
const queuedKeys = new Set(queued.map((post) => key(post.channelId, post.text)))

console.log(`\n  Organization: ${organization.name}`)
for (const [service, channel] of Object.entries(targets)) console.log(`  ${service}: ${channel.name} (paused ✓)`)
console.log(`  Demo pages:   ${BASE_URL}/demo\n`)

/* ------------------------------------------------------- 3a. remove */

if (removing) {
  // Only posts whose text exactly matches a seed: a real post can't be hit.
  const doomed = queued.filter((post) => seedKeys.has(key(post.channelId, post.text)))
  console.log(`  ${doomed.length} seeded post(s) to delete.`)
  if (!confirmed) {
    console.log('  Dry run. Add --yes to delete them.\n')
    process.exit(0)
  }
  for (const post of doomed) {
    const result = (await call(DELETE_POST, { id: post.id })).deletePost
    if (!result?.id) fail(`Could not delete ${post.id}: ${result?.message}. Stopped; nothing was retried.`)
    console.log(`  ✓ deleted ${post.id}`)
  }
  console.log()
  process.exit(0)
}

/* ------------------------------------------------------- 3b. create */

const now = Date.now()
const todo = seeds.filter((seed) => {
  if (queuedKeys.has(key(targets[seed.channel].id, seed.text))) return false
  if (Date.parse(seed.dueAt) <= now) {
    console.warn(`  – skipped (due date has passed): ${seed.text.slice(0, 50)}…`)
    return false
  }
  return true
})
console.log(`  ${seeds.length - todo.length} already queued, ${todo.length} to create.`)
for (const seed of todo) console.log(`    ${seed.dueAt.slice(5, 16)}  ${seed.channel.padEnd(9)}  ${seed.expect.join(', ') || '(control)'}`)

if (!confirmed) {
  console.log('\n  Dry run. Add --yes to create them.\n')
  process.exit(0)
}

for (const seed of todo) {
  const channel = targets[seed.channel]
  const input = {
    ...buildPostInput({
      channelId: channel.id,
      service: channel.service,
      text: seed.text,
      // Instagram won't take a post without media; Bluesky doesn't need it.
      mediaUrl: channel.service === 'instagram' ? IMAGE_URL : null,
    }),
    // A fixed December date, scheduled for real (not a draft), so the scan
    // sees it the way it sees a user's queue. Never shareNow or shareNext.
    mode: 'customScheduled',
    dueAt: new Date(seed.dueAt).toISOString(),
    saveToDraft: false,
    // Buffer can't auto-publish to a personal Instagram profile; it sends a
    // phone reminder instead ("notification"). Our test account is personal,
    // and a reminder can never post by itself, which suits test posts anyway.
    ...(channel.service === 'instagram' && { schedulingType: 'notification' }),
  }
  const result = (await call(CREATE_POST, { input })).createPost
  if (!result?.post) fail(`Buffer refused the ${seed.channel} post: ${result?.message}. Stopped; nothing was retried. Run again to continue.`)
  console.log(`  ✓ ${seed.channel.padEnd(9)} ${result.post.id}  ${result.post.dueAt}`)
}
console.log(`\n  Done. Open Buffer to see them: https://publish.buffer.com\n`)
