import fs from "node:fs/promises";
import path from "node:path";
import { getDashboardState } from "../src/admin-server.js";

const outputPath = path.resolve("admin", "static-state.json");
const state = await getDashboardState();
// The hosted snapshot is committed after every run, so keep it small: the
// rejected-articles audit list needs only what the admin page shows (about
// 20 MB of full article text otherwise went into git each hour).
const keep = ["title", "cityCode", "sourceName", "postedBy", "publishedAt", "newsLink"];
for (const report of state.reports || []) {
  if (!Array.isArray(report.rejectedArticles)) continue;
  report.rejectedArticles = report.rejectedArticles.map((item) => {
    const article = item.article || item;
    return { article: Object.fromEntries(keep.filter((key) => article[key] != null).map((key) => [key, article[key]])), reasons: item.reasons || [] };
  });
}
state.staticExport = true;
state.generatedFor = "github-pages";
await fs.writeFile(outputPath, `${JSON.stringify(state, null, 2)}\n`, "utf8");
console.log(`Wrote ${outputPath}`);

// Titles come from other websites: drop anything Markdown or GitHub would act on.
const plain = (value) => String(value || "").replace(/[\r\n|`<>[\]\\*_@#]/g, " ").replace(/\s+/g, " ").trim();
// Tracking codes (?utm_source=…) make one article look like two.
const cleanLink = (value) => {
  try {
    const url = new URL(value);
    for (const key of [...url.searchParams.keys()]) {
      if (/^(utm_|fbclid$|gclid$|ocid$|ref$)/i.test(key)) url.searchParams.delete(key);
    }
    return url.toString();
  } catch {
    return value;
  }
};
const seen = new Set();
const rows = state.needsReviewNews
  .map((item) => ({ ...item, newsLink: cleanLink(item.newsLink || "") }))
  .filter((item) => /^https?:\/\/[^\s|<>`]+$/.test(item.newsLink || ""))
  // Only stories held back for a person's decision; ones a rule already
  // rejected (menu pages, negative news) are not waiting for anyone.
  .filter((item) => (item.reasons || []).length > 0 && item.reasons.every((reason) => /^review:/i.test(reason)))
  .filter((item) => {
    const key = `${item.cityCode}|${item.newsLink.replace(/\/$/, "").toLowerCase()}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  })
  .slice(0, 60)
  .map((item) => `| ${plain(item.title).slice(0, 160)} | \`${plain(item.cityCode.replaceAll("_", "-")).replaceAll("-", "_") || "none"}\` | \`${item.newsLink}\` | ${plain(item.reasons.join("; ")).slice(0, 140)} |`);
await fs.writeFile("REVIEW_QUEUE.md", `# Stories waiting for a decision

These passed most rules but need a person. To publish or remove one, open
[Approve or Reject News](https://github.com/mayankchauhan0208/Real-Estate-News/actions/workflows/review-news.yml),
press **Run workflow**, and paste its link and city code. The next hourly run applies it.

${rows.length ? `| Story | City code | Link | Why it is waiting |\n|---|---|---|---|\n${rows.join("\n")}` : "Nothing is waiting right now."}
`, "utf8");