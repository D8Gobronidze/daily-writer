import { test } from 'node:test';
import assert from 'node:assert/strict';
import { zernioChannel, zernioVideo } from './zernio.mjs';
import { runReels, testYoutube } from './reels.mjs';

const REEL = { slug: 'mag', video: 'mag.mp4', postAt: '2026-12-04T00:00:00Z', youtube: 'Sleep <well>?\nMore', tiktok: 'TT' };
const NOW = new Date('2026-12-04T01:00:00Z');
const post = (status, extra = {}) => ({ id: 'Z1', status, platforms: [{ platform: 'youtube', status, platformPostUrl: 'https://youtu.be/x', ...extra }] });

function fake({ accounts = [{ id: 'YT', status: 'connected' }], before = [], create, checks = [post('processing'), post('published')] } = {}) {
  const calls = [];
  const json = (body, status = 200) => new Response(JSON.stringify(body), { status });
  const fetchFn = async (url, init = {}) => {
    const u = new URL(String(url));
    if (u.pathname.endsWith('reels.json')) return json({ reels: [REEL] });
    assert.equal(u.host, 'api.zernio.com');
    calls.push({ method: init.method, path: u.pathname, query: u.searchParams, headers: init.headers, body: init.body && JSON.parse(init.body) });
    if (u.pathname === '/v2/accounts') return json({ data: accounts });
    if (init.method === 'POST') return create ? json(create.body, create.status) : json(post('scheduled'), 202);
    if (u.pathname === '/v2/posts') return json({ data: before });
    return json(checks.length > 1 ? checks.shift() : checks[0]);
  };
  return { fetchFn, posts: () => calls.filter((c) => c.method === 'POST'), calls };
}
const upload = (f, extra = {}) => zernioVideo({ ref: 'reel-mag', title: 'T', description: 'D', videoUrl: 'https://x.test/a.mp4', key: 'K', fetchFn: f.fetchFn, wait: async () => {}, ...extra });

test('Zernio: a due reel goes to YouTube as public and is remembered', async () => {
  const f = fake();
  const state = {};
  const out = await runReels({ siteUrl: 'https://example.test', token: 'T', zernioKey: 'K', youtube: 'zernio', state, fetchFn: f.fetchFn, now: NOW, wait: async () => {}, log: () => {} });
  assert.deepEqual(out, { posted: ['mag youtube'], failed: [] });
  assert.equal(state.mag.youtube, 'Z1');
  const [{ body, headers }] = f.posts();
  assert.deepEqual([body.publishNow, body.content, body.mediaItems[0].url, headers.Authorization], [true, 'Sleep well?\nMore', 'https://example.test/social/reels/mag.mp4', 'Bearer K']);
  assert.deepEqual(body.platforms, [{ platform: 'youtube', accountId: 'YT', platformOptions: { title: 'Sleep well?', visibility: 'public', categoryId: '27', madeForKids: false, containsSyntheticMedia: false } }]);
});

test('Zernio: the test upload is always private', async () => {
  const f = fake();
  assert.equal((await testYoutube({ slug: 'mag', siteUrl: 'https://example.test', zernioKey: 'K', fetchFn: f.fetchFn, wait: async () => {} })).done, true);
  assert.equal(f.posts()[0].body.platforms[0].platformOptions.visibility, 'private');
  assert.equal(f.posts()[0].body.externalId, 'test-mag');
});

test('Zernio: never twice, but a failed one is tried again with a new key', async () => {
  const again = fake({ before: [post('published')], checks: [post('published')] });
  assert.equal((await upload(again)).done, true);
  assert.equal(again.posts().length, 0);
  const dup = fake({ create: { status: 409, body: { error: { code: 'duplicate_content', message: 'dup', details: { existingPostId: 'OLD' } } } } });
  assert.equal((await upload(dup)).id, 'OLD');
  const retry = fake({ before: [post('failed')] });
  await upload(retry);
  assert.equal(retry.posts()[0].headers['Idempotency-Key'], 'reel-mag-1');
});

test('Zernio: failures say why, a slow upload is not a failure', async () => {
  await assert.rejects(upload(fake({ checks: [post('failed', { error: { message: 'quota' } })] })), /did not take the video: quota/);
  await assert.rejects(upload(fake({ create: { status: 401, body: { error: { message: 'bad key' } } } })), /Zernio → bad key/);
  assert.deepEqual(await upload(fake({ checks: [post('processing')] }), { tries: 2 }), { id: 'Z1', done: false });
});

test('Zernio: exactly one connected channel is needed', async () => {
  const look = (accounts) => zernioChannel({ key: 'K', fetchFn: fake({ accounts }).fetchFn });
  assert.equal(await look([{ id: 'YT', status: 'connected' }]), 'YT');
  await assert.rejects(look([]), /no YouTube channel/);
  await assert.rejects(look([{ id: 'A' }, { id: 'B' }]), /more than one/);
  await assert.rejects(look([{ id: 'A', status: 'connected', needsReconnection: true }]), /connected again/);
});
