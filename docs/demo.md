# The one-click demo

Anybody can try the clinic from the front page: one click, no account and no password. Each visitor gets a private copy with invented patients and follows one visit through all three roles.

## What a visitor sees

1. **Patient:** asks for a visit. The form is already filled in.
2. **Administrator:** picks a doctor and a free time for that request.
3. **Doctor:** writes the notes. The visitor becomes whichever doctor got the visit.
4. **Patient:** reads the notes on the same slip.

The bar at the top shows the next step, switches roles, and ends the demo.

## Why not one shared demo account

With one shared password, visitors would see and spoil each other's work, and anybody could read the email addresses of people who had signed up for real. In a private copy there is nothing to share and nothing to leak.

## How it works

- `POST /demo/start` creates a small SQLite database **in memory**, fills it with invented data and gives the visitor a random cookie (`health_demo`).
- While that cookie is valid, `/dashboard`, `/appointments`, `/admin`, `/doctor`, `/account` and `/api` are answered from the copy. It runs the same routes, services and pages as the real site.
- The front page, sign-in, the repair lab, the status page and the health checks always belong to the real site. A real sign-in ends the demo.
- Messages in a copy are marked as sent without sending anything.

## Limits

| Limit | Value | Why |
|---|---|---|
| Copies at the same time | `DEMO_COPIES`, 12 by default | Memory. A copy uses about 2 MB |
| Life of a copy | 1 hour | Nothing has to be cleaned up by hand |
| When all are taken | A copy that nobody used for 10 minutes makes room; otherwise the visitor is asked to come back | An active visitor is never thrown out |
| Size of a copy | 3 MB | One visitor can't fill the server's memory |
| New copies | 20 in 10 minutes for each address | Stops floods |

An update or restart of the app ends all open demos. Visitors then see a message and can start again.

`DEMO_COPIES=0` turns the demo off. That is the default when `NODE_ENV=production`.

## The front page

The animations use only what browsers already have: CSS animations, page transitions between roles, and a small script (`src/public/home.js`) that tells the slip which part of the story is on screen. No animation library is loaded. Page changes are not animated in Safari's engine, and the heading font is not preloaded: with both, pages sometimes never finished loading in WebKit on Linux. `e2e/page-changes.spec.js` checks this. People who asked their device for less movement get a still page, and without JavaScript the slip simply shows the finished visit.

The pictures of the scheduling desk in `src/public/img` are photographs of a demo copy.

## Tests

`test/demo.test.js` covers the whole trip, privacy between visitors, the limits above and the switch-off. `e2e/demo.spec.js` repeats the trip in three browsers and checks the front page on four screen sizes.
