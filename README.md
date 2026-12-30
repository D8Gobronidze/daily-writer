# Daily writer

Writes two researched wellness blog posts a week. They go live, and are shared to Facebook and Instagram, on
**Tuesday and Thursday at 10 AM US Eastern** (`schedule.mjs`):

- **Tuesday:** a question shoppers ask before they choose ("Which magnesium is best for sleep?").
- **Thursday:** the first one of the month is "Myth or truth". The 2nd and 4th are research posts. The 3rd (and a 5th)
  refresh an older post: same address, title and date, not shared again. With no post old enough, a research post goes out instead.

Each post is written the day before and waits on the site, where the owner can edit it, hide it or publish it early in Admin.
A post that misses its time still goes out the same day. An outside timer starts the workflow at 10 AM; GitHub's own schedule is the backup.

It runs on GitHub Actions (`.github/workflows/blog-post.yml`), four tries a day, using free services only:
Gemini's free tier for writing, Europe PMC for the studies each post cites, and Pixabay and Pexels for photos (a Pexels photo shows a "Photo: name / Pexels" credit).

Once a week (from Monday, US Eastern) it also writes a Health IQ test and saves it on the site as a draft. Nothing goes out
until the owner publishes it in Admin; published tests are shared to Facebook and Instagram on the next run, one a day
(`quiz.mjs`). Every question is built on one fact from `facts.json`, the fact bank: Gemini must give the fact's id,
the run rejects ids that are missing or debated, and the source name and link come from the bank. To add or correct a
fact, edit `facts.json` (`status`: settled, official-only or debated; `checked`: V = confirmed, R = open the link once).

Secrets (Settings → Secrets and variables → Actions): `SITE_URL`, `BLOG_AUTOMATION_TOKEN`, `GEMINI_API_KEY`,
`PIXABAY_API_KEY`, `PEXELS_API_KEY` (optional, pexels.com/api), `META_PAGE_TOKEN`, `BUFFER_API_KEY` (optional, TikTok and YouTube).

```sh
npm ci
npm test
```

## Scheduled reels (short videos)

`.github/workflows/reels.yml` runs every hour and runs `reels.mjs`. That script posts the videos listed in the site's schedule, `SITE_URL/social/reels/reels.json`, to the Facebook Page (as a Reel) and to Instagram (as a Reel, also shared to the feed), each at its `postAt` time. It uses the same `META_PAGE_TOKEN` as the blog posts.

The schedule and the MP4 files are stored and deployed with the site, not in this repo. Each entry looks like this:

```json
{"reels": [{"slug": "magnesium-sleep", "video": "magnesium-sleep.mp4", "postAt": "2026-12-04T19:00:00-05:00",
            "facebook": "caption with the link", "instagram": "caption, link in bio"}]}
```

- `reels-posted.json` records what has gone out (slug → Meta ids). The workflow commits it, so nothing is posted twice.
- A network that fails is tried again every hour for up to 3 days, and every failure emails.
- A reel more than 3 days late is skipped, so after an outage the Page is never flooded.
- Leave `facebook` or `instagram` empty to post to only one network.
- **YouTube goes through Zernio** (`YOUTUBE: "zernio"` in `reels.yml`, since 2026-12-29), because Buffer's free plan stopped posting there. `"off"` stops it. Mark any video uploaded by hand in `reels-posted.json`, or it goes out twice.
- YouTube through Zernio (`zernio.mjs`, secret `ZERNIO_API_KEY`, free for 2 accounts): **test_youtube** under Run workflow uploads one reel as private.
- YouTube Shorts: add a `youtube` caption (it becomes the description). The title is its first line, or `youtubeTitle`. Same Buffer account and key as TikTok. If Buffer refuses automatic YouTube posts (free plan), it sends a reminder to the Buffer phone app instead, and you publish the video from there; the app must be installed, signed in and allowed to notify. Reminder dismissed by mistake? Put the reel's slug in **remind** under Run workflow. Tick **check** under Run workflow to test the connections and the phone without posting.
- TikTok: add a `tiktok` caption (and `"tiktokAi": true` for realistic AI footage). It goes out through a free Buffer account with the TikTok profile connected. Put its API key in the `BUFFER_API_KEY` secret (scopes: account, posts and assets, read and write). Without the secret, TikTok is skipped.
- Run it by hand with Actions → **Reels (scheduled videos)** → **Run workflow**.
