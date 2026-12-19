# Changelog

All notable changes to FicStash are recorded here. Format loosely follows
[Keep a Changelog](https://keepachangelog.com/). The app has no numeric version
scheme yet, so entries are dated and reference the commit that shipped them.

## 2026-12-19 — The app checks for new works by itself (v0.8.86)

The nightly run can't search AO3 since the outage (AO3 refuses GitHub's
servers), so new works only arrived when you tapped "Check for new works" in a
group. Now the app does that for every AO3 group when you open it.

### Added

- **A daily automatic check, on the phone.** About 20 seconds after the app
  opens, it runs "Check for new works" for each AO3 group, stalest first. At
  most 40 pages per app open and 10 per group, at the same 10-second pace as a
  tap. That's a few minutes of quiet paging at most, not a burst. It runs once a
  day, or after 3 hours if groups were left part-way (a big backlog takes a few
  opens to clear).
- It stops at AO3's first "slow down" or refusal and won't start during the
  phone's AO3 cooldown. It also stops when the app goes to the background, or
  when you tap a sync yourself (your tap goes first). Every stop keeps its place.

## 2026-12-19 — "Check for new works" finds all of them (v0.8.85)

Checked against AO3 itself: the Shane Hollander/Ilya Rozanov group (complete,
English, with its excludes) has **1,948** works updated in the last 30 days.
FicStash had **271**. Here's why, and what changed.

### Fixed

- **"Check for new works" read only the newest 20.** It assumed the nightly run
  caught the rest, but since AO3's outage the nightly's searches are refused
  almost every run, so anything past those 20 was never seen. A busy tag gets
  ~65 updates a day. The check now walks back, newest first, to the day of
  your last finished check (30 days the first time), 10 pages per tap. A
  check that gets cut short keeps its place, and the next tap carries on.
- **Searches asked AO3 for everything and filtered on the phone.** A
  "Complete works" group in English fetched ongoing and other-language works
  too, then threw most of each page away, so both buttons spent their pages on
  works they'd drop. AO3 now does the filtering (completion status, plus your
  language when you've picked exactly one), so a page holds 20 works the group
  actually wants.
- **"Found 151" when nothing was new.** A tap made before the group's list
  had loaded counted the whole group as new. It now counts against what's
  really there.
- **The nightly kept asking AO3 after it said slow down.** Discovery stopped at
  the first slow-down, but chapter checks kept going: about 270 rate-limited
  answers and 100 refused connections per run, 4–5 runs a day. Now the first
  "slow down" ends all AO3 requests for that run. The skipped works go first
  next run.
- Editing a group's tags now forgets where an unfinished walk had got to,
  since those page numbers belonged to the old search.

## 2026-11-22 — The phone minds its manners with AO3 (v0.8.84)

AO3 counts requests per internet connection and answers "429 / Retry later"
when one sends too many. It doesn't publish the limit. On 2026-11-22 it
answered a home connection's very first search with 429 — the same connection
the phone uses, alongside your own AO3 browsing.

### Changed

- **Every AO3 request from the phone now waits its turn.** Search, work pages,
  series, chapter checks — all start at least 6 seconds apart (the worker's
  rule, ~10 a minute), whichever feature asks. The tag picker's autocomplete
  lookups use 1.5 seconds so typing still feels live. Before, several paths
  spaced AO3 requests 1.5 seconds apart, and a failure was retried four times
  in half a second.
- **After AO3 says 429, the phone leaves it alone for 15 minutes** — AO3's own
  advice after a "Retry later". Nothing is sent to AO3 during that time, the
  cooldown survives closing the app, and the sync buttons say how long is left.

### Fixed

- **A work dismissed while a nightly was running could come back** in another
  group: the worker checked a list of dismissed works taken when the run
  started, hours earlier. It now also checks at the moment it saves. (This is
  why a fic tagged Omega Shane Hollander showed in the generic Shane/Ilya group
  but not the combo — it had been dismissed. The combo search itself matches
  65 of the 66 such fics; the 66th is that one.)

### Notes

- The worker's 6-second pace is unchanged on purpose. It runs on GitHub's
  servers, whose addresses AO3 sees shared with many other people's scripts,
  so it gets "slow down" on its first search whatever its own pace. Since
  v0.8.83 one "slow down" ends its searching for the run.

## 2026-11-20 — All-time walks resume; the nightly stops jamming on AO3's rationing (v0.8.83)

AO3 is up but rationing searches since its outage ("We are being rate-limited").
That one fact was behind both the stalled nightly and the all-time errors.

### Fixed

- **The nightly found no new works for days.** Every run tried the same groups
  first — stalest-first meant an all-time seed and a five-week window on a big
  tag, the heaviest searches there are — they failed, the breaker tripped, and
  the 35 groups behind them never got a turn. Groups are now shuffled each run,
  and an AO3 "slow down" is no longer retried 10/25/60s later: one ends
  searching for the run, so we stop asking the moment AO3 says so. (Chapter
  checks were working throughout: 157 and 125 works in the last two runs.)
- **"AO3 didn't answer … TypeError: Failed to fetch" and a link.** That was not
  AO3. It was the phone's save to our own server failing mid-walk — a walk took
  minutes and the screen tends to lock — and the "link" was a code location in
  the app. A failed save is now retried once, and reported as the connection to
  FicStash's server dropping.
- **"AO3 unavailable" while AO3 was plainly up.** An all-time walk asked for up
  to 25 search pages in a row and ran into AO3's rationing part-way.

### Changed

- **All-time walks carry on where they stopped.** A tap now does up to 6 pages,
  10 seconds apart, and saves its place; the next tap continues from that page
  instead of starting again at page 1. Whatever ends a tap — AO3 slowing us
  down, AO3 not answering, the connection dropping — the works already found
  are kept and the failed page is the one tried next. The message says which
  happened and where it will carry on from.
- The walk's logic now lives in a pure function with its own tests (every way a
  tap can end, and where it resumes), rather than only running against the live
  database.

## 2026-11-20 — A group's number is what's in it now (v0.8.82)

### Fixed

- **A new tag stayed at "0 works" after a fetch brought works in.** Inside a
  group, the header and the actions sheet showed `tag.count ?? list.length`:
  the count from the moment you opened the group, which is 0 for a new tag —
  and `??` only falls back on a missing value, not on 0. Both now show the live
  size of the group's backlog (everything still in it for you to go through),
  and it grows as a sync lands works. Leaving the group reloads the tile's count
  by every route out (v0.8.79), so the tile follows too.
- **A group with more than 1,000 works waiting would have been cut off at
  1,000.** Supabase returns at most 1,000 rows per request and the group list
  made one request, so the rest would have been unreachable and the count stuck.
  No group was there yet (largest: 487), but one all-time walk adds up to 500.
  The list now pages until it has everything.

## 2026-11-19 — All-time stops passing the buck; Royal Road and Scribble Hub in a browser you drive (v0.8.81)

### Fixed

- **All-time fetch kept ending in errors.** When the phone's walk didn't finish,
  the app handed the job to the worker — and that hand-off never once started a
  run: the server refuses a second run while one is going, which is now most of
  the day. Even when it could start, the worker's AO3 searches failed in every
  run on 2026-11-18 while the phone got 213 works through. The hand-off is gone.
  The phone fetches; if AO3 stops answering, what landed is kept and the message
  says so in one line (amber when some works came in, red when none did).
- **"AO3 is screening for robots" was the wrong message.** AO3's refusals (HTTP
  418) are its own downtime page — served while it is down for maintenance and,
  per its status page, as an intentional traffic gate while load is high. The
  message now says AO3 is down or holding back traffic, and points at
  status.archiveofourown.org.

### Added

- **Royal Road and Scribble Hub groups open in an in-app browser.** Both sites
  refuse every automated request — the worker's and the phone's alike — so
  their groups now get one button, **Browse Royal Road / Scribble Hub**. It opens
  the group's search on the site; you browse it like any page (a check the site
  shows is passed by the browser, or by you), and **Add N to FicStash** at the
  bottom of the page reads the results on your screen into the group. The app
  makes no requests of its own there: nothing loads in the background and
  nothing pages automatically. Untested on a phone yet, and Cloudflare may
  refuse in-app browsers outright — if so it won't get through, and it won't be
  disguised to.
- **This is tag discovery only.** Saving a work would mean driving the browser
  through every chapter page automatically, which is the bulk fetching the
  sites' checks exist to stop, so it isn't offered.

### Notes

- AO3 went down again for "preventative maintenance" at 11:27 UTC on
  2026-11-19 (otwstatus.org). The worker's 11:20 run had already stood down
  after one request. Runs keep doing that until AO3 is back, then carry on.

## 2026-11-18 — A hung AO3 search no longer eats the night (v0.8.80)

### Fixed

- **Only 8 of 46 AO3 groups were checked in two days after AO3 returned.** AO3's
  front page, login and work pages came back before its search did, and search
  hung. With no request timeout, each hung search waited ~100s for Cloudflare to
  give up, was retried 4 more times by the HTTP layer and 3 more by our backoff —
  up to ~30 minutes for one group. One nightly spent ~4 hours to get 4 of 33
  groups through, and the chapter refresh reached 57 works. Now:
  - every AO3 request times out (15s to connect, 45s between bytes);
  - a hang is not retried at the HTTP layer, only by the caller's backoff;
  - after 4 AO3 group searches fail in a row, search counts as down for that
    run — the remaining groups keep their windows and go first next run, and
    the time goes to the chapter refresh (work pages, which do answer).
- **"Worker run failed in 59.7 sec — failed to send a request to the edge
  function."** No run had been started: the phone could not reach the server
  (the server was checked and answers in ~1s). The request is now retried once
  after a network failure, and the message says the worker couldn't be started
  and why, instead of blaming a run that never happened. The phone's own result
  is kept in the message too, rather than overwritten.

## 2026-11-18 — Chapter checks every day, tile counts that update, honest refusals (v0.8.79)

### Fixed

- **New chapters took up to nine days to show.** A nightly spends most of its
  5-hour budget on discovery, then reached only ~60 of ~500 ongoing works before
  time ran out. The other two daily slots found discovery already covered and
  exited, throwing their time away. They now refresh chapters instead
  (stalest-first, 2 hours each), which roughly covers every ongoing work daily.
- **Group tiles kept their old count after a sync.** The count reloads when you
  leave the group, but only the on-screen back arrow did that — Android's back
  gesture popped the screen without it. Every way out now reloads the count.
- **Royal Road and Scribble Hub cost ~95s of retries every night.** Both answer
  the worker with a Cloudflare challenge (403). A 403/418 is a decision, not a
  hiccup, so it is no longer retried: one request, then move on.
- **A refused worker search was reported as "Nothing new".** The one-group run
  succeeds even when the site refuses its search. The app now checks whether the
  group's last successful search actually moved, and says the site refused it
  when it didn't.
- **Works AO3 serves as a non-work page cost ~95s each per run.** The blank-title
  guard from v0.8.78 used the retrying error type; it now fails fast, keeps the
  stored data, and the next run tries again.

### Changed

- **All-time walks pace their pages 5s apart** (was 1.5s). Twenty-five search
  pages in about a minute is the burst a robot check exists to catch.
- **A walk that saved works before AO3 asked it to stop** shows in amber and
  leads with what was kept, instead of reading as a red failure.

### Notes

- **Royal Road and Scribble Hub cannot be searched right now from anywhere we
  control.** Both serve "Just a moment… Enable JavaScript and cookies" to plain
  requests from a home connection too, not just the worker — and the phone's
  sync uses plain requests. Building an on-device search would hit the same
  wall. A browser passes it; getting past it otherwise means defeating the bot
  check, which we don't do.
- 216 of the 504 nameless works were restored from their discovery records on
  2026-11-16; the repair pass is now finding the rest, and the blank-title guard
  was seen refusing to overwrite good rows with error pages in production.

## 2026-11-15 — Standing down when AO3 says "not now" (v0.8.78)

AO3 returned from its outage behind a robot check ("Shields are up"): a browser
passes it, anything automated gets HTTP 418 or a 403 challenge. A resume attempt
made about 15 refused requests in one small test run; a nightly would have made
a few hundred, three times a day.

### Changed

- **The worker asks once and stands down.** Every AO3 run starts with a single
  request to the front page. If AO3 is refusing automated clients the run ends
  there — no login attempts, no saves, no searches. A 5xx or a timeout is not a
  refusal and still goes through the usual retries.
- **The pause is off and stays off.** Scheduled runs are back; while the check
  is up each one costs one request, and the first run after AO3 lifts it carries
  on by itself. Queued saves stay queued until then.
- **The app stops after one refused request too.** A 418/403 is never retried,
  the sync buttons say AO3 is screening for robots, and the request is not
  handed to the worker, which would only be refused as well.

We do not try to get past the check. Sync returns when AO3 lifts it.

## 2026-11-15 — Editing a group no longer empties it; sync buttons for every source (v0.8.77)

### Fixed

- **Choosing "Complete works" in a group's settings returned 0.** Saving any
  edit deleted every match in the group and then refilled it with the on-device
  discovery that could not write a row for four months, so the group was simply
  left empty — and the Completed filter on an empty group shows nothing either.
  The sharpest case: switching to "Complete works" deleted the complete works
  the group already held. An edit now deletes only what the new rules reject. A
  completion-filter change is decided from the rows already stored (drop the
  ones with the other status, keep the rest, no re-fetch); a rename or widening
  to "all" deletes nothing; only a change to the tags, excludes or match mode
  still clears and re-seeds, because only the source can answer that.
- **A non-AO3 group's sync would have reported "Nothing new" without searching.**
  On-device discovery returns 0 for sources it has no search for, which reads
  exactly like an empty result. Those groups now go straight to the worker.

### Added

- **Sync buttons on Royal Road and Scribble Hub groups.** Checked when you tap,
  and not otherwise. The search runs on the worker, the only place it exists
  for those sites.
- **A one-group run for a non-AO3 source never touches AO3.** No AO3 login, no
  pending links, no pending saves, no series, no repairs, no chapter refresh —
  one group's discovery and nothing else — so it is allowed while AO3 is paused.
  The gate fails closed: a missing group, an unreadable database or a blank
  source is treated as AO3 and stays paused.

## 2026-10-24 — The app starts the nightly when GitHub forgets to (v0.8.76)

### Added

- **A daily safety net for the sweep.** GitHub does not guarantee scheduled
  runs — nothing fired on 2026-10-20, 10-21 or 10-22 against crons that were in
  place, and three missed nights is three nights with no tag discovery that
  nobody notices. On app open, if discovery has genuinely gone stale (14h), the
  app now starts a sweep itself through the dispatch path that has never failed.
  It is deliberately **silent whenever the schedule is working**, so it can
  neither duplicate the nightly's work nor hide whether the schedule is healthy.

### Fixed

- **The schedule-skip check had never once fired.** It ran `max()` over every
  group's `last_checked`, including the nulls of groups that have never been
  checked, which raised `TypeError` — swallowed by a defensive `except` that
  then ran the sweep anyway. Nothing visibly failed; the check simply never
  worked, so all three daily slots did full sweeps.
- **The skip would have cancelled the weekly series sweep.** The 2026-10-23
  04:53 run was the Friday series run, and a discovery-freshness check has no
  business suppressing the one pass that enumerates series follows. Excluded.
- **A never-checked group no longer forces a full sweep at every slot.** AO3
  refuses some tags run after run, so their `last_checked` stays null forever;
  counting that as work-to-do made the skip pointless. The newest real stamp
  decides, and never-checked groups still go to the front of whichever run does
  happen — `fetch_tracked_groups` orders them first for exactly that reason.

### Notes

- The same flaw existed in both the worker's check and the app's new one, and
  both now use the same rule: the newest non-null `last_checked` answers "has
  discovery run lately", which is the only question either is asking.
- The skip decision now has its own tests. It lives inside `main()` wrapped
  around a live Supabase client, which is why its failure stayed invisible until
  a production log happened to admit it out loud.

## 2026-10-23 — The null that rejected every on-device write (v0.8.75)

### Fixed

- **On-device discovery wrote nothing, ever — for four months.** Every tag match
  in the database came from a worker run; not one row was ever written by the
  app. The cause was one missing field. `parseSearchResults` read AO3's
  chapter stat but only emitted `chaptersTotal`, never `chapters` — so
  `matchRow` filled the gap with `chapters: null`, and `tag_matches.chapters` is
  **NOT NULL**. A column default does not save you here: a default applies only
  when the column is *omitted*, and an explicit null is still a null. Postgres
  rejected the row, every time, for every group, since 2026-06-28.
  It was invisible because the failure had nowhere to surface: discovery at
  group creation is best-effort and swallowed, and a tag that writes nothing
  looks exactly like a tag with nothing new.
- **romance.io book matches had the identical bug** — `bookMatchRow` hardcoded
  `chapters: null` into the same NOT NULL column.
- **The test suite was pinning the bug in place.** `matchRow` had an assertion
  that `chapters` *should* be `null`, justified as "worker parity", which was
  simply wrong about the schema. Corrected, and both row builders now have
  tests that no NOT NULL column can ever come out as null or undefined.

### Changed

- **The group's two Sync buttons try this phone first, then the worker.** With
  the write fixed the phone is a genuine fast path again — seconds rather than
  waiting on a GitHub runner — but AO3 refuses searches outright for minutes at
  a time, so when it won't answer the phone the run is handed to the worker,
  which is logged in and patient. The button says which stage it is at.
- **A one-group worker run** (`ONLY_GROUP`) does discovery for a single group and
  skips series, repair, blank metadata, backfill, reflow and refresh, so it
  finishes in minutes instead of hours. With `reseed_tags` it is the all-time
  catch-up. The `trigger-sync` edge function passes the group id through,
  validated as a uuid.
- **Three schedule slots a day** (09:37, 13:47, 17:23 UTC) instead of one.
  GitHub does not guarantee scheduled runs — nothing fired on 2026-10-20, 10-21
  or 10-22 against crons that were in place. Whichever slot GitHub honours does
  the work; the rest see a recent `last_checked` and exit in seconds.

### Notes

- Two theories were wrong along the way and are recorded so they are not
  re-investigated. Cloudflare is **not** fingerprinting non-browser clients: the
  AO3 login page returns 200 to plain curl, just slowly. And authentication is
  **not** what makes search work: a logged-in worker run was refused eight times
  in a row on 2026-10-22. AO3's search really is degraded — it served 36 matches
  for a tag on 10-19 and error pages for the same tag on 10-22 — but that is a
  separate problem from this one, and it will pass.
- `parseSearchResults` had **no test coverage at all** before this release,
  which is how a total failure in the function every tag match flows through
  stayed invisible. It now has its own suite, including a Cloudflare error page.

## 2026-10-22 — The app was hanging up on AO3 after 10 seconds (v0.8.73)

### Fixed

- **Every on-device AO3 fetch was cut off at 10 seconds.** The app set no HTTP
  timeout anywhere, so `CapacitorHttp` used OkHttp's default — 10s connect, 10s
  read. AO3 under load takes far longer than that to answer: measured from a
  residential connection on 2026-10-22, a tag search returned **HTTP 200 after
  36.3 seconds** and the login page after 15.4. Those are *successes*, and the
  app threw every one of them away and reported "AO3 didn't answer". A browser
  has no such limit, which is exactly why AO3 worked in a browser and not in the
  app — same phone, same wifi, same moment. Retrying harder could never have
  fixed it; the request was being cut off before AO3 finished replying.
  Everything now gets at least 20s, and a sync you tap gets 45s.
- **Manual syncs now wait AO3 out instead of giving up in half a second.** The
  retry gap was 150ms, so a tap made four attempts in about 0.6 seconds and
  called it. The two buttons in a group's sheet now retry 2.5s / 6s / 15s apart
  within a ~110s budget — four chances spread over two minutes. Spacing them out
  is also the only polite thing to send a volunteer-run site that is struggling;
  four requests 150ms apart is not. Group creation, editing and the background
  sweep stay fast and fail quietly, since someone is waiting on those.
- **"Try again" was the wrong advice** when AO3 is refusing everyone's searches
  for minutes at a time. The message now says it's AO3, and to try later.

### Notes

- No AO3 account is involved in any of this, and none is needed: discovery reads
  the same public search pages a logged-out visitor sees. The app still stores no
  AO3 credentials.
- An earlier theory that Cloudflare was fingerprinting non-browser clients was
  wrong and is recorded here so it isn't re-investigated: the login page returned
  200 to plain curl, just slowly. The wall was our own timeout.

## 2026-10-22 — Sync a tag yourself, and the seed bug that kept groups empty (v0.8.72)

### Fixed

- **A new tag group was capped at ~20 works, forever.** When you create or edit
  a group the app immediately fetches one page of results so the group doesn't
  open empty — and it then stamped `last_checked`. That field is the *worker's*
  window anchor, and setting it told the worker "already checked", so the
  worker's first-run branch — the one that searches **all-time** and seeds the
  tag's whole back catalogue — never ran for any group the app had touched. The
  group was left with the ~20 newest works it got at creation and nothing else.
  It also defeated editing: `updateGroup` deliberately nulls `last_checked` so
  the worker re-seeds against the new criteria, and the app set it straight back.
  The app no longer stamps it, from either sync. The split is now: the app gives
  instant results, the worker owns the window.
- **A flaky AO3 cost the whole nightly run instead of a few tags.** Retry waits
  were 30/60/120s — 210 seconds burned per failed search. The 2026-10-21 reseed
  logged 89 retries and 21 AO3 error pages and spent almost its entire five-hour
  budget *waiting*, getting through 3 of 43 groups. These are Cloudflare 5xx
  pages that clear in seconds, not rate limits that need minutes, so the ladder
  is now 10/25/60s. A genuine 429 still gets the full ladder plus the 6-second
  spacing between every request.
- **Untouched tag matches now survive 90 days, not 30.** The prune only removes
  suggestions you never acted on, which sounds safe — but a group's all-time
  seed happened once and was never re-fetched, so a quiet tag's backlog aged out
  and the group read as empty even though the tag had plenty of works. Recent
  nightlies were deleting 14-33 rows each. `MATCH_RETENTION_DAYS` is also wired
  through from the workflow now, so it's tunable as a repo variable.

### Added

- **Sync one tag group yourself, from the group's own screen.** Both syncs run
  **on the phone**, and that's the entire point: the nightly worker asks AO3
  from a GitHub Actions datacenter address that AO3 Cloudflare-525s, which is
  why a tag can sit empty for days while everything else works. Over your own
  connection, AO3 answers.
  - **Check for new works** — one search page, the newest ~20. Seconds.
  - **Catch up all-time** — walks the tag back through its pages, 20 works a
    page, up to 500, with the usual 1.5s gap between requests. This is the seed
    the worker is meant to do on a group's first run and can't. It takes about a
    minute, reports live progress, and the button becomes **Stop** while it runs;
    stopping keeps everything already written.
  - Outcomes are reported honestly, including the ugly ones: *AO3 didn't answer*,
    *AO3 stopped answering — kept 31 new works*, *Stopped — 12 new works*,
    *Nothing new — you already had it all*, and when a catch-up hits the
    500-work ceiling, *as far back as one run goes* (there's no resume — a second
    run starts at page 1).
  - The counts are a real before/after diff of the list, never rows written: the
    upsert rewrites works you already have, so that number would claim a full
    page of new works every single time.

### Changed

- **A tag group's actions moved out of the header and behind its title.** Sync,
  edit and delete were three icons in a row, which put the two destructive ones
  a thumb-width apart and left nowhere to put a second sync. Tapping the title
  now opens the standard sheet: the two syncs as full-width buttons, edit and
  delete as quiet icons in its corner, both disabled while a sync is running.
  With the icons gone the header stops truncating, so long group names read in
  full — and the sheet shows the whole name too, which is what tapping the title
  used to do.

### Notes

- `discoverGroup` used to swallow a failed AO3 search and return 0, making a
  Cloudflare 525 indistinguishable from "nothing new". It now rethrows with
  `code: 'source_unavailable'`; every existing caller already treated discovery
  as best-effort inside its own try/catch, so nothing else changed.
- Neither sync stamps `last_checked` — not even the all-time walk. A full back
  catalogue is still not the worker's incremental window, and claiming it would
  stop the nightly run ever looking at that group again.
- Checked against the schedules: the Friday series-only run returns before the
  tag pass starts, so none of this touches it, and the nightly's new-chapter
  refresh is protected by its 45-minute reserve, so a longer tag pass gives way
  to chapters rather than starving them.

## 2026-10-21 — Members-only saves reach your AO3 account (v0.8.71)

### Fixed

- **Saved works that silently never appeared.** On-device fetching is logged
  OUT, so a members-only work can't be read there — and `saveMatchNow` treated
  that as a DEFINITIVE failure, the same bucket as "removed from AO3". That set
  `wanted = false`, which took the work out of the queue the **worker** reads —
  and the worker signs in with your AO3 account and *could* have fetched it. The
  save then sat in the Failed stash, so unless you went looking there, a work you
  saved simply never showed up. Restricted saves now stay `wanted` with a reason
  that says who will fetch them, so the next worker run picks them up; the device
  stops re-attempting them, since it can only ever fail.
- **Re-fetch did nothing on exactly the works that needed it.** The Detail
  screen's re-fetch runs on-device, so for a members-only work it hit the same
  logged-out wall every time and reported "Members-only — can't re-fetch". It now
  hands the work to the worker (clears `offline`, re-queues the match, kicks the
  fast lane) and says so.

### Notes

- "Restricted" was never a definitive failure — only a failure *for the
  logged-out fetcher*. Conflating it with "removed at the source" is what made
  both bugs. A removed work is genuinely terminal and still goes to Failed.
- Verified the worker queues line up with what these write: Pass 2 reads
  `wanted = true, saved = false`; the backfill reads `offline = false,
  hidden = false`. Worker logins confirmed working in recent runs
  ("AO3: logged in as *** — members-only / adult works are fetchable").

## 2026-10-21 — Consistency audit after the retention + schedule changes (v0.8.70)

### Fixed

- **The chapter feed's row cap, not its retention window, decided what you saw.**
  `fetchNewChapters` capped at 100 rows while the prune now keeps 8 days — and
  nightly runs produce 11-17 chapter notices each, so 8 days is ~90-140 rows and
  a busy week is more. The oldest were being dropped silently, defeating the
  window that was just widened. Cap raised to **300**. (Works and In Series sit
  at 200, which covers their observed ~14/day and ~70/week comfortably.)
- **`WHATS_NEW_DAYS` fell back to `1` if the repo variable were ever removed** —
  reinstating the 24-hour DELETE that destroyed chapter notices before they could
  be read. Fallback is now `8`, matching the app's windows.
- **`MAX_RUN_MINUTES` still defaulted to 165 in code**, with a docstring claiming
  it sat "comfortably under the 180-minute job timeout". Both were raised in
  v0.8.66 but only in the workflow, so a run without the env var set would have
  quietly used the old, too-tight budget. Now 300, and the docstring names the
  real 330-minute timeout.
- **Three different numbers were in play for one concept** (1 in the workflow, 5
  in `DEFAULT_WHATS_NEW_DAYS` and in `expire_chapter_updates` /
  `age_out_saved_matches` defaults, 8 in the repo variable). All aligned to 8, so
  the fallbacks agree with the configured value instead of contradicting it.

### Notes

- Verified clean: both cron strings are referenced in exactly one other place —
  the `SERIES_SWEEP` selector — and it matches the weekly cron. App copy carries
  no stale timing claims. 149 app + 153 worker tests pass.

## 2026-10-21 — Retention windows; schedules off the hour (v0.8.69)

### Changed

- **What's New kept items for 24 hours, and the prune is a DELETE.** The repo
  variable `WHATS_NEW_DAYS` was `1`, so `expire_chapter_updates` removed chapter
  notices a day after they appeared — miss a day and you never knew a chapter had
  landed. Raised to **8**, which also matters for any move toward weekly chapter
  checks: a weekly sweep's notices would otherwise be deleted by the very next
  nightly. Repo variable, so it took effect without a release.
- **Feed windows now line up with that prune**: Works `SAVED_FEED_DAYS` 5 → **8**
  (at 5 the app hid three days of rows the worker was still keeping), and
  **In Series 8 → 14** — two full sweeps, so a series addition is still listed
  even if you skip a week. Display windows only; the library keeps everything.
- **Both crons moved off the hour.** GitHub's docs: *"The schedule event can be
  delayed during periods of high loads... High load times include the start of
  every hour. To decrease the chance of delay, schedule your workflow to run at a
  different time of the hour."* Both sat at `:00`, so the 2-6 hour delays we
  measured were partly self-inflicted. Nightly → **09:37 UTC (18:37 JST)**,
  weekly series → **00:19 UTC Friday (09:19 JST)**. The `SERIES_SWEEP` selector
  matches on the cron string and moved with it; a stale match there would have
  run the weekly series sweep as an ordinary nightly.

### Fixed

- **The series pass could still starve tags on a manual run.** Its budget check
  used the bare deadline, so a `workflow_dispatch` (which defaults
  `SERIES_SWEEP=full`) could spend the whole 300-minute budget on 108 followed
  series before discovery ran — the same starvation as v0.8.66, through a
  different entry point. It now stops with room left when the run also does tags
  and chapters, and keeps the full budget when `SERIES_SWEEP=only`.

### Notes

- **2026-10-20 had no scheduled run, and that was self-inflicted.** The cron was
  moved from 18:00 to 10:00 UTC *at 11:17 UTC* — the new slot had already passed
  and the old one no longer existed, so the day fell through the gap. Changing a
  cron needs a manual dispatch to cover the current day; both moves since have
  been checked against the clock first.
- GitHub also documents that queued scheduled jobs *"may be dropped"* under
  sufficient load, and offers no timing guarantee. Public repositories get
  scheduled workflows disabled after 60 days of inactivity (not a risk here).

## 2026-10-20 — "In Series" tab; newly tracked tags stuck at zero (v0.8.68)

### Added

- **A third What's New tab: [Works] [Chapters] [In Series].** Works that newly
  appeared in a series you follow, grouped under a tappable series header
  ("2 new · 9 works") that opens the Series screen. Each work shows its part
  number, so reading order is obvious. No new table or worker pass was needed —
  the series sweep already stores these with `origin='series'` and the AO3 series
  id/name/part, so "new in series" is just "recently added by that pass".
- The feed window is **8 days** (`SERIES_FEED_DAYS`), not the Saved feed's 5,
  because the series sweep now runs **weekly** (Friday 09:00 JST). At 5 days the
  tab would be empty from Wednesday until the next sweep.

### Fixed

- **A newly tracked tag could sit at 0 matches forever.** `searchTags` returned
  `[]` for both "AO3 says no works" and "AO3 was unreadable", so a Cloudflare 525
  looked exactly like an empty tag — and `discoverGroup` stamped
  `last_checked` **unconditionally**. That turned a brand-new group's all-time
  back-catalogue seed into a one-day incremental window, permanently. (The code
  comment claimed there was "no last_checked burn"; there was.) `searchTags` and
  `searchLanguage` now **throw** when AO3 can't be read and return `[]` only for a
  genuine empty result, and the stamp is reached only when AO3 actually answered.
  Migration `0031` repairs existing damage by clearing `last_checked` on any group
  with zero matches, so the worker re-seeds it all-time.
- **The fresh-work marker never rendered in the new tab.** `.unew` was scoped
  `.update .unew`, so the span inside a series row was unstyled and invisible.
  The rule is now shared rather than duplicated.

### Notes

- UI audited against the existing rows rather than eyeballed: the series card's
  computed radius, shadow, surface and border are **identical** to `.update`, and
  the row body reuses `SavedWorkRow`'s structure (gapped flex column, `paddingLeft:4`
  to clear the fresh bar) and its chip / timestamp / title / summary treatments.
  Four drifts were corrected along the way — a border instead of the card shadow,
  off-scale padding (`10px 13px` → `12px`), `11px` + `opacity:.8` on the subtitle
  (→ `11.5px` and a colour token, since opacity produced a shade outside the token
  set that drifts between light and dark), and a `9px` gap (→ `10px`).
- On a multi-tag "any" group, one failing tag now discards that run's partial
  results — but the group isn't stamped, so it retries with the same window.
  Previously the partial results were kept AND stamped, losing the rest for good.

## 2026-10-20 — Fix: most ongoing works were never checked for new chapters (v0.8.67)

### Fixed

- **The new-chapter check had the same starvation bug the tag groups had.**
  `fetch_ongoing_offline_works` ordered by `source_updated DESC` with nothing
  tracking what had actually been re-checked. Fine while the pass completes — but
  it stopped completing: the 2026-10-19 nightly had **498 ongoing works** and the
  budget cut the pass after **174**. Because the order never varied it was the
  *same* newest 174 every night, and the other ~324 were never checked at all.
  Self-reinforcing, too: a work that misses a check slides further down the
  ordering. Now ordered **least-recently-checked first** (migration `0030` adds
  `works.last_refreshed`), so truncation rotates and the whole library is covered
  within a few nights. The stamp is written pass *or* fail — stamping only
  successes would park a work AO3 keeps refusing at the head of the queue
  forever, re-creating the blockage.
- **An AO3 outage now reads as an AO3 outage.** Reproduced live: AO3 was serving
  Cloudflare **525 "SSL handshake failed"** and its own **"Page Responding Too
  Slowly"** pages. `ao3-api` looks for a results list, then for AO3's exact
  "No results found" notice, and seeing neither falls through to
  `results.find_all(...)` on `None` (`AO3/search.py:106`) — so the worker logged
  `AttributeError: 'NoneType' object has no attribute 'find_all'`, which reads as
  "that tag is broken". It wasn't: `Hurt/Comfort` and `Fluff` failed identically
  and the "broken" tag succeeded on the very next attempt. Those pages now raise
  `AO3Unavailable` (a `RateLimitError` subclass, so every existing backoff path
  retries it) with a message that names the real cause.
- **Tag groups AO3 refuses also get a second attempt at the end of the run**,
  after a 90s pause, once discovery has stopped pressuring AO3.
- The end-of-discovery log now distinguishes "AO3 kept refusing" from "ran out of
  time before retrying" — they need different responses and conflating them is
  misleading.

### Changed

- **The nightly moved to 19:00 JST (10:00 UTC), from 03:00 JST.** GitHub delays
  scheduled runs by hours under load — against an 18:00 UTC cron the last week
  started between 20:19 and 23:59 UTC — and a sweep can run the full 5h, so
  results were landing mid-morning at best. An evening JST start finishes
  overnight even when delayed and long.

### Notes

- `worker/tests/test_ao3_unavailable.py` — 5 tests pinning the retry behaviour
  and that the message names AO3 rather than a NoneType.
- Measured on the 2026-10-19 nightly (first full night on the v0.8.66 fixes):
  series correctly skipped, **42 of 46** groups searched, **241 matches** found,
  11 works picked up new chapters. Four groups hit the AO3 parse crash — which is
  what the retry pass above addresses.
- Nothing is lost when a group fails: `mark_group_checked` only runs after a
  successful upsert, so its window stays put and it goes first next run.
- **Migration `0030` must be applied** (run the *DB setup* workflow) before the
  rotation takes effect; until then `last_refreshed` is absent and the query
  falls back to erroring, so apply it with this release.

## 2026-10-17 — Fix: the series sweep was starving tags and new chapters (v0.8.66)

### Fixed

- **New chapters hadn't been checked for three nights, and most tracked tags had
  stopped updating entirely.** The AO3 series pass was the only heavy pass with
  no `_within_budget()` check. With 108 followed series re-enumerated every
  night — plus a download per new work — it spent the whole 165-minute budget
  before discovery and refresh ran. Oct 14-16 all logged
  `Refresh ongoing: 0 updated, 0 unchanged, 0 failed`: the new-chapter check
  never started. AO3 being slower after its outage is what tipped it from "just
  fits" (Oct 13: 49 groups + refresh ran) to "doesn't fit at all".
- **Roughly 27 of 46 tracked groups could never update, however often you
  synced.** `fetch_tracked_groups` had no `ORDER BY`, so a budget-truncated
  discovery pass re-did the same head of the list every run — Oct 15 and Oct 16
  shared 17 of 17 groups, with zero new ones reached. Both groups and followed
  series now come back **least-recently-checked first**, so truncation rotates
  instead of cutting at the same place forever.
- **The series pass now respects the time budget** and reports what it deferred.
- **New-chapter checks are protected by a reserve.** Discovery, backfill and
  reflow now stop with `REFRESH_RESERVE_MINUTES` (default 45) left, so the
  refresh that runs last can never be squeezed out to nothing again.

### Changed

- **The sweep is split in two.** The nightly run (03:00 JST) does tracked tags +
  new chapters and **skips series**. A new weekly run (**Friday 09:00 JST** =
  Friday 00:00 UTC) sweeps **series only**. A tapped "Download all" is
  unaffected — that has always gone through the saves-only fast lane, which
  enumerates new and one-shot series immediately.
- **Ceilings raised for headroom:** job `timeout-minutes` 180 → 330, and the
  worker's clean-exit budget 165 → 300 (`MAX_RUN_MINUTES`, overridable as a repo
  variable). The old cap silently dropped the *last* passes as the library grew.
- **Pull-to-refresh only finishes what you asked for.** It used to run the whole
  nightly sweep on the phone — every tracked group re-searched, all ~108 series
  re-enumerated, every ongoing work re-checked — minutes of hammering AO3 from a
  handset. A pull is almost always "I tapped Save and it still isn't here", so it
  now completes pending links + saves and stops. Discovery, series and
  new-chapter checks belong to the scheduled worker, which has the budget, the
  spacing and the AO3 login.

### Added

- `worker/tests/test_run_budget.py` — 11 tests over the sweep modes and the
  budget reserve.

### Notes

- GitHub delays scheduled workflows under load: over the audited week the
  nightly actually started between 20:19 and 23:59 UTC against an 18:00 cron.
  Nothing to fix there, but it's why a run can land hours later than expected.

## 2026-09-13 — Fix: one transient Supabase error killed the whole nightly (v0.8.65)

### Fixed

- **The 2026-09-12 nightly died 19 minutes in, before discovery ran.** Supabase
  answered a one-row `followed_series` UPDATE (`mark_series_checked`) with a
  `504 Gateway Timeout` — a transient PostgREST hiccup, not a bad request — and
  the worker had no retry anywhere, so the error propagated straight out of
  `main()`. Two layers now:
  - **`retry_transient`** in `supabase_io.py`: 502/503/504 and dropped-connection
    errors get four attempts with 2s/4s/8s backoff. Deliberately narrow — a 4xx
    or a constraint violation means the request itself is wrong, so those still
    fail fast. Applied to the bookkeeping writes that run inside long loops
    (`mark_series_checked`, `delete_series_follow`, `mark_group_checked`).
  - **The series pass no longer lets bookkeeping be fatal.** Every other pass
    already kept its `mark_*_checked` inside the per-item try; the series pass
    was the one that didn't. The downloads are committed before the stamp, so a
    failed stamp just means "re-attempt next run" — it now logs and moves on,
    the same way the discovery pass always has.

### Added

- `worker/tests/test_retry_transient.py` — 12 tests, including the exact 504
  payload from the failed run, and a check that a 400 is *not* retried.

## 2026-08-17 — "Unread" sort on the library (v0.8.64)

### Added

- **An Unread sort on every library shelf.** Works you haven't read float to the
  top under an "Unread · N" rule, newest-added first (what you'd actually reach
  for next); everything already started sits below under "Already reading" in
  last-read order. A grouping rather than a plain ordering, so the divider marks
  where the two halves meet instead of the list just looking shuffled.
- **Unread means never opened, or opened and abandoned within ~2 paragraphs.**
  The threshold is an absolute `UNREAD_WORDS = 250`, not a percentage: two
  paragraphs is ~5% of a 4k one-shot but ~0.25% of an 84k epic, so no single
  percentage means "barely started" across a real shelf. Estimated words read
  come from the per-chapter scroll fractions, divided by the work's chapter count
  — one chapter of twenty reads as ~5%, not 100%. A second guard
  (`readFraction < 0.5`) keeps a very short work you actually finished from
  qualifying, since a 200-word drabble read end to end is under the word floor.

### Notes

- **Per-device.** It's built on the local reading positions (`fs-readpos`),
  because the works table's `progress` / `last_chapter` columns exist but nothing
  has ever written to them — the reader only saves locally. A fresh install or a
  second device therefore sees the whole shelf as unread.
- The unused `works.unread` column is untouched; it means something else and has
  never been written either.
- 10 new unit tests in `shelving.test.js` cover the threshold, the chapter-count
  division, the short-work guard, both sort halves, and the count.

## 2026-08-12 — The Later stash is yours, and it stays (v0.8.63)

### Fixed

- **Works set aside for Later could disappear without you deleting or downloading
  them.** Three separate paths, none of them deliberate:
  - **Editing a tag group wiped its Later items.** `updateGroup` deleted every
    `tag_matches` row for the group before re-discovering. The intent was to drop
    stale suggestions found under the *old* criteria; it took your curated picks
    with them. Now excludes `later = true`.
  - **Deleting a tag group cascaded them away** via `group_id ... on delete
    cascade`. The stash belongs to you, not to the tag that happened to surface
    the work, so `deleteGroup` now detaches Later rows first (migration `0028`
    makes `group_id` nullable) and only the un-acted-on suggestions cascade. A
    detached row has no feed to return to, so its "Back to Discover" action
    becomes **Remove**, and a partial unique index keeps detached rows
    one-per-work so the stash can't list the same story twice.
  - **A cross-source id collision removed them silently.** `propagate_dismissals`
    matched on the bare `source_work_id` with no source filter, so dismissing AO3
    work `12345` also flagged Royal Road fiction `12345` as dismissed — and the
    Later stash reads `dismissed = false`. Now keyed on `(source, id)`, matching
    `mark_matches_saved` two definitions away, which always did.

  The 30-day suggestion prune was already correct — it has always excluded
  `later` / `saved` / `wanted` / `failed`, so time alone never removed anything.

### Added

- `worker/tests/test_dismissal_scope.py` — 7 tests; 4 fail against the old query.

### Notes

- **Migration `0028` must be applied** (run the *DB setup* workflow). Until it is,
  `deleteGroup` logs a warning and falls back to the old behaviour rather than
  refusing to delete the group.

## 2026-08-11 — The blank cavern above every summary (v0.8.62)

### Fixed

- **A huge blank gap sat between the byline and the summary on real data.** Not a
  margin: `.summary` renders with `white-space: pre-line` so authors' paragraph
  breaks survive, and the worker stores AO3's summary verbatim (ao3-api's
  `Work.summary`), leading newlines and all. Those rendered literally. It never
  showed in the sample data, which is single-line strings — only on a real
  library, which is why it looked like a phone-only bug. `tidySummary` trims the
  ends, strips per-line trailing spaces and caps runs of blank lines at one,
  keeping deliberate paragraph breaks. Measured on a realistic summary: 188px →
  75px, 113px of dead space gone. Applied at render, so it repairs every row
  already stored — no migration.

### Changed

- Both card actions are now labelled buttons of equal width sharing the card's
  full row, instead of an unlabelled bookmark icon beside a wide primary. Save is
  relabelled **Download**.
- A work already in your library drops "Save for later" entirely and gives
  **In library** the whole row — there's nothing to set aside.
- "Save for later" steps down to `--text-secondary` via a new `.btn-quiet`, so it
  stops competing with Download. Its icon carries no `color` prop, so it inherits
  `currentColor` and dims with the label. `.btn-surface` itself is unchanged —
  Library's filter-sheet "Clear" is the only action on its row and wants full
  strength.
- Slightly more room between the tags and the button row (9px → 13px), so the
  actions read as a separate row rather than a third chiprow.

## 2026-08-11 — Discovery cards match the Library (v0.8.61)

### Fixed

- **Discovery cards put status/words at the bottom, Library puts them at the top.**
  The same fic read differently depending on which screen you were looking at, and
  in Discover the meta line shared its row with the Save buttons, so the word count
  wrapped onto two lines. It now sits directly under the byline in the Library's
  own order — status · date · words — with the date carried inside `StatusBadge`
  exactly as the Library does it. Save / Save-for-later stay where they were.
- **The sort control moved to the end of the filter row**, after Ongoing and
  Completed, sized to match them (30px tall, 8px radius, 16px glyph) instead of
  40×42. Its icon is now a fixed sliders glyph rather than mirroring the active
  sort option, so the control keeps its shape as you change the sorting.
- **The filter row overflowed a 375px screen by 10px.** A long kind label
  ("relationship") plus the three controls pushed the sort button off the right
  edge. The label truncates now; the controls never shrink.

## 2026-08-11 — Every icon button sized properly (v0.8.60)

### Fixed

- **Discover's own chips still had the 18px ×.** The tag, genre, subject and
  topic pickers each carried their own copy of the same 18px button that v0.8.59
  fixed in the Library. All four now use `.chip.removable`, so every removable
  chip in the app has the same 26px control.
- **Icon glyphs were being squashed by flex.** An icon inside an icon button is a
  flex item with nothing stopping it collapsing, so on any button narrower than
  the 40px default the glyph came out non-square — a 20px icon rendering 16×20,
  an 18px one 14×18. Caught by measuring the rendered SVG rather than reading the
  CSS. `.iconbtn svg` is now `flex:none`, which also fixes the shared
  `SearchField`'s clear button, squashed the same way for as long as it existed.
- Library's hand-rolled search field (it sits next to the filter button, so it
  isn't the shared `SearchField`) had a 22px clear against the shared one's 28px.
  Matched up, and given the `aria-label` it was missing.

## 2026-08-11 — Discovery feed ordering + dates, readable chatfics (v0.8.59)

### Fixed

- **The discovery feed wasn't showing newest first.** It ordered by
  `first_seen_at` — when *we* inserted the row, not when the work was posted or
  updated. On a tag's first seed every row lands in the same second, so within
  that batch the order was effectively arbitrary: a five-month-old fic could sit
  at the top. Three things kept any real date from being available:
  - `matchRow` hardcoded `source_updated: null`, so the on-device path — the
    *primary* discovery path — stored no date at all.
  - Neither AO3 blurb parser read `p.datetime`, the one date a search listing
    carries (the work's last-updated date, same as AO3 shows).
  - `mapMatch` didn't pass `source_updated` through, so the card couldn't show it.

  All three fixed; the feed now orders by the work's own date, with
  `first_seen_at` only breaking ties.
- **Discovery fetched in one order and displayed in another.** Searches asked AO3
  to sort by `created_at` (Date Posted) while the incremental window filtered on
  `revised_at` (Date Updated) and the feed now sorts by the same. On a tag with
  more results than we fetch, that meant *which* works we kept was decided by
  posted date, but the top of the feed was whichever of them happened to be
  updated most recently. Both paths now sort by `revised_at` end to end.
- **Chatfics were unreadable on author-styled dark blocks.** The work-skin
  sanitizer drops rules on bare elements to protect prose typography — which is
  also where authors put the text colour that goes with their bubble background.
  We kept the dark background and discarded the light text, so the reader's own
  colour applied: near-black on a light or grey theme, fine on the dark one,
  which is why it looked theme-dependent. A surviving rule that paints an opaque
  background and sets no colour of its own now gets a WCAG-luminance-matched text
  colour. Author intent still wins whenever they expressed one — including in a
  separate rule. Verified across all five reader themes; ordinary prose still
  follows the theme exactly.
- **The Library tag-filter chip's × was an 18px speck** holding a 14px glyph, well
  under a thumb-sized target. Removable chips there now use a new
  `.chip.removable` style with a real 26px control.
- **Discovery kept suggesting fics you already own.** `tag_matches.saved` is only
  flipped when a work is saved *through discovery* (the app's save path and the
  worker's Pass 2). A work that reached your library any other way — an AO3
  bookmark sync, a pasted link, a series "download all" — left every match row
  for it untouched, so it kept resurfacing. Popular tags overlap heavily, so the
  same fic reappeared under several tracked tags with nothing to say you had it.

### Added

- **"In library" on discovery cards.** Matches are cross-referenced against the
  library on load and labelled; tapping one opens *your* copy rather than the
  suggestion preview. Deliberately a label, not a filter — you still see the
  overlap, you just know not to save it twice. Applies to the Later stash too.
- Sort control on a tracked group's feed: **Newest / Oldest / Longest / Shortest**,
  reusing the same `SortDropdown` the Library shelves use (lifted into `ui.jsx`
  rather than duplicated).
- The last-updated date now shows on each discovery card. Rows discovered before
  we captured dates simply omit it and sort last, in both directions.

### Notes

- Existing `tag_matches` rows have no date until their tag is next discovered;
  they sort after dated rows in the meantime. No migration or backfill needed.
- The "In library" check costs one extra query per group open (keyed on source +
  source_work_id, since ids are only unique within a source) and never hides a
  match — if the lookup fails you get an unlabelled feed, not an empty one.

## 2026-08-08 — Fix: removed works re-queued for download on every sync (v0.8.58)

### Fixed

- **The offline self-heal and the backfill queue disagreed about removed works.**
  `reset_empty_offline` un-flagged any work marked offline with no stored chapter
  text, but didn't filter on `hidden` — while `fetch_non_offline_works` only ever
  queues `hidden = false`. Reclaiming storage purges a removed work's chapter rows,
  so those works read as "offline but empty" forever: the 2026-08-07 sweep logged
  `Re-queued 19 work(s) flagged offline but missing text` immediately followed by
  `0 work(s) need offline copies`, and would have done so every run. A wasted write
  each sync, and a re-queue count noisy enough to hide a work you actually wanted.
  `reset_empty_offline` now skips hidden works, matching its sibling
  `fetch_stale_offline_works`, which already did.

### Added

- `worker/tests/test_reset_empty_offline.py` — a fake client that records `update()`
  payloads, so the pass is checked on what it *writes*, not just what it returns.
  Four of the seven tests fail against the old query.

## 2026-08-07 — Fix: Save runs blocked the nightly sweep, so no new discoveries (v0.8.57)

### Fixed

- **The saves-only "fast lane" wasn't a separate lane at all.** `sync.yml` picked its
  concurrency group with `github.event.inputs.saves_only == 'true'`, but that input is
  a *boolean* — GitHub compares mismatched types numerically, so the check was always
  false and every Save landed in the `ficstash-sync` group. Saves queued behind each
  other and behind the nightly sweep (run 1584 sat pending 52 minutes), and whenever a
  third run arrived GitHub cancelled the one left pending. Now keyed on
  `inputs.saves_only` directly.
- **A real-time Save re-enumerated all 94 followed series.** At 6s spacing that alone
  is ~50 minutes per Save — which is what filled the lane above. The saves-only pass
  now only enumerates series that need attention *now*: one-shot "download all" taps
  and never-checked follows. Existing follows are left to the nightly sweep, which is
  the only thing that was ever refreshing them anyway.

### Added

- `worker/tests/test_series_fast_lane.py` — covers `_series_due_in_fast_lane`, including
  the case that made the old cap leaky: a one-shot "download all" stays due after a
  previous check, because a capped run leaves works behind.

### Context

The 2026-08-06 nightly sweep (run 1580) was cancelled 82 minutes in, during metadata
repair and before the tracked-tag discovery pass, so no new What's New matches landed.
The two runs before it (1578/1579) died in GitHub's own "Failed to resolve action
download info — Service Unavailable" outage; nothing to fix on our side for those.

## 2026-07-14 — Fix: discovery saves stuck "pending" when on-device can't read them (v0.8.56)

### Fixed

- **Saved discovery works could sit "pending" forever.** An AO3 work a logged-out
  on-device fetch can't read (members-only / adult that returns empty, without being
  flagged restricted) stayed `wanted` with no worker fallback — so it never
  downloaded and refreshing didn't help (6 were stuck, some since 07-08). Now a
  pull-to-refresh (`syncNow`) escalates any saves the device couldn't get to the
  logged-in worker ONCE (guarded), so it fetches them with your AO3 account.

## 2026-07-14 — Fix: batches of AO3 link imports stuck "queued" (v0.8.55)

### Fixed

- **Importing several AO3 works by link at once left them stuck "queued to
  download."** Each add fired its own on-device fetch, so a batch hit AO3
  concurrently, got rate-limited, and fell back to `queued` with no worker fallback
  until the far-off nightly run. Now:
  - `processAo3Links` is **single-flight** — a burst of adds coalesces onto one run
    that fetches the queue one at a time, spaced (no concurrent AO3 hammering).
  - If the on-device pass can't finish some, `requestUrl` kicks the worker's fast
    lane **once (guarded)** — the logged-in worker mops up whatever's left `queued`,
    instead of it waiting hours for the scheduled sync.

## 2026-07-14 — Storage: image cap, stale-match prune, dismissed tombstone (v0.8.54)

The remaining durable fixes from docs/supabase-storage.md.

### Fixed (Supabase storage)

- **Image inlining capped hard.** Inlining chatfic/social images as base64 was the
  #1 storage driver (~231 MB across 196 chapters). The per-image cap dropped from
  2 MB → ~50 KB and the per-work/chapter budget with it (worker + on-device), so only
  tiny decorative images inline; bigger ones become the reader's placeholder. New
  worker env `INLINE_IMAGES=0` disables inlining entirely.
- **Stale discovery suggestions are pruned.** The worker now deletes unsaved / not-
  Later / not-Failed / not-queued `tag_matches` older than 30 days
  (`MATCH_RETENTION_DAYS`) each full sweep, so browsed-and-ignored suggestions don't
  pile up.
- **Dismissed works stay gone (tombstone).** New `dismissed_matches` keys-only table
  records what you dismiss; discovery — worker *and* on-device (AO3 + romance.io) —
  skips those keys on upsert, so a hard-deleted (dismissed) suggestion never
  re-surfaces on a later tag search. Migration `0027_dismissed_matches.sql`.

### Tests

- App 86 green; worker 99 green (adds `test_dismissed_tombstone`). Existing
  image-inline tests still pass at the lower cap.

## 2026-07-14 — Failed link imports, storage fixes (v0.8.53)

### Added

- **Failed link imports now appear in Discover → Failed.** An added-by-link AO3 work
  that failed — usually because it's members-only to a logged-out fetch — now shows
  in the Failed stash alongside failed discovery saves, with **Retry** and **Dismiss**.
  Retry re-queues it and kicks the WORKER, which logs in with your AO3 account, so
  registered-users-only works actually download (and then follow for updates). A
  **"Retry all links with my account"** button retries a whole batch at once. Failed
  links no longer clutter the Library's pending-links list.

### Fixed (Supabase storage — see docs/supabase-storage.md)

- **"Remove from library" now frees the offline text.** Removed (hidden) works kept
  all their chapter rows forever — the bulk of the DB. The worker now purges chapters
  for hidden works each full sweep (`delete_chapters_for_hidden_works`), keeping the
  lightweight tombstone so they're never re-added.
- **Dismissing a discovery suggestion hard-deletes it** instead of flagging
  `dismissed=true` and keeping the full metadata forever (which also wasn't sticking).
- **Lowered `TAG_SEED_LIMIT` 300 → 150** so each tracked tag stores fewer unsaved
  suggestion rows.

Deferred (next batch): cap/stop base64 image inlining; prune stale unsaved matches;
a keys-only dismissed tombstone so hard-deleted works don't re-surface.

## 2026-07-11 — Restricted-retry via account, stash counts, romance.io on worker, labeled filters (v0.8.52)

### Fixed

- **Retrying a restricted (members-only) save now uses your AO3 account.** The
  on-device fetch is logged-out and can never see restricted works, so retrying one
  from Failed just failed again. Retry now routes restricted works to the WORKER,
  which logs in with `AO3_USERNAME`/`AO3_PASSWORD` — so it actually downloads and
  then follows the work for updates. (Non-restricted retries stay on-device.)
- **romance.io discovery now runs on the worker** (`RomanceIoSource`), not just
  on-device. romance.io — unlike AO3/Scribble Hub — answers a datacenter IP, so its
  discovery belongs server-side like Goodreads; putting it only on-device was
  unreliable. Registered in the worker, mapped to the Books shelf for global
  excludes. The app still tries on-device for instant results; both write the same
  rows, so the worker is the dependable fallback. (Verified with a live fetch:
  multi-tag AND + excludes work.)

### Added

- **Counts on the Later and Failed buttons** in Discover (e.g. "Failed · 5"), so you
  can see how many are waiting without opening them.
- **Labels on the Ongoing / Completed filter toggles** in a tag group's results —
  the top-right icons now read "Ongoing" and "Completed" instead of bare icons.

### Tests

- App: 86 (unchanged, all green). Worker: 96 total incl. new `test_romanceio`
  (URL building, spaced-slug encoding, default-exclude, JSON parsing).

## 2026-07-11 — "Failed" stash: retry / dismiss saves that couldn't download (v0.8.51)

### Added

- **A "Failed" section in Discover** (alongside Later). A tapped Save that fails
  DEFINITIVELY — the work was removed at the source (404 / "cannot find"), or it's
  members-only/restricted — now lands here with its reason shown, and a **Retry**
  (re-queues the download) or **Dismiss** button. Nothing fails silently or retries
  forever anymore.
- Transient failures (throttling, network) are NOT flagged — they stay queued and
  keep auto-retrying on pull-to-refresh, exactly as before.

### Details

- Migration `0026_failed_matches.sql`: `failed` + `fail_reason` on `tag_matches`
  (idempotent), plus a partial index for the stash read.
- `ondevice.saveMatchNow` flags a match failed on a definitive miss (a 404 /
  restricted result), classified by `isDefinitiveFailure` (unit-tested). Failed
  matches drop out of the group feed, tile counts, and What's New.
- `tags.fetchFailedMatches` + `retryMatch` (retry re-queues on-device for AO3 /
  Scribble Hub, or the worker otherwise). `FailedScreen` mirrors the Later stash.
- Tests: 86 total, all green (adds `isDefinitiveFailure` coverage).

## 2026-07-11 — Scribble Hub downloads move on-device (v0.8.50)

### Fixed

- **Saved Scribble Hub stories never downloaded.** Scribble Hub is Cloudflare-fronted
  and returns `403 / Cf-Mitigated: challenge` to the worker's datacenter IP — the
  exact same wall as AO3 — so every SH save silently failed at the worker. SH now
  downloads **on-device** (residential IP), like AO3:
  - `lib/sources/scribblehub.js` — ported from FanFicFare's SH adapter: series page
    metadata, the `admin-ajax` chapter-list POST (`wi_getreleases_pagination`), and
    `#chp_raw` chapter text. Returns the same parsed shape as the AO3 fetcher.
  - `lib/fetch.js` — `fetchHtmlPost` (native form POST) for the chapter-list call.
  - The on-device engine (`downloadWork`, `saveMatchNow`, the serial save queue,
    `downloadWanted`, `refetchWork`) is now source-aware (AO3 + Scribble Hub).
    `requestSave` routes SH saves to the on-device queue instead of the worker.
  - **Recovery:** a single pull-to-refresh now re-downloads SH saves that were stuck
    (they were unreachable from the worker entirely).

### Tests / audit

- Audited every call site of the source-aware refactor (`downloadWork`,
  `saveMatchNow`, `markMatchesSaved`, the save queue, `downloadWanted`,
  `refetchWork`, `requestSave`) — all pass `source` correctly; AO3 remains the
  default, so the existing AO3 path is unchanged.
- Added unit tests (node `--test`, 85 total, all green): `workRow` source-awareness
  (AO3 default + Scribble Hub), and the Scribble Hub parsers via linkedom — id/URL
  extraction, series metadata, TOC, and chapter-body cleaning. `linkedom` added as a
  dev-only dependency (not bundled into the app).

### Notes

- Verified by build + faithful port + unit tests; the live SH fetch itself can only
  be confirmed on a real device (this build environment hits the same Cloudflare 403).
- Next up (agreed): a "Failed" stash (like Later) for works that fail definitively —
  a deleted work, or repeated failures — with Retry + Dismiss, so nothing fails silently.

## 2026-07-11 — Fix: rapid AO3 saves silently dropped (v0.8.49)

### Fixed

- **Saving several AO3 works in a row only saved the first one.** Each tapped Save
  fired its own on-device AO3 fetch immediately, so rapid taps hit AO3 concurrently;
  AO3 rate-limits bursts, so most fetches came back empty and those works were never
  downloaded or added to the library (they stayed silently "wanted"). Tapped saves
  now go through a **serial, spaced queue** — one fetch at a time — so a burst of
  saves all download instead of throttling each other.
- **Pull-to-refresh didn't rescue the dropped saves.** The on-device sync ran the
  heavy tag-discovery sweep *first*, hammering AO3 before it retried pending
  downloads — so the retry hit an already-throttled AO3. Sync now **downloads
  pending links + saves first**, then runs discovery. A single pull-to-refresh now
  recovers works stuck from earlier bursts.

## 2026-07-11 — Discover perf, Saved-feed window, sticky track button (v0.8.48)

### Fixed

- **Discover tab was slow to open.** `fetchTrackedGroups` was paging through
  *every* `tag_matches` row (1000 at a time) on each open to count matches per
  tile — fine before, but romance.io discovery adds thousands of book matches, so
  a big library meant dozens of round-trips. Now uses parallel server-side `COUNT`
  per group (`head:true`, no rows transferred).
- **Saved stories were missing from What's New (only ~20% showed).** The "Saved"
  feed's clear window was 24h, but non-AO3 stories only download via the daily
  worker sweep (1–3h per run), so they aged out — or hadn't downloaded yet — before
  appearing. Widened to **5 days**, matching the New-chapters feed
  (`DEFAULT_WHATS_NEW_DAYS = 5`). Display window only; the library is unaffected.
  (AO3 fics were unaffected because they download instantly on-device.)

### Changed

- **The track/save button in the Discover builder is now a sticky footer** — always
  reachable without scrolling to the bottom of the long Books/Stories topic trees.

## 2026-07-11 — romance.io Books discovery + unified include/exclude picker (v0.8.47)

Commit `0dfa58e` (branch `main`).

### Added

- **romance.io as a Books-shelf discovery source (`romanceio`).** Book discovery
  by romance.io's own topic tree — steam level, time period, genre, relationship
  tropes, themes, content warnings, hero/heroine traits, format — with native
  **include AND exclude**. Like AO3, it fetches **on-device** (residential IP,
  `CapacitorHttp`) and uses Supabase only as the store; romance.io's Cloudflare
  front 525s datacenter IPs but answers the phone.
  - `app/src/data/romanceioTopics.js` — the extracted tree: 9 categories, 311
    topics with slugs / display names / live book counts.
  - `app/src/lib/sources/romanceio.js` — the books API client
    (`GET /json/topics/books/<include>/best/<offset>/20[/<exclude>]`; slugs are
    percent-encoded and comma-joined; page size 20), plus `slugsForNames()` which
    maps the Books shelf's global excluded tags onto romance.io slugs.
  - `discoverRomanceGroup` in `app/src/lib/ondevice.js` — queries the include
    topics, hides the group's excludes + the shelf's global excludes + the
    permanent default-exclude list, and upserts metadata-only `tag_matches`.
    Runs on group create, on edit, and on pull-to-refresh (`discoverAll`).
- **Metadata-only book cards.** romance.io (and Goodreads) matches are notify-only:
  no download, the card links out to `romance.io/books/<id>` (the id alone redirects
  to the full page). Detail shows "Find on Romance.io"; you buy the EPUB and add it
  via the upload path.
- **Permanent non-binary-MC exclusion.** `ROMANCEIO_DEFAULT_EXCLUDE` (46 nbi /
  non-binary slugs) is stripped from the picker AND always appended to every query's
  hide list, so those books never surface and the tags never appear.

### Changed

- **Unified the include/exclude UX across every non-AO3 source.** Royal Road,
  Scribble Hub and Goodreads now use the same collapsible-category, **three-state
  tap-cycle** tree as romance.io: tap a row once to **include** (check), again to
  **exclude** (no-entry icon), once more to clear. One control replaces the old
  separate include picker + exclude picker. Categories collapse, a flat search
  spans everything, and counts render when the source provides them.
  - **AO3 is intentionally untouched** — its tag space is too large and freeform to
    structure as a fixed tree, so it keeps its live-search picker with a separate
    exclude field.
  - The global Discovery-filters sheet (per-shelf "never show" tags) is unchanged.
- **What's New "Saved" feed clears after 24h.** The feed shows only the last day of
  saves so it doesn't clutter; works stay in the library permanently (display window
  only). Matches the New-chapters window.
- `fetch.fetchJson` now accepts object JSON (romance.io returns `{success, books}`),
  not only top-level arrays; AO3 autocomplete (arrays) is unaffected.
- `library.fetchWorks` pages past PostgREST's 1000-row cap with a stable secondary
  sort, and `fetchWorkById` re-reads a single work after a re-fetch.

### Notes

- On-device fetching (romance.io + AO3) does not run in the browser preview
  (`CapacitorHttp` is native-only); the API contract was verified directly.
- Legacy Goodreads (`books`) groups still work and remain on the Books shelf; new
  book groups are created against romance.io. Pure row/filter logic is covered by
  `node --test` (`ondevice-pure.test.js`, incl. `bookMatchRow` + slug ids).
