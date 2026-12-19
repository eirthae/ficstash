// Pure AO3 URL / id / stat helpers — no DOM, no native HTTP, so node --test can
// cover them directly (ao3.js imports fetch.js → @capacitor/core, which bare Node
// can't resolve). ao3.js imports + re-exports these.

export const AO3_HOST = 'archiveofourown.org';

export function isAo3Url(url) {
  return /(^|[/.@])archiveofourown\.org/i.test(String(url || ''));
}

// Work id from any AO3 work URL (incl. /collections/x/works/123, /chapters/...).
export function workIdFromUrl(url) {
  const m = String(url || '').match(/\/works\/(\d+)/);
  return m ? m[1] : '';
}

// The "entire work on one page" URL with the adult-content gate pre-consented,
// so a single fetch returns every chapter (and age-gated works don't bounce).
export function fullWorkUrl(id) {
  return `https://${AO3_HOST}/works/${id}?view_full_work=true&view_adult=true`;
}

export function workUrl(id) {
  return `https://${AO3_HOST}/works/${id}`;
}

// "5/12" → ongoing, "12/12" → complete, "3/?" → ongoing. AO3's chapters stat.
export function parseChapterStat(text) {
  const m = String(text || '').replace(/,/g, '').match(/(\d+)\s*\/\s*(\d+|\?)/);
  if (!m) return { chapters: 0, total: null, status: 'ongoing' };
  const have = parseInt(m[1], 10);
  const total = m[2] === '?' ? null : parseInt(m[2], 10);
  return { chapters: have, total, status: total != null && have >= total ? 'complete' : 'ongoing' };
}

// AO3 search blurbs carry ONE date, in `p.datetime`, formatted "14 Aug 2025" —
// the work's last-updated date (its posted date for a work never revised). The
// true posted date only exists on the work page itself, so this is the cheapest
// date discovery can know, and it's what the feed sorts and displays.
// Returns an ISO date ("2025-08-14") or '' when the text isn't a date we know.
const MONTHS = {
  jan: '01', feb: '02', mar: '03', apr: '04', may: '05', jun: '06',
  jul: '07', aug: '08', sep: '09', oct: '10', nov: '11', dec: '12',
};

export function parseBlurbDate(text) {
  const m = String(text || '').trim().match(/^(\d{1,2})\s+([A-Za-z]{3,})\s+(\d{4})$/);
  if (!m) return '';
  const mm = MONTHS[m[2].slice(0, 3).toLowerCase()];
  if (!mm) return '';
  const day = m[1].padStart(2, '0');
  if (Number(day) < 1 || Number(day) > 31) return '';
  return `${m[3]}-${mm}-${day}`;
}

// We ask AO3 to sort by revised_at (Date Updated), which is the same date the
// blurb shows and the same one the discovery feed orders by. Sorting by
// created_at (Date Posted) instead meant AO3 paginated by one date while we
// displayed by another: when a tag had more results than we fetch, which works
// we kept was decided by posted date, but the top of the feed was then whichever
// of them happened to be updated most recently. Same order end to end now.
const SORT_BY_UPDATED = 'revised_at';

// AO3 works-search URL: AND the include tags (other_tag_names), subtract the
// excludes (excluded_tag_names), most-recently-updated first.
// `complete` ('T' complete only / 'F' ongoing only) and `language` (AO3's
// language_id) narrow the search on AO3's side. Without them a "Complete works,
// English" group fetched every work and threw most of each 20-work page away on
// the phone: for the Shane/Ilya group that meant AO3 listing ~2,000 matching
// works a month while the walk spent its page budget on the ones it then
// dropped.
export function searchUrl(include, exclude = [], page = 1, { complete, language } = {}) {
  const p = new URLSearchParams();
  p.set('work_search[other_tag_names]', (include || []).join(','));
  if ((exclude || []).length) p.set('work_search[excluded_tag_names]', exclude.join(','));
  if (complete === 'T' || complete === 'F') p.set('work_search[complete]', complete);
  if (language) p.set('work_search[language_id]', String(language));
  p.set('work_search[sort_column]', SORT_BY_UPDATED);
  if (page > 1) p.set('page', String(page));
  return `https://${AO3_HOST}/works/search?${p.toString()}`;
}

// AO3 works-search URL for a whole language ("Browse by language").
export function languageSearchUrl(code, page = 1) {
  const p = new URLSearchParams();
  p.set('work_search[language_id]', String(code));
  p.set('work_search[sort_column]', SORT_BY_UPDATED);
  if (page > 1) p.set('page', String(page));
  return `https://${AO3_HOST}/works/search?${p.toString()}`;
}

// ---- the phone's AO3 manners -------------------------------------------------
//
// AO3 counts requests per internet connection and answers "429 / Retry later"
// when one sends too many; it doesn't publish the limit. The phone shares your
// home connection with your own AO3 browsing, and the app used to space some AO3
// requests 1.5s apart, retry failures four times in half a second, and go
// straight back after a 429. Every AO3 request now waits its turn here instead.

// Minimum gap between the START of any two AO3 requests from this device: 6s
// for pages (the worker's rule, ~10 a minute), shorter for the tag picker's
// tiny autocomplete lookups so typing still feels live.
export const AO3_PAGE_GAP_MS = 6000;
export const AO3_LOOKUP_GAP_MS = 1500;
// After a 429, nothing goes to AO3 for this long. AO3's own advice after a
// "Retry later" (for comments) is to wait about 15 minutes.
export const AO3_COOLDOWN_MS = 15 * 60 * 1000;

// How long to wait before the next AO3 request may start (0 = go now).
export function ao3GateDelay(lastStartAt, minGapMs, now) {
  if (!lastStartAt) return 0;
  return Math.max(0, lastStartAt + minGapMs - now);
}

// How long a 429 cooldown has left (0 = none).
export function ao3CooldownLeft(until, now) {
  return until && until > now ? until - now : 0;
}

// "about 12 minutes" / "about a minute" for a cooldown, rounded up.
export function minutesLabel(ms) {
  const m = Math.max(1, Math.ceil(ms / 60000));
  return m === 1 ? 'about a minute' : `about ${m} minutes`;
}
