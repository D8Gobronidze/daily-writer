import test from 'node:test';
import assert from 'node:assert/strict';
import { checkBuffer, due, remindYoutube, runReels, youtubeTitle, MAX_LATE_HOURS } from './reels.mjs';

const NOW = new Date('2026-12-04T00:30:00Z');
const reel = (slug, postAt, extra = {}) => ({ slug, video: `${slug}.mp4`, postAt, facebook: `FB ${slug}`, instagram: `IG ${slug}`, ...extra });

test('a reel is due once its time has passed, until it is too late, for the networks still missing', () => {
  const schedule = { reels: [
    reel('later', '2026-12-05T00:00:00Z'),
    reel('now', '2026-12-04T00:00:00-00:00'),
    reel('stale', new Date(NOW.getTime() - (MAX_LATE_HOURS + 1) * 3600e3).toISOString()),
    reel('half', '2026-12-03T12:00:00Z'),
    reel('done', '2026-12-03T12:00:00Z'),
    reel('fb-only', '2026-12-03T13:00:00Z', { instagram: '' }),
    { slug: 'broken', video: 'x.mp4', postAt: 'not a date', facebook: 'x' },
  ] };
  const posted = { half: { facebook: '1' }, done: { facebook: '1', instagram: '2' } };
  assert.deepEqual(due(schedule, posted, NOW).map((r) => [r.slug, r.missing]), [
    ['half', ['instagram']], ['fb-only', ['facebook']], ['now', ['facebook', 'instagram']],
  ]);
});

// A fake Meta: records calls, answers like the Graph API. `igStatuses` are the processing checks in order.
function fakeMeta({ schedule, igStatuses = ['IN_PROGRESS', 'FINISHED'], failUpload = false }) {
  const calls = [];
  const json = (body, status = 200) => new Response(JSON.stringify(body), { status });
  const fetchFn = async (url, init = {}) => {
    const u = new URL(String(url));
    const params = init.body ? Object.fromEntries(new URLSearchParams(String(init.body))) : Object.fromEntries(u.searchParams);
    calls.push({ host: u.host, path: u.pathname, method: init.method ?? 'GET', params, headers: init.headers ?? {} });
    if (u.host === 'example.test') return schedule ? json(schedule) : new Response('', { status: 404 });
    if (u.host === 'rupload.facebook.com') return failUpload ? json({ success: false, debug_info: { message: 'bad file' } }, 400) : json({ success: true });
    const p = u.pathname.replace('/v26.0', '');
    if (p === '/me/accounts') return json({ error: { message: 'Page token' } }, 400);
    if (p === '/me') return json({ id: 'PAGE', name: 'Example', instagram_business_account: { id: 'IG' } });
    if (p === '/PAGE/video_reels') return json(params.upload_phase === 'start' ? { video_id: 'V1' } : { success: true });
    if (p === '/IG/media') return json({ id: 'C1' });
    if (p === '/C1') return json({ status_code: igStatuses.shift() ?? 'FINISHED' });
    if (p === '/IG/media_publish') return json({ id: 'M1' });
    return json({ error: { message: `unexpected ${p}` } }, 400);
  };
  return { calls, fetchFn };
}

test('a due reel goes to the Facebook Page and Instagram from its address on the site, and is remembered', async () => {
  const { calls, fetchFn } = fakeMeta({ schedule: { reels: [reel('mag', '2026-12-04T00:00:00Z')] } });
  const state = {};
  const out = await runReels({ siteUrl: 'https://example.test/', token: 'T', state, fetchFn, now: NOW, wait: async () => {}, log: () => {} });
  assert.deepEqual(out, { posted: ['mag facebook', 'mag instagram'], failed: [] });
  assert.equal(state.mag.facebook, 'V1');
  assert.equal(state.mag.instagram, 'M1');

  const upload = calls.find((c) => c.host === 'rupload.facebook.com');
  assert.equal(upload.headers.file_url, 'https://example.test/social/reels/mag.mp4');
  assert.equal(upload.headers.Authorization, 'OAuth T');
  const finish = calls.find((c) => c.params.upload_phase === 'finish');
  assert.deepEqual([finish.params.video_state, finish.params.description], ['PUBLISHED', 'FB mag']);
  const ig = calls.find((c) => c.path.endsWith('/IG/media'));
  assert.deepEqual([ig.params.media_type, ig.params.video_url, ig.params.caption], ['REELS', 'https://example.test/social/reels/mag.mp4', 'IG mag']);

  // The next run posts nothing again.
  const again = fakeMeta({ schedule: { reels: [reel('mag', '2026-12-04T00:00:00Z')] } });
  assert.deepEqual(await runReels({ siteUrl: 'https://example.test', token: 'T', state, fetchFn: again.fetchFn, now: NOW, log: () => {} }), { posted: [], failed: [] });
  assert.equal(again.calls.filter((c) => c.host !== 'example.test').length, 0);
});

test('a failed network is reported and tried again next time; the other one is kept', async () => {
  const { fetchFn } = fakeMeta({ schedule: { reels: [reel('mag', '2026-12-04T00:00:00Z')] }, failUpload: true });
  const state = {};
  const out = await runReels({ siteUrl: 'https://example.test', token: 'T', state, fetchFn, now: NOW, wait: async () => {}, log: () => {} });
  assert.deepEqual(out.posted, ['mag instagram']);
  assert.match(out.failed[0], /^mag facebook: Meta reel upload → bad file/);
  assert.deepEqual(due({ reels: [reel('mag', '2026-12-04T00:00:00Z')] }, state, NOW)[0].missing, ['facebook']);
});

test('Instagram stopping on an error is reported, and nothing is published there', async () => {
  const { calls, fetchFn } = fakeMeta({ schedule: { reels: [reel('mag', '2026-12-04T00:00:00Z', { facebook: '' })] }, igStatuses: ['ERROR'] });
  const out = await runReels({ siteUrl: 'https://example.test', token: 'T', state: {}, fetchFn, now: NOW, wait: async () => {}, log: () => {} });
  assert.match(out.failed[0], /^mag instagram: Instagram could not take the video/);
  assert.equal(calls.some((c) => c.path.endsWith('/media_publish')), false);
});

test('no schedule on the site, or nothing due: no Meta calls', async () => {
  for (const schedule of [null, { reels: [reel('later', '2026-12-09T00:00:00Z')] }]) {
    const { calls, fetchFn } = fakeMeta({ schedule });
    assert.deepEqual(await runReels({ siteUrl: 'https://example.test', token: 'T', state: {}, fetchFn, now: NOW, log: () => {} }), { posted: [], failed: [] });
    assert.equal(calls.filter((c) => c.host !== 'example.test').length, 0);
  }
});

// A fake Buffer in front of the fake Meta. `statuses` are the publishing checks in order.
function withBuffer(meta, { channels = [{ id: 'TT', service: 'tiktok' }], recent = [], statuses = ['sending', 'sent'], refuse = '', refuseAutomatic = '' } = {}) {
  const calls = [];
  const json = (body, status = 200) => new Response(JSON.stringify(body), { status });
  const fetchFn = async (url, init = {}) => {
    const u = new URL(String(url));
    if (u.pathname.endsWith('.mp4')) return new Response('video-bytes');
    if (u.host === 'uploads.buffer.com') { calls.push({ op: 'upload', headers: init.headers, body: String(init.body) }); return json({ id: 'A1', status: 'ready' }, 201); }
    if (u.host !== 'api.buffer.com') return meta.fetchFn(url, init);
    const { query, variables } = JSON.parse(init.body);
    const op = ['createPost', 'organizations {', 'channels(', 'posts(', 'post('].find((k) => query.includes(k));
    calls.push({ op, variables, headers: init.headers });
    if (op === 'createPost' && refuseAutomatic && variables.input.schedulingType === 'automatic') return json({ data: { createPost: { message: refuseAutomatic } } });
    if (op === 'createPost') return json({ data: { createPost: refuse ? { message: refuse } : { post: { id: 'P1' } } } });
    if (op === 'organizations {') return json({ data: { account: { organizations: [{ id: 'O1' }] } } });
    if (op === 'channels(') return json({ data: { channels } });
    if (op === 'posts(') return json({ data: { posts: { edges: recent.map((node) => ({ node })) } } });
    const status = statuses.shift() ?? 'sending';
    return json({ data: { post: { status, error: status === 'error' ? { message: 'bad video' } : null } } });
  };
  return { calls, fetchFn };
}
const AT = '2026-12-04T00:00:00Z';
const ttReel = (extra = {}) => reel('mag', AT, { facebook: '', instagram: '', tiktok: 'TT mag', ...extra });
const run = (b, state = {}, extra = {}) => runReels({ siteUrl: 'https://example.test', token: 'T', bufferKey: 'K', state, fetchFn: b.fetchFn, now: NOW, wait: async () => {}, log: () => {}, ...extra });

test('TikTok: the video is uploaded to Buffer, published at once with its labels, and remembered', async () => {
  const b = withBuffer(fakeMeta({ schedule: { reels: [ttReel({ tiktokAi: true })] } }));
  const state = {};
  assert.deepEqual(await run(b, state), { posted: ['mag tiktok'], failed: [] });
  assert.equal(state.mag.tiktok, 'P1');
  const up = b.calls.find((c) => c.op === 'upload');
  assert.deepEqual([up.body, up.headers['Upload-Length'], up.headers.Authorization], ['video-bytes', '11', 'Bearer K']);
  const { input } = b.calls.find((c) => c.op === 'createPost').variables;
  assert.deepEqual([input.channelId, input.text, input.mode, input.schedulingType, input.assets[0].video.id], ['TT', 'TT mag', 'shareNow', 'automatic', 'A1']);
  assert.deepEqual(input.metadata.tiktok, { isBrandOrganic: true, isAiGenerated: true });
});

test('TikTok is skipped without a Buffer key, and without a caption', async () => {
  const noKey = withBuffer(fakeMeta({ schedule: { reels: [ttReel()] } }));
  assert.deepEqual(await run(noKey, {}, { bufferKey: undefined }), { posted: [], failed: [] });
  const noCaption = withBuffer(fakeMeta({ schedule: { reels: [reel('mag', AT)] } }));
  assert.deepEqual((await run(noCaption)).posted, ['mag facebook', 'mag instagram']);
  assert.equal(noKey.calls.length + noCaption.calls.length, 0);
});

test('TikTok never posts twice: a post already on its way is reused, and a slow one counts as posted', async () => {
  const again = withBuffer(fakeMeta({ schedule: { reels: [ttReel()] } }), { recent: [{ id: 'OLD', text: 'TT mag' }], statuses: [] });
  const state = {};
  assert.deepEqual((await run(again, state)).posted, ['mag tiktok']);
  assert.equal(state.mag.tiktok, 'OLD');
  assert.equal(again.calls.some((c) => c.op === 'createPost' || c.op === 'upload'), false);
});

test('TikTok trouble does not stop Facebook and Instagram, and Meta trouble does not stop TikTok', async () => {
  for (const [opts, why] of [[{ channels: [] }, /no TikTok account/], [{ channels: [{ id: 'TT', service: 'tiktok', isDisconnected: true }] }, /connected again/], [{ refuse: 'limit' }, /did not take the post: limit/], [{ statuses: ['error'] }, /refused the video: bad video/]]) {
    const out = await run(withBuffer(fakeMeta({ schedule: { reels: [reel('mag', AT, { tiktok: 'TT mag' })] } }), opts));
    assert.deepEqual(out.posted, ['mag facebook', 'mag instagram']);
    assert.match(out.failed[0], why);
  }
  const meta = fakeMeta({ schedule: { reels: [reel('mag', AT, { tiktok: 'TT mag' })] } });
  const down = { fetchFn: async (u, i) => (String(u).includes('facebook.com') ? new Response('{"error":{"message":"down"}}', { status: 500 }) : meta.fetchFn(u, i)) };
  const out = await run(withBuffer(down));
  assert.deepEqual([out.posted, out.failed.length], [['mag tiktok'], 2]);
});

test('YouTube: a public Short, titled with the first line of the caption, and remembered', async () => {
  const b = withBuffer(fakeMeta({ schedule: { reels: [reel('mag', AT, { facebook: '', instagram: '', youtube: 'Sleep well?\nLess <b> more', tiktokAi: true })] } }), { channels: [{ id: 'TT', service: 'tiktok' }, { id: 'YT', service: 'youtube' }] });
  const state = {};
  assert.deepEqual(await run(b, state), { posted: ['mag youtube'], failed: [] });
  assert.equal(state.mag.youtube, 'P1');
  const { input } = b.calls.find((c) => c.op === 'createPost').variables;
  assert.deepEqual([input.channelId, input.text, input.assets[0]], ['YT', 'Sleep well?\nLess b more', { video: { id: 'A1' } }]);
  assert.deepEqual(input.metadata, { youtube: { type: 'short', title: 'Sleep well?', categoryId: '27', privacy: 'public', madeForKids: false, isAiGenerated: true } });
  assert.equal(youtubeTitle({ youtube: 'First\nx', youtubeTitle: 'Own title' }), 'Own title');
  assert.equal(youtubeTitle({ youtube: 'x'.repeat(150) }).length, 100);
});

const NO_AUTO = 'Automatic publishing to YouTube is not available on the Free plan right now. Use notification scheduling (Notify Me) instead, or upgrade your plan.';
const ytOnly = () => fakeMeta({ schedule: { reels: [reel('mag', AT, { facebook: '', instagram: '', youtube: 'YT mag' })] } });
const ytChannel = (hasActiveMemberDevice) => [{ id: 'YT', service: 'youtube', hasActiveMemberDevice }];

test('YouTube: when Buffer refuses automatic posts, a reminder goes to the phone, with one upload, and only once', async () => {
  const b = withBuffer(ytOnly(), { channels: ytChannel(true), refuseAutomatic: NO_AUTO });
  const state = {};
  const lines = [];
  assert.deepEqual(await run(b, state, { log: (l) => lines.push(l) }), { posted: ['mag youtube'], failed: [] });
  assert.deepEqual(b.calls.filter((c) => c.op === 'createPost').map((c) => c.variables.input.schedulingType), ['automatic', 'notification']);
  assert.equal(b.calls.filter((c) => c.op === 'upload').length, 1);
  assert.deepEqual([state.mag.youtube, state.mag.youtubeReminder], ['P1', true]);
  assert.match(lines.join(), /reminder for youtube/);
  assert.deepEqual(await run(b, state), { posted: [], failed: [] });
});

test('YouTube: without a phone the error says what to do; other refusals never become reminders', async () => {
  for (const [opts, why] of [[{ channels: ytChannel(false), refuseAutomatic: NO_AUTO }, /install the Buffer app/], [{ channels: ytChannel(true), refuseAutomatic: 'limit' }, /did not take the post: limit/]]) {
    const b = withBuffer(ytOnly(), opts);
    assert.match((await run(b)).failed[0], why);
    assert.equal(b.calls.filter((c) => c.op === 'createPost').length, 1);
  }
});

test('with YouTube switched off, the others still post and Buffer is never asked about YouTube', async () => {
  const b = withBuffer(fakeMeta({ schedule: { reels: [reel('mag', AT, { tiktok: 'TT mag', youtube: 'YT mag' })] } }), { channels: [{ id: 'TT', service: 'tiktok' }, ...ytChannel(true)] });
  const state = {};
  assert.deepEqual(await run(b, state, { youtube: false }), { posted: ['mag facebook', 'mag instagram', 'mag tiktok'], failed: [] });
  assert.equal(state.mag.youtube, undefined);
  assert.deepEqual(b.calls.filter((c) => c.op === 'createPost').map((c) => c.variables.input.channelId), ['TT']);
  assert.deepEqual(await checkBuffer({ key: 'K', youtube: false, fetchFn: b.fetchFn }), [['TikTok', 'ok'], ['YouTube', 'switched off']]);
});

test('a YouTube reminder can be sent again by hand, never as an automatic post', async () => {
  const b = withBuffer(ytOnly(), { channels: ytChannel(true), recent: [{ id: 'OLD', text: 'YT mag', schedulingType: 'notification' }] });
  const again = (slug, state) => remindYoutube({ slug, siteUrl: 'https://example.test', bufferKey: 'K', state, fetchFn: b.fetchFn, now: NOW, wait: async () => {} });
  await assert.rejects(again('nope', {}), /no reel "nope"/);
  await assert.rejects(again('mag', { mag: { youtube: 'OLD' } }), /no YouTube reminder yet/);
  const state = { mag: { facebook: 'F1', youtube: 'OLD', youtubeReminder: true } };
  assert.equal(await again('mag', state), 'P1');
  assert.deepEqual(b.calls.filter((c) => c.op === 'createPost').map((c) => c.variables.input.schedulingType), ['notification']);
  assert.deepEqual([state.mag.facebook, state.mag.youtube, state.mag.youtubeReminder], ['F1', 'P1', true]);
});

test('the check says whether a phone can get YouTube reminders', async () => {
  const look = async (phone) => (await checkBuffer({ key: 'K', fetchFn: withBuffer({}, { channels: ytChannel(phone) }).fetchFn })).at(-1);
  assert.deepEqual(await look(true), ['YouTube reminders', 'ok']);
  assert.match((await look(false))[1], /install the Buffer app/);
});

test('a missing YouTube account does not stop TikTok', async () => {
  const out = await run(withBuffer(fakeMeta({ schedule: { reels: [ttReel({ youtube: 'YT mag' })] } })));
  assert.deepEqual(out.posted, ['mag tiktok']);
  assert.match(out.failed[0], /^mag youtube: no YouTube account/);
});

test('the check reads the connections and posts nothing', async () => {
  const b = withBuffer({}, {});
  assert.deepEqual(await checkBuffer({ key: 'K', fetchFn: b.fetchFn }), [['TikTok', 'ok'], ['YouTube', 'no YouTube account is connected in Buffer (it has: tiktok)']]);
  assert.equal(b.calls.some((c) => ['createPost', 'upload'].includes(c.op)), false);
});
