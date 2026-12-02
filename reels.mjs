// Posts scheduled Reels (short vertical videos) to the Facebook Page and its Instagram account (free, Meta Graph API).
// The schedule and the videos live on the site, not in this public repo:
//   SITE_URL/social/reels/reels.json  {"reels":[{"slug","video","postAt","facebook","instagram"}]}
//   SITE_URL/social/reels/<video>     the MP4 (vertical 9:16, up to 90 s)
// What already went out is kept in reels-posted.json here (slugs and Meta ids only), committed by the workflow.
// A reel is posted once its postAt has passed, and skipped when it is more than MAX_LATE_HOURS late (after an
// outage it never floods the Page). A network that failed is tried again on the next run; the other is not repeated.
import { readFile, writeFile } from 'node:fs/promises';
import { graph, resolvePage } from './social.mjs';

export const STATE_FILE = new URL('./reels-posted.json', import.meta.url);
export const MAX_LATE_HOURS = 72;
const NETWORKS = ['facebook', 'instagram'];
const RUPLOAD = 'https://rupload.facebook.com/video-upload/v26.0';

/** The reels to post now, each with the networks still missing. */
export function due(schedule, posted, now = new Date()) {
  const out = [];
  for (const r of schedule?.reels ?? []) {
    const at = new Date(r.postAt);
    if (!r.slug || !r.video || Number.isNaN(at.getTime()) || at > now) continue;
    if (now.getTime() - at.getTime() > MAX_LATE_HOURS * 3600e3) continue;
    const missing = NETWORKS.filter((n) => r[n] && !posted[r.slug]?.[n]);
    if (missing.length) out.push({ ...r, missing });
  }
  return out.sort((a, b) => new Date(a.postAt) - new Date(b.postAt));
}

// Facebook Page Reel: start an upload, let Meta fetch the video from its address, then publish with the description.
export async function facebookReel({ pageId, token, videoUrl, description, fetchFn }) {
  const start = await graph(`/${pageId}/video_reels`, { token, fetchFn, method: 'POST', params: { upload_phase: 'start' } });
  const res = await fetchFn(`${RUPLOAD}/${start.video_id}`, { method: 'POST', headers: { Authorization: `OAuth ${token}`, file_url: videoUrl } });
  const up = await res.json().catch(() => ({}));
  if (!res.ok || up.success !== true) throw new Error(`Meta reel upload → ${up.error?.message ?? up.debug_info?.message ?? `HTTP ${res.status}`}`);
  await graph(`/${pageId}/video_reels`, { token, fetchFn, method: 'POST', params: { upload_phase: 'finish', video_id: start.video_id, video_state: 'PUBLISHED', description } });
  return start.video_id;
}

// Instagram Reel: a container that Meta fills from the video address, checked until ready, then published.
export async function instagramReel({ igId, token, videoUrl, caption, fetchFn, wait, tries = 36 }) {
  const { id } = await graph(`/${igId}/media`, { token, fetchFn, method: 'POST', params: { media_type: 'REELS', video_url: videoUrl, caption, share_to_feed: 'true' } });
  for (let i = 0; ; i++) {
    const s = await graph(`/${id}`, { token, fetchFn, params: { fields: 'status_code,status' } });
    if (s.status_code === 'FINISHED') break;
    if (s.status_code === 'ERROR' || s.status_code === 'EXPIRED') throw new Error(`Instagram could not take the video: ${s.status ?? s.status_code}`);
    if (i + 1 >= tries) throw new Error('Instagram was still processing the video after 6 minutes');
    await wait(10_000);
  }
  return (await graph(`/${igId}/media_publish`, { token, fetchFn, method: 'POST', params: { creation_id: id } })).id;
}

export async function readState(file = STATE_FILE) {
  try { return JSON.parse(await readFile(file, 'utf8')); } catch { return {}; }
}

/**
 * One run: posts every due reel and returns { posted, failed } (lists of "slug facebook" / "slug instagram: error").
 * `state` is changed in place (the caller saves it).
 */
export async function runReels({ siteUrl, token, state, fetchFn = fetch, now = new Date(), wait = (ms) => new Promise((r) => setTimeout(r, ms)), log = console.log }) {
  const base = String(siteUrl).replace(/\/+$/, '');
  const res = await fetchFn(`${base}/social/reels/reels.json?t=${now.getTime()}`);
  if (res.status === 404) { log('No reel schedule on the site yet.'); return { posted: [], failed: [] }; }
  if (!res.ok) throw new Error(`The reel schedule answered HTTP ${res.status}`);
  const todo = due(await res.json(), state, now);
  if (!todo.length) { log('No reel is due.'); return { posted: [], failed: [] }; }

  const { page, pageToken } = await resolvePage(token, fetchFn);
  const igId = page.instagram_business_account?.id;
  const posted = [];
  const failed = [];
  for (const r of todo) {
    const videoUrl = `${base}/social/reels/${encodeURIComponent(r.video)}`;
    for (const net of r.missing) {
      try {
        let id;
        if (net === 'facebook') id = await facebookReel({ pageId: page.id, token: pageToken, videoUrl, description: r.facebook, fetchFn });
        else if (igId) id = await instagramReel({ igId, token: pageToken, videoUrl, caption: r.instagram, fetchFn, wait });
        else throw new Error('the Page has no linked Instagram account');
        state[r.slug] = { ...state[r.slug], [net]: String(id), [`${net}At`]: now.toISOString() };
        posted.push(`${r.slug} ${net}`);
        log(`Posted reel "${r.slug}" to ${net} (${id}).`);
      } catch (err) {
        failed.push(`${r.slug} ${net}: ${err.message}`);
        log(`Reel "${r.slug}" on ${net} failed: ${err.message}`);
      }
    }
  }
  return { posted, failed };
}

// node reels.mjs: SITE_URL and META_PAGE_TOKEN from the environment; saves reels-posted.json; fails (and emails) on any error.
if (import.meta.url === `file://${process.argv[1]}`) {
  const { SITE_URL, META_PAGE_TOKEN } = process.env;
  if (!SITE_URL || !META_PAGE_TOKEN) { console.error('SITE_URL and META_PAGE_TOKEN are needed.'); process.exit(1); }
  const state = await readState();
  const { posted, failed } = await runReels({ siteUrl: SITE_URL, token: META_PAGE_TOKEN, state });
  if (posted.length) await writeFile(STATE_FILE, `${JSON.stringify(state, null, 2)}\n`);
  if (failed.length) { console.error(`Not posted:\n- ${failed.join('\n- ')}`); process.exit(1); }
}
