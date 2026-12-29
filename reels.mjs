// Posts scheduled Reels (short vertical videos) to the Facebook Page and its Instagram account (free, Meta Graph API),
// and to TikTok and YouTube Shorts through Buffer (free plan, api.buffer.com) when BUFFER_API_KEY is set.
// The schedule and the videos live on the site, not in this public repo:
//   SITE_URL/social/reels/reels.json  {"reels":[{"slug","video","postAt","facebook","instagram","tiktok","youtube"}]}
//   SITE_URL/social/reels/<video>     the MP4 (vertical 9:16, up to 90 s)
// What already went out is kept in reels-posted.json here (slugs and Meta ids only), committed by the workflow.
// A reel is posted once its postAt has passed, and skipped when it is more than MAX_LATE_HOURS late (after an
// outage it never floods the Page). A network that failed is tried again on the next run; the other is not repeated.
import { readFile, writeFile } from 'node:fs/promises';
import { graph, resolvePage } from './social.mjs';
import { zernioChannel, zernioVideo } from './zernio.mjs';

export const STATE_FILE = new URL('./reels-posted.json', import.meta.url);
export const MAX_LATE_HOURS = 72;
const META = ['facebook', 'instagram'];
const VIA_BUFFER = { tiktok: 'TikTok', youtube: 'YouTube' };
const BUFFER = 'https://api.buffer.com';
const BUFFER_UPLOAD = 'https://uploads.buffer.com/uploads';
const RUPLOAD = 'https://rupload.facebook.com/video-upload/v26.0';

/** The reels to post now, each with the networks still missing. */
export function due(schedule, posted, now = new Date(), networks = META) {
  const out = [];
  for (const r of schedule?.reels ?? []) {
    const at = new Date(r.postAt);
    if (!r.slug || !r.video || Number.isNaN(at.getTime()) || at > now) continue;
    if (now.getTime() - at.getTime() > MAX_LATE_HOURS * 3600e3) continue;
    const missing = networks.filter((n) => r[n] && !posted[r.slug]?.[n]);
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

async function buffer(query, variables, { key, fetchFn }) {
  const res = await fetchFn(BUFFER, { method: 'POST', headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ query, variables }) });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || body.errors?.length || !body.data) throw new Error(`Buffer → ${body.errors?.[0]?.message ?? `HTTP ${res.status}`}`);
  return body.data;
}

/** The TikTok or YouTube account connected to Buffer: { organizationId, channelId, hasPhone } (hasPhone: the Buffer app can get reminders). */
export async function bufferChannel(service, opts) {
  const { account } = await buffer('query { account { organizations { id } } }', {}, opts);
  const seen = [];
  for (const { id: organizationId } of account.organizations) {
    const { channels } = await buffer('query ($o: OrganizationId!) { channels(input: { organizationId: $o }) { id service isDisconnected isLocked hasActiveMemberDevice } }', { o: organizationId }, opts);
    const ch = channels.find((c) => c.service === service);
    seen.push(...channels.map((c) => c.service));
    if (!ch) continue;
    if (ch.isDisconnected || ch.isLocked) throw new Error(`the ${VIA_BUFFER[service]} account must be connected again in Buffer`);
    return { organizationId, channelId: ch.id, hasPhone: Boolean(ch.hasActiveMemberDevice) };
  }
  throw new Error(`no ${VIA_BUFFER[service]} account is connected in Buffer (it has: ${seen.join(', ') || 'nothing'})`);
}

/** A YouTube title: the caption's first line unless one is given; at most 100 characters, no < or >. */
export const youtubeTitle = (r) => (r.youtubeTitle || r.youtube.trim().split('\n')[0]).replace(/[<>]/g, '').trim().slice(0, 100);

// Buffer can refuse automatic YouTube posts on the free plan (since 2026-12-29) and asks for a reminder instead.
const wantsReminder = (net, message = '') => net === 'youtube' && /automatic publishing/i.test(message) && /notification scheduling/i.test(message);
const NO_PHONE = 'Buffer only allows YouTube reminders on this plan, and no phone is ready for them: install the Buffer app, sign in and allow notifications';

// What each network needs besides the caption. TikTok: own-business videos carry its "Promotional content" label, as its
// rules ask. YouTube: a Short in the Education category. Realistic AI footage is labelled on both.
const metadataFor = (net, r) => (net === 'tiktok'
  ? { tiktok: { isBrandOrganic: true, isAiGenerated: Boolean(r.tiktokAi) } }
  : { youtube: { type: 'short', title: youtubeTitle(r), categoryId: '27', privacy: 'public', madeForKids: false, isAiGenerated: Boolean(r.tiktokAi) } });

// TikTok or YouTube video: the file goes to Buffer, Buffer publishes it at once. A post with the same caption that is already on
// its way (a run that died before it was remembered) is reused, so a video never goes out twice.
// `remindAgain` skips that and only ever sends a phone reminder, never an automatic post.
// Returns { id, reminder }: with `reminder`, Buffer only notified the phone and a person publishes the video there.
export async function bufferReel({ net, reel, key, videoUrl, fetchFn, wait, tries = 18, remindAgain = false }) {
  const opts = { key, fetchFn };
  const caption = net === 'youtube' ? reel.youtube.replace(/[<>]/g, '') : reel[net];
  const { organizationId, channelId, hasPhone } = await bufferChannel(net, opts);
  const recent = await buffer(`query ($o: OrganizationId!, $c: ChannelId!) {
    posts(first: 50, input: { organizationId: $o, sort: [{ field: createdAt, direction: desc }], filter: { channelIds: [$c], status: [scheduled, sending, sent] } }) { edges { node { id text schedulingType } } } }`,
  { o: organizationId, c: channelId }, opts);
  const old = remindAgain ? undefined : recent.posts.edges.find((e) => e.node.text.trim() === caption.trim())?.node;
  let id = old?.id;
  let reminder = old?.schedulingType === 'notification';
  if (!id) {
    const file = await fetchFn(videoUrl);
    if (!file.ok) throw new Error(`the video answered HTTP ${file.status}`);
    const bytes = Buffer.from(await file.arrayBuffer());
    const b64 = (s) => Buffer.from(s).toString('base64');
    const up = await fetchFn(BUFFER_UPLOAD, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${key}`, 'Tus-Resumable': '1.0.0', 'Content-Type': 'application/offset+octet-stream',
        'Upload-Length': String(bytes.length), 'Upload-Metadata': `filename ${b64(reel.video)},organizationId ${b64(organizationId)}`,
      },
      body: bytes,
    });
    const asset = await up.json().catch(() => ({}));
    if (!up.ok || !asset.id) throw new Error(`Buffer upload → ${asset.error ?? `HTTP ${up.status}`}`);
    const create = async (schedulingType) => (await buffer(`mutation ($input: CreatePostInput!) {
      createPost(input: $input) { ... on PostActionSuccess { post { id } } ... on MutationError { message } } }`, { input: {
      channelId, text: caption, schedulingType, mode: 'shareNow',
      assets: [{ video: { id: asset.id, ...(net === 'tiktok' ? { metadata: { thumbnailOffset: 1500 } } : {}) } }],
      metadata: metadataFor(net, reel),
    } }, opts)).createPost;
    let made = remindAgain ? {} : await create('automatic');
    if (remindAgain || (!made.post?.id && wantsReminder(net, made.message))) {
      if (!hasPhone) throw new Error(NO_PHONE);
      reminder = true;
      made = await create('notification');
    }
    id = made.post?.id;
    if (!id) throw new Error(`Buffer did not take the post: ${made.message ?? 'no reason given'}`);
  }
  // Publishing takes a moment. Only a definite error counts as failed: a slow one is on its way and must not be repeated.
  for (let i = 0; i < tries; i++) {
    let post;
    try {
      post = (await buffer('query ($id: PostId!) { post(input: { id: $id }) { status error { message } } }', { id }, opts)).post;
    } catch { /* the post exists; ask again */ }
    if (post?.status === 'sent') break;
    if (post?.status === 'error') throw new Error(`${VIA_BUFFER[net]} refused the video: ${post.error?.message ?? 'no reason given'}`);
    await wait(10_000);
  }
  return { id, reminder };
}

/** Read-only: is each account connected in Buffer and ready? Returns [[name, 'ok' or the problem]]; no account names (public logs). */
export async function checkBuffer({ key, youtube = true, fetchFn = fetch }) {
  const out = [];
  for (const [service, name] of Object.entries(VIA_BUFFER)) {
    if (service === 'youtube' && !youtube) { out.push([name, 'switched off']); continue; }
    try {
      const { hasPhone } = await bufferChannel(service, { key, fetchFn });
      out.push([name, 'ok']);
      if (service === 'youtube') out.push(['YouTube reminders', hasPhone ? 'ok' : 'no phone is ready: install the Buffer app, sign in and allow notifications']);
    } catch (err) { out.push([name, err.message]); }
  }
  return out;
}

/** Sends the YouTube phone reminder of one reel again (dismissed by mistake). Only when asked by hand; `state` is changed in place. */
export async function remindYoutube({ slug, siteUrl, bufferKey, state, fetchFn = fetch, now = new Date(), wait = (ms) => new Promise((r) => setTimeout(r, ms)) }) {
  const base = String(siteUrl).replace(/\/+$/, '');
  const res = await fetchFn(`${base}/social/reels/reels.json?t=${now.getTime()}`);
  if (!res.ok) throw new Error(`The reel schedule answered HTTP ${res.status}`);
  const reel = (await res.json()).reels?.find((r) => r.slug === slug && r.youtube && r.video);
  if (!reel) throw new Error(`no reel "${slug}" with a YouTube caption in the schedule`);
  if (!state[slug]?.youtubeReminder) throw new Error(`"${slug}" has had no YouTube reminder yet`);
  const { id } = await bufferReel({ net: 'youtube', reel, key: bufferKey, videoUrl: `${base}/social/reels/${encodeURIComponent(reel.video)}`, fetchFn, wait, remindAgain: true });
  state[slug] = { ...state[slug], youtube: String(id), youtubeAt: now.toISOString() };
  return id;
}

const youtubeText = (r) => ({ title: youtubeTitle(r), description: r.youtube.replace(/[<>]/g, ''), synthetic: Boolean(r.tiktokAi) });

/** Uploads one reel of the schedule to YouTube as PRIVATE, to try Zernio. Nothing goes public and nothing is remembered. */
export async function testYoutube({ slug, siteUrl, zernioKey, fetchFn = fetch, wait = (ms) => new Promise((r) => setTimeout(r, ms)) }) {
  const base = String(siteUrl).replace(/\/+$/, '');
  const res = await fetchFn(`${base}/social/reels/reels.json`);
  if (!res.ok) throw new Error(`The reel schedule answered HTTP ${res.status}`);
  const reel = (await res.json()).reels?.find((r) => r.slug === slug && r.youtube && r.video);
  if (!reel) throw new Error(`no reel "${slug}" with a YouTube caption in the schedule`);
  return zernioVideo({ ...youtubeText(reel), ref: `test-${slug}`, visibility: 'private', videoUrl: `${base}/social/reels/${encodeURIComponent(reel.video)}`, key: zernioKey, fetchFn, wait });
}

export async function readState(file = STATE_FILE) {
  try { return JSON.parse(await readFile(file, 'utf8')); } catch { return {}; }
}

/**
 * One run: posts every due reel and returns { posted, failed } (lists of "slug facebook" / "slug instagram: error").
 * `state` is changed in place (the caller saves it). `youtube`: true goes through Buffer, 'zernio' through Zernio, false leaves it out (videos uploaded there by hand).
 */
export async function runReels({ siteUrl, token, bufferKey = '', zernioKey = '', youtube = true, state, fetchFn = fetch, now = new Date(), wait = (ms) => new Promise((r) => setTimeout(r, ms)), log = console.log }) {
  const base = String(siteUrl).replace(/\/+$/, '');
  const res = await fetchFn(`${base}/social/reels/reels.json?t=${now.getTime()}`);
  if (res.status === 404) { log('No reel schedule on the site yet.'); return { posted: [], failed: [] }; }
  if (!res.ok) throw new Error(`The reel schedule answered HTTP ${res.status}`);
  const networks = [...META, ...(bufferKey ? ['tiktok'] : []), ...((youtube === 'zernio' ? zernioKey : youtube && bufferKey) ? ['youtube'] : [])];
  const todo = due(await res.json(), state, now, networks);
  if (!todo.length) { log('No reel is due.'); return { posted: [], failed: [] }; }

  // Looked up only when needed, and inside each attempt: trouble at Meta must not stop the others, or the other way round.
  let meta;
  const metaPage = () => (meta ??= resolvePage(token, fetchFn));
  const posted = [];
  const failed = [];
  for (const r of todo) {
    const videoUrl = `${base}/social/reels/${encodeURIComponent(r.video)}`;
    for (const net of r.missing) {
      try {
        let id;
        let reminder = false;
        let url;
        if (net === 'youtube' && youtube === 'zernio') {
          ({ id, url } = await zernioVideo({ ...youtubeText(r), ref: `reel-${r.slug}`, videoUrl, key: zernioKey, fetchFn, wait }));
        } else if (VIA_BUFFER[net]) {
          ({ id, reminder } = await bufferReel({ net, reel: r, key: bufferKey, videoUrl, fetchFn, wait }));
        } else {
          const { page, pageToken } = await metaPage();
          const igId = page.instagram_business_account?.id;
          if (net === 'facebook') id = await facebookReel({ pageId: page.id, token: pageToken, videoUrl, description: r.facebook, fetchFn });
          else if (igId) id = await instagramReel({ igId, token: pageToken, videoUrl, caption: r.instagram, fetchFn, wait });
          else throw new Error('the Page has no linked Instagram account');
        }
        state[r.slug] = { ...state[r.slug], [net]: String(id), [`${net}At`]: now.toISOString(), ...(reminder ? { [`${net}Reminder`]: true } : {}) };
        posted.push(`${r.slug} ${net}`);
        log(reminder ? `Reel "${r.slug}": reminder for ${net} handed to Buffer (${id}). Publish it from the Buffer app.` : `Posted reel "${r.slug}" to ${net} (${url ?? id}).`);
      } catch (err) {
        failed.push(`${r.slug} ${net}: ${err.message}`);
        log(`Reel "${r.slug}" on ${net} failed: ${err.message}`);
      }
    }
  }
  return { posted, failed };
}

// node reels.mjs: SITE_URL and META_PAGE_TOKEN (and BUFFER_API_KEY for TikTok and YouTube) from the environment; saves reels-posted.json; fails (and emails) on any error.
// node reels.mjs --check: only looks whether TikTok and YouTube are connected in Buffer; posts nothing.
if (import.meta.url === `file://${process.argv[1]}`) {
  const { SITE_URL, META_PAGE_TOKEN, BUFFER_API_KEY, ZERNIO_API_KEY } = process.env;
  const youtube = { off: false, zernio: 'zernio' }[process.env.YOUTUBE] ?? true;
  if (process.argv.includes('--check')) {
    if (!BUFFER_API_KEY) { console.error('BUFFER_API_KEY is not set.'); process.exit(1); }
    const found = await checkBuffer({ key: BUFFER_API_KEY, youtube: youtube === true });
    if (ZERNIO_API_KEY) found.push(['YouTube in Zernio', await zernioChannel({ key: ZERNIO_API_KEY, fetchFn: fetch }).then(() => 'ok', (err) => err.message)]);
    for (const [name, result] of found) console.log(`${name}: ${result}`);
    process.exit(found.every(([, result]) => result === 'ok' || result === 'switched off') ? 0 : 1);
  }
  if (!SITE_URL || !META_PAGE_TOKEN) { console.error('SITE_URL and META_PAGE_TOKEN are needed.'); process.exit(1); }
  if (process.env.TEST_YOUTUBE) {
    if (!ZERNIO_API_KEY) { console.error('ZERNIO_API_KEY is not set.'); process.exit(1); }
    const out = await testYoutube({ slug: process.env.TEST_YOUTUBE, siteUrl: SITE_URL, zernioKey: ZERNIO_API_KEY });
    console.log(out.done ? `Private test video is on YouTube: ${out.url}` : `Still on its way after 3 minutes (${out.id}).`);
    process.exit(out.done ? 0 : 1);
  }
  const state = await readState();
  if (process.env.REMIND) {
    if (!BUFFER_API_KEY) { console.error('BUFFER_API_KEY is not set.'); process.exit(1); }
    const id = await remindYoutube({ slug: process.env.REMIND, siteUrl: SITE_URL, bufferKey: BUFFER_API_KEY, state });
    await writeFile(STATE_FILE, `${JSON.stringify(state, null, 2)}\n`);
    console.log(`YouTube reminder for "${process.env.REMIND}" sent again (${id}).`);
    process.exit(0);
  }
  const { posted, failed } = await runReels({ siteUrl: SITE_URL, token: META_PAGE_TOKEN, bufferKey: BUFFER_API_KEY, zernioKey: ZERNIO_API_KEY, youtube, state });
  if (posted.length) await writeFile(STATE_FILE, `${JSON.stringify(state, null, 2)}\n`);
  if (failed.length) { console.error(`Not posted:\n- ${failed.join('\n- ')}`); process.exit(1); }
}
