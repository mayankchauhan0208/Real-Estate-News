import assert from "node:assert/strict";
import fs from "node:fs";
import { buildPostedNews, getAdminAuthProblem, pickLatestRunReport } from "../src/admin-server.js";
import { detectCityCodes, isNegativeNews } from "../src/index.js";
import { evaluateHealth, syncIssue } from "./publishing-health-check.mjs";

// Admin login
assert.match(getAdminAuthProblem({ enabled: true, username: "", password: "" }), /not set up/);
assert.equal(getAdminAuthProblem({ enabled: true, username: "me", password: "a-new-long-password" }), "");
for (const file of ["src/admin-server.js", "admin/app.js", "README.md", ".env.example"]) {
  assert.doesNotMatch(fs.readFileSync(file, "utf8"), /ADMIN_PASSWORD\s*\|\|\s*"[^"]|ADMIN_PASSWORD=\S*admin|passwordHash:/, `${file} must not ship a login`);
}

// Admin data
assert.equal(pickLatestRunReport([{ name: "news-progress-1.json" }, { name: "news-run-1.json" }]).name, "news-run-1.json");
const claim = (status, url) => ({ status, identityKeys: [`url:${url}`, "title-city:new homes launched|noida"], publishedCity: "noida", finalizedAt: "2026-12-22T10:00:00Z" });
const rows = buildPostedNews(
  [{ title: "From report", newsLink: "https://www.a.com/1/", cityCode: "noida" }],
  [claim("PUBLISHED", "https://a.com/1"), claim("PUBLISHED", "https://a.com/2"), claim("REJECTED_TOMBSTONE", "https://a.com/3")]
);
assert.deepEqual(rows.map((row) => row.title).sort(), ["From report", "New homes launched"]);

// Outage alert
const now = Date.parse("2026-12-18T00:00:00Z");
const heartbeat = (at) => ({ lastSuccessfulNormalRunAt: at });
const published = (at) => [{ status: "PUBLISHED", finalizedAt: at }];
assert.equal(evaluateHealth({ heartbeat: heartbeat("2026-12-17T23:00:00Z"), claims: published("2026-12-16T20:00:00Z"), now }).length, 0);
assert.equal(evaluateHealth({ heartbeat: heartbeat("2026-12-16T05:00:00Z"), claims: published("2026-12-15T15:31:17Z"), now }).length, 2);
assert.equal(evaluateHealth({ heartbeat: null, claims: null, now }).length, 2);
const runSync = async (problems, issues) => {
  const calls = [];
  const fetchImpl = async (url, { method }) => { calls.push(method); return { ok: true, json: async () => method === "GET" ? issues : {} }; };
  return [await syncIssue({ problems, repository: "o/r", token: "t", fetchImpl }), calls.join()];
};
const openIssue = [{ number: 7, title: "Alert: news publishing has stopped" }];
assert.deepEqual(await runSync(["down"], []), ["opened", "GET,POST"]);
assert.deepEqual(await runSync(["down"], openIssue), ["unchanged", "GET"]);
assert.deepEqual(await runSync([], openIssue), ["closed", "GET,PATCH"]);

// City names inside people and institution names
const article = (title, text) => ({ title, description: text, articleText: text, fullArticleRead: true, newsLink: "https://example.com/news/item" });
assert.ok(!detectCityCodes(article("PE investment in realty up 11%: Anarock", "Residential project investment rose, said Anuj Puri, chairman of Anarock.")).includes("puri"));
assert.deepEqual(detectCityCodes(article("MMRDA gets bids for 2 residential plots in BKC; Bank of Baroda wins", "Residential land parcels in Mumbai were sold for housing development.")), ["mumbai"]);
assert.deepEqual(detectCityCodes(article("Township project launched in Puri", "A developer launched a housing project with 200 homes in Puri.")), ["puri"]);
assert.deepEqual(detectCityCodes(article("Baroda housing project launched", "A developer launched a residential project with 400 homes in Baroda.")), ["vadodara"]);

// Enforcement stories
assert.equal(isNegativeNews(article("ED searches Punjab realty firms in FEMA investigation", "Developers were searched.")), true);
assert.equal(isNegativeNews(article("Developer launches housing project in Noida", "The project has 400 homes.")), false);

console.log("Operations regression passed: login, admin data, outage alert, city names and enforcement stories.");
process.exit(0);
