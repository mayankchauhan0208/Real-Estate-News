import fs from "node:fs";
import { pathToFileURL } from "node:url";

const HOUR = 60 * 60 * 1000;
// Normal quiet spells reach about 28 hours; a full run is due every hour.
export const MAX_RUN_AGE_HOURS = 3;
export const MAX_PUBLISH_AGE_HOURS = 48;
const ISSUE_TITLE = "Alert: news publishing has stopped";

export function evaluateHealth({ heartbeat, claims, now = Date.now() }) {
  const lastRun = Date.parse(heartbeat?.lastSuccessfulNormalRunAt || "");
  const lastPublish = Math.max(0, ...(claims || [])
    .filter((claim) => claim.status === "PUBLISHED")
    .map((claim) => Date.parse(claim.finalizedAt || claim.claimedAt || "") || 0));
  const problems = [];
  if (!(now - lastRun <= MAX_RUN_AGE_HOURS * HOUR)) {
    problems.push(`No successful run for over ${MAX_RUN_AGE_HOURS} hours. Last success: ${heartbeat?.lastSuccessfulNormalRunAt || "unknown"}.`);
  }
  if (!(now - lastPublish <= MAX_PUBLISH_AGE_HOURS * HOUR)) {
    problems.push(`No article published for over ${MAX_PUBLISH_AGE_HOURS} hours. Last published: ${lastPublish ? new Date(lastPublish).toISOString() : "unknown"}.`);
  }
  return problems;
}

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return null; }
}

export async function syncIssue({ problems, repository, token, fetchImpl = fetch }) {
  const api = async (path, method = "GET", body) => {
    const response = await fetchImpl(`https://api.github.com/repos/${repository}${path}`, {
      method,
      headers: { Accept: "application/vnd.github+json", Authorization: `Bearer ${token}` },
      ...(body ? { body: JSON.stringify(body) } : {})
    });
    if (!response.ok) throw new Error(`GitHub ${method} ${path} failed: HTTP ${response.status}`);
    return response.json();
  };
  const open = (await api("/issues?state=open&per_page=100")).find((issue) => issue.title === ISSUE_TITLE && !issue.pull_request);
  if (problems.length && !open) {
    await api("/issues", "POST", {
      title: ISSUE_TITLE,
      assignees: [repository.split("/")[0]],
      body: `${problems.map((problem) => `- ${problem}`).join("\n")}\n\nCheck the latest failed run: https://github.com/${repository}/actions/workflows/news-pusher.yml\n\nThis issue closes by itself when publishing recovers.`
    });
    return "opened";
  }
  if (!problems.length && open) {
    await api(`/issues/${open.number}`, "PATCH", { state: "closed" });
    return "closed";
  }
  return "unchanged";
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const problems = evaluateHealth({
    heartbeat: readJson(".state/normal-ingestion-heartbeat.json"),
    claims: readJson(".state/publication-claims.json")?.claims
  });
  console.log(problems.length ? problems.join("\n") : "Publishing is healthy.");
  if (process.env.GITHUB_TOKEN && process.env.GITHUB_REPOSITORY) {
    console.log(`Alert issue: ${await syncIssue({ problems, repository: process.env.GITHUB_REPOSITORY, token: process.env.GITHUB_TOKEN })}`);
  }
}
