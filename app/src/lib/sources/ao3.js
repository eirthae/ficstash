import { fetchHtml, fetchJson, fetchImageDataUri, isDenied } from '../fetch.js';

// On-device AO3 source — the JS port of the worker's ao3.py, run on the PHONE.
// AO3 Cloudflare-525s our datacenter IPs (Supabase, the GitHub Actions worker) but
// answers a residential device, so doing the AO3 fetch here (native HTTP, no login)
// is what makes discovery + downloads actually work. Supabase stays the cloud
// store; this module just produces the data to write into it.
//
//   searchTags / parseSearchResults  → tag discovery (one search page → ~20 blurbs)
//   fetchWork / parseWork            → a full work + every chapter (one request)
//   seriesWorks                      → a series' work ids in order
//   autocompleteTag                  → the tag picker's live suggestions
// Adapted from sister app BookStash (docs/tag-discovery-and-fetch.md).

// Pure URL / id / stat helpers live in ao3-util.js (node-testable, no native HTTP
// import); re-export them so existing importers keep getting them from './ao3.js'.
export {
  AO3_HOST, isAo3Url, workIdFromUrl, fullWorkUrl, workUrl, parseChapterStat, searchUrl,
  parseBlurbDate,
} from './ao3-util.js';
import {
  AO3_HOST, workIdFromUrl, fullWorkUrl, workUrl, parseChapterStat, searchUrl, languageSearchUrl,
  parseBlurbDate,
} from './ao3-util.js';

const clean = (s) => String(s || '').replace(/\s+/g, ' ').trim();
const wordCount = (s) => (String(s || '').trim().match(/\S+/g) || []).length;

// Clean a chapter body: drop AO3's invisible "Chapter Text"/"Notes" landmark
// headings, then return its inner HTML + a word count (landmark excluded).
function cleanBody(bodyEl) {
  if (!bodyEl) return { html: '', words: 0 };
  const node = bodyEl.cloneNode(true);
  node.querySelectorAll('.landmark').forEach((e) => e.remove());
  return { html: (node.innerHTML || '').trim(), words: wordCount(node.textContent) };
}

// Pure parser: a full-work AO3 HTML page → { ...meta, chaptersData[] } | { restricted }.
// `restricted` means a logged-out guest can't read it (members-only) — the caller
// shows a "read on AO3" label, exactly like the worker.
export function parseWork(html, id = '') {
  const doc = new DOMParser().parseFromString(String(html || ''), 'text/html');

  const title = clean(text(doc, 'h2.title.heading'));
  if (!title) {
    if (doc.querySelector('form[action*="/users/login"]') || /This work is only available to/i.test(html)) {
      return { restricted: true };
    }
    throw new Error('Not an AO3 work page');
  }

  const authors = [...doc.querySelectorAll('h3.byline.heading a[rel="author"]')].map((a) => clean(a.textContent)).filter(Boolean);
  const author = authors.length ? authors.join(', ') : (clean(text(doc, 'h3.byline.heading')) || 'Anonymous');

  const fandoms = tagTexts(doc, 'dd.fandom.tags a.tag');
  const tags = [
    ...tagTexts(doc, 'dd.relationship.tags a.tag').map((t) => ({ t, k: 'relationship' })),
    ...tagTexts(doc, 'dd.character.tags a.tag').map((t) => ({ t, k: 'character' })),
    ...tagTexts(doc, 'dd.freeform.tags a.tag').map((t) => ({ t, k: 'freeform' })),
  ];

  const summary = clean(text(doc, '.summary.module blockquote.userstuff') || text(doc, '.summary .userstuff'));
  const language = clean(text(doc, 'dd.language')) || 'English';
  const statWords = parseInt((text(doc, 'dd.words') || '').replace(/[^\d]/g, ''), 10) || 0;
  const chStat = parseChapterStat(text(doc, 'dd.chapters'));

  // Series (primary): "Part N of <a href="/series/ID">N</a> ... <a>Name</a>".
  // Two links point at the series — the part number and the name; we want the
  // name (the one that isn't just digits), and read the part from "Part N".
  let series = '', seriesIndex = null, ao3SeriesId = '';
  const seriesLinks = [...doc.querySelectorAll('dd.series a[href*="/series/"], .series .position a[href*="/series/"]')];
  if (seriesLinks.length) {
    const nameLink = seriesLinks.find((a) => !/^\d+$/.test(clean(a.textContent))) || seriesLinks[seriesLinks.length - 1];
    ao3SeriesId = (nameLink.getAttribute('href').match(/\/series\/(\d+)/) || [])[1] || '';
    series = clean(nameLink.textContent);
    const pm = clean((nameLink.closest('.position') || nameLink.parentElement || nameLink).textContent).match(/Part\s+(\d+)/i);
    if (pm) seriesIndex = parseInt(pm[1], 10);
  }

  // Chapters. Full-work view nests each chapter in div.chapter; a oneshot has a
  // single #chapters .userstuff with no chapter wrapper.
  const chapters = [];
  const chapterEls = [...doc.querySelectorAll('#chapters > div.chapter, div.chapter[id^="chapter-"]')];
  if (chapterEls.length) {
    chapterEls.forEach((ch, i) => {
      const t = clean(text(ch, '.chapter.preface .title') || text(ch, 'h3.title')) || `Chapter ${i + 1}`;
      const body = ch.querySelector('.userstuff[role="article"]') || ch.querySelector('div.userstuff');
      const b = cleanBody(body);
      chapters.push({ n: i + 1, title: t, content: b.html, words: b.words });
    });
  } else {
    const chaptersEl = doc.querySelector('#chapters');
    const body = (chaptersEl && (chaptersEl.querySelector('.userstuff') || (chaptersEl.classList.contains('userstuff') ? chaptersEl : null)))
      || doc.querySelector('#workskin .userstuff');
    const b = cleanBody(body);
    chapters.push({ n: 1, title, content: b.html, words: b.words });
  }

  // The AO3 "work skin": the <style> block scoped to #workskin that turns classed
  // divs into chat bubbles / texting UIs. Captured verbatim (capped); the reader
  // sanitizes + applies it. Without this, chat/texting fics render as plain text.
  let workSkin = '';
  for (const st of doc.querySelectorAll('style')) {
    const css = st.textContent || '';
    if (css.includes('#workskin')) { workSkin = css.trim().slice(0, 20000); break; }
  }

  return {
    source: 'ao3',
    sourceId: String(id || ''),
    title,
    author,
    authors,
    fandom: fandoms.join(', '),
    fandoms,
    summary,
    tags,
    language,
    words: statWords || chapters.reduce((s, c) => s + c.words, 0),
    chapters: chapters.length,
    chaptersTotal: chStat.total,
    status: chStat.status,
    series,
    seriesIndex,
    ao3SeriesId,
    url: workUrl(id),
    workSkin,
    chaptersData: chapters,
  };
}

// Inline a work's remote images as data: URIs so they render offline (the reader
// swaps any remaining remote <img> for a placeholder — the "📷 image" the worker
// avoided by inlining at capture). Fetched on-device (residential IP). Capped for
// size/politeness; a failed/oversized image is left remote (→ placeholder), so
// this only ever improves on the current behaviour. Mutates chaptersData.
async function inlineChapterImages(parsed) {
  // Image inlining is the #1 DB-storage driver (see docs/supabase-storage.md), so
  // the caps are small: only tiny decorative images (emoji/icons) get inlined;
  // anything bigger is left remote → the reader shows its placeholder. MAX_IMAGE is
  // a base64-length cap (~50 KB raw ≈ 68 KB base64).
  const MAX_IMAGES = 40;
  const MAX_IMAGE = 68_000;    // per-image base64 length cap (skip bigger)
  const MAX_TOTAL = 400_000;   // total inlined base64 budget across the whole work
  let count = 0, total = 0;
  for (const ch of parsed.chaptersData || []) {
    if (!ch || !ch.content || !/<img/i.test(ch.content) || count >= MAX_IMAGES) continue;
    const doc = new DOMParser().parseFromString(ch.content, 'text/html');
    let changed = false;
    for (const img of doc.querySelectorAll('img')) {
      if (count >= MAX_IMAGES || total >= MAX_TOTAL) break;
      const src = (img.getAttribute('src') || '').trim();
      if (!src || /^data:/i.test(src) || !/^https?:\/\//i.test(src)) continue;
      const uri = await fetchImageDataUri(src);
      if (uri && uri.length <= MAX_IMAGE && (total + uri.length) <= MAX_TOTAL) {
        img.setAttribute('src', uri);
        img.removeAttribute('srcset');
        img.removeAttribute('loading');
        img.removeAttribute('referrerpolicy');
        total += uri.length; count += 1; changed = true;
      }
    }
    if (changed) ch.content = doc.body.innerHTML;
  }
}

// Fetch + parse one AO3 work by id, on-device. Returns the parsed work (with
// .chaptersData) or { restricted: true }.
export async function fetchWork(id) {
  const wid = String(id || '').match(/\d+/)?.[0] || workIdFromUrl(id);
  if (!wid) throw new Error('No AO3 work id');
  const r = await fetchHtml(fullWorkUrl(wid));
  if (/\/users\/login/i.test(r.url || '') && /restricted=true/i.test(r.url || '')) return { restricted: true };
  if (!r.html || r.status >= 400) throw new Error(`AO3 HTTP ${r.status || '?'}`);
  const parsed = parseWork(r.html, wid);
  if (!parsed.restricted) await inlineChapterImages(parsed); // remote imgs → data: URIs
  return parsed;
}

// ---- series enumeration (Download all / Follow series) ----------------------
const _sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Pure parser: an AO3 /series/<id> page → [{ id, title }] in series order.
export function parseSeriesWorkIds(html) {
  const doc = new DOMParser().parseFromString(String(html || ''), 'text/html');
  const ul = doc.querySelector('ul.series.work.index.group') || doc.querySelector('ul.work.index.group') || doc;
  const out = [];
  const seen = new Set();
  for (const a of ul.querySelectorAll('li h4.heading a[href^="/works/"], li .heading a[href^="/works/"]')) {
    const id = (a.getAttribute('href').match(/\/works\/(\d+)/) || [])[1];
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push({ id, title: clean(a.textContent) });
  }
  return out;
}

// All work ids in a series, in order (paginated, polite). On-device.
export async function seriesWorks(seriesId, maxPages = 10) {
  const sid = String(seriesId || '').match(/\d+/)?.[0];
  if (!sid) return [];
  const out = [];
  const seen = new Set();
  for (let page = 1; page <= maxPages; page += 1) {
    let r;
    try { r = await fetchHtml(`https://${AO3_HOST}/series/${sid}?page=${page}`); } catch (e) { break; }
    if (!r || r.status >= 400 || !r.html) break;
    const rows = parseSeriesWorkIds(r.html);
    if (!rows.length) break;
    let added = 0;
    for (const w of rows) { if (!seen.has(w.id)) { seen.add(w.id); out.push(w); added += 1; } }
    if (added === 0 || rows.length < 20) break; // same page again / short last page
    await _sleep(1500);
  }
  return out;
}

// ---- tag search (Discover / tag tracking) ----------------------------------
// AO3's works search ANDs the tags in `other_tag_names` and subtracts
// `excluded_tag_names`, newest-first. We read the public results page and parse
// each work blurb — the on-device version of the worker's search_group. The URL
// builders (searchUrl / languageSearchUrl) live in ao3-util.js.

// Pure parser: an AO3 works-search/listing page → [{ source, sourceId, title,
// author, fandom, summary, tags[], language, words, status, chaptersTotal, url }].
export function parseSearchResults(html) {
  const doc = new DOMParser().parseFromString(String(html || ''), 'text/html');
  const out = [];
  for (const li of doc.querySelectorAll('li.work.blurb, li.blurb.work, li[id^="work_"]')) {
    const titleA = li.querySelector('.heading a[href^="/works/"]');
    if (!titleA) continue;
    const id = (titleA.getAttribute('href').match(/\/works\/(\d+)/) || [])[1];
    if (!id) continue;
    const author = clean(text(li, '.heading a[rel="author"]')) || 'Anonymous';
    const fandoms = tagTexts(li, '.fandoms a.tag');
    const tags = [
      ...tagTexts(li, 'ul.tags li.relationships a.tag').map((t) => ({ t, k: 'relationship' })),
      ...tagTexts(li, 'ul.tags li.characters a.tag').map((t) => ({ t, k: 'character' })),
      ...tagTexts(li, 'ul.tags li.freeforms a.tag').map((t) => ({ t, k: 'freeform' })),
    ];
    const chStat = parseChapterStat(text(li, 'dd.chapters'));
    out.push({
      source: 'ao3', sourceId: id,
      title: clean(titleA.textContent) || 'Untitled',
      author,
      fandom: fandoms.join(', '),
      summary: clean(text(li, 'blockquote.summary, blockquote.userstuff.summary')),
      tags,
      language: clean(text(li, 'dd.language')) || 'English',
      words: parseInt((text(li, 'dd.words') || '').replace(/[^\d]/g, ''), 10) || 0,
      status: chStat.status,
      // The posted chapter count, not just the total. Omitting it is what broke
      // on-device discovery for four months: matchRow turned the missing value
      // into an explicit null, tag_matches.chapters is NOT NULL, and so every
      // upsert the app ever attempted was rejected — silently, because the
      // caller reported it as "couldn't save" at most, and usually as nothing.
      chapters: chStat.chapters,
      chaptersTotal: chStat.total,
      // The blurb's one date — what the discovery feed sorts and shows. Without
      // it every match fell back to "when we happened to insert the row", which
      // on a first tag seed is one big tie, so the feed order looked random.
      updated: parseBlurbDate(text(li, 'p.datetime')),
      url: workUrl(id),
    });
  }
  return out;
}

// Search AO3 by tags on-device (one page). Empty/parse-fail → [].
// How a PATIENT search waits AO3 out. The important number here is the TIMEOUT,
// not the retries.
//
// AO3's /works/search is the first thing to go when the Archive is under load,
// and the failure isn't a flat refusal — the origin just gets very slow and
// Cloudflare 525s whatever it can't serve in time. Measured 2026-10-22 from a
// residential connection: a tag search returned HTTP 200 after 36.3 seconds, and
// the login page after 15.4. Those are successes. The app threw them away,
// because CapacitorHttp's default read timeout is 10 seconds — so every slow
// answer was cut off and reported as "AO3 didn't answer". No amount of retrying
// could fix that; the request never got to finish.
//
// 45s is chosen to cover the slowest success actually observed with headroom.
// The retry ladder is the secondary half: it rides out the 525 spells, and
// spacing attempts seconds apart rather than 150ms apart is also the only polite
// thing to send a volunteer-run site that is visibly struggling.
//
// Only foreground syncs the user tapped are patient. Creating a group, editing
// one, and the background sweep stay quick and fail quietly — somebody is
// watching a screen for those to come back.
const PATIENT_TIMEOUT_MS = 45000;
const PATIENT_WAITS = [2500, 6000, 15000];
const PATIENT_BUDGET_MS = 110000;
// The error a search throws when AO3 could not be read. `denied` marks the case
// where AO3 answered with a deliberate refusal (its robot check) rather than
// failing to answer — callers use it to stop at once instead of retrying or
// handing the same doomed request to the worker.
function unavailable(r) {
  const e = new Error(`AO3 unavailable (status ${r ? r.status : 'no response'})`);
  e.status = r ? r.status : 0;
  e.denied = !!r && isDenied(r.status);
  // 429: AO3 is up and rationing searches. Since its 2026 outage it does this
  // to anything that searches in quick succession — an all-time walk above all.
  e.rateLimited = !!r && r.status === 429;
  // Nothing was sent: the phone is still waiting out a 429 from earlier.
  e.cooldown = !!r && !!r.cooldown;
  return e;
}

const retryPolicy = (patient) => (patient
  ? { attempts: 4, waits: PATIENT_WAITS, budgetMs: PATIENT_BUDGET_MS, timeoutMs: PATIENT_TIMEOUT_MS }
  : { attempts: 4 });

export async function searchTags(include, exclude = [], page = 1, { patient = false, complete, language } = {}) {
  const inc = (include || []).map((t) => String(t).trim()).filter(Boolean);
  if (!inc.length) return [];
  // THROWS when AO3 could not be read, and returns [] only when AO3 genuinely
  // answered with no works. They used to be indistinguishable — both came back
  // as [] — so a Cloudflare 525 looked exactly like "this tag has nothing", and
  // the caller then stamped the group as checked. That turned a brand-new
  // group's all-time back-catalogue seed into a one-day incremental window, and
  // the tag stayed empty for good.
  const r = await fetchHtml(searchUrl(inc, exclude, page, { complete, language }), retryPolicy(patient));
  if (!r || r.status !== 200) {
    throw unavailable(r);
  }
  return parseSearchResults(r.html);
}

// Browse a whole AO3 language (newest first) — for "Browse by language" groups.
export async function searchLanguage(code, page = 1, { patient = false } = {}) {
  if (!code) return [];
  // Throws on an unreadable AO3, [] only on a genuine empty result — see searchTags.
  const r = await fetchHtml(languageSearchUrl(code, page), retryPolicy(patient));
  if (!r || r.status !== 200) {
    throw unavailable(r);
  }
  return parseSearchResults(r.html);
}

// AO3 tag autocomplete (the JSON endpoint), for the tracker's tag picker.
const namesFrom = (arr) => arr
  .map((d) => (typeof d === 'string' ? d : ((d && (d.name ?? d.id)) || '')))
  .filter(Boolean);

export async function autocompleteTag(term) {
  const q = String(term || '').trim();
  if (q.length < 2) return [];
  // AO3 returns a JSON array [{ id, name }, …] at /autocomplete/tag?term=…
  const url = `https://${AO3_HOST}/autocomplete/tag?term=${encodeURIComponent(q)}`;
  const r = await fetchJson(url);
  if (!r || r.status < 200 || r.status >= 300) {
    throw new Error(`AO3 ${r ? r.status : '?'} @ ${(r && r.url) || url}`);
  }
  if (!Array.isArray(r.data)) {
    throw new Error(`AO3 non-JSON @ ${r.url || url}`);
  }
  return namesFrom(r.data);
}

// ---- small DOM helpers -----------------------------------------------------
function text(root, sel) {
  const el = root.querySelector(sel);
  return el ? el.textContent : '';
}
function tagTexts(root, sel) {
  return [...root.querySelectorAll(sel)].map((a) => clean(a.textContent)).filter(Boolean);
}
