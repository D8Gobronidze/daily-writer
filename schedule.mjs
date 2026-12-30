// The posting plan: what the blog publishes, and when. Two posts a week, at the hour readers are around on
// Facebook and Instagram, where each new post is shared: Tuesday and Thursday, 10 AM US Eastern.
// A post is written the day before, so a busy Gemini has many tries left before the post's time.
//   Tuesday: a question shoppers ask before they choose.
//   Thursday: the month's first one is "Myth or truth"; then research news and a refresh of an older post take turns.
const ET = 'America/New_York';
export const SLOT_HOUR = 10;
const HOUR = 60 * 60 * 1000;
// Writing starts at 5 AM Eastern the day before; a post that missed its time may still go out until midnight.
export const WRITE_AHEAD_MS = 29 * HOUR;
export const LATE_MS = 14 * HOUR;

/** Day ("YYYY-MM-DD"), weekday (1 = Monday … 7 = Sunday) and hour of a moment in US Eastern. */
export function eastern(date) {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', { timeZone: ET, year: 'numeric', month: '2-digit', day: '2-digit', weekday: 'short', hour: '2-digit', hourCycle: 'h23' })
      .formatToParts(date)
      .map((x) => [x.type, x.value]),
  );
  return { ymd: `${p.year}-${p.month}-${p.day}`, weekday: ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].indexOf(p.weekday) + 1, hour: Number(p.hour) };
}

/** The moment it is 10 AM Eastern on a day, in winter or summer time. */
export function slotTime(ymd) {
  const hour = String(SLOT_HOUR).padStart(2, '0');
  const winter = new Date(`${ymd}T${hour}:00:00-05:00`);
  return eastern(winter).hour === SLOT_HOUR ? winter : new Date(`${ymd}T${hour}:00:00-04:00`);
}

/** The kind of post a day gets, or null when nothing is planned. */
export function styleOn(ymd) {
  const day = new Date(`${ymd}T12:00:00Z`);
  if (day.getUTCDay() === 2) return 'question';
  if (day.getUTCDay() !== 4) return null;
  const nth = Math.ceil(day.getUTCDate() / 7); // which Thursday of the month
  if (nth === 1) return 'myth';
  return nth % 2 === 0 ? 'standard' : 'refresh';
}

/**
 * The post to write now: { at, style, late }, or null when there is nothing to do.
 * `runs`: what the automation wrote ({ createdAt, refreshedAt }); one written in a post's window is that post.
 */
export function planFor(runs, now) {
  for (let i = -1; i <= 2; i++) {
    const { ymd } = eastern(new Date(now.getTime() + i * 24 * HOUR));
    const style = styleOn(ymd);
    if (!style) continue;
    const at = slotTime(ymd);
    const from = at.getTime() - WRITE_AHEAD_MS;
    const until = at.getTime() + LATE_MS;
    if (now.getTime() < from || now.getTime() >= until) continue;
    const done = runs.some((r) => [r.createdAt, r.refreshedAt].some((t) => t && Date.parse(t) >= from && Date.parse(t) < until));
    return done ? null : { at, style, late: now >= at };
  }
  return null;
}
