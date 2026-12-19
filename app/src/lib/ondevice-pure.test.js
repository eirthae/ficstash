import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  normGroup, matchRow, bookMatchRow, workRow, chapterRows, paletteFor, walkAllTime,
  newChapters, chapterUpdateRows, seriesFetchPlan, isDefinitiveFailure, markOwned,
  newCheckAnchor, pastAnchor, autoCheckDue, autoCheckOrder,
} from './ondevice-pure.js';

// ---- isDefinitiveFailure (Failed-stash gating) -----------------------------
test('isDefinitiveFailure: 404 / cannot-find are definitive, throttle/network are not', () => {
  assert.equal(isDefinitiveFailure('AO3 HTTP 404'), true);
  assert.equal(isDefinitiveFailure('InvalidIdError: Cannot find work'), true);
  assert.equal(isDefinitiveFailure('Scribble Hub HTTP 404'), true);
  assert.equal(isDefinitiveFailure('AO3 HTTP 525'), false);       // transient → keep retrying
  assert.equal(isDefinitiveFailure('network request failed'), false);
  assert.equal(isDefinitiveFailure(''), false);
  assert.equal(isDefinitiveFailure(null), false);
});

// ---- normGroup -------------------------------------------------------------
test('normGroup handles a mapGroup() shape (camelCase)', () => {
  const g = normGroup({
    id: 'g1', source: 'ao3', matchMode: 'any', status: 'complete',
    tags: [{ name: 'Hockey', kind: 'fandom' }, { name: 'Fluff', kind: 'freeform' }],
    excludedTags: [{ name: 'Explicit' }],
  });
  assert.equal(g.id, 'g1');
  assert.equal(g.matchMode, 'any');
  assert.equal(g.status, 'complete');
  assert.deepEqual(g.include, ['Hockey', 'Fluff']);
  assert.deepEqual(g.excluded, ['Explicit']);
  assert.equal(g.langCode, null);
});

test('normGroup handles a raw tracked_groups row (snake_case) + defaults', () => {
  const g = normGroup({ id: 'g2', tags: [{ name: 'Angst' }], excluded_tags: [], match_mode: undefined });
  assert.equal(g.source, 'ao3');     // default
  assert.equal(g.matchMode, 'all');  // default
  assert.equal(g.status, 'all');     // default
  assert.deepEqual(g.include, ['Angst']);
});

test('normGroup splits out a language tag as langCode (not an include)', () => {
  const g = normGroup({ id: 'g3', tags: [{ name: 'Armenian', id: 'hy', kind: 'language' }] });
  assert.equal(g.langCode, 'hy');
  assert.deepEqual(g.include, []);
});

test('normGroup exposes slug ids for romance.io (includeIds/excludeIds)', () => {
  const g = normGroup({
    id: 'r1', source: 'romanceio',
    tags: [{ name: 'enemies to lovers', id: 'from hate to love', kind: 'topic' }],
    excluded_tags: [{ name: 'cheating', id: 'cheating', kind: 'topic' }],
  });
  assert.deepEqual(g.includeIds, ['from hate to love']);
  assert.deepEqual(g.excludeIds, ['cheating']);
});

// ---- bookMatchRow ----------------------------------------------------------
test('bookMatchRow builds a metadata-only romance.io match (series → fandom, steam/rating tags)', () => {
  const row = bookMatchRow('grp', {
    sourceWorkId: 'abc', title: 'The Long Game', author: 'Rachel Reid',
    summary: 'hockey', series: 'Game Changers', rating: 4.6, steam: 'Explicit and plentiful',
  });
  assert.equal(row.source, 'romanceio');
  assert.equal(row.source_work_id, 'abc');
  assert.equal(row.fandom, 'Game Changers'); // series shown in the fandom slot
  assert.equal(row.status, 'complete');
  assert.equal(row.words, 0);
  assert.deepEqual(row.tags, [{ t: '★ 4.6', k: 'freeform' }, { t: 'Explicit and plentiful', k: 'rating' }]);
});

// ---- matchRow --------------------------------------------------------------
test('matchRow builds the tag_matches shape and passes {t,k} tags through', () => {
  const row = matchRow('grp', {
    sourceId: '123', title: 'A Work', author: 'me', fandom: 'Hockey',
    summary: 'sum', tags: [{ t: 'Fluff', k: 'freeform' }], words: 5000, status: 'ongoing',
  });
  assert.equal(row.group_id, 'grp');
  assert.equal(row.source, 'ao3');
  assert.equal(row.source_work_id, '123');
  assert.deepEqual(row.tags, [{ t: 'Fluff', k: 'freeform' }]);
  assert.equal(row.words, 5000);
  // Was asserted as `null` here, on a stated "worker parity" rationale that was
  // simply wrong — the column is NOT NULL, so this test was pinning the bug in
  // place rather than catching it. Not provided → 0.
  assert.equal(row.chapters, 0);
  assert.equal(typeof row.palette, 'number');
  // user-state columns are omitted so DB defaults apply + batch keys stay uniform
  for (const k of ['seen', 'first_seen_at', 'dismissed', 'later', 'wanted', 'saved']) {
    assert.equal(k in row, false, `${k} must be omitted`);
  }
});

test('matchRow coerces a numeric id to string and defaults title', () => {
  const row = matchRow('g', { sourceId: 999 });
  assert.equal(row.source_work_id, '999');
  assert.equal(row.title, 'Untitled');
});

// The four-month bug. tag_matches has NOT NULL columns, and a column DEFAULT
// only applies when the column is OMITTED — an explicit null is still a null and
// still violates the constraint. matchRow sent `chapters: null` (the search
// parser never emitted `chapters` at all), so Postgres rejected every row the
// app ever tried to write, for every group, silently, since June.
//
// Hence: no NOT NULL column may ever come out of here as null, even when the
// parser hands us nothing. The parser side is covered in ao3-search.test.js.
test('matchRow never nulls a NOT NULL column, even from an empty meta', () => {
  const row = matchRow('g', { sourceId: '1' });
  for (const col of ['title', 'words', 'chapters', 'status']) {
    assert.notEqual(row[col], null, `${col} must never be null — the column is NOT NULL`);
    assert.notEqual(row[col], undefined, `${col} must never be undefined`);
  }
  assert.equal(row.chapters, 0);
  assert.equal(row.words, 0);
  assert.equal(row.status, 'ongoing');
});

test('matchRow keeps a real chapter count', () => {
  assert.equal(matchRow('g', { sourceId: '1', chapters: 7 }).chapters, 7);
  // A zero count is a count, not a missing value.
  assert.equal(matchRow('g', { sourceId: '1', chapters: 0 }).chapters, 0);
});

// ---- workRow ---------------------------------------------------------------
test('workRow builds the works shape, follow derived from status, offline set', () => {
  const row = workRow({
    sourceId: '42', title: 'T', author: 'a', fandom: 'F', summary: 's',
    tags: [{ t: 'x', k: 'freeform' }], words: 1000, chapters: 3, chaptersTotal: 5, status: 'ongoing',
  }, 'tag');
  assert.equal(row.source, 'ao3'); // no parsed.source → AO3 default (regression guard)
  assert.equal(row.source_work_id, '42');
  assert.equal(row.chapters, 3);
  assert.equal(row.chapters_total, 5);
  assert.equal(row.status, 'ongoing');
  assert.equal(row.follow, true);   // ongoing → followed
  assert.equal(row.offline, true);
  assert.equal(row.hidden, false);
  assert.equal(row.origin, 'tag');
  assert.equal(row.pairing, '');
});

test('workRow unfollows a complete work and includes series fields when present', () => {
  const row = workRow({
    sourceId: '7', title: 'T', status: 'complete',
    ao3SeriesId: '88', series: 'My Series', seriesIndex: 2, chaptersTotal: 4,
  }, 'link');
  assert.equal(row.follow, false);  // complete → not followed
  assert.equal(row.ao3_series_id, '88');
  assert.equal(row.ao3_series_name, 'My Series');
  assert.equal(row.ao3_series_index, 2);
  assert.equal(row.origin, 'link');
});

test('workRow honors parsed.source (Scribble Hub stores as scribblehub)', () => {
  const row = workRow({
    source: 'scribblehub', sourceId: '2318244', title: 'A Story', author: 'w',
    tags: [{ t: 'Fantasy', k: 'freeform' }], words: 5000, chapters: 12, status: 'ongoing',
  }, 'tag');
  assert.equal(row.source, 'scribblehub');
  assert.equal(row.source_work_id, '2318244');
  assert.equal(row.follow, true);
  assert.equal(row.offline, true);
});

// ---- chapterRows -----------------------------------------------------------
test('chapterRows maps bodies and gates `fetched` on real text', () => {
  const rows = chapterRows('w1', [
    { n: 1, title: 'One', words: 10, content: '<p>hi</p>' },
    { n: 2, title: '', words: 0, content: '   ' },   // whitespace-only → not fetched
    { n: 3, title: '', words: 0, content: '' },       // empty → not fetched, title defaulted
  ]);
  assert.equal(rows.length, 3);
  assert.equal(rows[0].work_id, 'w1');
  assert.equal(rows[0].fetched, true);
  assert.equal(rows[1].fetched, false);
  assert.equal(rows[2].fetched, false);
  assert.equal(rows[2].title, 'Chapter 3');
});

test('chapterRows on empty input is empty', () => {
  assert.deepEqual(chapterRows('w', []), []);
  assert.deepEqual(chapterRows('w', null), []);
});

// ---- paletteFor ------------------------------------------------------------
test('paletteFor is a stable non-negative index', () => {
  const a = paletteFor('Hockey');
  const b = paletteFor('Hockey');
  assert.equal(a, b);
  assert.ok(a >= 0 && Number.isInteger(a));
});

// ---- newChapters (getting new chapters on an ongoing work) ------------------
const work5of7 = {
  chaptersData: Array.from({ length: 7 }, (_, i) => ({ n: i + 1, title: `Ch ${i + 1}`, words: 100, content: `<p>c${i + 1}</p>` })),
};
test('newChapters returns only chapters beyond the stored count', () => {
  const fresh = newChapters(5, work5of7);
  assert.deepEqual(fresh.map((c) => c.n), [6, 7]);
});
test('newChapters returns [] when nothing is new (caught up / shrunk)', () => {
  assert.deepEqual(newChapters(7, work5of7), []);
  assert.deepEqual(newChapters(9, work5of7), []);
});
test('newChapters treats a 0/blank stored count as "all are new"', () => {
  assert.equal(newChapters(0, work5of7).length, 7);
  assert.equal(newChapters(undefined, work5of7).length, 7);
  assert.deepEqual(newChapters(2, { chaptersData: null }), []);
});

// ---- chapterUpdateRows (the New-chapters feed write) -----------------------
test('chapterUpdateRows builds the chapter_updates shape from new chapters', () => {
  const rows = chapterUpdateRows(
    { id: 'w-uuid', source: 'ao3', source_work_id: '123' },
    [{ n: 6, title: 'Six', words: 90 }, { n: 7, title: '', words: 0 }],
  );
  assert.equal(rows.length, 2);
  assert.deepEqual(rows[0], { work_id: 'w-uuid', source: 'ao3', source_work_id: '123', chapter_n: 6, title: 'Six', words: 90 });
  assert.equal(rows[1].title, 'Chapter 7'); // blank title defaulted
});

// ---- seriesFetchPlan (new work in a series + download all) -----------------
const series = [
  { id: '11', title: 'Part 1' }, { id: '12', title: 'Part 2' },
  { id: '13', title: 'Part 3' }, { id: '14', title: 'Part 4' },
];
test('seriesFetchPlan: download-all from empty fetches every work, indexed in order', () => {
  const plan = seriesFetchPlan(series, new Set());
  assert.deepEqual(plan.toFetch.map((e) => [e.id, e.index]), [['11', 1], ['12', 2], ['13', 3], ['14', 4]]);
  assert.equal(plan.have.length, 0);
  assert.equal(plan.hitCap, false);
});
test('seriesFetchPlan: only the NEW work is fetched; owned ones are re-tagged with their index', () => {
  const plan = seriesFetchPlan(series, new Set(['11', '12', '13']));
  assert.deepEqual(plan.toFetch.map((e) => e.id), ['14']);
  assert.equal(plan.toFetch[0].index, 4); // keeps its position in the series
  assert.deepEqual(plan.have.map((e) => e.id), ['11', '12', '13']);
});
test('seriesFetchPlan caps the fetch count and flags hitCap', () => {
  const plan = seriesFetchPlan(series, new Set(), 2);
  assert.deepEqual(plan.toFetch.map((e) => e.id), ['11', '12']);
  assert.equal(plan.hitCap, true);
});

// ---- markOwned -------------------------------------------------------------
// tag_matches.saved is only set when a work is saved THROUGH discovery, so a fic
// that reached the library via a bookmark sync, a pasted link or a series
// download keeps resurfacing as a suggestion. markOwned labels those instead.

test('markOwned flags matches that are already in the library', () => {
  const matches = [
    { id: 'm1', source: 'ao3', sourceWorkId: '111' },
    { id: 'm2', source: 'ao3', sourceWorkId: '222' },
  ];
  const owned = [{ id: 'w-uuid', source: 'ao3', source_work_id: '111' }];
  const out = markOwned(matches, owned);
  assert.equal(out[0].inLibrary, true);
  assert.equal(out[0].libraryWorkId, 'w-uuid');
  assert.equal(out[1].inLibrary, undefined);
});

test('markOwned keys on source AND id, never the id alone', () => {
  // AO3 work 123 and Royal Road fiction 123 are different stories; matching on
  // the id alone would label one because you own the other.
  const matches = [{ id: 'm1', source: 'royalroad', sourceWorkId: '123' }];
  const owned = [{ id: 'w1', source: 'ao3', source_work_id: '123' }];
  assert.equal(markOwned(matches, owned)[0].inLibrary, undefined);
});

test('markOwned tolerates numeric vs string ids from the two tables', () => {
  const matches = [{ id: 'm1', source: 'ao3', sourceWorkId: '77' }];
  assert.equal(markOwned(matches, [{ id: 'w1', source: 'ao3', source_work_id: 77 }])[0].inLibrary, true);
});

test('markOwned does not mutate the matches it is given', () => {
  const matches = [{ id: 'm1', source: 'ao3', sourceWorkId: '111' }];
  markOwned(matches, [{ id: 'w1', source: 'ao3', source_work_id: '111' }]);
  assert.equal(matches[0].inLibrary, undefined);
});

test('markOwned with nothing owned returns the matches unchanged', () => {
  const matches = [{ id: 'm1', source: 'ao3', sourceWorkId: '111' }];
  assert.deepEqual(markOwned(matches, []), matches);
  assert.deepEqual(markOwned(matches, null), matches);
});

test('markOwned handles an empty match list', () => {
  assert.deepEqual(markOwned([], [{ id: 'w1', source: 'ao3', source_work_id: '1' }]), []);
});

// ---- walkAllTime: one tap of an all-time catch-up --------------------------
// The walk is spread over taps so that every attempt keeps its progress. Each
// way a tap can end has to leave `next` pointing at the right page, or a walk
// either repeats itself forever or silently skips results.
const full = (n = 20) => Array.from({ length: n }, (_, i) => ({ i }));
const walk = (over) => walkAllTime({
  queries: [['A']], perTap: 6, maxPages: 25, pageSize: 20,
  search: async () => full(), write: async (r) => r.length, ...over,
});

test('walkAllTime stops at the per-tap limit and saves the next page', async () => {
  const r = await walk();
  assert.equal(r.stop, 'tap-limit');
  assert.equal(r.pages, 6);
  assert.equal(r.written, 120);
  assert.deepEqual(r.next, { qi: 0, page: 7 });
});

test('walkAllTime carries on from where the last tap stopped', async () => {
  const asked = [];
  const r = await walk({ start: { qi: 0, page: 7 }, search: async (q, p) => { asked.push(p); return full(); } });
  assert.deepEqual(asked, [7, 8, 9, 10, 11, 12]);
  assert.deepEqual(r.next, { qi: 0, page: 13 });
});

test('a short page ends the walk, and a finished walk leaves nothing to resume', async () => {
  const r = await walk({ search: async (q, p) => (p < 3 ? full() : full(4)) });
  assert.equal(r.stop, 'done');
  assert.equal(r.pages, 3);
  assert.equal(r.next, null);
});

test('the page ceiling ends a query even if pages stay full', async () => {
  const r = await walk({ start: { qi: 0, page: 24 }, perTap: 10 });
  assert.equal(r.stop, 'done');
  assert.equal(r.pages, 2); // pages 24 and 25
});

test('an "any" group walks each tag in turn', async () => {
  const asked = [];
  const r = await walk({
    queries: [['A'], ['B']], perTap: 10,
    search: async (q, p) => { asked.push(`${q[0]}${p}`); return p < 2 ? full() : full(1); },
  });
  assert.deepEqual(asked, ['A1', 'A2', 'B1', 'B2']);
  assert.equal(r.stop, 'done');
});

test('AO3 slowing us down stops the tap and retries that same page next time', async () => {
  const r = await walk({
    search: async (q, p) => { if (p === 3) { const e = new Error('AO3 unavailable (status 429)'); e.rateLimited = true; throw e; } return full(); },
  });
  assert.equal(r.stop, 'rate-limited');
  assert.equal(r.written, 40);
  assert.deepEqual(r.next, { qi: 0, page: 3 });
});

test('a refusal and a non-answer are told apart from a slow-down', async () => {
  const denied = await walk({ search: async () => { const e = new Error('418'); e.denied = true; throw e; } });
  assert.equal(denied.stop, 'denied');
  const quiet = await walk({ search: async () => { throw new Error('AO3 unavailable (status 0)'); } });
  assert.equal(quiet.stop, 'ao3');
  assert.match(quiet.reason, /status 0/);
});

test('a failed save is retried once, then reported as a save problem — not AO3', async () => {
  let calls = 0;
  const flaky = await walk({ perTap: 1, write: async (r) => { calls += 1; if (calls === 1) throw new Error('TypeError: Failed to fetch'); return r.length; } });
  assert.equal(flaky.stop, 'tap-limit');
  assert.equal(flaky.written, 20);

  const dead = await walk({ write: async () => { throw new Error('TypeError: Failed to fetch'); } });
  assert.equal(dead.stop, 'save');
  assert.equal(dead.written, 0);
  assert.deepEqual(dead.next, { qi: 0, page: 1 }, 'the unsaved page is fetched again next tap');
});

test('a stale resume point past the last query starts over', async () => {
  const r = await walk({ start: { qi: 5, page: 9 } });
  assert.equal(r.atPage, 7);
  assert.equal(r.pages, 6);
});

// ---- Check for new works: walk back to the last finished check -------------

const blurbs = (dates) => dates.map((d, i) => ({ sourceId: String(i), updated: d }));

test('newCheckAnchor: a day before the last finished check, else 30 days back', () => {
  const now = Date.parse('2026-12-19T12:00:00Z');
  assert.equal(newCheckAnchor({ doneAt: '2026-12-10T08:00:00Z', now }), '2026-12-09');
  assert.equal(newCheckAnchor({ now }), '2026-11-19');
  assert.equal(newCheckAnchor({ doneAt: 'garbage', now }), '2026-11-19');
  assert.equal(newCheckAnchor({ doneAt: '2027-01-01T00:00:00Z', now }), '2026-11-19', 'a future stamp is not trusted');
});

test('pastAnchor: a page holding a blurb older than the anchor ends the search', () => {
  assert.equal(pastAnchor(blurbs(['2026-12-18', '2026-12-10']), '2026-12-09'), false);
  assert.equal(pastAnchor(blurbs(['2026-12-10', '2026-12-08']), '2026-12-09'), true);
  assert.equal(pastAnchor(blurbs(['', '']), '2026-12-09'), false, 'undated blurbs never end it');
  assert.equal(pastAnchor(blurbs(['2020-01-01']), null), false);
});

test('walkAllTime with reachedEnd: walks past page 1 until the anchor, not further', async () => {
  // 20-a-page search, newest first: pages 1-3 are newer than the anchor, page 4 crosses it.
  const day = (n) => `2026-12-${String(19 - n).padStart(2, '0')}`;
  const asked = [];
  const r = await walkAllTime({
    queries: [['A']], perTap: 10, maxPages: 25, pageSize: 20,
    search: async (q, page) => { asked.push(page); return blurbs(Array(20).fill(day(page * 2))); },
    write: async (m) => m.length,
    reachedEnd: (m) => pastAnchor(m, '2026-12-12'),
  });
  assert.deepEqual(asked, [1, 2, 3, 4]);
  assert.equal(r.stop, 'done');
  assert.equal(r.written, 80);
  assert.equal(r.next, null);
});

test('walkAllTime with reachedEnd: a tap cut short keeps its place', async () => {
  const r = await walkAllTime({
    queries: [['A']], perTap: 2, maxPages: 25, pageSize: 20,
    search: async () => blurbs(Array(20).fill('2026-12-18')),
    write: async (m) => m.length,
    reachedEnd: (m) => pastAnchor(m, '2026-12-01'),
  });
  assert.equal(r.stop, 'tap-limit');
  assert.deepEqual(r.next, { qi: 0, page: 3 });
});

// ---- the daily automatic check ----------------------------------------------

test('autoCheckDue: once a day, sooner when the last one was left unfinished', () => {
  const now = Date.parse('2026-12-19T12:00:00Z');
  const ago = (h) => new Date(now - h * 3600000).toISOString();
  assert.equal(autoCheckDue({ now }), true);
  assert.equal(autoCheckDue({ last: { at: ago(5), unfinished: false }, now }), false);
  assert.equal(autoCheckDue({ last: { at: ago(21), unfinished: false }, now }), true);
  assert.equal(autoCheckDue({ last: { at: ago(2), unfinished: true }, now }), false);
  assert.equal(autoCheckDue({ last: { at: ago(4), unfinished: true }, now }), true);
  assert.equal(autoCheckDue({ last: { at: 'junk' }, now }), true);
  assert.equal(autoCheckDue({ last: { at: ago(-5) }, now }), true);
});

test('autoCheckOrder: part-way walks first, then oldest finished check, never-checked before both', () => {
  const groups = [{ id: 'a' }, { id: 'b' }, { id: 'c' }, { id: 'd' }];
  const states = {
    a: { doneAt: '2026-12-18T00:00:00Z' },
    b: { doneAt: '2026-12-10T00:00:00Z' },
    c: { doneAt: '2026-12-01T00:00:00Z', next: { qi: 0, page: 4 } },
  };
  assert.deepEqual(autoCheckOrder(groups, states).map((g) => g.id), ['c', 'd', 'b', 'a']);
});
