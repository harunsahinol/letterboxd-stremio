// Stores the anonymous usage counts (see src/stats.js) in Cloudflare D1, for
// the Workers deployment. Same rules as netlify/stats-store.js:
//  - on only when the STATS_SECRET secret (16+ chars) and the STATS_DB binding
//    are both set, so forks count nothing unless their owner opts in;
//  - per-day hashes are deleted when the day is rolled up into totals.
//
// Tables (created on first use):
//   seen(day, hash, tag)   one row per install active that day (first tag kept)
//   views(day, n)          configure page visits per day
//   days(day, json)        finished daily totals (summarizeDay() results)

import { summarizeDay, dailyHash } from "./stats.js";

const dayOf = (t = Date.now()) => new Date(t).toISOString().slice(0, 10);

const SCHEMA = [
  "CREATE TABLE IF NOT EXISTS seen (day TEXT NOT NULL, hash TEXT NOT NULL, tag TEXT NOT NULL, PRIMARY KEY (day, hash))",
  "CREATE TABLE IF NOT EXISTS views (day TEXT PRIMARY KEY, n INTEGER NOT NULL)",
  "CREATE TABLE IF NOT EXISTS days (day TEXT PRIMARY KEY, json TEXT NOT NULL)",
];

export function d1Stats(env) {
  const secret = (env && env.STATS_SECRET) || "";
  const db = env && env.STATS_DB;
  if (secret.length < 16 || !db) return null;

  let ready = null;
  const init = () => (ready ||= db.batch(SCHEMA.map((q) => db.prepare(q))).catch((e) => ((ready = null), Promise.reject(e))));

  // Installs this isolate already recorded today (saves D1 writes).
  let seenDay = null;
  let seenSet = new Set();

  async function track(ev) {
    await init();
    const day = dayOf();
    if (ev.type === "install") {
      if (seenDay !== day) {
        seenDay = day;
        seenSet = new Set();
      }
      const h = await dailyHash(secret, day, ev.key);
      if (seenSet.has(h)) return;
      seenSet.add(h);
      if (seenSet.size > 50000) seenSet.clear();
      await db.prepare("INSERT OR IGNORE INTO seen (day, hash, tag) VALUES (?, ?, ?)").bind(day, h, ev.tag).run();
    } else if (ev.type === "view") {
      await db
        .prepare("INSERT INTO views (day, n) VALUES (?, 1) ON CONFLICT (day) DO UPDATE SET n = n + 1")
        .bind(day)
        .run();
    }
  }

  async function countDay(day) {
    const [seen, views] = await db.batch([
      db.prepare("SELECT tag FROM seen WHERE day = ?").bind(day),
      db.prepare("SELECT n FROM views WHERE day = ?").bind(day),
    ]);
    const tags = seen.results.map((r) => r.tag);
    return summarizeDay(day, tags, views.results.length ? views.results[0].n : 0);
  }

  async function pendingDays() {
    const { results } = await db
      .prepare("SELECT day FROM seen UNION SELECT day FROM views EXCEPT SELECT day FROM days ORDER BY day")
      .all();
    return results.map((r) => r.day);
  }

  async function finishedDays() {
    const { results } = await db.prepare("SELECT json FROM days ORDER BY day").all();
    return results.map((r) => JSON.parse(r.json));
  }

  // Finished totals plus live counts for days not rolled up yet (including today).
  async function readStats() {
    await init();
    const today = dayOf();
    const done = await finishedDays();
    const live = await Promise.all((await pendingDays()).map(countDay));
    const days = [...done, ...live].sort((a, b) => (a.day < b.day ? -1 : 1));
    if (!days.some((d) => d.day === today)) days.push(summarizeDay(today, [], 0));
    return { today, days };
  }

  // Rolls every finished day into `days` and deletes its per-day rows.
  async function rollup() {
    await init();
    const today = dayOf();
    const rolled = [];
    const { results } = await db.prepare("SELECT day FROM seen UNION SELECT day FROM views ORDER BY day").all();
    for (const { day } of results) {
      if (day >= today) continue;
      const summary = await countDay(day);
      await db.batch([
        db.prepare("INSERT OR IGNORE INTO days (day, json) VALUES (?, ?)").bind(day, JSON.stringify(summary)),
        db.prepare("DELETE FROM seen WHERE day = ?").bind(day),
        db.prepare("DELETE FROM views WHERE day = ?").bind(day),
      ]);
      rolled.push(day);
    }
    return rolled;
  }

  return { track, readStats, rollup };
}
