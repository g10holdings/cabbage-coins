// A listing's web address (/listings/<slug>/), made from its Studio slug. ONE copy, used by the site build
// (.eleventy.js), the redirects, the sitemap, the CAC marketplace feed and the YouTube Shorts descriptions.
//
// Studio's "Generate" button turns "$" into "usd" ("1921 $1 Peace Dollar" -> "1921-usd1-peace-dollar"), and until
// 2026-12 the site's own filter also turned the first "dollar" into "usd", so addresses read
// "/listings/1921-usd1-peace-usd-high-relief-ngc-ms64-cac/". Now:
//   - "usd" right before a number is dropped ("usd1" -> "1", "gusd10" -> "g10", "pdusd25" -> "pd25");
//   - "dollar" stays "dollar".
// -> "/listings/1921-1-peace-dollar-high-relief-ngc-ms64-cac/". oldPageSlug() is the previous rule, kept only so the
// build can send every old address to the new one with a permanent (301) redirect (web/redirects.njk).
//
// slugify is passed in, so the engine scripts (scripts/engine, with their own node_modules) can use this file without
// the website's packages: require("../../web/utils/listingSlug.js")(slugify).
const OPTIONS = { replacement: "-", remove: /[&,+()$~%.'":*?<>{}]/g, lower: true };

module.exports = function listingSlugs(slugify) {
  const clean = (current) => slugify(String(current ?? "").replace(".", "-"), OPTIONS);
  const pageSlug = (current) => clean(current).replace(/usd(?=\d)/g, "").replace(/-{2,}/g, "-").replace(/^-+|-+$/g, "");
  const oldPageSlug = (current) => clean(current).replace("dollar", "usd");
  return { pageSlug, oldPageSlug };
};
