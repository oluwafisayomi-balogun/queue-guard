// Applies db/schema.sql to DATABASE_URL. Every statement in it is safe to run
// again, so that's the whole migration system until we need a real one. It
// only adds things: rename or drop a column by hand.
//
//   npm run db:migrate    the database in .env
//   vercel.json           the live database, on every production deploy
import fs from 'node:fs'
import { closeDb, query } from '../lib/db.js'

const { VERCEL, VERCEL_ENV } = process.env

// Vercel also builds previews. Their code isn't live, so it must not change a
// database.
if (VERCEL && VERCEL_ENV !== 'production') {
  console.log(`Database left alone: this is a ${VERCEL_ENV || 'unknown'} build, and only production updates it.`)
} else {
  const schema = fs.readFileSync(new URL('../db/schema.sql', import.meta.url), 'utf8')
  // An error here exits non-zero. On Vercel that fails the build, so code that
  // needs a missing table never goes live.
  try {
    await query(schema)
    console.log(`Schema applied to ${new URL(process.env.DATABASE_URL.trim()).host}`)
    console.log(VERCEL
      ? 'This is the live database.'
      : 'This is the database in your .env. The live one updates itself when you deploy.')
  } finally {
    await closeDb()
  }
}
