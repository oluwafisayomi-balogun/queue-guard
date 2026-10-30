// A user is a Buffer account that connected to Queue Guard. The session cookie
// holds only users.id; everything else is here.
import { query, transaction } from './db.js'
import { saveTokens } from './tokens.js'

// Called from the OAuth callback. Connecting again (another browser, or after a
// failed refresh) finds the same row by Buffer account id and replaces its grant.
export async function connectUser(account, tokens) {
  return transaction(async (client) => {
    const organizations = (account.organizations || []).map(({ id, name }) => ({ id, name }))
    const { rows: [user] } = await client.query(
      `INSERT INTO users (buffer_account_id, email, name, organizations, organization_id)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (buffer_account_id) DO UPDATE SET
         email = EXCLUDED.email, name = EXCLUDED.name, organizations = EXCLUDED.organizations,
         organization_id = COALESCE(users.organization_id, EXCLUDED.organization_id)
       RETURNING id`,
      [account.id, account.email, account.name, JSON.stringify(organizations), organizations[0]?.id ?? null],
    )
    await saveTokens(client, user.id, tokens)
    return user.id
  })
}

// The user plus their grant, or null if they have no grant (never connected,
// refresh failed, or Buffer returned a 401). Costs no Buffer call.
export async function getConnectedUser(userId) {
  const { rows: [user] } = await query(
    `SELECT u.id, u.buffer_account_id, u.email, u.name, u.organizations, u.organization_id,
            t.scope, t.connected_at
       FROM users u JOIN tokens t ON t.user_id = u.id
      WHERE u.id = $1`,
    [userId],
  )
  return user || null
}

// Disconnect: every row we hold about the user goes with it (ON DELETE CASCADE).
export async function deleteUser(userId) {
  await query('DELETE FROM users WHERE id = $1', [userId])
}
