// Cloudflare Workers adapter.
//
// - Workers Caching ([cache] in wrangler.toml) answers repeat requests from
//   Cloudflare's cache using our Cache-Control headers, without running the
//   Worker at all (the equivalent of Netlify's durable CDN cache).
// - Letterboxd data (film pages, watched checks...) is shared between requests
//   through the Cache API. It only stores anything on a custom domain or route;
//   on a *.workers.dev address it is a no-op and only the per-isolate memory
//   cache helps, so give the public instance a custom domain.
// - The free plan allows 50 subrequests per request, so the per-request
//   budgets below are small; very large lists fill in over a few refreshes.
// - Anonymous stats: only with a STATS_DB (D1) binding and a STATS_SECRET
//   secret; see src/stats-d1.js and wrangler.toml.
import { handle } from "./addon.js";
import { setCacheBackend, cloudflareCacheBackend } from "./cache.js";
import { d1Stats } from "./stats-d1.js";

let stats; // created once per isolate

export default {
  async fetch(request, env, ctx) {
    setCacheBackend(cloudflareCacheBackend(new URL(request.url).origin));
    if (stats === undefined) stats = d1Stats(env);
    const later = (p) => ctx.waitUntil(Promise.resolve(p).catch((e) => console.error("[worker]", e && e.message)));

    return handle(request, {
      track: stats ? (ev) => later(stats.track(ev)) : null,
      stats: stats ? stats.readStats : null,
      country: request.cf && request.cf.country ? request.cf.country : null,
      maxResolvePerRequest: 15,
      maxWatchedPerRequest: 10,
      maxBackgroundResolve: 20,
      waitUntil: later,
    });
  },

  // Cron trigger (see wrangler.toml): rolls yesterday's counts into totals.
  async scheduled(event, env, ctx) {
    const s = stats === undefined ? (stats = d1Stats(env)) : stats;
    if (!s) return;
    ctx.waitUntil(s.rollup().then((days) => console.log("[stats] rolled up", days.join(", ") || "nothing")));
  },
};
