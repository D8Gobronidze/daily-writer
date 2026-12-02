import test from 'node:test';
import assert from 'node:assert/strict';
import { due, runReels, MAX_LATE_HOURS } from './reels.mjs';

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
