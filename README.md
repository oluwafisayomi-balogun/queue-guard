# Queue Guard

**Buffer schedules your posts. Queue Guard makes sure they're still true when they go out.**

Queue Guard reads your Buffer queue, opens every link in your scheduled posts, and flags anything that will be false or broken when the post publishes:
- sold-out products and changed prices
- cancelled or moved events
- dead links
- "tomorrow" or "ends Friday" that won't be true by then
- duplicate posts
- disconnected or paused channels

Each issue has a one-click fix that goes straight back into Buffer.

Built on the [Buffer API](https://developers.buffer.com/) for [Buffer Commit](https://buffer.com/api/commit). Not an official Buffer product.

> Status: in development.

## Docs

| Doc | What's in it |
|---|---|
| [DESIGN.md](docs/DESIGN.md) | How it works, data model, checks, security, failure modes |
| [decisions/](docs/decisions/) | Why we chose what we chose |

## Run it locally

Requirements: Node 22, a Buffer account, and a Buffer **app client** (Settings → API → App clients) with the redirect URI `https://localhost:3000/callback`.

**Use Node 22.** Newer versions (Node 26) broke the HTTPS calls to Buffer in local testing. Production and CI run Node 22. With Homebrew:

```bash
brew install node@22                                     # once; sits beside any other Node
export PATH="/opt/homebrew/opt/node@22/bin:$PATH"        # this terminal only

npm install
cp .env.example .env     # fill in BUFFER_CLIENT_ID and BUFFER_CLIENT_SECRET
npm start                # https://localhost:3000 (accept the self-signed certificate once)
npm test
```

Or start it in one line: `PATH="/opt/homebrew/opt/node@22/bin:$PATH" npm start`

## Credits

Started from Buffer's [app client starter app](https://github.com/bufferapp/buffer-sample-apps/tree/main/samples/app-client-starter-app) (MIT, see [LICENSE.buffer-starter](LICENSE.buffer-starter)).
