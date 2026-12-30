// Writes the next post of the posting plan (schedule.mjs: Tuesday and Thursday, 10 AM US Eastern) and sends it to the
// site's automation endpoint, which keeps it until its time. Runs several times a day on GitHub Actions: each run puts
// a waiting post live once its time has come, shares what is new, and writes when a post is due and not written yet.
// Free: Gemini (free tier) picks a topic and writes; Europe PMC (free) supplies the studies.
// Env: SITE_URL, BLOG_AUTOMATION_TOKEN, GEMINI_API_KEY.
import { readFile } from 'node:fs/promises';
import { LIGHT_MODELS, askJson, geminiWasBusy, resetGeminiBusy } from './gemini.mjs';
import { findNews, findPapers, mythNotes, newsList, notesFrom, researchBeliefs } from './sources.mjs';
import { findPhoto } from './photos.mjs';
import { PHOTO_WAIT_HOURS, checkToken, commentOn, deletePosts, headingsOf, photoPending, sharePost, wentOut } from './social.mjs';
import { pingIndexNow } from './indexnow.mjs';
import { planFor } from './schedule.mjs';
import { QUIZ_SCHEMA, QUIZ_SYSTEM, builtInTopics, isQuizDue, quizPayload, quizProblems, quizPrompt, quizShare } from './quiz.mjs';
import { EDU, MYTH, beliefProblem, isDraft, noLongDashes, polish, plainWords, seasonFor, seasonNote, pagesFromLlms, slugsFromLlms, validatePost, MIN_WORDS, MAX_WORDS } from './validate.mjs';

const MIN_PAPERS = 4;
const DAY_MS = 24 * 60 * 60 * 1000;
// A post that missed its time is a real problem: a busy Gemini no longer hides it, the day's last try fails and emails.
let overdue = true; // until the plan says so
// A secret pasted with a stray space or line break must still work (Pixabay answered 400 to one).
for (const k of ['SITE_URL', 'BLOG_AUTOMATION_TOKEN', 'GEMINI_API_KEY', 'PIXABAY_API_KEY', 'PEXELS_API_KEY', 'META_PAGE_TOKEN', 'META_PAGE_NAME']) {
  if (process.env[k] !== undefined) process.env[k] = process.env[k].trim();
}
const site = (process.env.SITE_URL ?? '').replace(/\/+$/, '');
const token = process.env.BLOG_AUTOMATION_TOKEN ?? '';

async function siteFetch(path, init = {}) {
  const res = await fetch(`${site}${path}`, {
    ...init,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', ...init.headers },
  });
  const text = await res.text();
  if (!res.ok) throw Object.assign(new Error(`${init.method ?? 'GET'} ${path} → HTTP ${res.status}: ${text.slice(0, 500)}`), { status: res.status, body: text });
  return text;
}

const PLAN_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['topic', 'why', 'searches', 'newsPick'],
  properties: {
    newsPick: { type: 'integer', description: 'The number of the new study from the news list the post is built around, or 0 if none fits.' },
    topic: { type: 'string', description: 'The post idea in one line.' },
    why: { type: 'string', description: 'Why it helps shoppers now.' },
    searches: {
      type: 'array',
      minItems: 1,
      maxItems: 3,
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['main', 'about'],
        properties: {
          main: { type: 'string', description: 'The ingredient or nutrient, as it appears in study titles, e.g. "vitamin D".' },
          about: { type: 'array', maxItems: 4, items: { type: 'string' }, description: 'Outcome words, e.g. ["sleep", "insomnia"]. Empty for any.' },
        },
      },
    },
  },
};

// Myth posts: the beliefs first, each with the search that finds studies about it.
const MYTH_PLAN_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['topic', 'beliefs'],
  properties: {
    topic: { type: 'string', description: 'The theme in a few words, e.g. "drinking water".' },
    beliefs: {
      type: 'array',
      minItems: 4,
      maxItems: 6,
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['belief', 'search'],
        properties: {
          belief: { type: 'string', description: 'The belief as people say it, a positive statement, e.g. "Coffee dehydrates you".' },
          search: PLAN_SCHEMA.properties.searches.items,
        },
      },
    },
  },
};

// What a good stock-photo search looks like: a real, bright, eye-catching scene with people or food,
// never pills, bottles, text or medical close-ups.
const PHOTO_HINT = 'Three stock-photo searches for a bright, eye-catching real scene that fits the post, most specific first: e.g. ["woman stretching in morning sunlight", "woman stretching", "morning yoga"]. The first 3–5 words, the last 1–2 common words. No pills, bottles, packaging, syringes or text.';
const PHOTO_QUERIES = { type: 'array', minItems: 2, maxItems: 3, items: { type: 'string' }, description: PHOTO_HINT };

const POST_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['title', 'slug', 'kind', 'summary', 'body', 'sources', 'categorySlug', 'tags', 'photoQueries'],
  properties: {
    title: { type: 'string' },
    slug: { type: 'string' },
    kind: { type: 'string', enum: ['guide', 'news'] },
    summary: { type: 'string' },
    body: { type: 'string' },
    sources: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['title', 'url'],
        properties: { title: { type: 'string' }, url: { type: 'string' } },
      },
    },
    categorySlug: { type: 'string' },
    tags: { type: 'array', items: { type: 'string' } },
    photoQueries: PHOTO_QUERIES,
  },
};

const PHOTO_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['photos'],
  properties: {
    photos: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['slug', 'photoQueries'],
        properties: { slug: { type: 'string' }, photoQueries: PHOTO_QUERIES },
      },
    },
  },
};

// What each kind of post asks for; schedule.mjs says which day gets which. The myth style is checked by validate.mjs.
// The educational style is kept for manual use.
const STYLE = {
  question: {
    topic: 'ONE question shoppers type before they choose a supplement, vitamin or mineral: which form or type to pick ("Which magnesium is best for sleep?"), when or how to take it, what to take it with or apart from, how two options compare, how long it takes to work, or whether it is worth it for someone like them. A practical choice, not "what do trials show"',
    main: 'the ingredient as it appears in study titles, e.g. "magnesium"',
    body: `${MIN_WORDS + 100} to ${MAX_WORDS - 300} words. Open with the plain answer in two or three sentences. Then "##" headings that are the follow-up questions a shopper would ask, each answered in its first sentence. Where forms, timing or options are compared, use a short list. Include one section on who should skip it or ask a doctor or pharmacist first, and one on what to look for on the label. When the studies don't settle the question, say so plainly and say what a sensible choice looks like.`,
  },
  standard: {
    topic: 'a supplement, vitamin, mineral, herb or nutrition question that would genuinely help shoppers',
    main: 'the ingredient as it appears in study titles, e.g. "vitamin D"',
    body: `${MIN_WORDS + 100}–${MAX_WORDS - 200} words, with "##" headings. Explain what the studies found and how strong the evidence is (say when studies are small or mixed).`,
  },
  myth: {
    topic: 'a "Myth vs. truth" post: 3 to 5 popular beliefs about ONE everyday HEALTH or NUTRITION theme (for example breakfast, drinking water, sleep, sugar, eggs, protein, fat, carbs, coffee, digestion, skin and sun, exercise and age, vitamins from food), each one a belief ordinary healthy adults commonly hold (things friends say, or you read in magazines) and checkable against studies in healthy adults or the general population. Not about patients, diseases, hospitals, care homes, children, medicines, drugs, doses or brands, and not a theme the blog already covered',
    main: 'the theme as it appears in study titles, e.g. "breakfast", "dietary sugar", "egg consumption"',
    body: `${MYTH.min + 300}–${MYTH.max - 200} words, about 180 words per belief. Write so that EVERY reader understands it: a 12-year-old, an older person, someone whose first language isn't English. Everyday words only; sentences of about 12 words; never study jargon (no "randomized", "crossover", "acute", "correlates", "participants", "subcutaneous"): say "a study of 200 adults", "right away", "is linked to". Turn numbers into everyday terms ("500 ml, about two cups"). Start with 2 or 3 short sentences on why these beliefs are common. Then one section per belief in the notes, in that order, headed by what the studies found: "## Myth: <the belief>" when they show it is wrong, "## True: <the belief>" when they back it up, "## Partly true: <the belief>" when it is mixed. Keep the belief's wording, a positive statement. Under each heading, "**The truth:** " and in 6 to 10 short sentences what the studies found and what it means in daily life. End with "## What this means for you" and 3 to 5 practical tips as a list. Never mention medicines, drugs or doses.`,
  },
  educational: {
    topic: 'an EDUCATIONAL health topic for everyday readers: how a part of the body works (sleep, digestion, skin, muscles, the heart, hormones) or a healthy habit (food, movement, rest, water, sunlight, stress). It must NOT be about supplements, vitamins in pill form, medicines, drugs or doses',
    main: 'the topic as it appears in study titles, e.g. "sleep hygiene", "dietary fiber", "physical activity"',
    body: `${EDU.min + 50}–${EDU.max - 50} words, with 3 or 4 short "##" headings. Write for a 12-year-old: short sentences (about 12 words), everyday words, explain any term the first time. End with 3 to 5 simple, practical tips as a list. Never mention supplements, pills, medicines, drugs or doses.`,
  },
};

// Picks a topic and the study searches for it.
// `theme`: rewriting an existing post, so keep its theme instead of picking a new one.
// `news`: the newest studies (findNews); the planner looks at them first and builds the post on the best one.
const plan = (system, context, style, feedback, theme = null, news = []) =>
  askJson({
    system,
    schema: PLAN_SCHEMA,
    models: LIGHT_MODELS,
    prompt: `${context}

${theme ? `You are REWRITING the existing post "${theme}". Keep its theme and describe the topic as: ${STYLE[style].topic.replace(/,? ?and not a theme the blog already covered/, '')}. It` : `Pick ONE topic for the next post: ${STYLE[style].topic}. The blog must not cover it yet, and it`} must have recent human research (reviews, meta-analyses or clinical trials). Then give 1 to 3 study searches that will find that research: "main" is ${STYLE[style].main}; "about" the outcome words.${news.length ? `

Research news first. These are the newest strong studies (published in the last 3 months, newest first):
${newsList(news)}

Build the post around ONE of them when it answers an everyday question shoppers have (healthy adults, something they can buy or eat; not athletes in special conditions, not people with a disease) and the blog has not covered it: set newsPick to its number and make the topic about what it found. Prefer big reviews and meta-analyses over small trials. If none fits, set newsPick to 0 and pick a topic as usual.` : '\n\nSet newsPick to 0.'}${feedback ? `\n\nYour previous idea did not work: ${feedback} Pick a different, better-researched topic.` : ''}`,
  });

// Myth posts: pick the popular beliefs first, each with the study search that checks it.
const planMyths = (system, context, feedback, theme = null, note = '') =>
  askJson({
    system,
    schema: MYTH_PLAN_SCHEMA,
    models: LIGHT_MODELS,
    prompt: `${context}

${theme ? `You are REWRITING the existing post "${theme}": keep its theme.` : 'Pick ONE theme for the next post that the blog does not cover yet.'} The post is ${STYLE.myth.topic.replace(/,? ?and not a theme the blog already covered/, '')}.

${note ? `The owner asked: ${note}\n\n` : ''}List 4 to 6 beliefs about that theme that ordinary people really say (the kind of thing a friend tells you; never about lab tests, scans or measurements, and never naming a disease, illness or condition: say "Eggs are bad for your heart", not "Eggs cause heart disease"), each written the way people say it, as a positive statement ("Coffee dehydrates you", never "… does not …"). For each, give ONE study search that finds human research testing exactly that belief: "main" is the subject as it appears in study titles (e.g. "coffee", "water intake"); "about" the outcome words (e.g. ["hydration", "urine"]).${feedback ? `\n\nYour previous list did not work: ${feedback}` : ''}`,
  });

const write = (system, notes, context, topic, style, feedback) =>
  askJson({
    system,
    schema: POST_SCHEMA,
    prompt: `${context}

Topic: ${topic}

Research notes: the ONLY facts you may use. Each study has its URL; cite only these URLs.
<notes>
${notes}
</notes>

Write the post as JSON:
- title: ${style === 'question' ? 'the question itself, the way a shopper would type it, under 60 characters (e.g. "Which magnesium is best for sleep?").' : style === 'myth' ? 'starts with "Myth or truth:" and names the theme, under 70 characters (e.g. "Myth or truth: 4 beliefs about breakfast").' : `specific and useful, no clickbait, the main search words near the start, under 60 characters so search results show all of it (e.g. "Omega-3 and your heart: what trials show").`}
- slug: lowercase words joined by hyphens, from the title.
- kind: ${style === 'standard' ? '"news" if it is about research from the last 6 months, otherwise "guide".' : '"guide".'}
- summary: one or two short, simple sentences, under 155 characters so search results show all of it, for the blog list, search results and social posts. Everyday words only, no lab or study terms (say "vitamin D blood levels", not "serum 25-hydroxyvitamin D"; "how well the body absorbs it", not "bioavailability"). Say what the reader will learn.
- body: Markdown, ${STYLE[style].body} Do not repeat the title as a heading and do not include a sources section (the site adds one).
- sources: 3 to 8 of the study URLs from the notes you relied on, each with a short plain title.
- categorySlug: one slug from the category list.
- tags: 1 to 3 names from the tag list (without #) that best describe the post.
- photoQueries: ${PHOTO_HINT}${feedback ? `\n\nYour previous attempt was rejected for these reasons; fix them all:\n- ${feedback.join('\n- ')}` : ''}`,
  });

const PICK_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['pick', 'why'],
  properties: {
    pick: { type: 'integer', description: 'The number of the best photo, or 0 if none truly fits.' },
    why: { type: 'string', description: 'One short sentence.' },
  },
};

// Gemini looks at the candidate photos and picks the one a reader would instantly connect to the post.
const chooser = (post) => async (images) => {
  const { pick, why } = await askJson({
    system: 'You choose cover photos for a health and wellness blog.',
    schema: PICK_SCHEMA,
    models: LIGHT_MODELS,
    images,
    prompt: `Blog post: "${post.title}"\n${post.summary}\n\nThe ${images.length} photos below are numbered 1 to ${images.length} in order. They are deliberately real-life scenes, never products or pills: the cover should show the everyday side of the topic (the food, the activity, the person, the setting). Pick the photo a reader would most naturally connect with this post's theme, preferring bright, appealing, natural-looking ones. Answer 0 only if every photo is off-topic, shows visible text or logos, or is unpleasant.`,
  });
  console.log(`    Gemini picked ${pick || 'none'} of ${images.length}: ${why}`);
  return pick;
};

// Finds, downloads and stores a photo for a post; `used` (photo sources) grows so no photo repeats.
// Returns the search that found it, or null. `replace`: swap a photo the automation chose earlier.
async function attachPhoto(post, queries, used, replace = false) {
  const photo = await findPhoto(queries, { used, choose: chooser(post) });
  if (!photo) return null;
  const slug = post.slug;
  await siteFetch(`/api/automation/photos/${encodeURIComponent(slug)}`, {
    method: 'PUT',
    body: JSON.stringify({ image: photo.image, source: photo.source, replace, ...(photo.credit ? { credit: photo.credit, creditUrl: photo.creditUrl } : {}) }),
  });
  used.push(photo.source);
  return photo.query;
}

// Gives every published post without a photo a real one (older posts, or a run where the photo sites were down).
// Never replaces a photo; a failure here never stops the day's post.
// REDO_PHOTOS=1 (the workflow's "Redo photos" switch) also re-picks photos the automation chose.
async function addMissingPhotos(system) {
  if (!process.env.PIXABAY_API_KEY && !process.env.PEXELS_API_KEY) return;
  const redo = process.env.REDO_PHOTOS === '1' || process.env.REDO_PHOTOS === 'true';
  try {
    const { posts, usedSources } = JSON.parse(await siteFetch(`/api/automation/photos${redo ? '?redo=1' : ''}`));
    if (!posts.length) return;
    console.log(`Finding photos for ${posts.length} post(s)…`);
    const { photos } = await askJson({
      system,
      schema: PHOTO_SCHEMA,
      models: LIGHT_MODELS,
      prompt: `Suggest a stock-photo search for each blog post.\n\n${posts.map((p) => `- slug: ${p.slug}\n  title: ${p.title}\n  summary: ${p.summary}`).join('\n')}`,
    });
    const used = [...usedSources];
    for (const p of posts) {
      const queries = photos.find((x) => x.slug === p.slug)?.photoQueries ?? [];
      const found = await attachPhoto(p, queries, used, redo);
      console.log(found ? `  ${p.slug}: photo for "${found}"` : `  ${p.slug}: no good match for ${JSON.stringify(queries)}; keeping what it has`);
    }
  } catch (err) {
    console.log(`Photos skipped: ${err instanceof Error ? err.message : err}`);
  }
}

// Shares a published post to Facebook and Instagram (when META_PAGE_TOKEN is set) and records it on the
// site once either network took it, so it is never shared twice; never fails the run.
// `manual`: the owner asked for this post ("Share an existing post"), so it goes out even without a photo.
// Returns whether it went out.
async function share(slug, manual = false) {
  if (!process.env.META_PAGE_TOKEN) return false;
  try {
    const p = JSON.parse(await siteFetch(`/api/posts/${encodeURIComponent(slug)}`));
    const image = p.cover?.imageUrl ? (p.cover.imageUrl.startsWith('/') ? site + p.cover.imageUrl : p.cover.imageUrl) : null;
    if (!manual && photoPending({ imageUrl: image, publishedAt: p.publishedAt })) {
      console.log(`Waiting to share ${slug}: no photo yet (the next run looks again; after ${PHOTO_WAIT_HOURS} h it goes out anyway).`);
      return false;
    }
    const result = await sharePost({ title: p.title, summary: p.summary, url: p.url, imageUrl: image, tags: p.tags ?? [], product: p.product ?? null, headings: headingsOf(p.bodyHtml) }, { only: (process.env.SHARE_ONLY ?? '').trim() });
    console.log(`Shared ${slug}: ${JSON.stringify(result)}`);
    if (wentOut(result) && !process.env.SHARE_ONLY) await siteFetch(`/api/automation/shared/${encodeURIComponent(slug)}`, { method: 'PUT', body: '{}' });
    return wentOut(result);
  } catch (err) {
    console.log(`Sharing ${slug} failed: ${err instanceof Error ? err.message : err}`);
    return false;
  }
}

// Puts the waiting post live once its time has come; shareWaiting() then shares it. Never fails the run: the next one tries again.
async function releaseDue() {
  try {
    const { posts } = JSON.parse(await siteFetch('/api/automation/release', { method: 'POST', body: '{}' }));
    for (const p of posts) console.log(`Live now: ${p.url}`);
    if (posts.length) console.log(`IndexNow: ${await pingIndexNow([...posts.map((p) => p.url), `${site}/blog/`], { site })}`);
  } catch (err) {
    console.log(`::warning::Waiting posts could not go live: ${err instanceof Error ? err.message : err}`);
  }
}

// Posts published but not shared yet, e.g. ones the owner published in Admin.
async function shareWaiting() {
  if (!process.env.META_PAGE_TOKEN) return;
  try {
    const { posts } = JSON.parse(await siteFetch('/api/automation/unshared'));
    for (const slug of posts) {
      // Search engines hear about it now too: it was a draft when it was written.
      if (await share(slug)) console.log(`IndexNow: ${await pingIndexNow([`${site}/blog/${slug}/`, `${site}/blog/`], { site })}`);
    }
  } catch (err) {
    console.log(`Sharing waiting posts skipped: ${err instanceof Error ? err.message : err}`);
  }
}

// Published Health IQ tests whose share time has come (the site decides: the run after Publish, one a day). Never fails the run.
async function shareQuizzes() {
  if (!process.env.META_PAGE_TOKEN) return;
  try {
    const { quizzes } = JSON.parse(await siteFetch('/api/automation/quizzes/unshared'));
    for (const q of quizzes) {
      const result = await sharePost(quizShare(q));
      console.log(`Shared Health IQ test ${q.slug}: ${JSON.stringify(result)}`);
      if (wentOut(result)) await siteFetch(`/api/automation/quizzes/${encodeURIComponent(q.slug)}/shared`, { method: 'PUT', body: '{}' });
    }
  } catch (err) {
    console.log(`Sharing Health IQ tests skipped: ${err instanceof Error ? err.message : err}`);
  }
}

// Once a week (from Monday, US Eastern): write a new Health IQ test and save it as a draft for the owner to
// review and publish in Admin → Health IQ. A busy Gemini or a failed check just leaves it to the next try.
async function weeklyQuiz() {
  try {
    const { quizzes, usedSources } = JSON.parse(await siteFetch('/api/automation/quizzes'));
    if (!isQuizDue(quizzes, new Date())) return;
    const quizzesPage = await fetch(`${site}/quizzes/`).then((r) => (r.ok ? r.text() : ''), () => '');
    const topics = [...builtInTopics(quizzesPage), ...quizzes.map((q) => q.title)];
    const posts = JSON.parse(await siteFetch('/api/posts?limit=30')).map((p) => ({ slug: p.slug, title: p.title }));
    let prompt = quizPrompt({ topics, posts });
    for (let attempt = 1; attempt <= 2; attempt++) {
      console.log(`Writing this week's Health IQ test (attempt ${attempt})…`);
      const quiz = noLongDashes(await askJson({ system: QUIZ_SYSTEM, schema: QUIZ_SCHEMA, prompt }));
      const problems = quizProblems(quiz);
      if (problems.length) {
        console.log(`  Not usable: ${problems.join('; ')}`);
        prompt += `\n\nYour last test had these problems, fix them: ${problems.join('; ')}`;
        continue;
      }
      const body = quizPayload(quiz, posts.map((p) => p.slug));
      if (process.env.PIXABAY_API_KEY || process.env.PEXELS_API_KEY) {
        try {
          const photo = await findPhoto(quiz.photoQueries, { used: [...usedSources], choose: chooser({ slug: quiz.slug, title: quiz.title, summary: quiz.intro }) });
          if (photo) Object.assign(body, { image: photo.image, imageSource: photo.source });
          console.log(photo ? `  Photo: "${photo.query}"` : '  No good photo match; it will go to Facebook only.');
        } catch (err) {
          console.log(`  No photo: ${err instanceof Error ? err.message : err}`);
        }
      }
      const saved = JSON.parse(await siteFetch('/api/automation/quizzes', { method: 'POST', body: JSON.stringify(body) }));
      console.log(`Health IQ test "${quiz.title}" is waiting for review: ${saved.admin}`);
      return;
    }
  } catch (err) {
    console.log(`Health IQ test skipped this try: ${err instanceof Error ? err.message : err}`);
  }
}

async function main() {
  // CHECK_FACEBOOK (the workflow's "Check the Facebook token" input): test META_PAGE_TOKEN, post nothing.
  if (process.env.CHECK_FACEBOOK === 'true') {
    for (const line of await checkToken()) console.log(line);
    return;
  }
  if (!site || !token || !process.env.GEMINI_API_KEY) throw new Error('Set SITE_URL, BLOG_AUTOMATION_TOKEN and GEMINI_API_KEY');

  const system = await readFile(new URL('./prompt.md', import.meta.url), 'utf8');
  await addMissingPhotos(system);

  // COMMENT_ON (+ SHARE_SLUG for the link): add the first comment to posts already out, post nothing new.
  const commentIds = (process.env.COMMENT_ON ?? '').trim();
  if (commentIds) {
    const slug = (process.env.SHARE_SLUG ?? '').trim().replace(/^.*\/blog\//, '').replace(/\/+$/, '');
    if (!slug) throw new Error('COMMENT_ON needs the post address in "Share an existing post".');
    const { url } = JSON.parse(await siteFetch(`/api/posts/${encodeURIComponent(slug)}`));
    console.log(`Comments: ${JSON.stringify(await commentOn(commentIds, url))}`);
    return;
  }
  // DELETE_POSTS (the workflow's "Delete posts" input): remove posts first; with SHARE_SLUG the post is then shared again.
  const deleteIds = (process.env.DELETE_POSTS ?? '').trim();
  if (deleteIds) {
    const deleted = await deletePosts(deleteIds);
    console.log(`Deleted: ${JSON.stringify(deleted)}`);
    if (Object.values(deleted).some((v) => v.startsWith('failed'))) throw new Error('A post could not be deleted; nothing was shared again.');
  }
  // SHARE_SLUG (the workflow's "Share a post" input): share one existing post now, write nothing.
  const shareSlug = (process.env.SHARE_SLUG ?? '').trim().replace(/^.*\/blog\//, '').replace(/\/+$/, '');
  if (shareSlug) {
    await share(shareSlug, true);
    return;
  }
  await releaseDue();
  await shareWaiting();
  await shareQuizzes();
  await weeklyQuiz();

  const { runs } = JSON.parse(await siteFetch('/api/automation/posts'));

  // REWRITE_SLUG (the workflow's "Rewrite a post"): write one of this automation's posts again, under the
  // same address, keeping its date, photo and share record. Nothing new is published or shared.
  const rewriteSlug = (process.env.REWRITE_SLUG ?? '').trim().replace(/^.*\/blog\//, '').replace(/\/+$/, '');
  if (rewriteSlug) {
    const old = runs.find((r) => r.slug === rewriteSlug);
    if (!old) throw new Error(`"${rewriteSlug}" is not a post this automation wrote; nothing was changed.`);
    const picked = chosenStyle();
    const style = picked && picked !== 'refresh' ? picked : /\bmyths?\b/i.test(old.title) ? 'myth' : 'standard';
    await rewritePost({ system, runs, slug: rewriteSlug, title: old.title, style, note: (process.env.REWRITE_NOTE ?? '').trim() });
    return;
  }

  // POST_STYLE (workflow input) picks the style for this one run; otherwise the plan does.
  // FORCE_POST (the workflow's "Publish now" switch) writes a post and puts it live right away; written in the
  // two days around a planned time, it takes that post's place.
  const force = process.env.FORCE_POST === '1' || process.env.FORCE_POST === 'true';
  const due = planFor(runs, new Date());
  overdue = due?.late ?? false;
  if (!force && !due) {
    console.log(`Nothing to write now (the last automated post was written ${runs[0]?.createdAt ?? 'never'}).`);
    return;
  }
  const publishAt = force || due.late ? null : due.at.toISOString();
  let style = chosenStyle() ?? due?.style ?? 'question';

  // A refresh brings an older post up to date with today's research. With none old enough yet, a new post is written.
  if (style === 'refresh') {
    const { post } = JSON.parse(await siteFetch('/api/automation/refresh'));
    if (post) {
      const live = JSON.parse(await siteFetch(`/api/posts/${encodeURIComponent(post.slug)}`));
      const headings = headingsOf(live.bodyHtml);
      await rewritePost({
        system, runs, slug: post.slug, title: post.title, style: 'standard', refresh: true,
        note: `Bring this post up to date with the notes and keep answering the question in its title.${headings.length ? ` Its sections were: ${headings.join(' | ')}. Keep the ones the notes support, in clearer words.` : ''}`,
      });
      return;
    }
    console.log('No post is old enough to refresh yet; writing a new one.');
    style = 'standard';
  }

  const { context: siteNotes, llms } = await siteContext(runs);

  // The first post in the 3 weeks before a season starts is about that season (either style).
  const season = seasonFor(runs, new Date());
  const context = season ? `${siteNotes}\n\n${seasonNote(season)}` : siteNotes;
  console.log(`Post #${runs.length + 1}: ${style}${season ? `, about ${season.name}` : ''}.`);

  await researchAndWrite({
    system, context, style,
    linkable: slugsFromLlms(llms),
    pages: pagesFromLlms(llms, site).map((p) => p.path),
    existing: [...runs.map((r) => r.slug), ...slugsFromLlms(llms)],
    publish: async (ready, photoQueries) => {
      const result = JSON.parse(await siteFetch('/api/automation/posts', { method: 'POST', body: JSON.stringify(publishAt ? { ...ready, publishAt } : ready) }));
      // A post waiting for its time (or, if the site says so, for the owner) is not announced or shared yet:
      // releaseDue() and shareWaiting() do that on the run after it goes live.
      const draft = isDraft(result);
      console.log(result.status === 'scheduled' ? `"${ready.title}" goes live at ${result.publishAt}.` : draft ? `"${ready.title}" is waiting for review: ${result.admin}` : `Published: ${result.url}`);
      if (draft && result.status !== 'scheduled' && process.env.GITHUB_ACTIONS) console.log('::notice::A new post is waiting for review in Admin → Blog.');
      // Tell Bing (and so ChatGPT search / Copilot) about the new post and the updated blog list right away.
      if (!draft) console.log(`IndexNow: ${await pingIndexNow([result.url, `${site}/blog/`], { site })}`);
      // The photo comes second: a post without one still goes out (and gets one on a later run).
      if (process.env.PIXABAY_API_KEY || process.env.PEXELS_API_KEY) {
        try {
          const { usedSources } = JSON.parse(await siteFetch('/api/automation/photos'));
          const found = await attachPhoto(ready, photoQueries, usedSources);
          console.log(found ? `Photo: "${found}"` : `No good photo match for ${JSON.stringify(photoQueries)}; the post keeps its cover.`);
        } catch (err) {
          console.log(`No photo: ${err instanceof Error ? err.message : err}`);
        }
      }
      if (!draft) await share(ready.slug);
    },
  });
}

const chosenStyle = () => (['question', 'standard', 'myth', 'refresh'].includes(process.env.POST_STYLE ?? '') ? process.env.POST_STYLE : null);

// Writes one of this automation's posts again under the same address, keeping its date, photo and share record.
// `refresh`: the posting plan's own update. The title stays too, since searchers already know the post by it.
async function rewritePost({ system, runs, slug, title, style, note = '', refresh = false }) {
  console.log(`${refresh ? 'Refreshing' : 'Rewriting'} ${slug} (${style}).`);
  const { context, llms } = await siteContext(runs.filter((r) => r.slug !== slug));
  await researchAndWrite({
    system, context, style, theme: title,
    linkable: slugsFromLlms(llms).filter((x) => x !== slug),
    pages: pagesFromLlms(llms, site).map((p) => p.path),
    existing: [...runs.map((r) => r.slug), ...slugsFromLlms(llms)].filter((x) => x !== slug),
    firstFeedback: note ? [`the owner asked for a rewrite: ${note}`] : null,
    note,
    fixSlug: slug,
    publish: async (ready) => {
      const body = refresh ? { ...ready, title, refresh: true } : ready;
      const result = JSON.parse(await siteFetch(`/api/automation/posts/${encodeURIComponent(slug)}`, { method: 'PUT', body: JSON.stringify(body) }));
      console.log(`${refresh ? 'Refreshed' : 'Rewritten'}: ${result.url}`);
      if (!isDraft(result)) console.log(`IndexNow: ${await pingIndexNow([result.url], { site })}`);
    },
  });
}

// What the writer is told about the site: categories, tags, posts on the blog, and past automated topics.
async function siteContext(runs) {
  const categories = JSON.parse(await siteFetch('/api/categories'));
  // The site's #tags (one shared list); posts may only use these.
  const bundle = categories.length ? JSON.parse(await siteFetch(`/api/categories/${categories[0].slug}`)) : { tags: [] };
  const tagList = (bundle.tags ?? []).map((t) => `#${t.name}`).join(' ');
  const llms = await siteFetch('/llms.txt');
  const onSite = llms.includes('## Blog') ? llms.slice(llms.indexOf('## Blog')) : '(no posts yet)';
  const pastTitles = runs.map((r) => `- ${r.title}`).join('\n') || '(none yet)';
  const context = `Categories (slug: name):\n${categories.map((c) => `- ${c.slug}: ${c.name}`).join('\n')}

Tags you may use:\n${tagList}

Already on the blog:\n${onSite}

Product guides on the site (address: what it helps with):\n${pagesFromLlms(llms, site).map((p) => `- ${p.path}: ${p.about}`).join('\n') || '(none)'}

Topics written by this automation before (including ones the owner removed; never repeat these):\n${pastTitles}

Today is ${new Date().toISOString().slice(0, 10)}.`;
  return { context, llms };
}

// Finds research, writes the post and hands it to `publish` once it passes every rule (3 tries each).
// `theme`/`fixSlug`: a rewrite keeps the old post's theme and address.
async function researchAndWrite({ system, context, style, existing, publish, linkable = [], pages = [], theme = null, fixSlug = null, firstFeedback = null, note = '' }) {
  // Find a topic with enough research behind it (up to 3 ideas).
  let topic = null;
  let papers = [];
  let feedback = null;
  let notes = null;
  // Myth posts: the beliefs first, then studies for each one; at least 3 beliefs must have studies.
  for (let attempt = 1; style === 'myth' && attempt <= 3 && !notes; attempt++) {
    const idea = await planMyths(system, context, feedback, theme, note);
    // Beliefs the post check would always reject (e.g. "… heart disease") are dropped here, not after 5 writes.
    const problems = idea.beliefs.map((b) => beliefProblem(b.belief)).filter(Boolean);
    if (problems.length) console.log(`Dropped: ${problems.join('; ')}.`);
    const usable = idea.beliefs.filter((b) => !beliefProblem(b.belief));
    const kept = (await researchBeliefs(usable)).slice(0, 5);
    console.log(`Idea ${attempt}: ${idea.topic}: ${kept.length} of ${idea.beliefs.length} beliefs usable with studies (${kept.map((k) => k.belief).join(' | ')}).`);
    if (kept.length >= MYTH.minMyths) {
      notes = mythNotes(kept);
      papers = [...new Map(kept.flatMap((k) => k.papers).map((p) => [p.url, p])).values()];
      topic = `Myth or truth about ${idea.topic}. Cover exactly these beliefs, in this order: ${kept.map((k) => `"${k.belief}"`).join(', ')}.`;
    } else {
      const missing = usable.filter((b) => !kept.some((k) => k.belief === b.belief)).map((b) => `"${b.belief}"`);
      feedback = [
        missing.length ? `no studies were found for ${missing.join(', ')}. Pick beliefs that researchers have actually tested.` : '',
        problems.length ? `These can't be used: ${problems.join('; ')}.` : '',
      ].filter(Boolean).join(' ');
    }
  }
  if (style === 'myth' && !notes) throw new Error('No myth theme with studies for 3 beliefs was found; nothing was published.');
  // Standard posts look at the newest research first (a free Europe PMC search; if it fails the post still goes out).
  let news = [];
  if (style === 'standard' && !theme) {
    try {
      news = await findNews();
      console.log(`News scan: ${news.length} new studies from the last 3 months.`);
    } catch (err) {
      console.log(`News scan skipped: ${err instanceof Error ? err.message : err}`);
    }
  }
  for (let attempt = 1; style !== 'myth' && attempt <= 3 && papers.length < MIN_PAPERS; attempt++) {
    const idea = await plan(system, context, style, feedback, theme, news);
    const lead = news[idea.newsPick - 1];
    console.log(`Idea ${attempt}: ${idea.topic}${lead ? ` (news: ${lead.title}, ${lead.published})` : ''}`);
    papers = await findPapers(idea.searches);
    // A news post needs earlier research around the new study: if the usual search is thin, look wider
    // (10 years back, and on the main subject alone).
    if (lead && papers.length < MIN_PAPERS - 1) {
      const wider = await findPapers([...idea.searches, ...idea.searches.map((x) => ({ main: x.main, about: [] }))], { years: 10 });
      papers = [...new Map([...papers, ...wider].map((p) => [p.url, p])).values()];
    }
    // The new study the post is built on always comes first in the notes.
    if (lead) papers = [lead, ...papers.filter((p) => p.url !== lead.url)];
    console.log(`Found ${papers.length} studies.`);
    topic = lead
      ? `${idea.topic}. This is a news post: open with the new study [1] (${lead.kind}, published ${lead.published}) and what it found, then use the other studies to show how it fits with earlier research.`
      : idea.topic;
    // A news pick that didn't lead to enough studies isn't offered again.
    if (lead && papers.length < MIN_PAPERS) news = news.filter((n) => n !== lead);
    if (papers.length < MIN_PAPERS) feedback = `only ${papers.length} recent studies were found for "${idea.topic}".`;
  }
  if (style !== 'myth' && papers.length < MIN_PAPERS) throw new Error('No topic with enough recent research was found; nothing was published.');
  notes ??= notesFrom(papers);
  const allowed = papers.map((p) => p.url);

  feedback = firstFeedback;
  resetGeminiBusy(); // only the writing counts: a backup model wrote a weaker post
  // Myth posts get 5 tries: short sentences AND enough words is the hardest mix for the writer.
  const tries = style === 'myth' ? 5 : 3;
  for (let attempt = 1; attempt <= tries; attempt++) {
    console.log(`Writing (attempt ${attempt})…`);
    let post;
    try {
      post = await write(system, notes, context, topic, style, feedback);
      if (fixSlug) post.slug = fixSlug;
    } catch (err) {
      if (!err.invalidJson) throw err;
      post = { _error: 'the response was not valid JSON' };
    }
    // Long dashes, stock openers and links to pages that don't exist are fixed here, never left to the writer.
    if (!post._error) post = polish(post, { site, linkable, pages });
    // Myth posts: swap simple study words for everyday ones here instead of rejecting the post for them.
    if (!post._error && style === 'myth') {
      const swapped = plainWords(post);
      if (swapped.length) console.log(`Plain words: replaced ${swapped.join(', ')}.`);
    }
    let errors = post._error ? [post._error] : validatePost(post, existing, allowed, style);
    if (errors.length === 0) {
      const { photoQueries, ...ready } = post;
      try {
        await publish(ready, photoQueries);
        return;
      } catch (err) {
        // The site refused it (slug taken, or a rule the local check missed): try once more with the reason.
        if (err.status !== 409 && err.status !== 422) throw err;
        errors = [err.status === 409 ? `slug "${post.slug}" is already used; choose another` : `the site rejected it: ${err.body}`];
      }
    }
    console.log(`Rejected: ${errors.join('; ')}`);
    feedback = errors;
  }
  // Written by a backup model because Gemini was busy: the main model will likely do better on the next try.
  throw Object.assign(new Error(`The post failed validation ${tries} times; nothing was published.`), { busy: geminiWasBusy() });
}

main().catch((err) => {
  const message = err instanceof Error ? err.message : String(err);
  // Busy free services (Gemini or Europe PMC) on a scheduled try: stop quietly and let a later try write the post
  // (nothing was published, so it is still due). The last try of the day emails only once the post
  // has missed its time, so a busy Gemini never sends mail but a stuck blog still does.
  if (err?.busy && process.env.SCHEDULED === 'true' && (process.env.LATER_TRY === 'true' || !overdue)) {
    console.log(`::warning::Gemini or Europe PMC is busy (${message}). Nothing was published; a later try will write the post.`);
    return;
  }
  console.error(message);
  process.exit(1);
});
