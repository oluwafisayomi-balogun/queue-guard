# Test fixtures

Real public pages saved as they were on the date below, so the checks are tested against real sites, not only our demo pages. They never change: an "upcoming" event stays upcoming in its file. Tests pass their own "now" date.

| File | Source | Saved | What it covers |
|---|---|---|---|
| `luma-past-online.html` | https://luma.com/tfltpt3f | Nov 3, 2026 | Luma `Event`, online, already over (Jun 5, 2026). Lowercase `priceCurrency` |
| `luma-upcoming.html` | https://luma.com/aglf5vhk | Nov 3, 2026 | Luma `Event`, in person, Nov 7, 2026 |
| `eventbrite-upcoming.html` | https://www.eventbrite.com/e/finest-worship-2026-tickets-1997146634345 | Nov 3, 2026 | Eventbrite `Event` in a top-level JSON-LD array, `AggregateOffer`, bare `"InStock"` without the schema.org prefix |
| `eventbrite-past-business.html` | https://www.eventbrite.com/e/great-grace-conference-africa-2026-online-tickets-1983364023184 | Nov 3, 2026 | `BusinessEvent` (any type ending in `Event`), already over (Mar 18–22, 2026), no offers |

| `shopify-calma-blush.html` | https://calmabybejhay.com/products/blush-softwear-set?variant=44941765902471 | Nov 3, 2026 | Shopify `ProductGroup`: **every** variant (S–XL) `OutOfStock`. NGN prices |
| `shopify-calma-cashmere.html` | https://calmabybejhay.com/products/cashmere-serenity-set?variant=44942036566151 | Nov 3, 2026 | `ProductGroup` with mixed stock: the linked variant (M) is `InStock`, L and XL are `OutOfStock`. The check must read the variant in the URL |
| `shopify-mollyjogger.html` | https://www.mollyjogger.com/products/bear-son-lock-back-scrimshaw-kit | Nov 3, 2026 | Older Shopify theme: **no JSON-LD**, only microdata (`itemprop="availability"`, `InStock`) and `og:price:amount` |
| `luma-moved.html` | https://luma.com/7p5fg8hm (our own test event) | Nov 3, 2026 | A Luma event moved from Dec 1 to Dec 5 after publishing. Still `EventScheduled`, and Dec 1 appears nowhere on the page: a moved Luma event looks like a new one, so only the date in the post can reveal the move. Organizer name and Luma user id replaced with `Test Organizer` |

A cancelled Luma event (https://luma.com/hwrvlxag, our own) answers **404**: Luma removes the page instead of marking it `EventCancelled`. There's no fixture for it; the test server covers 404s.

All pages were downloaded with Queue Guard's own `User-Agent`. Shopify answered `429` to curl posing as Chrome.
