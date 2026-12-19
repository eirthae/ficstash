import { supabase, hasSupabase } from './supabase.js';
import { hashStr, COVER_PALETTES } from '../data/sample.js';
import { fetchJson } from './fetch.js';
import { discoverGroup, enqueueSave, forgetWalks } from './ondevice.js';
import { markOwned } from './ondevice-pure.js';
import { matchesToDropOnEdit } from './shelving.js';
import { kickSave } from './sync.js';

// ============================================================================
// Tracked tag groups — the one part of the app that writes to Supabase.
// A "group" is one or more AO3 tags tracked together (match_mode 'all' = a work
// must carry EVERY tag; 'any' = at least one). tracked_groups is anon-writable;
// tag_matches is filled by the worker and the app only reads it (plus flipping
// the per-match "seen" flag to clear the fresh badges).
// ============================================================================

function paletteIndexFor(seed) {
  return hashStr(seed || '') % COVER_PALETTES.length;
}

// tracked_groups row → TagTile shape, with live counts folded in.
function mapGroup(g, counts = { total: 0, fresh: 0 }) {
  const tags = Array.isArray(g.tags) ? g.tags : [];
  const excludedTags = Array.isArray(g.excluded_tags) ? g.excluded_tags : [];
  const names = tags.map((t) => t.name).filter(Boolean);
  const name = g.label || names.join(' + ') || 'Untitled group';
  // A "Browse by language" group is a single tag with kind 'language' whose id
  // is AO3's language_id code; the worker searches it by language, not by tags.
  const langTag = tags.find((t) => t.kind === 'language');
  const kind = langTag ? 'language' : tags.length === 1 ? tags[0].kind || 'freeform' : 'group';
  return {
    id: g.id,
    name,
    label: g.label || '',
    source: g.source || 'ao3',
    tags,
    names,
    excludedTags,
    excludedNames: excludedTags.map((t) => t.name).filter(Boolean),
    matchMode: g.match_mode || 'all',
    status: g.status || 'all', // 'all' | 'ongoing' | 'complete' (completion filter)
    kind,
    language: langTag ? langTag.id || langTag.name : null,
    count: counts.total,
    fresh: counts.fresh,
    palette: g.palette ?? 0,
  };
}

// tag_matches row → the "work" shape SuggestionCard expects.
function mapMatch(row) {
  return {
    id: row.id,
    matchId: row.id,
    source: row.source,
    sourceWorkId: row.source_work_id,
    // null once the tag group that surfaced it was deleted — the row survives in
    // the Later stash, but it has no feed to be sent back to.
    groupId: row.group_id ?? null,
    title: row.title,
    author: row.author,
    fandom: row.fandom,
    summary: row.summary,
    tags: Array.isArray(row.tags) ? row.tags : [],
    words: row.words,
    chapters: row.chapters,
    status: row.status,
    // AO3's blurb date (last updated). Null on rows discovered before we started
    // capturing it — they sort last and simply show no date until re-discovered.
    sourceUpdated: row.source_updated || null,
    palette: row.palette,
    seen: row.seen,
    fresh: !row.seen,
    wanted: !!row.wanted,
    saved: !!row.saved,
    dismissed: !!row.dismissed,
    later: !!row.later,
    failed: !!row.failed,
    failReason: row.fail_reason || '',
  };
}

// "Save to library" = download the work NOW, on-device (residential IP), and
// store it in Supabase. We still set wanted=true first so the worker remains a
// fallback (and handles non-AO3 sources) if the on-device fetch misses.
export async function requestSave(matchId) {
  if (!hasSupabase) return;
  // maybeSingle (not single): an update that matches no row must NOT throw — the
  // old requestSave was a silent no-op there, and a throw would make a save fail
  // silently ("not appearing"). null data → fall through to the worker kick.
  const { data, error } = await supabase
    .from('tag_matches')
    .update({ wanted: true, seen: true })
    .eq('id', matchId)
    .select('source, source_work_id')
    .maybeSingle();
  if (error) throw error;
  const src = data && data.source;
  if (data && data.source_work_id && (src === 'ao3' || src === 'scribblehub')) {
    // Queue for serial, spaced ON-DEVICE download (residential IP) — NOT a direct
    // fetch. Both AO3 and Scribble Hub Cloudflare-403 the worker's datacenter IP
    // but answer the phone; the queue also stops rapid saves from throttling
    // each other (only the first used to persist).
    enqueueSave(data.source_work_id, src);
  } else {
    kickSave().catch(() => {}); // Royal Road / Books / unresolved → worker
  }
}

// When the worker last searched a group successfully (mark_group_checked only
// runs after a search that worked). Compared before/after a one-group run to
// tell "searched, nothing new" from "the site refused the search" — the run
// itself reports success either way.
export async function fetchGroupLastChecked(groupId) {
  if (!hasSupabase) return null;
  const { data } = await supabase.from('tracked_groups').select('last_checked').eq('id', groupId).maybeSingle();
  return (data && data.last_checked) || null;
}

export async function fetchTrackedGroups() {
  if (!hasSupabase) return null; // not configured → caller falls back to sample
  const { data: groups, error } = await supabase
    .from('tracked_groups')
    .select('*')
    .order('created_at', { ascending: true });
  if (error) throw error;

  // Tally total/fresh matches per group. The tally must match what opening the
  // group actually shows (see fetchMatches): dismissed (hidden), saved (already in
  // the library) and later (Later stash) matches drop out of the feed, so they
  // don't count here — otherwise a tile reads "12 tracked" but opens to 2.
  //
  // Server-side COUNT per group (head:true → NO rows transferred), run in parallel.
  // The old approach paged EVERY tag_matches row to count client-side, which got
  // slow once romance.io discovery started adding thousands of book matches — a big
  // library meant dozens of 1000-row round-trips on every Discover open.
  const inFeed = (q) => q.eq('dismissed', false).eq('saved', false).eq('later', false).eq('failed', false);
  const headCount = () => supabase.from('tag_matches').select('id', { count: 'exact', head: true });
  const counts = {};
  await Promise.all((groups || []).map(async (g) => {
    const [tot, fr] = await Promise.all([
      inFeed(headCount().eq('group_id', g.id)),
      inFeed(headCount().eq('group_id', g.id)).eq('seen', false),
    ]);
    if (tot.error) throw tot.error;
    if (fr.error) throw fr.error;
    counts[g.id] = { total: tot.count || 0, fresh: fr.count || 0 };
  }));
  return (groups || []).map((g) => mapGroup(g, counts[g.id]));
}

export async function createGroup({ label = '', tags, excludedTags = [], matchMode = 'all', source = 'ao3', status = 'all' }) {
  if (!hasSupabase) throw new Error('Supabase not configured');
  const cleanTags = (list) => (list || [])
    .map((t) => ({ name: t.name, id: t.id ?? '', kind: t.kind || 'freeform' }))
    .filter((t) => t.name);
  const clean = cleanTags(tags);
  const excluded = cleanTags(excludedTags);
  if (!clean.length) throw new Error('A group needs at least one tag');
  const seed = label || clean.map((t) => t.name).join(' + ');
  const { data, error } = await supabase
    .from('tracked_groups')
    .insert({
      label,
      source,
      tags: clean,
      excluded_tags: excluded,
      match_mode: matchMode === 'any' ? 'any' : 'all',
      status: ['ongoing', 'complete'].includes(status) ? status : 'all',
      palette: paletteIndexFor(seed),
    })
    .select()
    .single();
  if (error) throw error;
  // Discover its matches now, on-device, so the new tile opens populated (the
  // BookStash "instant results" feel). Best-effort — never fail group creation.
  try { await discoverGroup(data); } catch (e) { /* discovery is best-effort */ }
  return mapGroup(data);
}

// Start a "Browse by language" group: one kind:'language' tag whose id is AO3's
// language_id code (e.g. 'hy' Armenian). The worker fills tag_matches via a
// language search, so it reuses the whole save/dismiss flow tag groups use.
export async function createLanguageGroup({ code, name, label = '' }) {
  if (!hasSupabase) throw new Error('Supabase not configured');
  if (!code) throw new Error('A language needs a code');
  const { data, error } = await supabase
    .from('tracked_groups')
    .insert({
      label: label || name || code,
      tags: [{ name: name || code, id: code, kind: 'language' }],
      match_mode: 'all',
      palette: paletteIndexFor(code),
    })
    .select()
    .single();
  if (error) throw error;
  try { await discoverGroup(data); } catch (e) { /* discovery is best-effort */ }
  return mapGroup(data);
}

// Append a tag to an existing tracked group (from a tappable tag in a fic's
// detail page). No-op if the group already carries a tag with the same name.
export async function addTagToGroup(groupId, tag) {
  if (!hasSupabase) throw new Error('Supabase not configured');
  const t = { name: tag.name, id: tag.id ?? '', kind: tag.kind || 'freeform' };
  if (!t.name) throw new Error('Tag needs a name');
  const { data, error } = await supabase
    .from('tracked_groups')
    .select('tags')
    .eq('id', groupId)
    .single();
  if (error) throw error;
  const existing = Array.isArray(data.tags) ? data.tags : [];
  if (existing.some((x) => (x.name || '').toLowerCase() === t.name.toLowerCase())) return;
  const { error: uErr } = await supabase
    .from('tracked_groups')
    .update({ tags: [...existing, t] })
    .eq('id', groupId);
  if (uErr) throw uErr;
}

export async function deleteGroup(id) {
  if (!hasSupabase) return;
  // Detach the Later stash before the group goes, or `on delete cascade` takes it
  // with the group. Setting them aside was a deliberate choice; untracking a tag
  // isn't a decision to discard them. Everything un-acted-on still cascades away.
  //
  // Any work already detached by an earlier group deletion is dropped first —
  // a partial unique index keeps the detached rows one-per-work, so the stash
  // can't list the same story twice.
  // Detaching needs migration 0028 (group_id nullable). Migrations are applied by
  // a manual workflow here, so an app build can reach a database that hasn't had
  // it yet — in that case the update fails and we fall back to the old behaviour
  // rather than refusing to delete the group at all.
  const { data: keep } = await supabase
    .from('tag_matches').select('source, source_work_id')
    .eq('group_id', id).eq('later', true);
  if (keep && keep.length) {
    for (const row of keep) {
      await supabase.from('tag_matches').delete()
        .is('group_id', null).eq('source', row.source).eq('source_work_id', row.source_work_id);
    }
    const { error: detachErr } = await supabase
      .from('tag_matches').update({ group_id: null }).eq('group_id', id).eq('later', true);
    if (detachErr) console.warn('Later stash not detached (migration 0028 pending):', detachErr.message);
  }
  const { error } = await supabase.from('tracked_groups').delete().eq('id', id);
  if (error) throw error;
}

// Edit an existing tag group: replace its tags / excludes / status / match mode,
// then RESET its discovery — drop the matches it found under the old rules and
// null `last_checked` so the worker re-seeds the back-catalogue against the new
// criteria on the next sync (a changed include/exclude set means old matches may
// no longer fit). `source` is fixed (the tag vocabularies differ per source).
export async function updateGroup(groupId, { label = '', tags, excludedTags = [], matchMode = 'all', status = 'all' }) {
  if (!hasSupabase) throw new Error('Supabase not configured');
  const cleanTags = (list) => (list || [])
    .map((t) => ({ name: t.name, id: t.id ?? '', kind: t.kind || 'freeform' }))
    .filter((t) => t.name);
  const clean = cleanTags(tags);
  if (!clean.length) throw new Error('A group needs at least one tag');
  // Read the OLD rules first, so we can tell what actually changed. Without
  // this every edit looked like a total rewrite and threw the whole group away.
  const { data: before } = await supabase
    .from('tracked_groups').select('tags,excluded_tags,match_mode,status').eq('id', groupId).maybeSingle();
  const { data, error } = await supabase
    .from('tracked_groups')
    .update({
      label,
      tags: clean,
      excluded_tags: cleanTags(excludedTags),
      match_mode: matchMode === 'any' ? 'any' : 'all',
      status: ['ongoing', 'complete'].includes(status) ? status : 'all',
      last_checked: null,
    })
    .eq('id', groupId)
    .select()
    .single();
  if (error) throw error;
  // Drop the un-reviewed suggestions found under the OLD rules — but only the
  // ones the NEW rules actually reject, and never the Later stash.
  //
  // This used to delete every match in the group on any edit, then refill by
  // calling discoverGroup, whose failures are swallowed below. For four months
  // that refill could not write a single row (`chapters: null` into a NOT NULL
  // column), so saving any edit emptied the group and left it empty. Even
  // working, the refill is ONE page (~20 works) against a delete of hundreds.
  //
  // The sharpest case: switching a group to "Complete works" deleted the
  // complete works it already had — throwing away exactly what was asked for,
  // then trying to re-fetch it.
  //
  // A status change is decidable from rows we already hold, so it needs no
  // re-fetch at all. A change to the tags themselves is not — only the source
  // can say what matches "A + B" now — so that still clears and re-seeds.
  const drop = matchesToDropOnEdit(before, { tags: clean, excludedTags: cleanTags(excludedTags), matchMode, status });
  const del = supabase.from('tag_matches').delete().eq('group_id', groupId).eq('later', false);
  if (drop.mode === 'all') { await del; await forgetWalks(groupId); } // can't judge locally — re-seed
  else if (drop.mode === 'status') await del.neq('status', drop.status); // keep what still qualifies

  // Re-discover against the new criteria, on-device, so the tile refills now.
  // Best-effort by design: it is a head start, not the source of truth. The
  // worker re-seeds all-time because last_checked was just nulled.
  try { await discoverGroup(data); } catch (e) { /* discovery is best-effort */ }
  return mapGroup(data);
}

// Mark the matches you ALREADY have in the library.
//
// tag_matches.saved is only flipped when a work is saved through discovery
// (the app's save path and the worker's Pass 2). A work that reached the library
// any other way — an AO3 bookmark sync, a pasted link, a series "download all" —
// leaves every tag_matches row for it untouched, so it keeps surfacing as a
// suggestion. Popular tags overlap heavily, so the same fic reappears under
// several tracked tags with no sign you already own it.
//
// Rather than back-filling the flag (which would hide these outright), we check
// at read time and label them: you still see the overlap, you just know not to
// save it again — and can jump straight to your copy.
//
// One extra query per group open, keyed on (source, source_work_id) because ids
// are only unique WITHIN a source. Hidden (removed) works don't count as owned.
export async function annotateInLibrary(matches) {
  if (!hasSupabase || !matches || !matches.length) return matches || [];
  const ids = [...new Set(matches.map((m) => String(m.sourceWorkId)).filter(Boolean))];
  if (!ids.length) return matches;

  const rows = [];
  const CHUNK = 200; // keep the PostgREST query string a sane length
  for (let i = 0; i < ids.length; i += CHUNK) {
    const { data, error } = await supabase
      .from('works')
      .select('id, source, source_work_id')
      .eq('hidden', false)
      .in('source_work_id', ids.slice(i, i + CHUNK));
    if (error) return matches; // best-effort: an unlabelled feed beats no feed
    rows.push(...(data || []));
  }
  return markOwned(matches, rows);
}

// Every match still waiting in a group — the whole backlog, not one page of it.
//
// Supabase returns at most 1,000 rows per request, and this used to make one
// request. A group past 1,000 (one all-time walk adds up to 500) would have
// shown its first 1,000 forever, with the rest unreachable and the screen's
// count stuck at 1,000. So it pages until a short page says it has everything.
// The id tiebreaker keeps the pages from overlapping or skipping rows.
const MATCH_PAGE = 1000;
export async function fetchMatches(groupId) {
  if (!hasSupabase) return null;
  const rows = [];
  for (let from = 0; ; from += MATCH_PAGE) {
    const { data, error } = await supabase
      .from('tag_matches')
      .select('*')
      .eq('group_id', groupId)
      .eq('dismissed', false)
      .eq('saved', false)
      .eq('later', false)
      .eq('failed', false)
      // Newest work first — by the work's OWN date, not when we inserted the
      // row. first_seen_at only breaks ties (and carries rows discovered before
      // we captured a date); on a first tag seed every row shares that
      // timestamp, so ordering by it alone made the feed look shuffled.
      .order('source_updated', { ascending: false, nullsFirst: false })
      .order('first_seen_at', { ascending: false })
      .order('id', { ascending: true })
      .range(from, from + MATCH_PAGE - 1);
    if (error) throw error;
    rows.push(...(data || []));
    if (!data || data.length < MATCH_PAGE) break;
  }
  return annotateInLibrary(rows.map(mapMatch));
}

// Swipe LEFT = "Later": keep the match's blurb/tags but don't download it. It
// drops out of the group feed and What's New and shows up in the Later stash,
// where the user can still Save it, dismiss it, or put it back.
export async function markLater(matchId) {
  if (!hasSupabase) return;
  const { error } = await supabase
    .from('tag_matches')
    .update({ later: true, seen: true })
    .eq('id', matchId);
  if (error) throw error;
}

// Take a match back out of the Later stash (returns it to its group feed).
//
// A row detached by a deleted group has no feed to return to — clearing `later`
// would leave it invisible and un-actionable forever, so it's removed instead.
// The screen labels that button "Remove" for those, so nothing is a surprise.
export async function unmarkLater(matchId) {
  if (!hasSupabase) return;
  const { data } = await supabase
    .from('tag_matches').select('group_id').eq('id', matchId).maybeSingle();
  if (data && data.group_id == null) {
    const { error: delErr } = await supabase.from('tag_matches').delete().eq('id', matchId);
    if (delErr) throw delErr;
    return;
  }
  const { error } = await supabase
    .from('tag_matches')
    .update({ later: false })
    .eq('id', matchId);
  if (error) throw error;
}

// Counts for the Later + Failed stash buttons on Discover (head-only COUNT, no rows
// transferred). Lets the tiles read "Later · 3" / "Failed · 5" at a glance.
export async function fetchStashCounts() {
  if (!hasSupabase) return { later: 0, failed: 0 };
  const base = () => supabase.from('tag_matches').select('id', { count: 'exact', head: true }).eq('saved', false).eq('dismissed', false);
  const [later, failedMatches, failedLinks] = await Promise.all([
    base().eq('later', true),
    base().eq('failed', true),
    supabase.from('requested_urls').select('id', { count: 'exact', head: true }).in('status', ['error', 'restricted']),
  ]);
  return { later: later.count || 0, failed: (failedMatches.count || 0) + (failedLinks.count || 0) };
}

// Everything in the Failed stash: a save that failed definitively (removed at the
// source, or members-only), not since dismissed or somehow saved.
export async function fetchFailedMatches() {
  if (!hasSupabase) return null;
  const { data, error } = await supabase
    .from('tag_matches')
    .select('*')
    .eq('failed', true)
    .eq('saved', false)
    .eq('dismissed', false)
    .order('first_seen_at', { ascending: false });
  if (error) throw error;
  return (data || []).map(mapMatch);
}

// Retry a failed save: clear the failed flag and re-queue it. Routing depends on
// WHY it failed (read the reason first, since the update clears it):
//   * Restricted (members-only) → the WORKER, which logs in with the AO3 account
//     (AO3_USERNAME/PASSWORD) — the on-device fetch is logged-out and can't see it.
//     The worker also then follows it for updates.
//   * Otherwise AO3 / Scribble Hub → on-device (residential IP); other sources → worker.
export async function retryMatch(matchId) {
  if (!hasSupabase) return;
  const { data: cur } = await supabase
    .from('tag_matches')
    .select('source, source_work_id, fail_reason')
    .eq('id', matchId)
    .maybeSingle();
  const { error } = await supabase
    .from('tag_matches')
    .update({ failed: false, fail_reason: null, wanted: true, seen: true })
    .eq('id', matchId);
  if (error) throw error;
  const restricted = /restricted|members-only/i.test((cur && cur.fail_reason) || '');
  const src = cur && cur.source;
  if (!restricted && cur && cur.source_work_id && (src === 'ao3' || src === 'scribblehub')) {
    enqueueSave(cur.source_work_id, src); // on-device (logged-out is fine)
  } else {
    kickSave().catch(() => {}); // restricted AO3 → worker (logged in); or worker-only source
  }
}

// Everything in the Later stash: kept (later), not yet saved, not dismissed.
export async function fetchLaterMatches() {
  if (!hasSupabase) return null;
  const { data, error } = await supabase
    .from('tag_matches')
    .select('*')
    .eq('later', true)
    .eq('saved', false)
    .eq('dismissed', false)
    .order('first_seen_at', { ascending: false });
  if (error) throw error;
  return annotateInLibrary((data || []).map(mapMatch));
}

// Flip a single match to "seen" (clears its fresh badge, e.g. on open).
export async function markMatchSeen(matchId) {
  if (!hasSupabase) return;
  const { error } = await supabase
    .from('tag_matches')
    .update({ seen: true })
    .eq('id', matchId);
  if (error) throw error;
}

// Dismiss a match — the user dropped it. HARD DELETE (not a `dismissed=true` flag):
// flagged rows kept their full metadata/summary forever and quietly filled the DB
// (see docs/supabase-storage.md), and the flag wasn't even sticking. Deleting the
// row frees the space and can't fail to "stick".
// The delete is GLOBAL: a work that also matches another tag shouldn't reappear
// there once swiped away, so we remove every row for that work (by source +
// source_work_id), not just this match id.
// (Trade-off: with no `dismissed` tombstone, a re-surfaced work could re-appear on
// a later tag search — acceptable for now; a keys-only tombstone table is the
// planned follow-up.)
export async function dismissMatch(matchId) {
  if (!hasSupabase) return;
  const { data: row } = await supabase
    .from('tag_matches').select('source,source_work_id').eq('id', matchId).maybeSingle();
  const q = supabase.from('tag_matches').delete();
  const { error } = row?.source_work_id
    ? await q.eq('source', row.source).eq('source_work_id', row.source_work_id)
    : await q.eq('id', matchId);
  if (error) throw error;
  // Remember the key so discovery never re-adds it (the row itself is now gone).
  if (row?.source_work_id) {
    try {
      await supabase.from('dismissed_matches')
        .upsert({ source: row.source, source_work_id: row.source_work_id },
          { onConflict: 'source,source_work_id', ignoreDuplicates: true });
    } catch (e) { /* tombstone is best-effort */ }
  }
}

// Mark every fresh match in a group as seen and stamp the group as viewed.
export async function markGroupSeen(groupId) {
  if (!hasSupabase) return;
  const { error } = await supabase
    .from('tag_matches')
    .update({ seen: true })
    .eq('group_id', groupId)
    .eq('seen', false);
  if (error) throw error;
  await supabase
    .from('tracked_groups')
    .update({ last_seen_at: new Date().toISOString() })
    .eq('id', groupId);
}

// Day bucket + relative time used by the What's New feed.
function dayBucket(iso) {
  if (!iso) return { day: 'This week', time: '' };
  const then = new Date(iso);
  const now = new Date();
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const diffDays = Math.floor((startOfToday - new Date(then.getFullYear(), then.getMonth(), then.getDate())) / 86400000);
  const day = diffDays <= 0 ? 'Today' : diffDays === 1 ? 'Yesterday' : 'This week';
  const secs = Math.max((now - then) / 1000, 0);
  let time;
  if (secs < 3600) time = `${Math.max(1, Math.floor(secs / 60))}m ago`;
  else if (secs < 86400) time = `${Math.floor(secs / 3600)}h ago`;
  else time = `${Math.floor(secs / 86400)}d ago`;
  return { day, time };
}

// Fresh (unseen) matches across every group, for the What's New "matches" tab.
export async function fetchNewMatches() {
  if (!hasSupabase) return null;
  const { data: groups, error: gErr } = await supabase
    .from('tracked_groups')
    .select('id,label,tags');
  if (gErr) throw gErr;
  const labelById = {};
  for (const g of groups || []) {
    const names = (Array.isArray(g.tags) ? g.tags : []).map((t) => t.name).filter(Boolean);
    labelById[g.id] = g.label || names.join(' + ') || 'Tracked tag';
  }

  const { data, error } = await supabase
    .from('tag_matches')
    .select('*')
    .eq('seen', false)
    .eq('dismissed', false)
    .eq('later', false)
    .eq('failed', false)
    .order('first_seen_at', { ascending: false });
  if (error) throw error;

  return (data || []).map((row) => {
    const { day, time } = dayBucket(row.first_seen_at);
    return {
      id: row.id,
      matchId: row.id,
      day,
      time,
      tag: labelById[row.group_id] || 'Tracked tag',
      title: row.title,
      author: row.author,
      fandom: row.fandom,
      summary: row.summary,
      tags: Array.isArray(row.tags) ? row.tags : [],
      words: row.words,
      chapters: row.chapters,
      status: row.status,
      palette: row.palette,
      sourceWorkId: row.source_work_id,
      wanted: !!row.wanted,
      saved: !!row.saved,
    };
  });
}

// The "New chapters" feed: chapters the refresh pass appended to ongoing works
// you already had offline. These are real, downloaded chapters (so they open
// immediately), joined with their work for the reader. Newest-first.
export async function fetchNewChapters() {
  if (!hasSupabase) return null; // not configured → caller uses sample data
  const { data, error } = await supabase
    .from('chapter_updates')
    .select('*, works(*)')
    .order('created_at', { ascending: false })
    // 300, not 100: the worker's prune now keeps 8 days (WHATS_NEW_DAYS) and
    // nightly runs have produced 11-17 chapter notices each, so 8 days is
    // ~90-140 rows — and a busy week more. At 100 the row cap, not the
    // retention window, decided what you saw, silently dropping the oldest.
    .limit(300);
  if (error) throw error;
  return (data || [])
    .filter((row) => row.works && !row.works.hidden)
    .map((row) => {
      const w = row.works || {};
      const { day, time } = dayBucket(row.created_at);
      return {
        id: row.id,
        workId: row.work_id,
        chapterN: row.chapter_n,
        chapter: row.title || `Chapter ${row.chapter_n}`,
        title: w.title || '',
        fandom: w.fandom || '',
        words: row.words || 0,
        day,
        time,
        fresh: !row.seen,
        fetched: true, // refresh pass already downloaded these
        work: {
          id: w.id, source: w.source, sourceWorkId: w.source_work_id, sourceUrl: w.source_url || '',
          title: w.title, author: w.author, fandom: w.fandom, summary: w.summary,
          tags: Array.isArray(w.tags) ? w.tags : [], words: w.words, chapters: w.chapters,
          chaptersTotal: w.chapters_total ?? null, status: w.status, palette: w.palette,
          offline: w.offline, lastChapter: w.last_chapter, progress: w.progress, origin: w.origin,
        },
      };
    });
}

export async function markChapterUpdateSeen(id) {
  if (!hasSupabase || !id) return;
  const { error } = await supabase.from('chapter_updates').update({ seen: true }).eq('id', id);
  if (error) throw error;
}

// Live AO3 tag suggestions — call AO3's autocomplete JSON directly from the
// device (native HTTP), like BookStash. No Supabase proxy. On failure returns []
// and the picker's "Add what you typed" fallback still lets you track any tag.
export async function autocompleteTags(term) {
  const q = (term || '').trim();
  if (q.length < 2) return [];
  try {
    const url = `https://archiveofourown.org/autocomplete/tag?term=${encodeURIComponent(q)}`;
    const r = await fetchJson(url);
    if (!r || r.status < 200 || r.status >= 300 || !Array.isArray(r.data)) return [];
    return r.data
      .map((d) => (typeof d === 'string' ? d : ((d && (d.name ?? d.id)) || '')))
      .filter(Boolean)
      .map((n) => ({ name: n, id: '', kind: 'freeform' }));
  } catch (e) {
    return [];
  }
}
