// YouTube Shorts through Zernio (free for 2 accounts, https://docs.zernio.com), used since Buffer's free plan stopped posting there.
// Zernio fetches the MP4 from its public address. YouTube itself makes a short vertical video a Short.
const API = 'https://api.zernio.com/v2';

async function call(path, { key, fetchFn, method = 'GET', body, idempotencyKey }) {
  const res = await fetchFn(`${API}${path}`, {
    method,
    headers: { Authorization: `Bearer ${key}`, ...(body ? { 'Content-Type': 'application/json' } : {}), ...(idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const data = await res.json().catch(() => ({}));
  if (res.ok) return data;
  throw Object.assign(new Error(`Zernio → ${data.error?.message ?? `HTTP ${res.status}`}`), { code: data.error?.code, existing: data.error?.details?.existingPostId });
}

/** The id of the one YouTube channel connected in Zernio. */
export async function zernioChannel(opts) {
  const { data } = await call('/accounts?platform=youtube', opts);
  if (!data?.length) throw new Error('no YouTube channel is connected in Zernio');
  if (data.length > 1) throw new Error('more than one YouTube channel is connected in Zernio: keep only the right one');
  if (data[0].status !== 'connected' || data[0].needsReconnection) throw new Error('the YouTube channel must be connected again in Zernio');
  return data[0].id;
}

const leg = (post) => post.platforms?.find((p) => p.platform === 'youtube') ?? {};
const dead = (post) => ['failed', 'cancelled'].includes(post.status) || ['failed', 'cancelled'].includes(leg(post).status);

/**
 * Uploads one video and waits for the result: { id, done, url }. `done` is false when it is still on its way after the wait.
 * A post of the same `ref` that did not fail is reused, so a video never goes out twice.
 */
export async function zernioVideo({ ref, title, description, videoUrl, visibility = 'public', synthetic = false, key, fetchFn, wait, tries = 18 }) {
  const opts = { key, fetchFn };
  const accountId = await zernioChannel(opts);
  const before = (await call(`/posts?externalId=${encodeURIComponent(ref)}&accountId=${encodeURIComponent(accountId)}`, opts)).data ?? [];
  let id = before.find((p) => !dead(p))?.id;
  if (!id) {
    try {
      ({ id } = await call('/posts', { ...opts, method: 'POST', idempotencyKey: `${ref}-${before.length}`, body: {
        content: description, externalId: ref, publishNow: true,
        mediaItems: [{ type: 'video', url: videoUrl }],
        platforms: [{ platform: 'youtube', accountId, platformOptions: { title, visibility, categoryId: '27', madeForKids: false, containsSyntheticMedia: synthetic } }],
      } }));
    } catch (err) {
      if (err.code !== 'duplicate_content' || !err.existing) throw err;
      id = err.existing;
    }
  }
  // Only a definite failure counts as failed: a slow upload is on its way and must not be repeated.
  for (let i = 0; i < tries; i++) {
    let post;
    try { post = await call(`/posts/${encodeURIComponent(id)}`, opts); } catch { /* the post exists; ask again */ }
    if (post && dead(post)) throw new Error(`YouTube did not take the video: ${leg(post).error?.message ?? 'no reason given'}`);
    if (post && leg(post).status === 'published') return { id, done: true, url: leg(post).platformPostUrl };
    await wait(10_000);
  }
  return { id, done: false };
}
