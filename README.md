# Daily writer

Writes a researched wellness blog post every 3 days, publishes it through the site's blog API and shares it to Facebook and Instagram.
It runs on GitHub Actions (`.github/workflows/blog-post.yml`), four tries a day, using free services only:
Gemini's free tier for writing, Europe PMC for the studies each post cites, and Pixabay and Pexels for photos (a Pexels photo shows a "Photo: name / Pexels" credit).

Once a week (from Monday, US Eastern) it also writes a Health IQ test and saves it on the site as a draft. Nothing goes out
until the owner publishes it in Admin; published tests are shared to Facebook and Instagram on Wednesday at 9 AM Eastern
(`quiz.mjs`). Every question is built on one fact from `facts.json`, the fact bank: Gemini must give the fact's id,
the run rejects ids that are missing or debated, and the source name and link come from the bank. To add or correct a
fact, edit `facts.json` (`status`: settled, official-only or debated; `checked`: V = confirmed, R = open the link once).

Secrets (Settings → Secrets and variables → Actions): `SITE_URL`, `BLOG_AUTOMATION_TOKEN`, `GEMINI_API_KEY`,
`PIXABAY_API_KEY`, `PEXELS_API_KEY` (optional, pexels.com/api), `META_PAGE_TOKEN`.

```sh
npm ci
npm test
```
