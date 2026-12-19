import { hashStr, COVER_PALETTES } from '../data/sample.js';

// Pure builders for the rows the on-device engine writes to Supabase — kept free
// of supabase.js / native imports so node --test can pin the exact column shapes
// (they must match what the worker writes, or cloud rows render wrong).

export function paletteFor(seed) {
  return hashStr(seed || '') % COVER_PALETTES.length;
}

// Normalize a mapGroup() shape OR a raw tracked_groups row into discovery fields.
export function normGroup(g) {
  const tags = Array.isArray(g.tags) ? g.tags : [];
  const langTag = tags.find((t) => t && t.kind === 'language');
  const nonLang = tags.filter((t) => !t || t.kind !== 'language');
  const include = nonLang.map((t) => t && t.name).filter(Boolean);
  const excludedTags = g.excludedTags || g.excluded_tags || [];
  const excluded = excludedTags.map((t) => (t && t.name) || '').filter(Boolean);
  return {
    id: g.id,
    source: g.source || 'ao3',
    matchMode: g.matchMode || g.match_mode || 'all',
    status: g.status || 'all',
    label: g.label || '',
    langCode: langTag ? (langTag.id || langTag.name) : null,
    include,
    excluded,
    // Slug forms (t.id) — romance.io topics carry their API slug in `id`, and the
    // books endpoint filters by slug, not display name.
    includeIds: nonLang.map((t) => t && t.id).filter(Boolean),
    excludeIds: excludedTags.map((t) => t && t.id).filter(Boolean),
  };
}

// A fetch error that means the work is GONE at the source (404 / removed), vs a
// transient throttle/network error. Decides whether a failed save is flagged failed
// (definitive → Failed stash) or left wanted to auto-retry on the next sync.
export function isDefinitiveFailure(errorMessage) {
  return /\b404\b|not\s*found|cannot find/i.test(String(errorMessage || ''));
}

// A romance.io book (searchRomanceBooks shape) → a tag_matches row. Metadata-only:
// no words/chapters, always "complete", series shown in the fandom slot, and the
// steam + star rating surfaced as card tags. source 'romanceio' so the card links
// out (workUrl → romance.io/books/<id>) instead of offering a download.
export function bookMatchRow(groupId, m) {
  const tags = [];
  if (m.rating) tags.push({ t: `★ ${m.rating}`, k: 'freeform' });
  if (m.steam) tags.push({ t: m.steam, k: 'rating' });
  return {
    group_id: groupId,
    source: 'romanceio',
    source_work_id: String(m.sourceWorkId),
    title: m.title || 'Untitled',
    author: m.author || '',
    fandom: m.series || '',
    summary: m.summary || '',
    tags,
    words: 0,
    // 0, not null — same NOT NULL column, same bug as matchRow had. A book has
    // no chapter count to report, but "no count" has to be written as a number.
    chapters: 0,
    status: 'complete',
    source_updated: null,
    palette: paletteFor(m.title || m.author),
  };
}

// A discovered work (parseSearchResults shape) → a tag_matches row. Worker's exact
// shape minus seen/first_seen_at/dismissed/later, so DB defaults apply and prior
// user state survives re-runs (PostgREST also needs every row in a batch to share
// keys, so the omission must be uniform).
export function matchRow(groupId, m) {
  return {
    group_id: groupId,
    source: 'ao3',
    source_work_id: String(m.sourceId),
    title: m.title || 'Untitled',
    author: m.author || '',
    fandom: m.fandom || '',
    summary: m.summary || '',
    tags: Array.isArray(m.tags) ? m.tags : [],
    words: m.words || 0,
    // 0, never null. `?? null` here is what made every on-device discovery
    // upsert fail for four months: tag_matches.chapters is NOT NULL, and an
    // explicit null does NOT fall back to the column default — a default only
    // applies when the column is omitted entirely. One missing field in the
    // search parser therefore rejected the whole row, every time, silently.
    chapters: m.chapters ?? 0,
    status: m.status || 'ongoing',
    // Was hardcoded null, so on-device discovery — the primary path — stored no
    // date at all and the feed had nothing to order by but insertion time.
    source_updated: m.updated || null,
    palette: paletteFor(m.fandom || m.title),
  };
}

// A parsed full work (parseWork shape) → a works row (worker's upsert_work shape).
export function workRow(parsed, origin) {
  const row = {
    source: parsed.source || 'ao3',
    source_work_id: String(parsed.sourceId),
    title: parsed.title,
    author: parsed.author || '',
    fandom: parsed.fandom || '',
    pairing: '',
    summary: parsed.summary || '',
    tags: Array.isArray(parsed.tags) ? parsed.tags : [],
    words: parsed.words || 0,
    chapters: parsed.chapters || 0,
    chapters_total: parsed.chaptersTotal ?? null,
    status: parsed.status || 'ongoing',
    palette: paletteFor(parsed.fandom || parsed.title),
    follow: parsed.status !== 'complete',
    offline: true,
    hidden: false,
  };
  if (origin) row.origin = origin;
  if (parsed.workSkin) row.work_skin = parsed.workSkin; // chat/texting CSS (reader applies it)
  if (parsed.ao3SeriesId) {
    row.ao3_series_id = parsed.ao3SeriesId;
    row.ao3_series_name = parsed.series || '';
    if (parsed.seriesIndex != null) row.ao3_series_index = parsed.seriesIndex;
  }
  return row;
}

// Parsed chapters → chapters rows (worker's upsert_chapters shape). `fetched` is
// gated on real text so an empty/gated fetch never reads as a downloaded chapter.
export function chapterRows(workId, chaptersData) {
  return (chaptersData || []).map((c) => ({
    work_id: workId,
    n: c.n,
    title: c.title || `Chapter ${c.n}`,
    words: c.words || 0,
    content: c.content || '',
    fetched: !!(c.content && c.content.trim()),
  }));
}

// ---- refresh (new chapters on an ongoing work) -----------------------------

// The chapters of a freshly re-fetched work that are NEW vs what we already have
// stored (chapter n beyond the stored count). Drives "getting new chapters".
export function newChapters(storedCount, parsedWork) {
  const stored = Math.max(0, Number(storedCount) || 0);
  const all = (parsedWork && parsedWork.chaptersData) || [];
  return all.filter((c) => c && c.n > stored);
}

// New chapters → chapter_updates rows (the "New chapters" feed), worker shape.
// `work` carries the stored work's id + source_work_id (the feed joins back to it).
export function chapterUpdateRows(work, newChs) {
  return (newChs || []).map((c) => ({
    work_id: work.id,
    source: work.source || 'ao3',
    source_work_id: String(work.source_work_id ?? work.sourceWorkId ?? ''),
    chapter_n: c.n,
    title: c.title || `Chapter ${c.n}`,
    words: c.words || 0,
  }));
}

// ---- series (download-all / new works in a followed series) ----------------

// Decide what to fetch for a series: given its works in order [{id,title}] and the
// set of source_work_ids already in the library, split into what we already have
// (re-tagged with their series index) and what to fetch (capped for politeness).
// Drives both "download all works in series" and "a new work added to a series".
export function seriesFetchPlan(seriesList, existingIds, cap = 12) {
  const existing = existingIds instanceof Set ? existingIds : new Set(existingIds || []);
  const have = [];
  const toFetch = [];
  let hitCap = false;
  (seriesList || []).forEach((w, i) => {
    if (!w || !w.id) return;
    const entry = { id: String(w.id), index: i + 1, title: w.title || '' };
    if (existing.has(entry.id)) { have.push(entry); return; }
    if (toFetch.length >= cap) { hitCap = true; return; }
    toFetch.push(entry);
  });
  return { toFetch, have, hitCap };
}

// Label the discovery matches you already own.
//
// `ownedRows` are `works` rows ({id, source, source_work_id}); `matches` are
// mapped tag_matches. Keyed on source AND source_work_id together, because ids
// are only unique within a source — AO3 work 123 and Royal Road fiction 123 are
// different stories, and keying on the id alone would cross-label them.
//
// Returns a new array; matched entries gain { inLibrary, libraryWorkId }.
export function markOwned(matches, ownedRows) {
  const owned = new Map();
  for (const r of ownedRows || []) {
    if (r && r.source && r.source_work_id != null) {
      owned.set(`${r.source}:${r.source_work_id}`, r.id);
    }
  }
  if (!owned.size) return [...(matches || [])];
  return (matches || []).map((m) => {
    const libraryWorkId = owned.get(`${m.source}:${m.sourceWorkId}`);
    return libraryWorkId ? { ...m, inLibrary: true, libraryWorkId } : m;
  });
}

// One tap of an all-time walk, with every side effect passed in so the logic
// can be tested on its own. (It lives in pure code because three silent bugs
// this month hid in code that only ran against the live database.)
//
//   queries     — the searches to page through ([[tags]], or per-tag for "any")
//   start       — { qi, page } to carry on from, or null for the beginning
//   search(q, page) → results     throws {denied | rateLimited} on refusals
//   write(results)  → rows written throws on a failed save; retried once
//   sleep(ms), shouldStop()
//
// Returns { written, pages, stop, atPage, next, reason } where `stop` is
// done | tap-limit | rate-limited | denied | ao3 | save | stopped, and `next`
// is where the following tap should carry on (null once the walk is done).
// A failed page is never skipped: `next` points back at it.
export async function walkAllTime({
  queries, start = null, perTap, maxPages, pageSize = 20, gapMs = 0, retryMs = 0,
  search, write, sleep = async () => {}, shouldStop = () => false, onProgress,
  reachedEnd = () => false,
}) {
  let qi = start && start.qi < queries.length ? start.qi : 0;
  let page = start && start.qi < queries.length && start.page >= 1 ? start.page : 1;
  let written = 0;
  let pages = 0;
  const end = (stop, extra = {}) => ({
    written, pages, stop, atPage: page, next: stop === 'done' ? null : { qi, page }, ...extra,
  });

  while (qi < queries.length) {
    if (shouldStop()) return end('stopped');
    if (pages >= perTap) return end('tap-limit');
    if (pages) await sleep(gapMs);
    let results;
    try {
      results = await search(queries[qi], page);
    } catch (e) {
      const stop = e && e.denied ? 'denied' : e && e.rateLimited ? 'rate-limited' : 'ao3';
      return end(stop, { reason: String((e && e.message) || e) });
    }
    let n;
    try {
      n = await write(results);
    } catch (e1) {
      await sleep(retryMs);
      try {
        n = await write(results);
      } catch (e2) {
        return end('save', { reason: String((e2 && e2.message) || e2) });
      }
    }
    written += n || 0;
    pages += 1;
    if (onProgress) onProgress({ pages, written, page });
    if ((results || []).length < pageSize || page >= maxPages || reachedEnd(results)) {
      qi += 1;
      page = 1;
    } else {
      page += 1;
    }
  }
  return end('done');
}

// ---- "Check for new works" ---------------------------------------------------
// It used to read ONE page — the newest ~20 — on the assumption that the nightly
// run caught everything else. Since AO3's 2026 outage the nightly's searches are
// refused almost every run, so anything past those 20 was simply never seen: a
// tag that used to bring 50+ works a week brought 2 or 3. The check now walks
// back (newest-updated first) until it reaches the day of the last check that
// finished, so whatever was updated in between is found however many pages that
// takes — spread over taps, like the all-time walk.

const DAY_MS = 24 * 60 * 60 * 1000;
const isoDay = (ms) => new Date(ms).toISOString().slice(0, 10);

// The day to walk back to, as AO3's blurb date (YYYY-MM-DD). One day earlier
// than the last finished check, since blurbs only carry a date and AO3's day
// boundary needn't be ours. No finished check yet: `fallbackDays` back.
export function newCheckAnchor({ doneAt = null, now = Date.now(), fallbackDays = 30 } = {}) {
  const t = doneAt ? Date.parse(doneAt) : NaN;
  if (Number.isFinite(t) && t <= now) return isoDay(t - DAY_MS);
  return isoDay(now - fallbackDays * DAY_MS);
}

// Results are newest-updated first, so once a page holds a blurb dated before
// the anchor, everything after it is older still: this search is caught up.
// Blurbs without a parsed date never end the walk.
export function pastAnchor(results, anchor) {
  return !!anchor && (results || []).some((m) => m && m.updated && m.updated < anchor);
}

// ---- the daily automatic check --------------------------------------------
// The nightly can't search AO3 any more, so the app checks for new works by
// itself when it's opened: once a day, or sooner when the last one ran out of
// page budget with groups still part-way through.
const HOUR_MS = 60 * 60 * 1000;
export function autoCheckDue({ last = null, now = Date.now(), gapHours = 20, retryHours = 3 } = {}) {
  if (!last || !Number.isFinite(Date.parse(last.at))) return true;
  const age = now - Date.parse(last.at);
  if (age < 0) return true; // clock went backwards: don't wait forever
  return age >= (last.unfinished ? retryHours : gapHours) * HOUR_MS;
}

// Which groups go first: one already part-way through a walk, then the one
// whose last finished check is oldest (never-checked first). With a budget per
// app open, that turns into a rotation, so a huge group can't starve the rest.
export function autoCheckOrder(groups, states) {
  const st = (g) => (states && states[g.id]) || {};
  const rank = (g) => (st(g).next ? 0 : 1);
  const when = (g) => { const t = Date.parse(st(g).doneAt || ''); return Number.isFinite(t) ? t : -Infinity; };
  return [...(groups || [])].sort((a, b) => rank(a) - rank(b) || when(a) - when(b));
}
