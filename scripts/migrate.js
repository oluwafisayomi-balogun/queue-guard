// Applies db/schema.sql to DATABASE_URL. Every statement in it is IF NOT
// EXISTS, so running this again is safe; that's the whole migration system
// until we need a real one.
//
//   npm run db:migrate
import fs from 'node:fs'
import { closeDb, query } from '../lib/db.js'

const schema = fs.readFileSync(new URL('../db/schema.sql', import.meta.url), 'utf8')

try {
  await query(schema)
  const host = new URL(process.env.DATABASE_URL).host
  console.log(`Schema applied to ${host}`)
} finally {
  await closeDb()
}
