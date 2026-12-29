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

**On Buffer:** search for "Queue Guard" in the [Buffer Commit submissions](https://buffer.com/api/commit/submissions)

> Status: finished and live. Entered in Buffer Commit, November 2026.

![The dashboard: problems found in a queue, grouped by post, beside a week timeline](.github/readme/dashboard.png)

![The fix window: the problem, the suggested new time, and the choice of fixes](.github/readme/fix.png)

<img src=".github/readme/phone.png" width="300" alt="The same problem list on a phone">

The screenshots show a fictional shop's sample queue.

## Credits

Started from Buffer's [app client starter app](https://github.com/bufferapp/buffer-sample-apps/tree/main/samples/app-client-starter-app) (MIT, see [LICENSE.buffer-starter](LICENSE.buffer-starter)).

