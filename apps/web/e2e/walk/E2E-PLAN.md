# Plan: the groups walk as e2e tests

**What it does.** Turns the groups walk into end-to-end tests that run against a real group host
on the local test network, the way atmo's other end-to-end tests run against a real PDS. Each run
leaves the same things the walk leaves for review: a video of each browser, pictures at named
moments, and one page that lists every test with its pictures and video. Once that page is as
good to review from as the walk's, the walk script goes.

**What could go wrong.**
- The test network needs three fixes before it can run a group host on Docker Desktop (a DNS
  record, an IPv4 address for the proxy, two settings). If the network's maintainers don't take
  them, our test setup carries them itself, and they may break with the next network release.
- Signing in as a group only works with a public https address and a signing key, so the group
  tests must build and serve the app the deployed way, not the quick development way. That adds
  a few minutes per run and a second way of starting the app in the test setup.
- On Docker Desktop the proxy drops requests in bursts. The tests need the walk's reload guard,
  and it must only ever retry the proxy's failures, never the app's.
- The group host is compiled from source the first time and uses several GB of memory, so these
  tests run on a laptop or desktop by hand at first, not on every pull request.
- One more large pull request for Florian, on top of the members-only one.

**Choices** (my pick first, then what the other option would cost):
1. **Test runner: keep the one the e2e tests already use** and add video, pictures and a review
   page to it. Switching these tests to Playwright's own runner would give its report for free,
   but brings a second runner into the repo and means rewriting the shared test setup.
2. **Review page: our own page**, built from the walk's (already written, checked on fake
   results). The test runner's own HTML report might show pictures, but it needs another
   package, and showing video in it is untried; worth half a day to try before building ours.
   Either way each test also keeps a Playwright trace, for stepping through a failure.
3. **The group host lives in a second network definition**, used only by the group tests. Adding
   it to the existing one would make every e2e run start a group host (minutes, GBs of memory).
4. **New made-up accounts every run**, as the e2e tests already do. Reusing fixed accounts and
   cleaning up after them is what kept breaking the walk.
5. **One follow-up pull request after the members-only one is merged**, about 1,500 lines plus a
   lockfile change. Two smaller ones (setup first, tests second) are easier to review but you said
   fewer pull requests is better.

---

## Technical detail

### Walk steps and where each one goes

"Unit" and "browser" tests are the mocked ones in `apps/web/src` (`*.test.ts`, `*.browser.spec.ts`);
they cover what atmo decides and shows. The e2e tests add what only a real PDS, group host,
Jetstream and index show: the OAuth round trips through the host's console, the host's own
refusals and role narrowing, records landing where they should, and the index catching up.

Proposed files: `e2e/groups.e2e.ts` (public groups) and `e2e/groups-members-only.e2e.ts`, sharing
`e2e/groups/fixture.ts` and `e2e/review.ts`.

| Walk step | Covered today by (mocked) | Plan |
| --- | --- | --- |
| setup/the-network-answers | — | Fixture: the groups global setup checks the host's `_health`, atmo's https name and both client metadata documents, and fails fast. |
| setup/clear-earlier-answers | — | Drop: fresh accounts each run. |
| setup/alice-makes-two-groups-at-the-host | — | Fixture `beforeAll`: the host's `createGroup` with the founder's service auth (no atmo page does this). |
| browse/the-groups-page-signed-out | `groups/page.svelte.test.ts` "a server…", "the groups list"; `browse.test.ts` | e2e `groups.e2e.ts`: a new group appears in the host's list and is found by its address (needs Jetstream and the scheduled job). |
| browse/a-group-page-signed-out | `group-page.browser.spec.ts` "offers a visitor who is not signed in only…"; `p/[actor]/page.server.test.ts` "leads to the group's page for an account the index holds a declaration of…"; `group.test.ts` "reads an unresolvable actor as no group" | e2e: the page by DID and by handle, and `/p/<handle>` leading there. The two 404s stay unit only. |
| join/bob-signs-in | `atmo.e2e.ts` "signs up at their PDS…"; `sessions.e2e.ts` | Fixture: `signIn` from `e2e/network.ts`. |
| join/bob-asks-with-a-message-and-cancels | `group-page.browser.spec.ts` "asks to join with a message, says the request waits, and cancels it"; `members.remote.test.ts` | e2e: the host's queue holds the message; cancel empties it. |
| join/bob-asks-again-and-is-let-in | `group-page.browser.spec.ts` "says a request made here was let in, on the load that found them a member" | e2e: admitted at the host (as the group), shown as member, listed under Your groups. |
| join/bob-leaves | `group-page.browser.spec.ts` "asks before leaving…"; `members.remote.test.ts` "cancels a request and leaves…" | e2e: the host no longer has him. |
| join/bob-joins-the-open-group | `group-page.browser.spec.ts` "joins an open group at once" | e2e. |
| post/alice-signs-in-and-sees-the-offer | `group-page.browser.spec.ts` "offers a member who has not approved atmo one quiet line…" | e2e, folded into the next test. |
| post/alice-approves-posting-at-the-host | `oauth/group/server.test.ts` "opens the form for a new event as the group, once approved for posting" | e2e: the whole delegated sign-in through the host's console. The main reason for these tests. |
| post/alice-posts-an-event-as-the-group | `group.remote.test.ts` "write an event to the group…"; `new-group-event.browser.spec.ts` | e2e: the record is in the group's repo at the host. |
| post/the-event-shows-for-everyone | `group-page.browser.spec.ts` "counts its public events…" | e2e: a visitor sees it once the index has it; its own page names the group. |
| post/alice-edits-the-event | `events/[rkey]/edit/page.server.test.ts`; `edit-group-event.browser.spec.ts` (refusal only) | e2e. |
| post/alice-deletes-the-event | `group.remote.test.ts` "delete an event from the group repo and tell the index" | e2e. |
| post/alice-removes-her-approval | `group-page.browser.spec.ts` "unlinking" (four tests) | e2e: back to "Approve posting"; the new-event page shows no editor. |
| limits/a-plain-member-approves-and-is-told-their-role-does-not-post | `group-page.browser.spec.ts` "leaves a member whose approval could not post as a plain member…"; `link-client.test.ts` | e2e: the host narrows the grant by role; only a real host shows that. |
| limits/someone-who-is-no-member-cannot-approve | `group-page.browser.spec.ts` "offers nothing about posting to a signed-in person who is not a member"; `oauth/group/server.test.ts` "goes back to the list on a refusal to someone who asked to post in a group that isn't…" | e2e: the host refuses. |
| limits/a-return-with-no-start-in-this-browser-changes-nothing | `oauth/group/server.test.ts` "says on the list when it took too long, or the host gave no answer" | Covered; no e2e (needs no host). |
| limits/sign-out-and-in-again | `sessions.e2e.ts`; `group-page.browser.spec.ts` "offers a visitor who is not signed in only…" | Covered; no e2e. |
| members/clear-earlier-answers | — | Drop: fresh accounts. |
| members/a-member-and-an-outsider | — | Fixture: bob joins by the package, carol doesn't. |
| members/alice-turns-members-only-events-on | `group-page.browser.spec.ts` "are turned on with one button in Posting tools…"; `group.remote.test.ts` "turning members-only events on" | e2e `groups-members-only.e2e.ts`. |
| members/the-calendar-policy | `group.remote.test.ts` "does it as the group…" | e2e: the published policy read at the host as a member. |
| members/alice-posts-a-members-only-event | `new-group-event.browser.spec.ts` "saves Members only to the group"; `members-only-exposure.test.ts` "is written to the calendar space alone…" | e2e: in the calendar, not in the public repo, listed for her. |
| members/bob-rsvps-and-changes-his-answer | `member-rsvp.test.ts` "goes into their own repo in the calendar space…"; `members-only-event.browser.spec.ts` | e2e: one record under the event's key, status changes in place, attendee list. |
| members/an-answer-written-as-atmo-garden-writes-one | `member-rsvp.test.ts` "an answer atmo.garden wrote, under a key of its own" (five tests); `calendar-read.test.ts` "count their newest answer…" | e2e: written to the real PDS as atmo.garden writes it. |
| members/your-events-lists-it | `your-group-events.test.ts`; `home-page.browser.spec.ts` "links a members-only event of their group to its page…" | e2e. |
| members/outsiders-see-nothing | `members-only-exposure.test.ts`; `members-only-event.browser.spec.ts` "asks someone signed out to sign in" | e2e: a signed-in outsider, a visitor, search, the group's public repo and bob's public repo. |
| members/public-posting-still-works | `group.remote.test.ts` "write an event to the group…" | e2e, one short test. |

Nothing has to stay a scripted walk. Two things stay a person's job, from the pictures and video
rather than assertions: the wording of other servers' pages (the PDS's consent page, the group
host's console, whose "A set of permissions this host does not know" line is the host's, not
atmo's), and the notice that shows for a moment after joining or leaving, before the page
refreshes.

### What the e2e fixture lacks today

- **A group host.** `snowglobe.yml` has none, and the lockfile has `@openmeet/snowglobe` 0.6.0
  (its group host support is untried with atmo). The walk's network (`network/snowglobe.yml`
  here) ran on 0.9.0, which builds group host 0.15.0 from source. Snowglobe 0.8.0 can't start group host 0.14.0 unpatched;
  the atmo-groups repo's `integration/snowglobe` carries that patch (an HTTPS port setting,
  `HANDLE_RESOLVERS: well-known`, `INVITE_REQUIRED: false`) and a group-host patch for private
  addresses. With 0.9.0 the walk needed, on Docker Desktop:
  - `SG_ROUTER=off SG_BIND=127.0.0.1` for every snowglobe command (the comment in `snowglobe.yml`
    already says this for macOS);
  - the group host's `DNS_SERVERS` pointed at a resolver that answers
    `_lexicon.calendar.lexicon.community` (and `_lexicon.bsky.app`) with the network's lexicon
    authority; snowglobe sets that up for the PDS only (`network/txt.sh`);
  - an IPv4-only upstream for the app in the generated nginx `apps.conf`, or the proxy tries IPv6
    and answers 502 in bursts (`network/fix-upstream.sh`).
  Plan: bump snowglobe to the release that runs the host, put the group host in a second file
  (`snowglobe.groups.yml`, globe `atmoe2egroups`) with the `org.atgrp` lexicons published, do the
  DNS and upstream fixes in the groups global setup, and offer both upstream to snowglobe.
- **Built Worker, not the dev server.** Group sign-in is on only with `OAUTH_PUBLIC_URL`,
  `CLIENT_ASSERTION_KEY` and the KV binding (`groupSignInAvailable`), so atmo must answer at the
  network's https name through the proxy (`apps.atmo.local.port` in snowglobe, as the walk's
  file does). The dev server could not be walked through the proxy (12-08); the built Worker
  could. The groups setup would run `pnpm build` once, the two D1 migrations into its own state
  folder, and `wrangler dev` on the build with `--local-upstream <https name>`
  (`start-worker.sh` here), with a key and secrets made per run. The browser then uses the https
  name, so `ATMO` in `e2e/network.ts` becomes per network rather than the loopback constant.
- **Fresh accounts per run.** Already there: `createPerson` in `e2e/network.ts`. The group tests
  make alice, bob and carol per file and new groups per file, so the walk's cleanup goes away.
- **Group helpers.** `createGroup`, the admin session approved through the host's
  `approveAuthorization`, and the driver for the host's console pages (`through` in the walk),
  moved into `e2e/groups/fixture.ts`.
- **The proxy guard.** The walk's `goto` reload rule (script-chunk 5xx, nginx's own 502/503/504,
  failed imports; never atmo's own 5xx for a page or remote call, which fail the test), as a
  helper. On Linux CI it may never fire.

### Review material

- **Video per test:** one browser context per person per test file is what the tests do today;
  give each `recordVideo` into `E2E_REVIEW_DIR/<file>/<person>.webm`, and record each test's start
  time so the index links into the video at that point (`#t=`), as the walk's index does.
- **Pictures at named steps:** generalise the existing `shot()` in `invite-links.e2e.ts`
  (`E2E_SCREENSHOT_DIR`) into `e2e/review.ts`: `snap(page, name)` records the test it belongs to.
  Off unless the review folder is set, so ordinary runs stay as they are.
- **A Playwright trace per test** (`context.tracing` with screenshots and snapshots), kept for
  failed tests: `playwright show-trace` steps through every action with the DOM at that moment.
  This needs only `playwright`, which the e2e tests already use; it does not need Playwright's
  test runner.
- **The index:** a `globalTeardown` writes `index.html` from the run's record: each test in
  order, pass or fail, its pictures, video links, and the failure text in full. The walk's
  `writeIndex` is the start (checked here on fake results, light and dark).
- **Playwright's own HTML report** belongs to `@playwright/test`, not to the `playwright` library
  these tests use with Vitest, so it is not available without switching runners. Vitest's HTML
  reporter (`@vitest/ui`) can show files attached to a test; whether it shows pictures inline and
  plays video is untried. Try it first (half a day); keep our index if it falls short.

### Order of work: one follow-up PR to flo-bit/atmo-events, after #147

1. Snowglobe bump and `snowglobe.groups.yml` with a group host; the DNS and upstream fixes in a
   groups global setup; prove it starts on Linux and Docker Desktop. (~250 lines, lockfile.)
2. The built-Worker start in that setup, at the network's https name, with per-run secrets.
   (~150 lines.)
3. `e2e/review.ts` (video, pictures, traces, index) and `invite-links.e2e.ts` moved onto it.
   (~250 lines.)
4. `e2e/groups/fixture.ts`: groups, admin session, console driver, proxy guard. (~250 lines.)
5. `groups.e2e.ts` (browse, join, post, limits; about 14 tests) and
   `groups-members-only.e2e.ts` (about 9 tests). (~600 lines.)
6. A `test:e2e:groups` script and a short section in the e2e docs; not in CI.

Rough size: 1,400 to 1,700 lines and a lockfile change, two to three days of agent work with
runs. The walk's setup, post and members sections took 8 to 11 minutes on 12-09 and 12-10; a full
groups e2e run with a Worker build is likely 15 to 20 minutes (an estimate, not measured).

### What lets us delete the walk

- Every step marked e2e above passes in two runs in a row from a fresh network on Docker Desktop
  (and once on Linux).
- One run's index is reviewed and found as useful as the walk's: pictures at the same moments,
  video per person, failures readable without the log.
- Then delete `apps/web/e2e/groups-port.walk.mjs` and `apps/web/e2e/walk/` from the fork branch;
  the network notes move into the e2e docs.
