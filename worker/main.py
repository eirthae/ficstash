"""FicStash worker entry point.

Reads secrets from the environment ONLY. Never hard-code or print credential
values. The service_role key lives here (server-side) and never ships in the
app, which uses the anon key behind Row Level Security.

FicStash no longer logs in to AO3. It's a curated reader now, not an account
mirror: works enter the library by add-by-link, by tapping Save on a discovered
tag match, or (later) by file upload — never by auto-importing someone's
bookmarks or subscriptions. Everything AO3 needs (public work metadata, chapter
bodies, tag/language search) works logged-out, which also keeps us off AO3's
session machinery entirely.

Required environment variables:
  SUPABASE_URL                 Supabase project URL
  SUPABASE_SERVICE_ROLE_KEY    server-side key (NEVER in the app/repo)

Optional:
  REPAIR_MAX                   how many blank-metadata works to re-fetch per run
                               (default 100; "all"/0 = no cap). Repairs works
                               that older builds stored without a title/author.
  OFFLINE_BACKFILL_MAX         how many not-yet-offline works to fully download
                               per run (default 25; "all"/0 = no cap). Keeps the
                               offline backfill gradual and polite to AO3.
  REFLOW_MAX                   how many legacy plain-text works to re-download
                               with formatting intact per run (default no cap;
                               "all"/0 = no cap). One-off cleanup of works whose
                               chapter bodies older builds stored as plain text.

Flow: the user-initiated "requested" passes run first so a freshly pasted link
or tapped Save downloads right away, instead of waiting behind the slower
discovery/backfill sweeps:
  1. Requested links → full offline copies of works added by pasted URL
     (Royal Road, Scribble Hub, FFN, …) via FanFicFare.
  2. Requested saves → full offline copies for in-app Save requests.
  3. Repair blank metadata → re-fetch title/author for works older builds left blank.
  4. Tracked tag groups → discover matches new since the group's last sync
     (first run anchors to when the group was created), not its back-catalogue.
  5. Offline backfill → download full chapter text for any work that isn't a
     full offline copy yet, capped per run. The app is offline-first: every
     work should become readable offline by default.
  6. Reflow legacy plain-text chapters → re-download AO3 works whose chapter
     bodies older builds stored as markup-stripped plain text, so the reader
     shows real paragraph spacing again.
Upserts omit reader-state columns so progress survives re-syncs, and unchanged
works are never re-downloaded.
"""

from __future__ import annotations

import os
import random
import re
import sys
import time
from datetime import datetime, timezone

from dotenv import load_dotenv

from ficstash_worker.lang import allowed_language_set, language_allowed
from ficstash_worker.saves import fetch_work_chapters
from ficstash_worker.util import is_phantom_link_error, status_matches
from ficstash_worker.sources import TAG_SEARCH, get_source
from ficstash_worker.sources.ao3 import AO3Unavailable, RateLimitError
from ficstash_worker.supabase_io import (
    age_out_saved_matches,
    clear_series_requests,
    delete_request,
    delete_series_follow,
    expire_chapter_updates,
    fetch_all_offline_works,
    fetch_followed_series,
    fetch_non_offline_works,
    fetch_stale_offline_works,
    fetch_discovery_prefs,
    fetch_offline_ao3_ids,
    fetch_ongoing_offline_works,
    fetch_plaintext_chapter_works,
    fetch_requested_urls,
    fetch_tracked_groups,
    fetch_untitled_works,
    fetch_wanted_matches_all,
    make_client,
    mark_flag,
    mark_group_checked,
    delete_chapters_for_hidden_works,
    delete_stale_unsaved_matches,
    fetch_dismissed_keys,
    mark_matches_saved,
    mark_not_offline,
    mark_request,
    mark_series_checked,
    mark_work_refreshed,
    propagate_dismissals,
    prune_chapter_updates,
    record_chapter_updates,
    reset_empty_offline,
    set_work_series,
    upsert_chapters,
    upsert_tag_matches,
    upsert_work,
)

REQUIRED_ENV = (
    "SUPABASE_URL",
    "SUPABASE_SERVICE_ROLE_KEY",
)

# AO3 is a volunteer nonprofit — stay polite. Space requests apart and back off
# (with growing waits) whenever AO3 signals it's being hit too hard.
RATE_LIMIT_SECONDS = 6
# Waits between retries of a failed AO3 call. Was (30, 60, 120) — 210 seconds
# burned per failed search — which was fine when failures were rare. They aren't:
# the 2026-10-21 reseed logged 89 retries and 21 AO3 error pages, and spent
# almost its entire 5-hour budget WAITING, getting through 3 of 43 groups. These
# failures are Cloudflare 5xx / "responding too slowly" pages that clear in
# seconds, not rate limits that need minutes, so the ladder is now short enough
# that a flaky AO3 costs us groups instead of the whole run. A genuine 429 still
# gets the full ladder plus RATE_LIMIT_SECONDS spacing between every request.
BACKOFF_SECONDS = (10, 25, 60)
DEFAULT_REPAIR_MAX = 100
# Per-run cap on how many not-yet-offline works to fully download. Default is
# unbounded so the library fully populates (no half-empty works); requests are
# still spaced RATE_LIMIT_SECONDS apart and only missing works are fetched, so
# AO3 stays polite. Set OFFLINE_BACKFILL_MAX to a number to re-cap a run.
DEFAULT_OFFLINE_BACKFILL_MAX = None
# Per-run cap on how many legacy plain-text works to re-download with formatting
# intact. Unbounded by default (requests stay RATE_LIMIT_SECONDS apart); set
# REFLOW_MAX to a number to re-cap a run.
DEFAULT_REFLOW_MAX = None
# Per-run cap on how many ongoing (not-complete) offline works to re-check for
# new chapters. Unbounded by default (requests stay RATE_LIMIT_SECONDS apart and
# only NEW chapters are fetched); set REFRESH_ONGOING_MAX to a number to re-cap.
DEFAULT_REFRESH_ONGOING_MAX = None
# How many days an item stays in What's New before it ages out (it remains in the
# library either way). Override with WHATS_NEW_DAYS.
DEFAULT_WHATS_NEW_DAYS = 8
# A "new chapter" notice is only surfaced for a genuine incremental update. A jump
# larger than this (or any jump up from a zero/blank stored count) is a first
# download or a corrected count — not real updates — so we store the chapters but
# don't flood What's New with a work's whole backlog.
NEW_CHAPTER_BURST = 5


def check_env() -> None:
    """Verify required secrets are present without printing their values."""
    missing = [name for name in REQUIRED_ENV if not os.environ.get(name)]
    if missing:
        print("Missing required environment variables:", ", ".join(missing))
        sys.exit(1)
    print("Environment OK — all required secrets present.")


def _maybe_login_ao3(ao3) -> None:
    """Log in to AO3 when AO3_USERNAME + AO3_PASSWORD are set, so members-only /
    registered-users-only works the account can access become fetchable (e.g. the
    series works a guest session can't download). Entirely optional: with no creds
    the worker runs logged-out on AO3's public pages exactly as before. The
    password is read from the env, used only to mint the session, and never stored
    or printed. Politeness is unchanged (requests stay RATE_LIMIT_SECONDS apart)."""
    user = os.environ.get("AO3_USERNAME", "").strip()
    pw = os.environ.get("AO3_PASSWORD", "")
    if not user or not pw:
        print("AO3: running logged-out (no AO3_USERNAME/AO3_PASSWORD set) — "
              "restricted / members-only works will be skipped.")
        return
    # Retry: AO3's login POST can hit a transient block/throttle from a CI IP.
    for attempt in range(3):
        try:
            name = ao3.authenticate(user, pw)
            print(f"AO3: logged in as {name} — members-only / adult works are fetchable.")
            return
        except Exception as exc:  # noqa: BLE001
            print(f"AO3: login attempt {attempt + 1}/3 failed ({type(exc).__name__}: {exc}).")
            if attempt < 2:
                time.sleep(5 * (attempt + 1))
    # Loud + actionable: if creds are set but login keeps failing, restricted works
    # silently fall back to "skipped", which looks like the feature is broken.
    print("AO3: *** LOGIN FAILED *** — running LOGGED-OUT, so restricted / members-only "
          "works can't be fetched (they'll show 'restricted'). Check the AO3_USERNAME / "
          "AO3_PASSWORD repo secrets are set and correct; AO3 may also be blocking "
          "automated login from this CI IP (Cloudflare).")


def _is_refusal(exc: BaseException) -> bool:
    """True when an HTTP error is a deliberate refusal (403/418), not a hiccup."""
    code = getattr(getattr(exc, "response", None), "status_code", None)
    if code in (403, 418):
        return True
    text = str(exc)
    return "403 Client Error" in text or "418 Client Error" in text


def _is_slow_down(exc: BaseException) -> bool:
    """AO3 told us to slow down (429 / ao3-api's "We are being rate-limited").

    Not an AO3Unavailable: that's an error page under load, which a wait can
    fix. A slow-down is AO3 rationing us, and asking again is the opposite of
    what it asked for.
    """
    if isinstance(exc, AO3Unavailable):
        return False
    if isinstance(exc, RateLimitError):
        return True
    text = str(exc).lower()
    return "rate-limited" in text or "429" in text


# Set the first time AO3 says "slow down" in a run; from then on every AO3 pass
# skips its AO3 work for the rest of the run (other sources carry on).
#
# Discovery already stopped at the first slow-down; the chapter refresh didn't.
# In December it kept going, one work every 6s, after AO3 had said stop: ~270
# "We are being rate-limited" answers and ~100 refused connections per run, four
# or five runs a day — refused requests that keep a rate limit going and achieve
# nothing. One slow-down now ends AO3 work for the run.
_AO3_HALT: dict = {"why": ""}


def _halt_ao3(why: str) -> None:
    if not _AO3_HALT["why"]:
        _AO3_HALT["why"] = why
        print(f"  AO3 asked us to slow down ({why}) — no more AO3 requests this run.")


def _ao3_halted() -> bool:
    return bool(_AO3_HALT["why"])


def _with_backoff(fn, *, what: str, broad: bool = False):
    """Run fn(), retrying with growing waits.

    Retries RateLimitError (an AO3 error page under load). With broad=True, also
    retries any other exception — used for tag/language search listing pages,
    where AO3 occasionally returns a malformed page under load that ao3-api
    surfaces as an AttributeError rather than a clean 429.

    Never retries AO3 saying "slow down": that halts AO3 work for the run.
    """
    for attempt, wait in enumerate((0, *BACKOFF_SECONDS)):
        if wait:
            print(f"  retrying {what} after {wait}s…")
            time.sleep(wait)
        try:
            return fn()
        except RateLimitError as exc:
            if _is_slow_down(exc):
                _halt_ao3(what)
                raise
            if attempt >= len(BACKOFF_SECONDS):
                raise
        except Exception as exc:  # noqa: BLE001
            if _is_slow_down(exc):
                _halt_ao3(what)
                raise
            # A 403/418 is a site deciding "not you" (Royal Road and Scribble
            # Hub serve a Cloudflare challenge to anything automated). Waiting
            # 10/25/60s and asking again only repeats the refusal — ~95s a group,
            # every night — so it is raised at once.
            # ao3-api reports a slow-down as its own HTTPError("We are being
            # rate-limited…"), not a RateLimitError, so it lands here.
            if _is_refusal(exc) or not broad or attempt >= len(BACKOFF_SECONDS):
                raise
    raise RuntimeError(f"gave up on {what} after backoff")


def _repair_max() -> int | None:
    raw = os.environ.get("REPAIR_MAX", "").strip()
    if not raw:
        return DEFAULT_REPAIR_MAX
    if raw.lower() in ("0", "all", "none"):
        return None  # repair every blank work this run
    try:
        return max(1, int(raw))
    except ValueError:
        return DEFAULT_REPAIR_MAX


def _offline_backfill_max() -> int | None:
    raw = os.environ.get("OFFLINE_BACKFILL_MAX", "").strip()
    if not raw:
        return DEFAULT_OFFLINE_BACKFILL_MAX
    if raw.lower() in ("0", "all", "none"):
        return None  # download every pending work this run
    try:
        return max(1, int(raw))
    except ValueError:
        return DEFAULT_OFFLINE_BACKFILL_MAX


def _link_error_message(exc: Exception) -> str:
    """Turn a FanFicFare download failure into a message worth showing the user.

    Some sites (notably fanfiction.net) sit behind Cloudflare and return HTTP
    403 to datacenter IPs like GitHub Actions. There's no polite server-side way
    around that — it needs a real browser solving the challenge — so we surface
    an honest, actionable message instead of a raw "HTTPError: 403".
    """
    text = f"{type(exc).__name__}: {exc}"
    low = text.lower()
    if "403" in low or "cloudflare" in low or "forbidden" in low:
        return (
            "This site blocks automated downloads (HTTP 403 / Cloudflare). "
            "fanfiction.net in particular can't be archived from the server — "
            "try a Royal Road, Scribble Hub, SpaceBattles or AO3 link instead."
        )
    if "404" in low or "not found" in low:
        return "Story not found (404) — check the URL is correct and public."
    return text


def _should_drop_link_error(exc: Exception) -> bool:
    """Whether a failed link is a phantom (made-up / non-existent work) to delete
    rather than leave as a red error. Delegates to the pure, unit-tested helper."""
    return is_phantom_link_error(type(exc).__name__, str(exc))


def _handle_empty_ao3_link(db, rid, ao3, wid) -> bool:
    """Resolve an AO3 link request whose fetch returned no chapters.

    This is a REAL work (a fake id would have raised InvalidIdError, handled as a
    phantom drop), so we never silently delete it — that left the user staring at
    "Downloading…" forever with no work and no error. AO3's adult / age gate
    routinely parses as zero chapters, so we mirror the saves pass:

      * members-only (is_restricted) → terminal 'error' with a "read on AO3"
        message, since no logged-out fetch can ever get it. Returns True.
      * otherwise transient (gate / rate-limit / hiccup) → put the request back to
        'queued' so the next sync retries it. Returns False.
    """
    if ao3.is_restricted(wid):
        # Terminal: even the authenticated session can't read it (the account
        # isn't a member / can't access). 'restricted' is excluded from retries.
        mark_request(db, rid, status="restricted", error="Restricted to AO3 members — open it on AO3.")
        print("    restricted to AO3 members.")
        return True
    mark_request(db, rid, status="queued")
    print("    AO3 returned no chapters (likely adult gate / rate-limit) — re-queued to retry.")
    return False


def _has_chapter_text(chapters) -> bool:
    """True if at least one fetched chapter actually carries body text.

    A gated / throttled / restricted fetch yields chapters with empty bodies (or
    none at all). We must NOT materialise a work from that: upsert_work would
    create a titleless row with offline unset, which the app renders as a blank
    "ready to read" ghost. Only create/flag a work once this is true.
    """
    return any((getattr(c, "html", "") or "").strip() for c in (chapters or []))


def _reflow_max() -> int | None:
    raw = os.environ.get("REFLOW_MAX", "").strip()
    if not raw:
        return DEFAULT_REFLOW_MAX
    if raw.lower() in ("0", "all", "none"):
        return None  # re-download every legacy plain-text work this run
    try:
        return max(1, int(raw))
    except ValueError:
        return DEFAULT_REFLOW_MAX


def _refresh_ongoing_max() -> int | None:
    raw = os.environ.get("REFRESH_ONGOING_MAX", "").strip()
    if not raw:
        return DEFAULT_REFRESH_ONGOING_MAX
    if raw.lower() in ("0", "all", "none"):
        return None  # re-check every ongoing work this run
    try:
        return max(1, int(raw))
    except ValueError:
        return DEFAULT_REFRESH_ONGOING_MAX


def _full_refresh() -> bool:
    """True when this run should re-check EVERY work, not just ongoing ones."""
    return os.environ.get("FULL_REFRESH", "").strip().lower() in ("1", "true", "yes", "on")


def _saves_only() -> bool:
    """Fast path: fetch ONLY user-requested links + saves, then stop. Triggered
    when the app's Save button wants a work pulled in right now, so it doesn't
    wait behind the full library sweep (discovery, repair, refresh-all)."""
    return os.environ.get("SAVES_ONLY", "").strip().lower() in ("1", "true", "yes", "on")


def _series_sweep() -> str:
    """Which series work this run does: 'full', 'skip', or 'only'.

    Re-enumerating every followed series is the most expensive thing the worker
    does — 108 follows at RATE_LIMIT_SECONDS apart, plus a download per new work.
    Run nightly it consumed the entire time budget BEFORE discovery and refresh,
    so tracked tags stopped updating and new chapters stopped being detected
    altogether (three nights straight, Oct 14-16 2026).

    So the sweep is split: the nightly run SKIPS series and spends its budget on
    tags + new chapters, and a weekly run does series ONLY. A tapped "download
    all" is unaffected — that goes through the saves-only fast lane, which has
    always enumerated one-shot and never-checked series immediately.
    """
    raw = os.environ.get("SERIES_SWEEP", "").strip().lower()
    return raw if raw in ("full", "skip", "only") else "full"


def _sync_paused() -> bool:
    """Hard stop: do nothing at all this run.

    For an announced source outage. AO3 announced a 2-4 week downtime on
    2026-10-29, and across that span the schedule would otherwise fire ~84 times,
    each run spending hours retrying a site that is deliberately switched off —
    pointless for us and impolite to them.

    Set the repo variable SYNC_PAUSED=1 to stop, and delete it (or set 0) to
    resume. Nothing is lost while paused: saves stay `wanted`, discovery windows
    stay where they are, and the stalest-first ordering means the groups that
    missed out go to the front of the first run after resuming.
    """
    return os.environ.get("SYNC_PAUSED", "").strip().lower() in ("1", "true", "yes", "on")


def _ao3_denial(status: int, body: str) -> str:
    """Why AO3 is turning automated clients away, or "" if it isn't.

    AO3 came back from its 2026 outage behind a robot check ("Shields are up!"):
    a browser passes it, anything automated gets HTTP 418 "Request temporarily
    denied" or a 403 challenge page. That is AO3 saying "not now" on purpose,
    which is a different thing from a 5xx under load — retrying it is pointless
    and is exactly the traffic the check exists to catch. So a run asks ONCE,
    and if this returns a reason, it stands down without logging in or fetching
    anything. We never try to get past the check; we wait for it to be lifted.
    """
    text = (body or "").lower()
    if status == 418:
        return "HTTP 418 — request temporarily denied"
    for marker, why in (
        ("shields are up", "robot check (Shields are up)"),
        ("request temporarily denied", "request temporarily denied"),
        ("down for maintenance", "down for maintenance"),
        ("just a moment", "browser challenge page"),
        ("cf-chl", "browser challenge page"),
    ):
        if marker in text:
            return why
    if status == 403:
        return "HTTP 403 — forbidden"
    return ""


def _ao3_preflight() -> str:
    """One request to AO3's front page. Returns the denial reason, or "".

    A network error or a 5xx is NOT a denial: those are the overloaded-Archive
    cases the per-call backoff already handles, so the run carries on as before.
    """
    import requests

    try:
        resp = requests.get(
            "https://archiveofourown.org/",
            headers={"User-Agent": "FicStash/1.0 (+https://github.com/eirthae/ficstash; offline reader)"},
            timeout=30,
        )
    except Exception as exc:  # noqa: BLE001 — unreachable is not "denied"
        print(f"AO3 preflight: no answer ({type(exc).__name__}); carrying on with the usual retries.")
        return ""
    return _ao3_denial(resp.status_code, resp.text[:4000])


def _non_ao3_source(group_row: dict) -> str:
    """The group's source if it is provably NOT AO3, else "".

    Decides whether a one-group run may proceed without AO3 (no login, no AO3
    pass). Everything uncertain resolves to "" — a missing row, a missing or
    blank source (the column's own default is 'ao3'), anything that isn't a
    plain string. "" means "treat as AO3", which honours the pause.
    """
    src = (group_row or {}).get("source")
    if not isinstance(src, str):
        return ""
    src = src.strip().lower()
    return src if src and src != "ao3" else ""


def _skip_if_checked_within_hours() -> int:
    """Hours of "discovery already ran recently" that make this run a no-op.

    GitHub does not guarantee scheduled runs. It delays them for hours under
    load and drops them outright: this repo got nothing on 2026-10-20, 10-21 or
    10-22 against crons that were in place, after months of runs landing 2-4
    hours late. Three missed nights is three nights of no tag updates, and
    nobody finds out until they go looking.

    So the schedule now fires several times a day and the runs sort it out
    between themselves: the first one to find stale windows does the work, and
    the later ones see a recent last_checked and exit in seconds. One dropped
    slot stops costing a night.

    Deliberately keyed on last_checked rather than "did a run happen": a run
    that happened and got refused by AO3 the whole way through has advanced
    nothing, and the next slot SHOULD try again.
    """
    raw = os.environ.get("SKIP_IF_CHECKED_WITHIN_HOURS", "").strip()
    try:
        return max(0, int(raw)) if raw else 0
    except ValueError:
        return 0


def _only_group() -> str:
    """One tracked group, discovery only — the app's per-group Sync buttons.

    The app cannot do this itself. On-device discovery has never once written a
    row: every match in the database arrived from a worker run, hours after the
    group was created, for every group since on-device discovery landed in June.
    AO3 answers THIS worker (logged in) and refuses the logged-out phone, so the
    honest fix is to let the phone ask the worker instead of pretending it can
    fetch for itself.

    A run in this mode skips series, repair, backfill, reflow and refresh and
    does exactly one group's discovery, so it finishes in a minute or two rather
    than hours — the app is waiting on it with a spinner. Combine with
    RESEED_TAGS for the all-time catch-up (ignores that group's last_checked).
    """
    return os.environ.get("ONLY_GROUP", "").strip()


def _reseed_tags() -> bool:
    """One-shot: re-run discovery ALL-TIME for every tracked group (ignore each
    group's last_checked) so existing matches get refreshed metadata — e.g. a
    backfilled Scribble Hub description — via the upsert. Safe: upsert_tag_matches
    leaves seen/saved/dismissed/later untouched, so nothing you've acted on is
    lost. Triggered by the manual run's 're-fetch discover tags' toggle."""
    return os.environ.get("RESEED_TAGS", "").strip().lower() in ("1", "true", "yes", "on")


def _full_refresh_max() -> int | None:
    """Cap for a full refresh (None = every work; the run may need to repeat for
    a very large library since there's no resume cursor)."""
    raw = os.environ.get("FULL_REFRESH_MAX", "").strip()
    if not raw or raw.lower() in ("0", "all", "none"):
        return None
    try:
        return max(1, int(raw))
    except ValueError:
        return None


def _repair_stale_max() -> int | None:
    """Max stale 'downloaded-but-empty' works to re-fetch per fast-lane run."""
    raw = os.environ.get("REPAIR_STALE_MAX", "").strip()
    if not raw:
        return 25
    if raw.lower() in ("0", "all", "none"):
        return None
    try:
        return max(1, int(raw))
    except ValueError:
        return 25


def _series_max() -> int:
    """Max NEW works to download per followed series per run (politeness cap)."""
    raw = os.environ.get("SERIES_MAX", "").strip()
    try:
        return max(1, int(raw)) if raw else 12
    except ValueError:
        return 12


def _parse_ts(value) -> datetime | None:
    """Parse a Supabase ISO timestamp into an aware datetime, or None.

    Tolerates a trailing 'Z' and over-long fractional seconds (Postgres can emit
    more than the 6 digits datetime.fromisoformat accepts on older Pythons).
    """
    if not value:
        return None
    s = str(value).strip().replace("Z", "+00:00")
    # Clamp fractional seconds to 6 digits so fromisoformat doesn't choke.
    s = re.sub(r"(\.\d{6})\d+", r"\1", s)
    try:
        dt = datetime.fromisoformat(s)
    except ValueError:
        return None
    return dt if dt.tzinfo else dt.replace(tzinfo=timezone.utc)


def _series_due_in_fast_lane(rows: list[dict]) -> list[dict]:
    """The followed_series rows a real-time Save should enumerate right now.

    Only what the user is actively waiting on: a one-shot "download all" tap
    (follow falsy — the row is deleted once fully pulled) and a follow that has
    never been enumerated. Established follows cost RATE_LIMIT_SECONDS each with
    nothing new to show for it, and the nightly sweep already refreshes them.
    """
    return [r for r in rows if not r.get("follow") or not r.get("last_checked")]


def run_ao3_series_pass(db, ao3, space, backoff) -> None:
    """Download works for followed / "download all" AO3 series (capped per run).

    Runs in the FAST saves-only lane too — not just the nightly full sweep — so a
    "Download all works" tap starts fetching now, like a Save does. Rows in
    followed_series are "download all" (follow=false, one-shot) or "follow"
    (follow=true, kept). Enumerates each series from AO3's public index, downloads
    any work not already offline (tagging it with its series + part), and drops a
    one-shot row once it's fully pulled.

    In the saves-only lane only series that need attention *now* are enumerated —
    one-shot "download all" taps and never-checked follows. Re-enumerating every
    follow costs RATE_LIMIT_SECONDS each and was turning a real-time Save into a
    ~50-minute run that queued behind (and blocked) the nightly sweep.
    """
    print("\n== AO3 series ==")
    followed = fetch_followed_series(db)
    print(f"{len(followed)} followed/requested series.")
    if not followed:
        return
    if _saves_only():
        due = _series_due_in_fast_lane(followed)
        skipped = len(followed) - len(due)
        if skipped:
            print(f"Saves-only: enumerating {len(due)} new/one-shot; {skipped} follow(s) left to the sweep.")
        followed = due
        if not followed:
            return
    offline_ids = fetch_offline_ao3_ids(db)
    series_cap = _series_max()
    done = 0
    for srow in followed:
        # The one heavy pass that used to run unbounded. Without this it spent the
        # whole budget and the passes after it — discovery, then refresh — got
        # nothing, which is how new chapters silently stopped being checked.
        #
        # On a run that ALSO does tags and chapters (a manual 'full' dispatch),
        # it has to stop early enough to leave them room — otherwise 108 series
        # re-create exactly the starvation this check exists to prevent, just via
        # a different entry point. A series-ONLY run (the Friday sweep) is the
        # whole point of that run, so it gets the full budget. Saves-only runs
        # are exempt either way: that lane is tiny and must not defer a tap.
        reserve = 0 if _series_sweep() == "only" else _refresh_reserve_seconds() * 2
        if not _saves_only() and not _within_budget(reserve):
            left = len(followed) - done
            why = "budget" if reserve == 0 else "its share of the budget (tags + chapters get the rest)"
            print(f"  series pass reached {why} — {left} series left for the next sweep.")
            break
        done += 1
        sid = (srow.get("series_id") or "").strip()
        if not sid:
            continue
        sname = srow.get("series_name") or ""
        try:
            space()
            works = backoff(lambda: ao3.series_works(sid), what=f"series {sid}", broad=True)
        except Exception as exc:  # noqa: BLE001
            print(f"    series {sid} skipped ({type(exc).__name__}: {exc})")
            continue
        got = 0
        hit_cap = False
        for index, (wid, _t) in enumerate(works, start=1):
            if wid in offline_ids:
                # Already downloaded — make sure it's tagged with this series.
                try:
                    set_work_series(db, wid, sid, sname, float(index))
                except Exception:  # noqa: BLE001
                    pass
                continue
            if got >= series_cap:
                hit_cap = True
                break
            try:
                meta, chapters = fetch_work_chapters(ao3, wid, space=space, backoff=backoff)
                if not _has_chapter_text(chapters):  # restricted/gated/empty — skip, no ghost
                    continue
                meta.series_id = sid
                meta.series_name = sname or meta.series_name
                meta.series_index = float(index)
                work_uuid = upsert_work(db, meta, origin="series")
                upsert_chapters(db, work_uuid, chapters)
                mark_flag(db, [wid], "offline")
                offline_ids.add(wid)
                got += 1
            except Exception as exc:  # noqa: BLE001
                print(f"    series work {wid} skipped ({type(exc).__name__}: {exc})")
        # Bookkeeping, not the work itself: the downloads above are already
        # committed. A failure here (the 2026-09-12 nightly died on a Supabase
        # 504 for exactly this UPDATE) must not take the rest of the sweep with
        # it — the stamp is simply re-attempted next run.
        try:
            mark_series_checked(db, sid, name=sname, count=len(works))
        except Exception as exc:  # noqa: BLE001
            print(f"    series {sid}: could not stamp last_checked ({type(exc).__name__}: {exc}); next run will.")
        print(f"    series {sid} '{sname}': +{got} work(s) of {len(works)} total{' (more next run)' if hit_cap else ''}.")
        # A one-shot "download all" drops out once everything's pulled.
        if not srow.get("follow") and not hit_cap:
            try:
                delete_series_follow(db, sid)
            except Exception as exc:  # noqa: BLE001
                print(f"    series {sid}: could not drop one-shot row ({type(exc).__name__}: {exc}); next run will.")


_run_deadline: float | None = None


def _search_breaker_after() -> int:
    """Consecutive failed AO3 group searches after which search counts as down
    for the rest of the run. Tune with SEARCH_BREAKER_AFTER (0 disables)."""
    raw = os.environ.get("SEARCH_BREAKER_AFTER", "").strip()
    try:
        n = int(raw) if raw else 4
    except ValueError:
        n = 4
    return n if n > 0 else 10**9


def _refresh_slot_minutes() -> int:
    """Budget for a refresh-only slot (one whose discovery was already covered).

    Shorter than a full run on purpose: two extra slots of this size roughly
    give every ongoing work a chapter check each day, without three back-to-back
    five-hour runs of AO3 traffic. Tune with REFRESH_SLOT_MINUTES.
    """
    raw = os.environ.get("REFRESH_SLOT_MINUTES", "").strip()
    try:
        return max(10, int(raw)) if raw else 120
    except ValueError:
        return 120


def _shorten_run_clock(minutes: int) -> None:
    """Pull the run deadline in to `minutes` from now (never extend it)."""
    global _run_deadline
    cap = time.monotonic() + minutes * 60
    _run_deadline = cap if _run_deadline is None else min(_run_deadline, cap)


def _start_run_clock() -> None:
    """Start the per-run time budget. The heavy full-sweep passes (discovery,
    backfill, reflow, refresh) check _within_budget() and stop starting new work
    as the deadline nears — so a big library's unbounded backfill exits CLEANLY
    and resumes next run, instead of being killed by the workflow timeout (which
    showed up as a cancelled ~3h nightly). Tune with MAX_RUN_MINUTES; default 300,
    comfortably under the 330-minute job timeout in sync.yml."""
    global _run_deadline
    raw = os.environ.get("MAX_RUN_MINUTES", "").strip()
    try:
        mins = max(5, int(raw)) if raw else 300
    except ValueError:
        mins = 300
    _run_deadline = time.monotonic() + mins * 60


def _refresh_reserve_seconds() -> int:
    """Budget held back for the new-chapter refresh, which runs LAST.

    Checking ongoing works for new chapters is the thing the library is for, but
    it sits at the end of the sweep, so whenever anything earlier overran it got
    nothing at all — three consecutive nightlies reported "0 updated, 0 unchanged,
    0 failed" because it never started. Earlier passes now stop with this much
    time left, so refresh always gets a turn. Tune with REFRESH_RESERVE_MINUTES.
    """
    raw = os.environ.get("REFRESH_RESERVE_MINUTES", "").strip()
    try:
        mins = max(0, int(raw)) if raw else 45
    except ValueError:
        mins = 45
    return mins * 60


def _within_budget(reserve_s: int = 0) -> bool:
    """True while there's budget left. `reserve_s` holds time back for a later
    pass, so an earlier one can't consume the whole run."""
    if _run_deadline is None:
        return True
    return time.monotonic() < (_run_deadline - reserve_s)


def main() -> None:
    load_dotenv()  # picks up worker/.env locally; no-op in CI where vars are set
    check_env()
    _start_run_clock()

    # Paused for an announced source outage — before the DB client, before the
    # AO3 login, before anything. Every lane stops, saves included: with AO3 off
    # there is nothing to fetch, and a queued save stays `wanted` and goes out
    # on the first run after resuming.
    # A one-group run for a NON-AO3 group (Royal Road, Scribble Hub, …) never
    # needs AO3, so it is allowed to proceed while AO3 is paused — but only if
    # we can prove the group is not AO3's. `offline_source` means: this process
    # must not make a single request to AO3. Nothing below may weaken that.
    #
    # Fails CLOSED. Unknown group, unreadable database, any exception: we treat
    # it as AO3's and stay paused. Being wrong in that direction costs a sync;
    # being wrong the other way hits a site that asked for quiet.
    offline_source = ""
    if _only_group():
        try:
            probe = make_client()
            row = (
                probe.table("tracked_groups").select("source")
                .eq("id", _only_group()).maybe_single().execute()
            )
            # maybe_single() hands back None (not an empty result) when no row
            # matches, so guard the object as well as its data. No row → "ao3".
            offline_source = _non_ao3_source((row.data if row else None) or {})
        except Exception as exc:  # noqa: BLE001 — unknown source → treat as AO3
            print(f"Could not read the group's source ({type(exc).__name__}: {exc}); "
                  "assuming AO3 and honouring the pause.")

    if _sync_paused() and not offline_source:
        print("== SYNC PAUSED (repo variable SYNC_PAUSED) — doing nothing. ==")
        print("   Unset SYNC_PAUSED, or set it to 0, to resume. Nothing is lost "
              "meanwhile: saves stay queued and every group's window is untouched, "
              "so the stalest go first on the next real run.")
        return
    if offline_source:
        print(f"== {offline_source} one-group run — AO3 is NOT touched in this mode. ==")
        print("   No AO3 login, no pending links, no pending saves, no series, "
              "no chapter refresh. One group's discovery and nothing else.")

    db = make_client()

    # Several schedule slots a day, so a dropped one costs nothing: whichever
    # slot finds stale windows does the work, and the rest exit here in seconds.
    # Saves-only and one-group runs are explicit requests and are never skipped.
    # A series-only run is NOT discovery and must never be suppressed by a
    # discovery-freshness check: the weekly sweep is the only thing that
    # enumerates follows, and skipping it because tags were checked recently
    # would silently cancel it for the week.
    skip_hours = _skip_if_checked_within_hours()
    skip_discovery = False
    if skip_hours and not _saves_only() and not _only_group() and _series_sweep() != "only":
        try:
            stamps = [_parse_ts(g.get("last_checked")) for g in fetch_tracked_groups(db)]
            # The NEWEST non-null stamp, because the question here is only "has
            # discovery run at all lately". Nones are dropped, not counted as a
            # reason to run: a tag AO3 refuses run after run stays null forever,
            # and treating that as work-to-do would make every slot a full sweep
            # and the skip pointless. Such a group is still picked up inside the
            # next run that does happen — fetch_tracked_groups orders
            # never-checked first precisely so they go to the front.
            #
            # (Feeding those Nones to max() also raised TypeError, which the
            # except below swallowed — so this check silently never fired at
            # all. Hence the explicit filter rather than a bare max().)
            newest = max((t for t in stamps if t is not None), default=None)
        except Exception as exc:  # noqa: BLE001 — never let this block a run
            newest = None
            print(f"Freshness check skipped ({type(exc).__name__}: {exc}); running anyway.")
        if newest is not None:
            age_h = (datetime.now(timezone.utc) - newest).total_seconds() / 3600
            if age_h < skip_hours:
                # Discovery is covered, but the new-chapter refresh is not: a
                # nightly spends most of its budget on discovery and then gets
                # through ~60 of ~500 ongoing works before time runs out, so
                # each work was checked about once every nine days. Exiting here
                # threw the spare slots away. They refresh chapters instead —
                # stalest-first, so each slot picks up where the last stopped —
                # on a shorter budget so the day's AO3 traffic stays modest.
                skip_discovery = True
                _shorten_run_clock(_refresh_slot_minutes())
                print(f"Discovery last advanced {age_h:.1f}h ago (< {skip_hours}h) — "
                      f"another slot covered it. This slot refreshes chapters only "
                      f"({_refresh_slot_minutes()} min).")
            print(f"Discovery last advanced {age_h:.1f}h ago (>= {skip_hours}h) — running.")

    # Constructing the source makes no request (it only sets up empty caches);
    # logging in does. In offline_source mode we never log in and never call a
    # single method on it — every pass that would is skipped below.
    ao3 = get_source("ao3")
    if not offline_source:
        # Ask once before doing anything else. If AO3 is turning automated
        # clients away, this run is over: no login attempts, no saves, no
        # searches — one request instead of a few hundred refusals. Nothing is
        # lost (saves stay queued, windows stay put), and the first run after
        # the check is lifted simply proceeds, with no switch to remember.
        denied = _ao3_preflight()
        if denied:
            print(f"== AO3 is refusing automated clients ({denied}) — standing down. ==")
            print("   One request made, nothing else attempted. Queued saves stay "
                  "queued; the next run tries again and carries on by itself once "
                  "AO3 lets us back in.")
            return
        _maybe_login_ao3(ao3)

    # Only import works in languages the user can read; everything else is
    # dropped before it ever reaches the library or tag-match discovery.
    allowed_langs = allowed_language_set()

    def keep_language(meta) -> bool:
        return language_allowed(meta.language, allowed_langs)

    print(f"Language allowlist: {', '.join(sorted(allowed_langs))}")
    print("Running logged-out — AO3 public pages only, no account import.")

    processed: set[str] = set()  # work ids whose metadata we fetched this run
    have_offline: set[str] = set()  # work ids whose chapter text we stored this run
    request_count = 0

    # FanFicFare is heavy to import, so build the link fetcher lazily and share
    # the one instance between the requested-links pass and non-AO3 saves (Royal
    # Road, …), which both download full offline copies through it.
    _linker_box: dict = {}

    def get_linker():
        if "l" not in _linker_box:
            from ficstash_worker.sources.link import LinkFetcher

            _linker_box["l"] = LinkFetcher()
        return _linker_box["l"]

    def space() -> None:
        # Sleep between AO3 requests, but not before the very first one.
        nonlocal request_count
        if request_count:
            time.sleep(RATE_LIMIT_SECONDS)
        request_count += 1

    # ---- Pass 1: requested links → full offline copies via FanFicFare ------
    # Works the user added by pasting a URL in the app (Royal Road, Scribble
    # Hub, FFN, …). Runs first so a just-pasted link downloads promptly rather
    # than waiting behind the full library sweep. Polite per-chapter spacing.
    print("\n== Requested links ==")
    # Drop unsupported AO3 series links first (…/series/<id>) so they don't sit
    # in the app as 'Bad Story URL' failures. Individual work links still parse;
    # series are handled via follow / download-all.
    series_dropped = clear_series_requests(db)
    if series_dropped:
        print(f"Removed {series_dropped} unsupported AO3 series link(s).")
    # A pasted link can be an AO3 work and this pass cannot know before fetching
    # it, so in offline_source mode the pass gets nothing at all. Skipped
    # wholesale rather than filtered by host: the guarantee is "no AO3 request",
    # and a filter is one more thing that can be wrong.
    link_requests = [] if offline_source else fetch_requested_urls(db)
    print(f"{len(link_requests)} link request(s)."
          + (" (skipped — non-AO3 one-group run)" if offline_source else ""))
    link_done = link_failed = link_dropped = link_requeued = 0
    if link_requests:
        from ficstash_worker.sources.link import UnsupportedSite

        linker = get_linker()
        for req in link_requests:
            rid = req["id"]
            url = req["url"]
            print(f"[link] {url}")
            try:
                mark_request(db, rid, status="fetching")
                ao3_id = re.search(r"/works/(\d+)", url) if "archiveofourown.org" in url else None
                if ao3_id:
                    # AO3 link → use the AO3 source (rich tags/fandom/summary, the
                    # adult-content cookie, all chapters) and stamp source='ao3' so
                    # it lands in the Fics shelf. FanFicFare would trip on AO3's
                    # age-gate and fall back to a bare, mis-shelved 'other' work.
                    #
                    # Fetch the work FIRST and only consult is_restricted() if it
                    # comes back empty (see _handle_empty_ao3_link) — mirroring the
                    # saves pass. A pre-flight is_restricted() request fired right
                    # before the metadata request meant two unspaced AO3 hits per
                    # link; the second could be throttled into a gate/error page
                    # that parses as zero chapters, which then got silently dropped.
                    wid = ao3_id.group(1)
                    meta, chapters = fetch_work_chapters(ao3, wid, space=space, backoff=_with_backoff)
                else:
                    wid = None
                    space()
                    meta, chap_list = linker.prepare(url)
                    chapters = []
                    for i, ch in enumerate(chap_list):
                        space()
                        chapters.append(linker.fetch_chapter(url, i, ch))
                if not _has_chapter_text(chapters):
                    # No text — do NOT materialise a blank work (that left a
                    # titleless "ready to read" ghost). AO3's adult gate / a throttle
                    # routinely parses as zero chapters, so for a REAL AO3 work (a
                    # made-up id raises InvalidIdError, dropped below) this is usually
                    # transient: members-only → terminal "read on AO3", otherwise
                    # re-queue to retry. Un-flag any pre-existing ghost row first.
                    if ao3_id:
                        mark_not_offline(db, "ao3", wid)
                        if _handle_empty_ao3_link(db, rid, ao3, wid):
                            link_failed += 1
                        else:
                            link_requeued += 1
                        continue
                    # Generic (FanFicFare) empty result → an AI-hallucinated link
                    # that points nowhere: drop it rather than leaving a red error.
                    delete_request(db, rid)
                    link_dropped += 1
                    print("    empty — no chapters; dropped.")
                    continue
                work_uuid = upsert_work(db, meta, origin="link", hidden=False)
                written = upsert_chapters(db, work_uuid, chapters)
                mark_flag(db, [meta.source_work_id], "offline", source=meta.source)
                mark_request(
                    db,
                    rid,
                    status="done",
                    source=meta.source,
                    source_work_id=meta.source_work_id,
                    title=meta.title,
                )
                link_done += 1
                print(f"    downloaded — {written} chapter(s) from {meta.source}.")
            except UnsupportedSite as exc:
                # Terminal: FanFicFare has no adapter for this site — retrying
                # won't help. 'unsupported' is excluded from retries.
                mark_request(db, rid, status="unsupported", error=f"Unsupported site: {exc}")
                link_failed += 1
                print(f"    unsupported site ({exc}).")
            except Exception as exc:  # noqa: BLE001
                if _should_drop_link_error(exc):
                    # Made-up / non-existent work (404 / invalid id) → drop it so
                    # it doesn't clutter the queue as a permanent red error.
                    delete_request(db, rid)
                    link_dropped += 1
                    print(f"    not found / invalid — dropped ({type(exc).__name__}: {exc})")
                else:
                    # Real work that hit a transient hiccup or site block — keep it
                    # as a retryable error rather than silently deleting it.
                    mark_request(db, rid, status="error", error=_link_error_message(exc))
                    link_failed += 1
                    print(f"    kept as error ({type(exc).__name__}: {exc})")
    extra = f", {link_dropped} dropped (empty/not found)" if link_dropped else ""
    extra += f", {link_requeued} re-queued (AO3 empty, will retry)" if link_requeued else ""
    print(f"Requested links: {link_done} downloaded, {link_failed} failed{extra}.")

    # ---- Pass 2: requested saves → full offline copies ---------------------
    # Works the user tapped "Save" on in the app (tag_matches.wanted), across
    # every source. AO3 works are fetched directly via the AO3 source; non-AO3
    # works (Royal Road, …) are downloaded through the FanFicFare link path using
    # the source's canonical work URL. Runs ahead of the library sweep so a
    # tapped Save lands quickly. Marks the match saved once it's in the library.
    print("\n== Requested saves ==")
    # Same reasoning: your queued saves are AO3 works. They stay `wanted` and go
    # out on the first run that is allowed to talk to AO3.
    wanted = [] if offline_source else fetch_wanted_matches_all(db)
    print(f"{len(wanted)} work(s) requested."
          + (" (skipped — non-AO3 one-group run)" if offline_source else ""))
    saved_count = save_failed = 0
    for w in wanted:
        src_id = w["source"]
        wid = w["source_work_id"]
        if src_id == "ao3" and _ao3_halted():
            continue  # stays wanted; the next run tries again
        try:
            if src_id == "ao3":
                if wid in have_offline:
                    # Already downloaded in full this run — just flag it.
                    mark_matches_saved(db, wid)
                    saved_count += 1
                    continue
                meta, chapters = fetch_work_chapters(
                    ao3, wid, space=space, backoff=_with_backoff
                )
                if not _has_chapter_text(chapters):
                    # No text fetched — do NOT materialise the work (that left a
                    # blank, titleless "ready to read" ghost). If it's restricted to
                    # logged-in AO3 members, a guest can never get it — flag it and
                    # stop the endless retry. Otherwise leave it wanted to retry, and
                    # un-flag any pre-existing ghost row so it reads "downloading".
                    if ao3.is_restricted(wid):
                        mark_flag(db, [wid], "restricted")
                        mark_matches_saved(db, wid)
                        save_failed += 1
                        print(f"    requested {wid} — restricted to AO3 members; flagged (read on AO3).")
                        continue
                    mark_not_offline(db, "ao3", wid)
                    save_failed += 1
                    print(f"    requested {wid} — no chapters fetched, will retry.")
                    continue
                work_uuid = upsert_work(db, meta, origin="tag", hidden=False)
                written = upsert_chapters(db, work_uuid, chapters)
                mark_flag(db, [wid], "offline")
                mark_matches_saved(db, wid)
                processed.add(wid)
                have_offline.add(wid)
                saved_count += 1
                print(f"    saved {wid} — {written} chapter(s).")
            else:
                # Non-AO3: download a full offline copy via FanFicFare, using the
                # source's canonical link. The FanFicFare metadata stamps the same
                # source id we stored the match under, so flags line up.
                try:
                    source = get_source(src_id)
                except KeyError:
                    save_failed += 1
                    print(f"    requested {src_id}:{wid} — unknown source, skipped.")
                    continue
                url = source.work_url(wid)
                linker = get_linker()
                space()
                meta, chap_list = linker.prepare(url)
                chapters = []
                for i, ch in enumerate(chap_list):
                    space()
                    chapters.append(linker.fetch_chapter(url, i, ch))
                if not _has_chapter_text(chapters):
                    # Don't materialise a blank ghost; un-flag any existing one.
                    mark_not_offline(db, src_id, wid)
                    save_failed += 1
                    print(f"    requested {src_id}:{wid} — no chapters, will retry.")
                    continue
                work_uuid = upsert_work(db, meta, origin="tag", hidden=False)
                written = upsert_chapters(db, work_uuid, chapters)
                mark_flag(db, [meta.source_work_id], "offline", source=meta.source)
                mark_matches_saved(db, wid, source=src_id)
                saved_count += 1
                print(
                    f"    saved {src_id}:{wid} — {written} chapter(s) "
                    f"({meta.source})."
                )
        except Exception as exc:  # noqa: BLE001
            save_failed += 1
            print(f"    requested {src_id}:{wid} skipped ({type(exc).__name__}: {exc})")
    print(f"Requested saves: {saved_count} saved, {save_failed} failed.")

    # ---- AO3 series → 'follow' / 'download all' series works ----------------
    # Part of the FAST lane: a "Download all works" tap should start fetching now,
    # like a Save — so this runs before the saves-only early-return below (and
    # therefore in saves-only runs too), not buried at the end of the full sweep.
    # The nightly run skips it (SERIES_SWEEP=skip) so its budget goes to tags and
    # new chapters; the weekly run does series only. Saves-only runs always pass
    # through, since that lane is what makes a "Download all" tap feel immediate.
    if _only_group():
        print("\n== AO3 series ==\nSkipped (one-group run — discovery only).")
    elif _saves_only() or _series_sweep() != "skip":
        run_ao3_series_pass(db, ao3, space, _with_backoff)
    else:
        print("\n== AO3 series ==\nSkipped (weekly sweep handles follows; taps still run in the fast lane).")

    if _series_sweep() == "only" and not _saves_only():
        print("\n== Series-only run: follows swept; leaving tags + chapters to the nightly. ==")
        return

    # ---- Repair stale "downloaded but empty" works -------------------------
    # Re-download OTHER works that got flagged offline before their chapter bodies
    # landed. This is deliberately NOT part of a pull-to-refresh (saves-only): a
    # pull should just fetch the works YOU saved and return fast — re-fetching up
    # to 25 unrelated stale works here is what made the pull spinner hang for
    # minutes. It runs only on the full nightly sweep; the nightly backfill also
    # picks up anything left offline=false.
    print("\n== Repair stale downloads ==")
    rs_done = rs_failed = 0
    try:
        stale = [] if (_saves_only() or _only_group()) else fetch_stale_offline_works(db, limit=_repair_stale_max())
        print(f"{len(stale)} stale 'downloaded-but-empty' work(s) to re-fetch.")
        for w in stale:
            src_id = w["source"]
            wid = w["source_work_id"]
            if src_id == "ao3" and _ao3_halted():
                continue
            if wid in have_offline:
                continue
            try:
                if src_id == "ao3":
                    meta, chapters = fetch_work_chapters(ao3, wid, space=space, backoff=_with_backoff)
                else:
                    url = w.get("source_url") or ""
                    if not url:
                        try:
                            url = get_source(src_id).work_url(wid)
                        except Exception:  # noqa: BLE001
                            url = ""
                    if not url:
                        rs_failed += 1
                        continue
                    linker = get_linker()
                    space()
                    meta, chap_list = linker.prepare(url)
                    chapters = []
                    for i, ch in enumerate(chap_list):
                        space()
                        chapters.append(linker.fetch_chapter(url, i, ch))
                if not _has_chapter_text(chapters):
                    # Still empty — don't upsert blank meta over the work (it would
                    # wipe its title); leave it for reset_empty_offline below.
                    rs_failed += 1
                    print(f"    {src_id}:{wid} still empty — leaving for retry.")
                    continue
                work_uuid = upsert_work(db, meta)  # keep origin
                written = upsert_chapters(db, work_uuid, chapters)
                mark_flag(db, [meta.source_work_id], "offline", source=meta.source)
                have_offline.add(wid)
                rs_done += 1
                print(f"    repaired {src_id}:{wid} — {written} chapter(s).")
            except Exception as exc:  # noqa: BLE001
                rs_failed += 1
                print(f"    repair {src_id}:{wid} skipped ({type(exc).__name__}: {exc})")
        if rs_failed:
            # Flip any still-empty offline works back to offline=false (honest
            # state), so they stop showing "ready to read" and get retried.
            reset_empty_offline(db)
    except Exception as exc:  # noqa: BLE001 — never let the repair crash the run
        print(f"Repair stale skipped ({type(exc).__name__}: {exc})")
    print(f"Repair stale: {rs_done} re-fetched, {rs_failed} still empty.")

    # Tidy the What's New "new chapters" feed: drop notices for completed works
    # and collapse any multi-chapter flood down to the newest per work (a corrected
    # chapter count once made the refresh pass record a whole backlog as 'new').
    # Cheap + DB-only, so it runs in the fast lane too — a pull-to-refresh cleans
    # the feed without waiting for the nightly sweep.
    try:
        pruned = prune_chapter_updates(db)
        if pruned:
            print(f"Tidied What's New: removed {pruned} stale/excess chapter notice(s).")
    except Exception as exc:  # noqa: BLE001 — feed tidy is best-effort
        print(f"What's New tidy skipped ({type(exc).__name__}: {exc})")

    # A dismissal is global: hide a dismissed work under every OTHER tracked tag
    # too, so a work that matches several tags doesn't reappear once swiped away.
    try:
        spread = propagate_dismissals(db)
        if spread:
            print(f"Dismissals: hid {spread} cross-tag duplicate match(es).")
    except Exception as exc:  # noqa: BLE001 — best-effort
        print(f"Dismissal propagation skipped ({type(exc).__name__}: {exc})")

    # Fast path: the app asked for a real-time Save — links, saves, series + a
    # stale-download repair are done, so stop here instead of running the slow
    # full sweep (discovery/backfill/refresh), which the nightly schedule handles.
    if _saves_only():
        print("\n== Saves-only run: links, saves, series + repair done; skipping discovery/refresh. ==")
        return

    # Free the offline text of works the user removed from the library — "remove"
    # only soft-deletes (hidden=true), so chapter text (the bulk of the DB) piled up
    # forever (see docs/supabase-storage.md). Daily on the full sweep; cheap once a
    # work is purged. Keeps the works tombstone so it's never re-added.
    try:
        freed = delete_chapters_for_hidden_works(db)
        if freed:
            print(f"Storage: freed {freed} chapter row(s) from removed (hidden) works.")
    except Exception as exc:  # noqa: BLE001 — cleanup is best-effort
        print(f"Hidden-works chapter cleanup skipped ({type(exc).__name__}: {exc})")

    # Prune discovery suggestions the user never acted on (unsaved, not Later/Failed/
    # wanted, older than the window) so they don't hoard metadata forever.
    #
    # Gated on discovery actually working, because the prune's whole licence to
    # delete is "re-discovery re-populates any that still match". When AO3 is
    # down that is simply false: nothing can be re-fetched, so every pruned row
    # is gone for good and the group visibly shrinks. AO3 announced a 2-4 week
    # outage on 2026-10-29, over which 640 more rows would have crossed the
    # 90-day line and been deleted with no way to bring them back.
    #
    # So: if no group has been checked successfully in PRUNE_REQUIRES_FRESH_H,
    # discovery is not replenishing anything and the prune has no business
    # running. It resumes by itself the moment AO3 answers again.
    try:
        fresh_h = int(os.environ.get("PRUNE_REQUIRES_FRESH_H", "48") or 48)
        stamps = [_parse_ts(g.get("last_checked")) for g in fetch_tracked_groups(db)]
        newest = max((t for t in stamps if t is not None), default=None)
        age_h = None if newest is None else (datetime.now(timezone.utc) - newest).total_seconds() / 3600
        if age_h is None or age_h > fresh_h:
            ago = "never" if age_h is None else f"{age_h:.0f}h ago"
            print(f"Stale-match prune SKIPPED — discovery last advanced {ago} (> {fresh_h}h). "
                  "Nothing can be re-discovered right now, so nothing gets deleted.")
        else:
            pruned_matches = delete_stale_unsaved_matches(db, days=int(os.environ.get("MATCH_RETENTION_DAYS", "30") or 30))
            if pruned_matches:
                print(f"Storage: pruned {pruned_matches} stale unsaved discovery suggestion(s).")
    except Exception as exc:  # noqa: BLE001 — best-effort
        print(f"Stale-match prune skipped ({type(exc).__name__}: {exc})")

    # ---- Pass 3: repair works with blank metadata --------------------------
    # Older builds tolerated an ao3-api reload() abort without falling back to
    # the soup, so some works landed with an empty title/author/fandom (readable
    # but blank on the library page). Re-fetch their metadata — now soup-backed —
    # a capped batch at a time. Metadata only; no chapter re-download.
    print("\n== Repair blank metadata ==")
    repair_ids = [] if _only_group() else fetch_untitled_works(db, limit=_repair_max())
    print(f"{len(repair_ids)} work(s) with blank metadata to repair.")
    repaired = repair_failed = 0
    for wid in repair_ids:
        if _ao3_halted():
            print("    AO3 asked us to slow down — repair resumes next run.")
            break
        if wid in processed:
            continue  # already re-fetched this run
        try:
            space()
            meta = _with_backoff(
                lambda: ao3.fetch_work_metadata(wid), what=f"repair metadata {wid}"
            )
            if not meta.title:
                repair_failed += 1
                print(f"    repair {wid} — still no title, will retry.")
                continue
            upsert_work(db, meta)
            processed.add(wid)
            repaired += 1
            print(f"    repaired {wid} — {meta.title!r}.")
        except Exception as exc:  # noqa: BLE001
            repair_failed += 1
            print(f"    repair {wid} skipped ({type(exc).__name__}: {exc})")
    print(f"Repair: {repaired} repaired, {repair_failed} failed.")

    # ---- Pass 4: tracked tag groups → discover new matches -----------------
    print("\n== Tracked tag groups ==")
    groups = [] if skip_discovery else fetch_tracked_groups(db)
    if skip_discovery:
        print("Skipped (refresh-only slot — discovery was covered by an earlier slot).")
    # One-group mode: the app tapped Sync on a single group and is waiting with a
    # spinner. Narrow to that group and nothing else.
    only = _only_group()
    if only:
        groups = [g for g in groups if str(g.get("id")) == only]
        if not groups:
            print(f"ONLY_GROUP={only} matched no tracked group — nothing to do.")
            return
        label = groups[0].get("label") or (groups[0].get("tags") or [{}])[0].get("name") or only
        print(f"One-group run: {label!r} only.")
    print(f"{len(groups)} tracked group(s).")
    # Keys-only tombstone of dismissed works — skipped on upsert so a work the user
    # swiped away is never re-added by a later tag search (dismiss hard-deletes the
    # row, so the memory lives here). Fetched once for the whole discovery pass.
    dismissed_keys = fetch_dismissed_keys(db)
    if dismissed_keys:
        print(f"{len(dismissed_keys)} dismissed work(s) will be skipped.")

    # ---- global discovery filters (app-editable; discovery_prefs row) -------
    # `languages` = only keep tag-discovery matches in these languages (empty =
    # all). Each entry carries native + English spellings so we match a work's
    # language string directly. `excluded_tags` are merged into every AO3 tag
    # search (AO3 drops them server-side as excluded_tag_names) and also used as
    # a post-filter safety net. Ratings are tags on AO3, so this covers "exclude
    # Explicit". Language *groups* are exempt — an explicit language follow is
    # the filter, so we never second-guess it with the global language pref.
    prefs = fetch_discovery_prefs(db)
    discovery_langs: set[str] = set()
    for entry in prefs.get("languages") or []:
        if isinstance(entry, dict):
            for key in ("native", "english", "code"):
                val = (entry.get(key) or "").strip().lower()
                if val:
                    discovery_langs.add(val)
    # Excluded tags are scoped per Discovery shelf: {ao3:[],sites:[],books:[]}, so
    # the user can exclude e.g. "litrpg" from Stories without touching AO3. A
    # legacy flat array (older rows) is treated as AO3-only. Each shelf's list is
    # folded into that shelf's group searches below.
    def _shelf_for_source(src: str) -> str:
        return "books" if src in ("books", "romanceio") else "ao3" if src == "ao3" else "sites"

    def _names(items):
        return [n for n in ((t.get("name") if isinstance(t, dict) else str(t)) for t in (items or [])) if n]

    raw_excluded = prefs.get("excluded_tags") or []
    global_excluded_by_shelf: dict[str, list[str]] = {"ao3": [], "sites": [], "books": []}
    if isinstance(raw_excluded, dict):
        for shelf in ("ao3", "sites", "books"):
            global_excluded_by_shelf[shelf] = _names(raw_excluded.get(shelf))
    elif isinstance(raw_excluded, list):
        global_excluded_by_shelf["ao3"] = _names(raw_excluded)  # legacy = AO3-only
    if discovery_langs:
        print(f"  discovery languages: {sorted(discovery_langs)}")
    if any(global_excluded_by_shelf.values()):
        print(f"  global excluded tags by shelf: {global_excluded_by_shelf}")

    def keep_discovery_language(meta) -> bool:
        if not discovery_langs:
            return True  # no preference set → allow every language
        lang = (getattr(meta, "language", "") or "").strip().lower()
        if lang in ("", "unknown"):
            return True  # never drop on missing data
        return lang in discovery_langs

    reseed = _reseed_tags()  # one-shot: force all-time for every group this run
    if reseed:
        print("  RESEED_TAGS set → re-fetching ALL discover tags all-time (refreshes metadata; keeps your saved/seen/dismissed).")
    # AO3 intermittently answers a search with a page that is neither a results
    # list nor its "No results found" notice — a throttle/error page under load.
    # ao3-api then dies on `results.find_all(...)`, which surfaces here as an
    # AttributeError. _with_backoff already retries (see BACKOFF_SECONDS) and the tag can
    # STILL be refused for minutes at a time, so a group gets skipped for the
    # whole run. It varies run to run — 'Supportive Montreal Voyageurs' failed on
    # Oct 15 and returned matches on Oct 17 — so one more attempt at the end,
    # once the run has stopped hammering AO3, usually succeeds.
    #
    # Nothing is lost when a group fails: mark_group_checked only runs after a
    # successful upsert, so its window stays put and (ordered stalest-first) it
    # goes to the front next run. This just saves waiting a day for that.
    pending = list(groups)
    # Shuffled, not stalest-first. Stalest-first was fair until searching started
    # failing: then the same stalest — and heaviest — groups (an all-time seed, a
    # five-week window on a big tag) went first every night, failed, tripped the
    # breaker, and the 35 groups behind them never got a turn. In random order
    # every group gets an early slot some nights, and a light group isn't stuck
    # behind a heavy one forever.
    if not _only_group():
        random.shuffle(pending)
    failed: list[dict] = []
    round_no = 0
    # Circuit breaker for AO3 search. After the 2026 outage AO3's search pages
    # stayed overloaded for days while its front page, login and work pages
    # worked: 29 of 33 groups failed in one nightly, each burning ~5 minutes of
    # hung requests and 10/25/60s retries, so discovery ate ~4 hours to get 4
    # groups through and starved the chapter refresh. Several AO3 searches in a
    # row failing means search is down, not that those tags are unlucky — so
    # stop searching AO3 for this run and hand the time to the refresh. The
    # next run tries again, stalest-first, so nothing is skipped for good.
    ao3_search_streak = 0
    ao3_search_down = False
    while True:
      for g in pending:
        if (ao3_search_down or _ao3_halted()) and (g.get("source") or "ao3") == "ao3":
            failed.append(g)  # not attempted this run; window untouched
            continue
        if not _within_budget(_refresh_reserve_seconds()):
            print("  time budget reached — stopping discovery; resumes next run.")
            break
        # First run (never checked) SEEDS the tag's whole back-catalogue: since
        # stays None → AO3 searches all-time, so a freshly tracked tag surfaces
        # its existing works (capped/paginated in search_group), not just ones
        # posted after you added it. Every run after that is incremental — only
        # works new since the previous sync. Both manual and auto syncs stamp
        # last_checked, so the window always advances. RESEED_TAGS forces all-time
        # for one run so existing matches get refreshed metadata via the upsert.
        last_checked = _parse_ts(g.get("last_checked"))
        since = None if reseed else last_checked  # None on first run / reseed → all-time
        anchor = "reseed / all-time" if reseed else ("last sync" if last_checked else "first run / all-time seed")
        window = since.isoformat() if since else "all-time"
        source_id = g.get("source") or "ao3"
        print(f"  window: works since {window} ({anchor}) · source {source_id}")
        tags_raw = g.get("tags") or []
        # A "Browse by language" group carries a single kind:'language' tag whose
        # id is AO3's language_id code; it's searched by language, not by tags.
        # Language browsing is AO3-only.
        lang_tag = next(
            (t for t in tags_raw if isinstance(t, dict) and t.get("kind") == "language"),
            None,
        )
        if lang_tag is not None and source_id == "ao3":
            code = str(lang_tag.get("id") or lang_tag.get("name") or "").strip()
            label = g.get("label") or lang_tag.get("name") or g["id"]
            if not code:
                print(f"    '{label}': no language code, skipped.")
                continue
            try:
                space()
                # The language search IS the filter here, so we keep every
                # result — including languages outside the import allowlist.
                metas = _with_backoff(
                    lambda: ao3.search_language(code, since=since),
                    what=f"language search '{label}'",
                    broad=True,
                )
                written = upsert_tag_matches(db, g["id"], metas, dismissed_keys=dismissed_keys)
                mark_group_checked(db, g["id"])
                print(f"    '{label}' (language): {written} match(es).")
            except Exception as exc:  # noqa: BLE001
                print(f"    '{label}' skipped ({type(exc).__name__}: {exc})")
                failed.append(g)
            continue

        tag_names = [
            (t.get("name") if isinstance(t, dict) else str(t))
            for t in tags_raw
        ]
        tag_names = [t for t in tag_names if t]
        excluded_names = [
            (t.get("name") if isinstance(t, dict) else str(t))
            for t in (g.get("excluded_tags") or [])
        ]
        excluded_names = [t for t in excluded_names if t]
        # Fold in this shelf's global excluded tags (deduped, order-stable).
        for t in global_excluded_by_shelf.get(_shelf_for_source(source_id), []):
            if t not in excluded_names:
                excluded_names.append(t)
        label = g.get("label") or " + ".join(tag_names) or g["id"]
        if not tag_names:
            print(f"    '{label}': no tags, skipped.")
            continue

        # Completion-status filter on the group: 'complete' / 'ongoing' / 'all'.
        grp_status = (g.get("status") or "all").strip().lower()
        completed = True if grp_status == "complete" else False if grp_status == "ongoing" else None

        def _keep_status(m, gs=grp_status):
            return status_matches(getattr(m, "status", ""), gs)

        if source_id == "ao3":
            try:
                space()
                metas = _with_backoff(
                    lambda: ao3.search_group(
                        tag_names,
                        match_mode=g.get("match_mode", "all"),
                        excluded_tags=excluded_names,
                        since=since,
                        completed=completed,
                    ),
                    what=f"tag search '{label}'",
                    broad=True,
                    # AO3 has rationed searches since its 2026 outage. Retrying a
                    # "slow down" 10/25/60s later — and then moving on to the next
                    # group to do it again — is how one nightly turned into ~140
                    # refused searches. One slow-down ends searching for the run.
                )
                kept = [m for m in metas if keep_discovery_language(m) and _keep_status(m)]
                dropped = len(metas) - len(kept)
                written = upsert_tag_matches(db, g["id"], kept, dismissed_keys=dismissed_keys)
                mark_group_checked(db, g["id"])
                note = f" ({dropped} filtered by language)" if dropped else ""
                print(f"    '{label}': {written} match(es).{note}")
                ao3_search_streak = 0
            except Exception as exc:  # noqa: BLE001
                print(f"    '{label}' skipped ({type(exc).__name__}: {exc})")
                failed.append(g)
                ao3_search_streak += 1
                if _is_slow_down(exc) and not ao3_search_down:
                    ao3_search_down = True
                    print("  AO3 asked us to slow down — no more searches this run. "
                          "Remaining AO3 groups keep their windows and go first next run.")
                elif ao3_search_streak >= _search_breaker_after() and not ao3_search_down:
                    ao3_search_down = True
                    print(f"  AO3 search failed for {ao3_search_streak} groups in a row — "
                          "treating search as down for this run. Remaining AO3 groups "
                          "keep their windows and go first next run; the time goes to "
                          "the chapter refresh instead.")
            continue

        # ---- non-AO3 sources (Royal Road, Scribble Hub, …) -----------------
        # Capability-gated discovery. A multi-tag group means "a work must carry
        # EVERY tag" (intersection / AND), matching how each site's own search
        # works — done in ONE native query via search_by_tags, not a union of
        # each tag's newest works (which rarely overlap and returned 0). Excluded
        # tags are subtracted in the same query.
        try:
            source = get_source(source_id)
        except KeyError:
            print(f"    '{label}': unknown source '{source_id}', skipped.")
            continue
        if not source.supports(TAG_SEARCH):
            print(f"    '{label}': source '{source_id}' has no tag search, skipped.")
            continue
        # Prefer each tag's stored id (the site's tag slug) over its display name.
        def _terms(items):
            out = [
                (t.get("id") or t.get("name")) if isinstance(t, dict) else str(t)
                for t in (items or [])
            ]
            return [t for t in out if t]

        include_terms = _terms(tags_raw)
        exclude_terms = _terms(g.get("excluded_tags"))
        # Fold in this shelf's global excluded tags (e.g. exclude "litrpg" from
        # Stories). Matched by name in the site's own search query.
        for t in global_excluded_by_shelf.get(_shelf_for_source(source_id), []):
            if t not in exclude_terms:
                exclude_terms.append(t)
        try:
            space()
            metas = _with_backoff(
                lambda: source.search_by_tags(include_terms, exclude_terms, limit=30),
                what=f"{source_id} tag search '{label}'",
                broad=True,
            )
            metas = [m for m in metas if _keep_status(m)]
            written = upsert_tag_matches(db, g["id"], metas, dismissed_keys=dismissed_keys)
            mark_group_checked(db, g["id"])
            note = f" (excluding {len(exclude_terms)})" if exclude_terms else ""
            print(f"    '{label}' ({source_id}): {written} match(es).{note}")
        except Exception as exc:  # noqa: BLE001
            print(f"    '{label}' skipped ({type(exc).__name__}: {exc})")
            failed.append(g)

      # One retry round, after a pause — by now the run has stopped hammering
      # AO3, which is usually all these groups needed.
      out_of_time = not _within_budget(_refresh_reserve_seconds())
      # A one-group run is a person holding a spinner, so it gets no second
      # round: the first round's ladder is already 95s, and adding a 90s pause
      # plus another ladder turned one tag into a 23-minute wait. They can tap
      # again. The nightly, which nobody is watching, still gets its retry.
      max_rounds = 0 if _only_group() else 1
      # No retry round when AO3 search is down — a 90s pause and a second pass
      # over the same groups would just collect the same failures.
      if not failed or round_no >= max_rounds or out_of_time or ao3_search_down:
          if failed:
              names = ", ".join(str(x.get("label") or x.get("id")) for x in failed[:5])
              # Say which it was: "AO3 kept refusing" and "we ran out of time
              # before retrying" need different responses from a human reading
              # this, and conflating them sent me down the wrong path once.
              why = ("no time left to retry them" if out_of_time
                     else "left for next run (AO3 search down)" if ao3_search_down
                     else "still refused by AO3")
              print(f"  {len(failed)} group(s) {why} ({names}) — "
                    "their windows are untouched, so they go first next run.")
          break
      print(f"  {len(failed)} group(s) hit AO3 errors — one retry pass after a 90s pause.")
      time.sleep(90)
      pending, failed = failed, []
      round_no += 1

    # One-group mode stops here. The app dispatched this run for one tag and is
    # holding a spinner; backfill, reflow and the new-chapter refresh are the
    # nightly's job and would turn a one-minute answer into an hour.
    if _only_group():
        print("\n== One-group run complete: discovery done, everything else left to the nightly. ==")
        return

    # ---- Pass 5: offline backfill → full copies for everything else --------
    # The app is offline-first, so every work should be a full offline copy.
    # Anything that landed as metadata-only (e.g. a kept bookmark not yet
    # downloaded) gets its chapter bodies pulled a capped batch at a time so the
    # library fills in gradually without hammering AO3.
    print("\n== Offline backfill ==")
    # Self-heal: any work flagged offline but with no stored chapter text gets
    # un-flagged so it's re-fetched below (recovers works mis-flagged by older
    # builds or by an interrupted fetch).
    requeued = reset_empty_offline(db)
    if requeued:
        print(f"Re-queued {requeued} work(s) flagged offline but missing text.")
    backfill_max = _offline_backfill_max()
    pending = fetch_non_offline_works(db, limit=backfill_max)
    print(f"{len(pending)} work(s) need offline copies (max {backfill_max or 'no cap'}).")
    bf_done = bf_failed = 0
    for row in pending:
        if not _within_budget(_refresh_reserve_seconds()):
            print("    time budget reached — stopping backfill; resumes next run.")
            break
        wid = row["source_work_id"]
        if wid in have_offline:
            continue  # already downloaded in full this run
        if _ao3_halted():
            print("    AO3 asked us to slow down — backfill resumes next run.")
            break
        try:
            space()
            meta = _with_backoff(
                lambda: ao3.fetch_work_metadata(wid), what=f"backfill metadata {wid}"
            )
            work_uuid = upsert_work(db, meta)
            chapters = []
            for n in range(1, meta.chapters + 1):
                # AO3 already returned every chapter in the metadata fetch (whole-
                # work view) — fetch_chapter is a free cached read, so no per-chapter
                # spacing (it was sleeping 6s per chapter for zero requests).
                chapters.append(
                    _with_backoff(
                        lambda n=n: ao3.fetch_chapter(wid, n),
                        what=f"chapter {n} of {wid}",
                    )
                )
            written = upsert_chapters(db, work_uuid, chapters)
            if not written:
                # Leave offline=False so a later run retries this work instead
                # of marking it downloaded while it has no readable text.
                bf_failed += 1
                print(f"    backfill {wid} — no chapters fetched, will retry.")
                continue
            mark_flag(db, [wid], "offline")
            processed.add(wid)
            have_offline.add(wid)
            bf_done += 1
            print(f"    backfilled {wid} — {written} chapter(s).")
        except Exception as exc:  # noqa: BLE001
            bf_failed += 1
            print(f"    backfill {wid} skipped ({type(exc).__name__}: {exc})")
    print(f"Offline backfill: {bf_done} downloaded, {bf_failed} failed.")

    # ---- Pass 6: reflow legacy plain-text chapters -------------------------
    # Early builds stored ao3-api's Chapter.text (markup stripped), which the
    # reader rendered as one unbroken blob with no paragraph spacing. Now that
    # the AO3 source stores real chapter HTML, re-download those legacy works so
    # their formatting is restored. A capped batch per run keeps AO3 polite.
    print("\n== Reflow legacy plain-text chapters ==")
    reflow_max = _reflow_max()
    # Opt-in (set REFLOW=1). This is a one-off cleanup that's effectively complete,
    # and its detection query is a full scan of every chapter's `content` — which
    # statement-timeouts (error 57014) on a large / image-rich library and was
    # CRASHING the whole sync here, aborting the refresh + series + retention passes
    # below. A full re-check (Pass 7) re-downloads chapters with HTML anyway, so
    # this is rarely needed. Skipped by default; wrapped so it can never abort sync.
    reflow_ids: list = []
    if os.environ.get("REFLOW", "").strip().lower() in ("1", "true", "yes", "on"):
        try:
            reflow_ids = fetch_plaintext_chapter_works(db, limit=reflow_max)
        except Exception as exc:  # noqa: BLE001
            print(f"    reflow scan skipped ({type(exc).__name__}: {exc})")
    else:
        print("    skipped (set REFLOW=1 to run; a full re-check covers it).")
    print(
        f"{len(reflow_ids)} work(s) have plain-text chapters to re-download "
        f"(max {reflow_max or 'no cap'})."
    )
    rf_done = rf_failed = 0
    for wid in reflow_ids:
        if not _within_budget(_refresh_reserve_seconds()):
            print("    time budget reached — stopping reflow; resumes next run.")
            break
        if wid in have_offline:
            continue  # already re-downloaded with HTML this run
        try:
            space()
            meta = _with_backoff(
                lambda: ao3.fetch_work_metadata(wid), what=f"reflow metadata {wid}"
            )
            work_uuid = upsert_work(db, meta)
            chapters = []
            for n in range(1, meta.chapters + 1):
                # AO3 already returned every chapter in the metadata fetch (whole-
                # work view) — fetch_chapter is a free cached read, so no per-chapter
                # spacing (it was sleeping 6s per chapter for zero requests).
                chapters.append(
                    _with_backoff(
                        lambda n=n: ao3.fetch_chapter(wid, n),
                        what=f"chapter {n} of {wid}",
                    )
                )
            written = upsert_chapters(db, work_uuid, chapters)
            if not written:
                rf_failed += 1
                print(f"    reflow {wid} — no chapters fetched, will retry.")
                continue
            have_offline.add(wid)
            rf_done += 1
            print(f"    reflowed {wid} — {written} chapter(s).")
        except Exception as exc:  # noqa: BLE001
            rf_failed += 1
            print(f"    reflow {wid} skipped ({type(exc).__name__}: {exc})")
    print(f"Reflow: {rf_done} re-downloaded, {rf_failed} failed.")

    # ---- Pass 7: refresh works → pull new chapters + re-read metadata ------
    # Normally we re-check only ONGOING works (and append new chapters). A "full
    # refresh" (FULL_REFRESH=1, e.g. the workflow's "Re-check ALL works" toggle)
    # instead re-reads EVERY downloaded work — refreshing status/counts, pulling
    # any new chapters, and backfilling AO3 series tags on the existing library.
    # Either way it's spaced RATE_LIMIT_SECONDS apart and capped to stay polite.
    full = _full_refresh()
    if full:
        print("\n== Full refresh: re-check ALL works ==")
        refresh_max = _full_refresh_max()
        ongoing = fetch_all_offline_works(db, limit=refresh_max)
        print(f"{len(ongoing)} work(s) to re-check (max {refresh_max or 'no cap'}).")
    else:
        print("\n== Refresh ongoing works ==")
        refresh_max = _refresh_ongoing_max()
        ongoing = fetch_ongoing_offline_works(db, limit=refresh_max)
        print(f"{len(ongoing)} ongoing work(s) to re-check (max {refresh_max or 'no cap'}).")
    rc_updated = rc_same = rc_failed = 0
    refresh_halted = 0  # AO3 works left for next run after a slow-down
    refresh_linker = None
    for row in ongoing:
        if not _within_budget():
            print("    time budget reached — stopping refresh; resumes next run.")
            break
        src_id = row.get("source") or "ao3"
        wid = row.get("source_work_id") or ""
        if src_id == "ao3" and _ao3_halted():
            refresh_halted += 1
            continue  # the stalest-first order brings it back first next run
        stored = int(row.get("chapters") or 0)
        try:
            if src_id == "ao3":
                space()
                meta = _with_backoff(
                    lambda: ao3.fetch_work_metadata(wid), what=f"refresh metadata {wid}"
                )
                work_uuid = upsert_work(db, meta)  # refresh status/counts, keep origin
                new_total = meta.chapters or 0
                if new_total > stored:
                    new_chs = []
                    for n in range(stored + 1, new_total + 1):
                        # AO3 whole-work view: chapters already in hand, no per-
                        # chapter request → no spacing.
                        new_chs.append(
                            _with_backoff(
                                lambda n=n: ao3.fetch_chapter(wid, n),
                                what=f"new chapter {n} of {wid}",
                            )
                        )
                    written = upsert_chapters(db, work_uuid, new_chs)
                    # Surface ONLY a genuine small update, and just the newest
                    # chapter (What's New shows the latest, not a backlog). A jump
                    # up from a zero/blank stored count, or a big leap, is a first
                    # download / corrected count — store it, but don't flood.
                    if stored > 0 and (new_total - stored) <= NEW_CHAPTER_BURST:
                        record_chapter_updates(db, work_uuid, "ao3", wid, new_chs[-1:])
                    rc_updated += 1
                    print(f"    {wid}: +{written} new chapter(s) (now {new_total}).")
                else:
                    rc_same += 1
            else:
                # Non-AO3 (Royal Road / Scribble Hub / link): re-read via the link
                # path and append any chapters beyond what we already stored.
                url = row.get("source_url") or ""
                if not url:
                    try:
                        url = get_source(src_id).work_url(wid)
                    except Exception:  # noqa: BLE001
                        url = ""
                if not url:
                    rc_failed += 1
                    print(f"    {src_id}:{wid} — no URL to re-check, skipped.")
                    continue
                if refresh_linker is None:
                    refresh_linker = get_linker()
                space()
                meta, chap_list = refresh_linker.prepare(url)
                work_uuid = upsert_work(db, meta)  # keep origin
                new_total = len(chap_list)
                if new_total > stored:
                    new_chs = []
                    for i in range(stored, new_total):
                        space()
                        new_chs.append(refresh_linker.fetch_chapter(url, i, chap_list[i]))
                    written = upsert_chapters(db, work_uuid, new_chs)
                    if stored > 0 and (new_total - stored) <= NEW_CHAPTER_BURST:
                        record_chapter_updates(db, work_uuid, meta.source, meta.source_work_id, new_chs[-1:])
                    rc_updated += 1
                    print(f"    {src_id}:{wid}: +{written} new chapter(s) (now {new_total}).")
                else:
                    rc_same += 1
        except Exception as exc:  # noqa: BLE001
            rc_failed += 1
            print(f"    refresh {src_id}:{wid} skipped ({type(exc).__name__}: {exc})")
        finally:
            # Stamp that we LOOKED, pass or fail, so the rotation moves on. Only
            # stamping successes would park a work that AO3 keeps refusing at the
            # head of the queue forever, re-blocking everything behind it — the
            # starvation this ordering exists to prevent.
            if row.get("id"):
                mark_work_refreshed(db, row["id"])
    print(f"Refresh ongoing: {rc_updated} updated, {rc_same} unchanged, {rc_failed} failed"
          + (f", {refresh_halted} left for next run (AO3 asked us to slow down)." if refresh_halted else "."))
    if len(ongoing) > (rc_updated + rc_same + rc_failed):
        done = rc_updated + rc_same + rc_failed
        print(f"  {len(ongoing) - done} of {len(ongoing)} not reached this run — "
              "they are the stalest next time, so the whole library rotates.")

    # (AO3 series download now runs early — see run_ao3_series_pass, before the
    # saves-only return — so it's part of the fast lane, not the full sweep tail.)

    # ---- What's New retention: keep the feed to the last N days -----------------
    # Everything stays in the LIBRARY; this only declutters What's New. New-chapter
    # notices are deleted; discovery-saves flip origin 'tag' -> 'bookmark' so they
    # leave the "New works" feed but remain in the library.
    print("\n== What's New retention ==")
    try:
        raw = os.environ.get("WHATS_NEW_DAYS", "").strip()
        days = max(1, int(raw)) if raw.isdigit() else DEFAULT_WHATS_NEW_DAYS
        n_ch = expire_chapter_updates(db, older_than_days=days)
        n_sv = age_out_saved_matches(db, older_than_days=days)
        print(f"Aged out {n_ch} chapter notice(s) + {n_sv} saved work(s) older than {days}d.")
    except Exception as exc:  # noqa: BLE001
        print(f"What's New retention skipped ({type(exc).__name__}: {exc})")

    print("\nSync complete.")


if __name__ == "__main__":
    main()
