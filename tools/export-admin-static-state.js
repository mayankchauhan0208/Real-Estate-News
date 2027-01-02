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
// City coverage report, refreshed with the snapshot after every run: which
// cities get news, which get none, and how many of their sources work.
{
  const now = Date.now();
  const day = 24 * 60 * 60 * 1000;
  const perCity = new Map((state.cities || []).map((city) => [city.code, { name: city.name, state: city.state, week: 0, month: 0, last: "", sources: 0, working: 0 }]));
  for (const item of state.postedNews || []) {
    const row = perCity.get(item.cityCode);
    if (!row) continue;
    const at = Date.parse(item.publishedAt || "");
    if (!Number.isFinite(at)) continue;
    if (now - at <= 7 * day) row.week += 1;
    if (now - at <= 30 * day) row.month += 1;
    if (!row.last || item.publishedAt > row.last) row.last = item.publishedAt;
  }
  for (const source of state.sources || []) {
    if (source.enabled === false) continue;
    for (const code of source.cityCodes || []) {
      const row = perCity.get(code);
      if (!row) continue;
      row.sources += 1;
      if (source.lastRunStatus === "ok" && Number(source.lastRunCount) > 0) row.working += 1;
    }
  }
  const rows = [...perCity.entries()].sort((a, b) => b[1].month - a[1].month || a[1].state.localeCompare(b[1].state) || a[1].name.localeCompare(b[1].name));
  const silent = rows.filter(([, row]) => row.month === 0);
  const line = ([code, row]) => `| ${plain(row.name)} | ${plain(row.state)} | \`${code}\` | ${row.week} | ${row.month} | ${row.last ? row.last.slice(0, 10) : "never"} | ${row.working}/${row.sources} |`;
  await fs.writeFile("COVERAGE.md", `# City coverage

Updated ${new Date(now).toISOString().slice(0, 16).replace("T", " ")} UTC after the latest news run.
${rows.length} cities are live; ${rows.length - silent.length} had at least one story in the last 30 days and ${silent.length} had none.
"Sources" counts the admin-panel sources assigned to each city that returned items in their latest check, out of all assigned.

| City | State | Code | Stories, 7 days | Stories, 30 days | Last story | Sources working |
|---|---|---|---|---|---|---|
${rows.map(line).join("\n")}
`, "utf8");
  console.log(`Wrote COVERAGE.md: ${rows.length - silent.length} of ${rows.length} cities had news in the last 30 days.`);
}
