# Test fixtures

Real public pages saved as they were on the date below, so the checks are tested against real sites, not only our demo pages. They never change: an "upcoming" event stays upcoming in its file. Tests pass their own "now" date.

| File | Source | Saved | What it covers |
|---|---|---|---|
| `luma-past-online.html` | https://luma.com/tfltpt3f | Nov 3, 2026 | Luma `Event`, online, already over (Jun 5, 2026). Lowercase `priceCurrency` |
| `luma-upcoming.html` | https://luma.com/aglf5vhk | Nov 3, 2026 | Luma `Event`, in person, Nov 7, 2026 |
| `eventbrite-upcoming.html` | https://www.eventbrite.com/e/finest-worship-2026-tickets-1997146634345 | Nov 3, 2026 | Eventbrite `Event` in a top-level JSON-LD array, `AggregateOffer`, bare `"InStock"` without the schema.org prefix |
| `eventbrite-past-business.html` | https://www.eventbrite.com/e/great-grace-conference-africa-2026-online-tickets-1983364023184 | Nov 3, 2026 | `BusinessEvent` (any type ending in `Event`), already over (Mar 18–22, 2026), no offers |

Shopify product pages are still to come; Shopify answered our download with `429`.
