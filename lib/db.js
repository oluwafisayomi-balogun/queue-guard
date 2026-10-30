// One Postgres pool per process (Neon in production). It is created on first
// use, not at import, so the landing page and the tests that never touch the
// database don't need DATABASE_URL.
import pg from 'pg'

let pool = null

export function db() {
  if (pool) return pool
  const connectionString = process.env.DATABASE_URL?.trim()
  if (!connectionString) {
    throw new Error('DATABASE_URL is not set. Use the pooled connection string from your Neon project (Dashboard → Connect), then run `npm run db:migrate`.')
  }
  // pg reads anything else as a host name, so a pasted placeholder fails later
  // as a baffling DNS error ("getaddrinfo ENOTFOUND base").
  if (!/^postgres(ql)?:\/\//.test(connectionString)) {
    throw new Error('DATABASE_URL must start with postgresql:// — paste the whole connection string from Neon (Dashboard → Connect).')
  }
  pool = new pg.Pool({
    connectionString,
    // A serverless function serves one request at a time, so a few
    // connections are plenty. Neon's pooler sits in front of the real ones.
    max: 5,
    // Neon closes idle connections on its side; drop ours first so a reused
    // one isn't already dead.
    idleTimeoutMillis: 10_000,
    connectionTimeoutMillis: 5_000,
  })
  // An idle client can lose its connection with no query running. Without a
  // listener that error would crash the process.
  pool.on('error', (err) => {
    console.error(JSON.stringify({ event: 'db_idle_client_error', message: err.message }))
  })
  return pool
}

export function query(text, params) {
  return db().query(text, params)
}

// Runs fn(client) inside BEGIN … COMMIT on one connection, and rolls back if
// it throws. Row locks taken inside (SELECT … FOR UPDATE) last until the end.
export async function transaction(fn) {
  const client = await db().connect()
  try {
    await client.query('BEGIN')
    const result = await fn(client)
    await client.query('COMMIT')
    return result
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {})
    throw err
  } finally {
    client.release()
  }
}

// For tests and scripts that need the process to exit.
export async function closeDb() {
  if (!pool) return
  const closing = pool
  pool = null
  await closing.end()
}
