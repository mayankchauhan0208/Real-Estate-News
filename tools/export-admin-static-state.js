import fs from "node:fs/promises";
import path from "node:path";
import { getDashboardState } from "../src/admin-server.js";

const outputPath = path.resolve("admin", "static-state.json");
const state = await getDashboardState();
state.staticExport = true;
state.generatedFor = "github-pages";
await fs.writeFile(outputPath, `${JSON.stringify(state, null, 2)}\n`, "utf8");
console.log(`Wrote ${outputPath}`);

// Titles come from other websites: drop anything Markdown or GitHub would act on.
const plain = (value) => String(value || "").replace(/[\r\n|`<>[\]\\*_@#]/g, " ").replace(/\s+/g, " ").trim();
const rows = state.needsReviewNews
  .filter((item) => /^https?:\/\/[^\s|<>`]+$/.test(item.newsLink || ""))
  .slice(0, 60)
  .map((item) => `| ${plain(item.title).slice(0, 160)} | \`${plain(item.cityCode.replaceAll("_", "-")).replaceAll("-", "_") || "none"}\` | \`${item.newsLink}\` | ${plain(item.reasons.join("; ")).slice(0, 140)} |`);
await fs.writeFile("REVIEW_QUEUE.md", `# Stories waiting for a decision

These passed most rules but need a person. To publish or remove one, open
[Approve or Reject News](https://github.com/mayankchauhan0208/Real-Estate-News/actions/workflows/review-news.yml),
press **Run workflow**, and paste its link and city code. The next hourly run applies it.

${rows.length ? `| Story | City code | Link | Why it is waiting |\n|---|---|---|---|\n${rows.join("\n")}` : "Nothing is waiting right now."}
`, "utf8");