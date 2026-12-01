import { test } from 'node:test';
import assert from 'node:assert/strict';
import { findPhoto, looksMedical, looksTexty, needed, score } from './photos.mjs';

const hit = (id, tags, over = {}) => ({ id, tags, imageWidth: 4000, imageHeight: 2600, largeImageURL: `https://pixabay.com/get/${id}.jpg`, ...over });
// Answers the search with `hits` and any image download with bytes "img-<id>"; records requests.
const pixabay = (hits, calls = []) => async (url) => {
  const u = String(url);
  calls.push(u);
  if (u.startsWith('https://pixabay.com/api/')) return new Response(JSON.stringify({ hits }));
  return new Response(`img-${u.match(/get\/(\d+)/)[1]}`);
};
const bytes = (photo) => Buffer.from(photo.image, 'base64').toString();

test('picks the photo whose tags best match the search, downloads it and names its source', async () => {
  const calls = [];
  const got = await findPhoto('woman stretching morning sunlight', {
    key: 'k',
    fetchFn: pixabay([hit(1, 'baby, sleeping, bed'), hit(2, 'woman, stretching, morning, sunlight, yoga'), hit(3, 'woman, park')], calls),
  });
  assert.equal(got.source, 'pixabay:2');
  assert.equal(got.query, 'woman stretching morning sunlight');
  assert.equal(bytes(got), 'img-2');
  assert.match(calls[0], /^https:\/\/pixabay\.com\/api\/\?key=k&q=woman\+stretching.*orientation=horizontal.*safesearch=true.*min_width=1200/);
  assert.equal(calls[1], 'https://pixabay.com/get/2.jpg');
});

test('skips text-like, portrait and already-used photos; no match means no photo', async () => {
  const hits = [
    hit(1, 'healthy food, sign, chalkboard'),
    hit(5, 'healthy food, vitamin capsules'),
    hit(2, 'healthy food, salad', { imageWidth: 2000, imageHeight: 3000 }),
    hit(3, 'healthy food, bowl'),
    hit(4, 'healthy food, fruit'),
  ];
  assert.equal((await findPhoto('healthy food', { key: 'k', fetchFn: pixabay(hits), used: ['pixabay:3'] })).source, 'pixabay:4');
  assert.equal(await findPhoto('healthy food', { key: 'k', fetchFn: pixabay([hit(9, 'car, road')]) }), null);
});

test('a weak match is refused and the next, simpler search is tried', async () => {
  const bySearch = {
    'pharmacist consulting with friendly customer': [hit(1, 'call center, customer service, consulting, headset')],
    pharmacy: [hit(2, 'pharmacy, shelves, store')],
  };
  const calls = [];
  const fetchFn = async (url) => {
    const u = String(url);
    calls.push(u);
    if (u.startsWith('https://pixabay.com/api/')) return new Response(JSON.stringify({ hits: bySearch[new URL(u).searchParams.get('q')] ?? [] }));
    return new Response('img');
  };
  const got = await findPhoto(['pharmacist consulting with friendly customer', 'pharmacist talking', 'pharmacy'], { key: 'k', fetchFn });
  assert.equal(got.source, 'pixabay:2');
  assert.equal(got.query, 'pharmacy');
  assert.equal(calls.filter((u) => u.startsWith('https://pixabay.com/api/')).length, 3);
  assert.equal(await findPhoto(['pharmacist consulting with friendly customer'], { key: 'k', fetchFn }), null);
});

test('no key or query means no request; errors are reported', async () => {
  assert.equal(await findPhoto('x', { key: '' }), null);
  assert.equal(await findPhoto('', { key: 'k' }), null);
  await assert.rejects(findPhoto('x', { key: 'k', fetchFn: async () => new Response('', { status: 429 }) }), /HTTP 429/);
});

test('helpers', () => {
  assert.equal(looksTexty('open book, table'), true);
  assert.equal(looksTexty('couple, jogging, sunrise'), false);
  assert.equal(looksMedical('headache, pills, medication'), true);
  assert.equal(looksMedical('pharmacy, pharmacist, smile'), false);
  assert.equal(score('Woman stretching at sunrise', 'woman, sunrise, beach'), 2);
  assert.deepEqual(['pharmacy', 'woman stretching', 'raw nuts and leafy greens', 'pharmacist consulting with friendly customer'].map(needed), [1, 2, 3, 3]);
});

test('with a chooser, it is shown candidates from all searches and its pick is downloaded in full', async () => {
  const bySearch = {
    'woman sleeping in bed': [hit(1, 'woman, sleeping, bed', { webformatURL: 'https://pixabay.com/get/1.jpg?640' }), hit(2, 'woman, bed, sleeping, pillow', { webformatURL: 'https://pixabay.com/get/2.jpg?640' })],
    'sleep': [hit(2, 'sleep, woman'), hit(3, 'sleep, cat', { webformatURL: 'https://pixabay.com/get/3.jpg?640' })],
  };
  const calls = [];
  const fetchFn = async (url) => {
    const u = String(url);
    calls.push(u);
    if (u.startsWith('https://pixabay.com/api/')) return new Response(JSON.stringify({ hits: bySearch[new URL(u).searchParams.get('q')] ?? [] }));
    return new Response(`img-${u.match(/get\/(\d+)/)[1]}${u.includes('?640') ? '-small' : ''}`);
  };
  let shown;
  const got = await findPhoto(['woman sleeping in bed', 'sleep'], { key: 'k', fetchFn, choose: async (images) => { shown = images.map((i) => Buffer.from(i.data, 'base64').toString()); return 3; } });
  assert.deepEqual(shown, ['img-1-small', 'img-2-small', 'img-3-small']);
  assert.equal(got.source, 'pixabay:3');
  assert.equal(got.query, 'sleep');
  assert.equal(bytes(got), 'img-3');

  assert.equal(await findPhoto(['woman sleeping in bed'], { key: 'k', fetchFn, choose: async () => 0 }), null, 'none fits');
  assert.equal(await findPhoto(['woman sleeping in bed'], { key: 'k', fetchFn, choose: async () => 9 }), null, 'out of range');
  assert.equal(await findPhoto(['nothing here'], { key: 'k', fetchFn, choose: async () => { throw new Error('not asked'); } }), null);
});

// Pexels: photos described by `alt` (no tags), credited to the photographer.
const pex = (id, alt, over = {}) => ({
  id, alt, width: 4000, height: 2600, photographer: `Photographer ${id}`, url: `https://www.pexels.com/photo/p-${id}/`,
  src: { large2x: `https://images.pexels.com/photos/${id}/big.jpg`, medium: `https://images.pexels.com/photos/${id}/small.jpg` }, ...over,
});
const both = (hits, photos, calls = []) => async (url, init) => {
  const u = String(url);
  calls.push({ u, auth: init?.headers?.Authorization });
  if (u.startsWith('https://pixabay.com/api/')) return new Response(JSON.stringify({ hits }));
  if (u.startsWith('https://api.pexels.com/')) return photos === 'down' ? new Response('', { status: 500 }) : new Response(JSON.stringify({ photos }));
  const m = u.match(/get\/(\d+)|photos\/(\d+)\/(big|small)/);
  return new Response(m[1] ? `img-${m[1]}` : `pex-${m[2]}-${m[3]}`);
};

test('Pexels joins the search: a better-described Pexels photo wins and brings its credit', async () => {
  const calls = [];
  const got = await findPhoto('woman stretching morning sunlight', {
    key: 'k', pexelsKey: 'pk',
    fetchFn: both([hit(1, 'woman, park')], [pex(7, 'Woman stretching in the morning sunlight by a window')], calls),
  });
  assert.equal(got.source, 'pexels:7');
  assert.equal(got.credit, 'Photographer 7 / Pexels');
  assert.equal(got.creditUrl, 'https://www.pexels.com/photo/p-7/');
  assert.equal(bytes(got), 'pex-7-big');
  const search = calls.find((c) => c.u.startsWith('https://api.pexels.com/'));
  assert.match(search.u, /query=woman\+stretching.*orientation=landscape/);
  assert.equal(search.auth, 'pk');
});

test('Pexels photos follow the same rules; a Pexels outage still leaves Pixabay', async () => {
  const photos = [pex(1, 'Healthy food on a chalkboard sign'), pex(2, 'Healthy food', { width: 1000, height: 1500 }), pex(3, 'Healthy food bowl'), pex(4, 'Healthy food plate')];
  const got = await findPhoto('healthy food', { key: '', pexelsKey: 'pk', fetchFn: both([], photos), used: ['pexels:3'] });
  assert.equal(got.source, 'pexels:4');
  const fallback = await findPhoto('healthy food', { key: 'k', pexelsKey: 'pk', fetchFn: both([hit(5, 'healthy food, salad')], 'down') });
  assert.equal(fallback.source, 'pixabay:5');
  assert.equal(fallback.credit, undefined);
});

test('the chooser sees both sources taking turns', async () => {
  let shown;
  const got = await findPhoto(['sleep'], {
    key: 'k', pexelsKey: 'pk',
    fetchFn: both([hit(1, 'sleep, woman', { webformatURL: 'https://pixabay.com/get/1.jpg?640' }), hit(2, 'sleep, bed', { webformatURL: 'https://pixabay.com/get/2.jpg?640' })], [pex(8, 'Man asleep, good sleep')]),
    choose: async (images) => { shown = images.map((i) => Buffer.from(i.data, 'base64').toString()); return 2; },
  });
  assert.deepEqual(shown, ['img-1', 'pex-8-small', 'img-2']);
  assert.equal(got.source, 'pexels:8');
  assert.equal(got.credit, 'Photographer 8 / Pexels');
});
