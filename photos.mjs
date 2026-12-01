// Real photos for posts from Pixabay (PIXABAY_API_KEY, pixabay.com/api/docs) and Pexels (PEXELS_API_KEY,
// pexels.com/api), both free. Photos are downloaded, not hotlinked: the site stores them and serves them
// from its own address (/blog/images/…). Pixabay needs no credit; a Pexels photo carries one
// ("Photo: Jane Doe / Pexels", linked to the photo's Pexels page), shown under the cover.
const ENDPOINT = 'https://pixabay.com/api/';
const PEXELS = 'https://api.pexels.com/v1/search';
// Tags that suggest words in the picture: covers must not carry text.
const TEXTY = /\b(text|word|words|sign|signs|signage|letter|letters|quote|label|labels|poster|banner|book|books|newspaper|screen|chalkboard|note|notes|logo|typography|menu|neon|font|alphabet)\b/i;

export const looksTexty = (tags) => TEXTY.test(tags ?? '');
// No pill, capsule or needle close-ups: posts show real life, not medicine.
const MEDICAL = /\b(pill|pills|capsule|capsules|tablet|tablets|syringe|syringes|needle|needles|injection|vaccine|drugs)\b/i;
export const looksMedical = (tags) => MEDICAL.test(tags ?? '');

const STOP = new Set(['and', 'with', 'the', 'for', 'from', 'into', 'onto', 'over', 'under', 'near']);
const words = (s) => new Set(String(s).toLowerCase().match(/[a-z]+/g) ?? []);
// The words of a search that matter (2+ letters after "a", "of", "with"… are dropped).
const keyWords = (query) => [...words(query)].filter((w) => w.length > 2 && !STOP.has(w));

// How many of the search words a photo's tags contain (more = closer to what was asked).
export function score(query, tags) {
  const t = words(tags);
  return keyWords(query).filter((w) => t.has(w)).length;
}

// A photo must match most of the search, not one stray word ("customer" alone isn't a pharmacy).
export const needed = (query) => {
  const n = keyWords(query).length;
  return n <= 2 ? n : Math.max(2, Math.ceil(n * 0.6));
};

const MAX_CANDIDATES = 8;
const PER_SOURCE = 4;

/**
 * Finds a photo for a post and downloads it.
 * With `choose` (Gemini looking at the candidates): up to 8 photos from the searches are shown to it
 * and it picks the one that really fits, or none. Without it: the best tag match of the first search
 * that matches well enough. No good photo: null (the post keeps its drawn cover).
 * @param {string|string[]} queries specific first, simple last
 * @param {{choose?: (images: {data: string, mime: string}[]) => Promise<number>}} opts choose returns 1-based index, 0 = none
 * @returns {Promise<{image: string, source: string, query: string} | null>} base64 bytes, "pixabay:<id>"
 */
export async function findPhoto(queries, opts = {}) {
  const list = [].concat(queries ?? []).filter(Boolean).slice(0, 3);
  if (!opts.choose) {
    for (const query of list) {
      const [best] = (await candidates(query, opts)).sort((a, b) => b.s - a.s);
      if (best && best.s >= needed(query)) return await take(best, query, opts);
    }
    return null;
  }
  const pool = [];
  for (const query of list) {
    for (const c of await candidates(query, opts)) {
      if (pool.length < MAX_CANDIDATES && !pool.some((p) => p.source === c.source)) pool.push({ ...c, query });
    }
  }
  if (!pool.length) return null;
  const previews = await Promise.all(pool.map((c) => download(c.preview, opts)));
  const pick = await opts.choose(previews.map((p) => ({ data: p.image, mime: 'image/jpeg' })));
  const chosen = Number.isInteger(pick) && pick >= 1 && pick <= pool.length ? pool[pick - 1] : null;
  return chosen ? await take(chosen, chosen.query, opts) : null;
}

// Downloads the full-size photo; a Pexels photo brings its credit.
async function take(c, query, opts) {
  return { ...(await download(c.full, opts)), source: c.source, query, ...(c.credit ? { credit: c.credit, creditUrl: c.creditUrl } : {}) };
}

async function download(url, { fetchFn = fetch }) {
  const img = await fetchFn(url);
  if (!img.ok) throw new Error(`Photo download answered HTTP ${img.status}`);
  return { image: Buffer.from(await img.arrayBuffer()).toString('base64') };
}

// The usable photos for one search from both sources, each source's best match first, taking turns
// (Pixabay, Pexels, Pixabay…) so the chooser sees both. No text, no pills, landscape, not used yet.
async function candidates(query, opts) {
  const [a, b] = await Promise.all([pixabay(query, opts), pexels(query, opts)]);
  const out = [];
  for (let i = 0; i < Math.max(a.length, b.length); i++) out.push(...[a[i], b[i]].filter(Boolean));
  return out;
}

const usable = (c, query, used) =>
  !looksTexty(c.text) && !looksMedical(c.text) && !used.includes(c.source) && c.w > c.h;

const best = (list, query) =>
  list.map((c, i) => ({ ...c, s: score(query, c.text), i }))
    .filter((c) => c.s > 0)
    .sort((x, y) => y.s - x.s || x.i - y.i)
    .slice(0, PER_SOURCE);

async function pixabay(query, { key = process.env.PIXABAY_API_KEY, fetchFn = fetch, used = [] }) {
  if (!key) return [];
  const url = new URL(ENDPOINT);
  url.search = new URLSearchParams({
    key, q: query.slice(0, 100), image_type: 'photo', orientation: 'horizontal', safesearch: 'true', min_width: '1200', per_page: '20',
  }).toString();
  const res = await fetchFn(url);
  if (!res.ok) throw new Error(`Pixabay answered HTTP ${res.status}`);
  const data = await res.json();
  const list = (data.hits ?? []).filter((h) => h.largeImageURL).map((h) => ({
    source: `pixabay:${h.id}`, text: h.tags, w: h.imageWidth, h: h.imageHeight,
    preview: h.webformatURL ?? h.largeImageURL, full: h.largeImageURL,
  }));
  return best(list.filter((c) => usable(c, query, used)), query);
}

// Pexels has no tags: its photo description (alt) is matched instead. A Pexels failure never stops the
// Pixabay search (it is the second source).
async function pexels(query, { pexelsKey = process.env.PEXELS_API_KEY, fetchFn = fetch, used = [] }) {
  if (!pexelsKey) return [];
  try {
    const url = new URL(PEXELS);
    url.search = new URLSearchParams({ query: query.slice(0, 100), orientation: 'landscape', per_page: '20' }).toString();
    const res = await fetchFn(url, { headers: { Authorization: pexelsKey } });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    const list = (data.photos ?? []).filter((p) => p.src?.large2x && p.width >= 1200).map((p) => ({
      source: `pexels:${p.id}`, text: p.alt ?? '', w: p.width, h: p.height,
      preview: p.src.medium ?? p.src.large2x, full: p.src.large2x,
      credit: `${p.photographer} / Pexels`.slice(0, 200), creditUrl: p.url,
    }));
    return best(list.filter((c) => usable(c, query, used)), query);
  } catch (err) {
    console.log(`Pexels skipped for "${query}": ${err instanceof Error ? err.message : err}`);
    return [];
  }
}
