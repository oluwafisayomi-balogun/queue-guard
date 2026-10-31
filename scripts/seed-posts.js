// The test posts scripts/seed-queue.js puts in the paused queues. Each one
// lists the issues a scan should raise for it (`expect`), so M2 can check the
// scan against this list rather than by eye. An empty list is a control: a
// post that looks risky but is fine, and must stay quiet.
//
// Every date is December 2026 in Lagos time (UTC+1, the account timezone), so
// nothing can publish before judging ends even if a queue were unpaused.
// The links point at the demo pages in public/demo.
//
// Not listed per post: `channel_paused`. Both test queues are paused on
// purpose, so every scan raises it once per channel.

export function seedPosts(baseUrl) {
  const demo = (path) => `${baseUrl}/demo/${path}`
  const sneaker = demo('shop/midnight-runner')
  const hoodie = demo('shop/harbor-hoodie')
  const mug = demo('shop/stoneware-mug')
  const meetup = demo('events/night-owls-meetup')
  const webinar = demo('events/holiday-content-webinar')
  const market = demo('events/winter-makers-market')

  return [
    /* ---------------------------------------------------------- bluesky */
    // Products
    { channel: 'bluesky', dueAt: '2026-12-03T10:00:00+01:00', expect: ['product_unavailable'],
      text: `Back in black: the Midnight Runner sneaker is here. Grab a pair before they're gone 👟 ${sneaker}` },
    { channel: 'bluesky', dueAt: '2026-12-04T12:00:00+01:00', expect: ['duplicate_post'],
      text: `Cosy season sorted. Our Harbor hoodie comes in four colours. ${hoodie}` },
    // Same link and nearly the same words, eight hours later.
    { channel: 'bluesky', dueAt: '2026-12-04T20:00:00+01:00', expect: ['duplicate_post'],
      text: `Cosy season, sorted! Our Harbor hoodie now comes in four colours. ${hoodie}` },
    { channel: 'bluesky', dueAt: '2026-12-05T09:00:00+01:00', expect: ['product_price_changed'],
      text: `Morning coffee hits different in our stoneware mug, just $18. ${mug}` },
    { channel: 'bluesky', dueAt: '2026-12-06T15:00:00+01:00', expect: ['product_backorder'],
      text: `The Ember candle is our bestseller for a reason. Order now and light it this weekend. ${demo('shop/ember-candle')}` },
    { channel: 'bluesky', dueAt: '2026-12-22T10:00:00+01:00', expect: [],
      text: `Our stoneware mug is $24 and makes the easiest gift of the season. ${mug}` },

    // Links
    { channel: 'bluesky', dueAt: '2026-12-07T18:00:00+01:00', expect: ['link_broken'],
      text: `Our limited wool scarf is the gift of the season. ${demo('shop/limited-scarf')}` },
    { channel: 'bluesky', dueAt: '2026-12-08T11:00:00+01:00', expect: ['link_soft404'],
      text: `Winter sale: 30% off everything this week. ${demo('shop/winter-sale')}` },
    // .invalid is reserved and never resolves: a dead domain, not a dead page.
    { channel: 'bluesky', dueAt: '2026-12-12T10:00:00+01:00', expect: ['link_broken'],
      text: 'Our new lookbook is live! https://lookbook.queue-guard-demo.invalid/' },

    // Time phrases
    { channel: 'bluesky', dueAt: '2026-12-02T10:00:00+01:00', expect: ['stale_time_phrase'],
      text: 'Our Black Friday deal ends Nov 30. Last chance for 25% off everything!' },
    { channel: 'bluesky', dueAt: '2026-12-09T10:00:00+01:00', expect: ['stale_time_phrase'],
      text: 'Only a few days left: free shipping ends Dec 6.' },
    { channel: 'bluesky', dueAt: '2026-12-18T12:00:00+01:00', expect: [],
      text: `Last call for holiday orders: order by Dec 20 for delivery before Christmas. ${hoodie}` },

    // Events
    { channel: 'bluesky', dueAt: '2026-12-10T17:00:00+01:00', expect: ['event_cancelled'],
      text: `The Night Owls meetup is on Dec 12: talks, pizza, good people. RSVP: ${meetup}` },
    { channel: 'bluesky', dueAt: '2026-12-08T09:00:00+01:00', expect: ['event_changed', 'event_date_mismatch'],
      text: `Webinar: planning your holiday content, live on Dec 10. Save your spot: ${webinar}` },
    { channel: 'bluesky', dueAt: '2026-12-09T12:00:00+01:00', expect: ['event_already_started'],
      text: `Seats are going fast for our candle-making workshop! ${demo('events/candle-workshop')}` },
    { channel: 'bluesky', dueAt: '2026-12-15T10:00:00+01:00', expect: [],
      text: `The Winter Makers Market is on Dec 19. Forty makers, hot cider. See you there! ${market}` },
    // "Tomorrow" from Dec 16 is Dec 17, but the market is on the 19th.
    { channel: 'bluesky', dueAt: '2026-12-16T10:00:00+01:00', expect: ['event_date_mismatch'],
      text: `Doors open tomorrow at 10am for the Winter Makers Market. ${market}` },

    // Nothing to check
    { channel: 'bluesky', dueAt: '2026-12-14T10:00:00+01:00', expect: [],
      text: 'Thank you for an amazing year. We read every message you send us 💛' },

    /* -------------------------------------------------------- instagram */
    // Same problems on a second network: issues are per post, not per link.
    { channel: 'instagram', dueAt: '2026-12-03T10:00:00+01:00', expect: ['product_unavailable'],
      text: `Back in black: the Midnight Runner sneaker is here. Link in bio 👟 ${sneaker}` },
    { channel: 'instagram', dueAt: '2026-12-05T09:00:00+01:00', expect: ['product_price_changed'],
      text: `Slow mornings, stoneware mug, just $18. ${mug}` },
    { channel: 'instagram', dueAt: '2026-12-02T10:00:00+01:00', expect: ['stale_time_phrase'],
      text: 'Black Friday ends Nov 30. Last chance for 25% off everything!' },
    { channel: 'instagram', dueAt: '2026-12-08T09:00:00+01:00', expect: ['event_changed', 'event_date_mismatch'],
      text: `Join our free webinar on Dec 10: planning your holiday content. ${webinar}` },
    { channel: 'instagram', dueAt: '2026-12-10T17:00:00+01:00', expect: ['event_cancelled'],
      text: `Night Owls meetup, Dec 12. Come say hi! ${meetup}` },
    { channel: 'instagram', dueAt: '2026-12-15T10:00:00+01:00', expect: [],
      text: `Winter Makers Market, Dec 19. Forty makers, hot cider. ${market}` },
  ]
}
