# Queue Guard

**Buffer schedules your posts. Queue Guard makes sure they're still true when they go out.**

Queue Guard reads your Buffer queue, opens every link in your scheduled posts, and flags anything that will be false or broken when the post publishes:
- sold-out products and changed prices
- cancelled or moved events
- dead links
- "tomorrow" or "ends Friday" that won't be true by then
- duplicate posts
- disconnected or paused channels

Each issue comes with a fix. You see exactly what will change, confirm it, and it goes straight back into Buffer.

Turn on **Check my queue daily** and Queue Guard scans once a day while you're away (one Buffer API call), then shows what's new when you come back.

Built on the [Buffer API](https://developers.buffer.com/) for [Buffer Commit](https://buffer.com/api/commit). Not an official Buffer product.

**Live:** https://queue-guard.vercel.app

**Demo video (under 2 minutes):** https://youtu.be/ZOvXqp43vqI

> Status: finished and live. Entered in Buffer Commit, November 2026.

![The dashboard: problems found in a queue, grouped by post, beside a week timeline](.github/readme/dashboard.png)

![The fix window: the problem, the suggested new time, and the choice of fixes](.github/readme/fix.png)

<img src=".github/readme/phone.png" width="300" alt="The same problem list on a phone">

The screenshots show a fictional shop's sample queue.

## Run it locally

Requirements: Node 22, a Buffer account, a Buffer **app client** (Settings → API → App clients) with the redirect URI `https://localhost:3000/callback`, and a Postgres database (a free [Neon](https://neon.tech) project works).

**Use Node 22.** Newer versions (Node 26) broke the HTTPS calls to Buffer in local testing. Production and CI run Node 22. With Homebrew:

```bash
brew install node@22                                     # once; sits beside any other Node
export PATH="/opt/homebrew/opt/node@22/bin:$PATH"        # this terminal only

npm install
cp .env.example .env     # fill in BUFFER_CLIENT_ID, BUFFER_CLIENT_SECRET, DATABASE_URL, TOKEN_KEY (and CRON_SECRET for the daily check)
npm run db:migrate       # creates the tables; safe to run again
npm start                # https://localhost:3000 (accept the self-signed certificate once)
npm test
```

Buffer tokens are stored encrypted (AES-256-GCM) in Postgres; the session cookie holds only a user id.

The daily check runs from Vercel Cron (`vercel.json`), which calls `/api/cron/watch` with `Authorization: Bearer $CRON_SECRET`. To run it by hand locally:

```bash
curl -k -H "Authorization: Bearer $CRON_SECRET" https://localhost:3000/api/cron/watch
```

The database tests (the token-refresh lock, the scan, the daily check, the page cache) need a throwaway Postgres on localhost, and skip without one:

```bash
docker run -d --name qg-test-pg -e POSTGRES_PASSWORD=postgres -e POSTGRES_DB=queue_guard_test -p 5432:5432 postgres:17
TEST_DATABASE_URL=postgres://postgres:postgres@localhost:5432/queue_guard_test npm test
```

Or start it in one line: `PATH="/opt/homebrew/opt/node@22/bin:$PATH" npm start`

## Credits

Started from Buffer's [app client starter app](https://github.com/bufferapp/buffer-sample-apps/tree/main/samples/app-client-starter-app) (MIT, see [LICENSE.buffer-starter](LICENSE.buffer-starter)).

