import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

const TEST_DB = process.env.TEST_DATABASE_URL
const local = TEST_DB && ['localhost', '127.0.0.1'].includes(new URL(TEST_DB).hostname)
if (TEST_DB && !local) throw new Error('TEST_DATABASE_URL must point at localhost')

const script = fileURLToPath(new URL('../scripts/migrate.js', import.meta.url))

// Port 1 refuses connections, so a run that touches the database fails.
const NO_DB = 'postgres://nobody@127.0.0.1:1/none'

function migrate(env) {
  return spawnSync(process.execPath, [script], { env: { PATH: process.env.PATH, ...env }, encoding: 'utf8' })
}

test('a preview build on Vercel leaves the database alone', () => {
  const run = migrate({ VERCEL: '1', VERCEL_ENV: 'preview', DATABASE_URL: NO_DB })
  assert.equal(run.status, 0, run.stderr)
  assert.match(run.stdout, /left alone/)
})

test('a production build fails when it cannot update the database', () => {
  assert.notEqual(migrate({ VERCEL: '1', VERCEL_ENV: 'production', DATABASE_URL: NO_DB }).status, 0, 'unreachable')
  assert.notEqual(migrate({ VERCEL: '1', VERCEL_ENV: 'production' }).status, 0, 'not set')
})

test('it applies the schema, twice, and says which database that was', { skip: !TEST_DB && 'set TEST_DATABASE_URL to run the Postgres tests' }, () => {
  const live = migrate({ VERCEL: '1', VERCEL_ENV: 'production', DATABASE_URL: TEST_DB })
  assert.equal(live.status, 0, live.stderr)
  assert.match(live.stdout, /live database/)
  const mine = migrate({ DATABASE_URL: TEST_DB })
  assert.equal(mine.status, 0, mine.stderr)
  assert.match(mine.stdout, /database in your \.env/)
})
