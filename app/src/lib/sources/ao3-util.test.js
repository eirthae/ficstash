import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  isAo3Url, workIdFromUrl, fullWorkUrl, workUrl, parseChapterStat, searchUrl, languageSearchUrl,
  parseBlurbDate,
} from './ao3-util.js';

// ---- parseChapterStat ------------------------------------------------------
test('parseChapterStat reads have/total and derives status', () => {
  assert.deepEqual(parseChapterStat('5/12'), { chapters: 5, total: 12, status: 'ongoing' });
  assert.deepEqual(parseChapterStat('12/12'), { chapters: 12, total: 12, status: 'complete' });
  assert.deepEqual(parseChapterStat('3/?'), { chapters: 3, total: null, status: 'ongoing' });
  assert.deepEqual(parseChapterStat('1,234/1,234'), { chapters: 1234, total: 1234, status: 'complete' });
  assert.deepEqual(parseChapterStat(''), { chapters: 0, total: null, status: 'ongoing' });
  assert.deepEqual(parseChapterStat(null), { chapters: 0, total: null, status: 'ongoing' });
});

// ---- isAo3Url --------------------------------------------------------------
test('isAo3Url recognises AO3 links only', () => {
  assert.equal(isAo3Url('https://archiveofourown.org/works/123'), true);
  assert.equal(isAo3Url('http://www.archiveofourown.org/works/1'), true);
  assert.equal(isAo3Url('https://royalroad.com/fiction/1'), false);
  assert.equal(isAo3Url(''), false);
  assert.equal(isAo3Url(null), false);
});

// ---- workIdFromUrl ---------------------------------------------------------
test('workIdFromUrl pulls the work id from any AO3 work URL', () => {
  assert.equal(workIdFromUrl('https://archiveofourown.org/works/456'), '456');
  assert.equal(workIdFromUrl('https://archiveofourown.org/works/789/chapters/22'), '789');
  assert.equal(workIdFromUrl('https://archiveofourown.org/collections/x/works/321'), '321');
  assert.equal(workIdFromUrl('https://archiveofourown.org/series/5'), '');
  assert.equal(workIdFromUrl(''), '');
});

// ---- url builders ----------------------------------------------------------
test('fullWorkUrl pre-consents the adult gate and asks for the whole work', () => {
  assert.equal(fullWorkUrl('9'), 'https://archiveofourown.org/works/9?view_full_work=true&view_adult=true');
  assert.equal(workUrl('9'), 'https://archiveofourown.org/works/9');
});

test('searchUrl ANDs includes, subtracts excludes, sorts newest-first', () => {
  const u = searchUrl(['hockey', 'enemies to lovers'], ['Explicit'], 2);
  const q = new URL(u).searchParams;
  assert.equal(q.get('work_search[other_tag_names]'), 'hockey,enemies to lovers');
  assert.equal(q.get('work_search[excluded_tag_names]'), 'Explicit');
  assert.equal(q.get('work_search[sort_column]'), 'revised_at');
  assert.equal(q.get('page'), '2');
});

test('searchUrl omits excluded + page when not given', () => {
  const u = searchUrl(['fluff']);
  const q = new URL(u).searchParams;
  assert.equal(q.get('work_search[other_tag_names]'), 'fluff');
  assert.equal(q.has('work_search[excluded_tag_names]'), false);
  assert.equal(q.has('page'), false);
});

test('languageSearchUrl filters by language_id, most-recently-updated first', () => {
  const q = new URL(languageSearchUrl('hy')).searchParams;
  assert.equal(q.get('work_search[language_id]'), 'hy');
  assert.equal(q.get('work_search[sort_column]'), 'revised_at');
});

// ---- parseBlurbDate --------------------------------------------------------
// AO3 search blurbs carry one date, `p.datetime`, as "14 Aug 2025". It is the
// only date discovery can see without fetching each work page, so the feed's
// ordering and every card's date line depend on this parse.
test('parseBlurbDate reads AO3 blurb dates to ISO', () => {
  assert.equal(parseBlurbDate('14 Aug 2025'), '2025-08-14');
  assert.equal(parseBlurbDate('1 Jan 2026'), '2026-01-01');   // single digit day
  assert.equal(parseBlurbDate('  09 Dec 2024  '), '2024-12-09');
});

test('parseBlurbDate accepts full month names', () => {
  assert.equal(parseBlurbDate('3 September 2025'), '2025-09-03');
});

test('parseBlurbDate returns empty for anything it does not recognise', () => {
  // Empty means "no date" — the row stores null and sorts last, rather than
  // silently getting a wrong date that would reorder the whole feed.
  assert.equal(parseBlurbDate(''), '');
  assert.equal(parseBlurbDate(null), '');
  assert.equal(parseBlurbDate('yesterday'), '');
  assert.equal(parseBlurbDate('14 Foo 2025'), '');
  assert.equal(parseBlurbDate('2025-08-14'), '');
});

// ---- the phone's AO3 manners -------------------------------------------------
import { ao3GateDelay, ao3CooldownLeft, minutesLabel, AO3_PAGE_GAP_MS, AO3_COOLDOWN_MS } from './ao3-util.js';

test('AO3 requests start at least the gap apart', () => {
  assert.equal(ao3GateDelay(0, AO3_PAGE_GAP_MS, 1000), 0, 'first request goes at once');
  assert.equal(ao3GateDelay(10_000, AO3_PAGE_GAP_MS, 11_000), 5_000);
  assert.equal(ao3GateDelay(10_000, AO3_PAGE_GAP_MS, 16_000), 0);
  assert.equal(ao3GateDelay(10_000, AO3_PAGE_GAP_MS, 99_000), 0);
});

test('a 429 cooldown counts down to nothing', () => {
  const until = 1_000_000 + AO3_COOLDOWN_MS;
  assert.equal(ao3CooldownLeft(until, 1_000_000), AO3_COOLDOWN_MS);
  assert.equal(ao3CooldownLeft(until, until), 0);
  assert.equal(ao3CooldownLeft(0, 5), 0);
  assert.equal(minutesLabel(AO3_COOLDOWN_MS), 'about 15 minutes');
  assert.equal(minutesLabel(61_000), 'about 2 minutes');
  assert.equal(minutesLabel(1), 'about a minute');
});

test('searchUrl narrows by completion and language on the AO3 side', () => {
  const u = new URL(searchUrl(['Shane Hollander/Ilya Rozanov'], ['Cover Art'], 3, { complete: 'T', language: 'en' }));
  assert.equal(u.searchParams.get('work_search[complete]'), 'T');
  assert.equal(u.searchParams.get('work_search[language_id]'), 'en');
  assert.equal(u.searchParams.get('page'), '3');
  const plain = new URL(searchUrl(['fluff'], [], 1, { complete: 'x' }));
  assert.equal(plain.searchParams.has('work_search[complete]'), false);
  assert.equal(plain.searchParams.has('work_search[language_id]'), false);
});
