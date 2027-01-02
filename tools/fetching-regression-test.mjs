import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

const directory = fs.mkdtempSync(path.join(os.tmpdir(), "brokket-fetching-"));
process.env.NEWS_STATE_DIR = path.join(directory, "state");
process.env.SOURCE_RESTING_ENABLED = "true";
process.env.ARTICLE_CACHE_PATH = path.join(directory, "cache.json");
const { checkpointResumableSourceShard, prepareResumableSourceCycle, detectCityCodes, fetchArticleMetadata, expandWithEditorDecisions, getRejectionReasons, hasOnlyUnreadableArticles, isRetryableSourceError } = await import("../src/index.js");
const { createArticleCache } = await import("../src/article-cache.js");
const { createStoryMatcher } = await import("../src/story-match.js");
const { reviewWithAi } = await import("../src/ai-review.js");
const { buildCycleSnapshot, completeShard, createSchedulerState, cycleProgress, getPendingSources, restHours, selectShard, startOrResumeCycle } =
  await import("../src/source-monitor-scheduler.js");

// Source health: saved per source, dead sources rest, one success restores.
assert.deepEqual([2, 3, 4, 5, 6, 9].map((consecutiveFailureCount) => restHours({ consecutiveFailureCount })), [0, 2, 6, 18, 24, 24]);
const urls = ["https://good.example", "https://dead.example"];
const runCycle = (state, number, deadStatus) => {
  const snapshot = buildCycleSnapshot(urls, `cycle-${number}`);
  startOrResumeCycle(state, snapshot);
  const shard = selectShard(state, snapshot, 50);
  completeShard(state, shard, shard.sources.map((source) => ({
    source: { url: source.url }, sourceId: source.sourceId,
    status: source.url.includes("dead") ? deadStatus : "SUCCESS_PRODUCTIVE"
  })));
  return snapshot;
};
const state = { ...createSchedulerState(), restingEnabled: true };
state.sources.undefined = { attemptCount: 338056 };
for (const number of [1, 2, 3]) runCycle(state, number, "TRANSPORT_FAILURE");
assert.equal(state.sources.undefined, undefined);
assert.equal(Object.values(state.sources).filter((source) => source.attemptCount === 3).length, 2);
const snapshot = buildCycleSnapshot(urls, "cycle-4");
startOrResumeCycle(state, snapshot);
assert.deepEqual(getPendingSources(state, snapshot).map((source) => source.url), ["https://good.example"]);
assert.equal(cycleProgress(state, snapshot).restingSources, 1);
state.restingEnabled = false;
assert.equal(getPendingSources(state, snapshot).length, 2, "backfills must still visit every source");
runCycle(state, 5, "SUCCESS_PRODUCTIVE");
assert.ok(Object.values(state.sources).every((source) => source.nextEligibleAt === null));

// A dead network must not send every source to rest.
const many = Array.from({ length: 6 }, (_, index) => `https://site${index}.example`);
const outage = createSchedulerState();
const outageSnapshot = buildCycleSnapshot(many, "outage");
startOrResumeCycle(outage, outageSnapshot);
const outageShard = selectShard(outage, outageSnapshot, 50);
completeShard(outage, outageShard, outageShard.sources.map((source) => ({ source, sourceId: source.sourceId, status: "TRANSPORT_FAILURE" })));
assert.ok(Object.values(outage.sources).every((source) => source.consecutiveFailureCount === 0));

// Sources waking from rest must not reopen a finished cycle: the next run has
// to visit every source again, not only the ones that just woke up.
const cycleUrls = ["https://a.example/feed", "https://b.example/feed", "https://sleepy.example/feed"];
const results = (shard) => shard.sources.map((source) => ({ source: source.url, status: "SUCCESS_PRODUCTIVE", articles: [{}] }));
const context1 = await prepareResumableSourceCycle(cycleUrls);
const sleepy = context1.snapshot.sources.find((source) => source.url.includes("sleepy"));
context1.state.sources[sleepy.sourceId] = { ...sleepy, attemptCount: 3, failureCount: 3, consecutiveFailureCount: 3, nextEligibleAt: new Date(Date.now() + 3_600_000).toISOString() };
const shard1 = selectShard(context1.state, context1.snapshot, 50);
assert.equal(shard1.sources.length, 2);
context1.state.sources[sleepy.sourceId].nextEligibleAt = new Date(Date.now() + 3_600_000).toISOString();
await checkpointResumableSourceShard(context1, shard1, results(shard1));
const saved1 = JSON.parse(fs.readFileSync(context1.statePath, "utf8"));
saved1.sources[sleepy.sourceId].nextEligibleAt = new Date(Date.now() - 1000).toISOString();
fs.writeFileSync(context1.statePath, JSON.stringify(saved1));
await new Promise((resolve) => setTimeout(resolve, 5));
const context2 = await prepareResumableSourceCycle(cycleUrls);
assert.notEqual(context2.snapshot.cycleId, context1.snapshot.cycleId);
assert.equal(getPendingSources(context2.state, context2.snapshot).length, 3);

// A cycle cut short by the time limit still resumes where it stopped.
const partial = selectShard(context2.state, context2.snapshot, 1);
await checkpointResumableSourceShard(context2, partial, results(partial));
const context3 = await prepareResumableSourceCycle(cycleUrls);
assert.equal(context3.snapshot.cycleId, context2.snapshot.cycleId);
assert.equal(getPendingSources(context3.state, context3.snapshot).length, 2);

const unread = { articleReadAttempted: true, fullArticleRead: false };
assert.equal(hasOnlyUnreadableArticles([unread, unread, unread]), true);
assert.equal(hasOnlyUnreadableArticles([unread, unread, { ...unread, fullArticleRead: true }]), false);
assert.equal(isRetryableSourceError(new Error("HTTP 429")), false);
assert.equal(isRetryableSourceError(new Error("HTTP 503")), true);

// Article pages: downloaded once, and a refusing site is left alone.
let hits = 0;
let blocked = false;
const server = http.createServer((request, response) => {
  hits += 1;
  response.writeHead(blocked ? 403 : 200, { "content-type": "text/html" });
  response.end(`<html><head><title>Story</title></head><body><article>${"Homes launched in Noida. ".repeat(20)}</article></body></html>`);
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const base = `http://127.0.0.1:${server.address().port}`;
const first = await fetchArticleMetadata(`${base}/a`);
const second = await fetchArticleMetadata(`${base}/a`);
assert.equal(first.fullArticleRead, true);
assert.deepEqual(second, first);
assert.equal(hits, 1);
blocked = true;
hits = 0;
for (let index = 0; index < 12; index += 1) assert.equal((await fetchArticleMetadata(`${base}/blocked-${index}`)).fullArticleRead, false);
assert.equal(hits, 5, "stop after five refusals, one request each");
server.close();

let clock = 0;
const file = path.join(directory, "expiry.json");
const cache = createArticleCache({ file, now: () => clock });
cache.set("page", { text: "x" }, 1);
cache.save();
assert.deepEqual(createArticleCache({ file, now: () => clock }).get("page"), { text: "x" });
clock = 2 * 60 * 60 * 1000;
assert.equal(createArticleCache({ file, now: () => clock }).get("page"), null);

// Repeat stories, using real headlines from December 2026.
const at = Date.parse("2026-12-15T15:00:00Z");
const claim = (title, city) => ({ status: "PUBLISHED", finalizedAt: new Date(at).toISOString(), identityKeys: [`title-city:${title}|${city}`] });
const matcher = createStoryMatcher([
  claim("nexus select to acquire ambuja neotia s patna mall for rs 975 cr partners for 2 more", "patna"),
  claim("birla estates enters central noida keystone realtors to raise 405 crore", "noida"),
  claim("dda opens new housing scheme with flats in dwarka", "new_delhi")
]);
const nexus = "Nexus Select Trust to acquire Patna mall for ₹975 crore, partners with Ambuja Neotia for two retail projects";
assert.ok(matcher.find({ title: nexus, city: "patna", at }));
assert.equal(matcher.find({ title: nexus, city: "ranchi", at }), null);
assert.equal(matcher.find({ title: nexus, city: "patna", at: at + 11 * 24 * 60 * 60 * 1000 }), null);
assert.equal(matcher.find({ title: "Max Estates buys 5.5 acre land in Noida for ₹272 crore", city: "noida", at }), null);

// Institution pages are never news, however fresh their page date looks.
const pageReasons = (newsLink) => getRejectionReasons({ title: "MHADA housing project launched", description: "New housing", newsLink, cityCode: "mumbai" }, new Set());
const isPortal = (newsLink) => pageReasons(newsLink).some((reason) => reason.includes("portal/status/landing page"));
assert.equal(isPortal("https://www.mhada.gov.in/mr/aurangabad-board/history"), true);
assert.equal(isPortal("https://example.com/news/history-of-housing-launch"), false);
assert.equal(isPortal("https://www.mahindralifespaces.com/residential/mumbai-properties/mahindra-vista/"), true);
assert.equal(isPortal("https://realty.economictimes.indiatimes.com/news/residential/jaipur-development-body-to-launch-schemes/136287364"), false);

// Foreign projects and people named Anand must not reach the city of Anand.
const cities = (title, text) => detectCityCodes({ title, description: text, articleText: text, fullArticleRead: true, newsLink: "https://example.com/news/item" });
assert.deepEqual(cities("BNW Developments Plans AED 16 Billion Project Launches in 2027, Targets 10,000 Keys in Ras Al Khaimah by 2030", "Luxury residential projects are planned, said co-founder Vivek Anand Oberoi."), []);
assert.ok(!cities("NCRTC offers commercial space at Anand Vihar Namo Bharat station", "Commercial property at Anand Vihar station will be leased.").includes("anand"));
assert.deepEqual(cities("New housing project launched in Anand", "A developer launched a residential housing project with 200 homes in Anand."), ["anand"]);

// A passing mention of dues in a long positive story must not reject it.
const township = {
  title: "Hero Realty to co-develop 90-acre township in Greater Noida",
  description: "Hero Realty partnered to develop The Hemisphere residential township project in Greater Noida.",
  newsLink: "https://realty.economictimes.indiatimes.com/news/residential/hero-realty-township/1", cityCode: "noida", fullArticleRead: true,
  articleText: "Hero Realty will develop a 90-acre residential township project in Greater Noida. ".repeat(6) + "Earlier dues to the authority will be cleared."
};
const adverse = (item) => getRejectionReasons(item, new Set()).some((reason) => reason.includes("adverse property/RERA"));
assert.equal(adverse(township), false);
assert.equal(adverse({ ...township, title: "RERA orders builder to refund buyers in Noida" }), true);

// Regional pages: trusted English trade news passes, other pages still wait.
const needsApproval = (newsLink) => getRejectionReasons({ ...township, newsLink, sourceMode: "ACTIVE_FOR_REVIEW" }, new Set()).includes("review: source requires editorial approval");
assert.equal(needsApproval("https://propnewstime.com/getdetailsStories/1/x"), false);
assert.equal(needsApproval("https://www.jagran.com/uttar-pradesh/mathura-1.html"), true);
// A story in its own city's regional language publishes without approval.
const hindiTownship = { ...township, title: "ग्रेटर नोएडा में 90 एकड़ में बनेगी नई आवासीय टाउनशिप", description: "हीरो रियल्टी ग्रेटर नोएडा में नई आवासीय टाउनशिप परियोजना विकसित करेगी।", articleText: "हीरो रियल्टी ग्रेटर नोएडा में 90 एकड़ की आवासीय टाउनशिप परियोजना विकसित करेगी। ".repeat(6), sourceMode: "ACTIVE_FOR_REVIEW", newsLink: "https://www.jagran.com/uttar-pradesh/noida-township-1.html" };
assert.equal(getRejectionReasons(hindiTownship, new Set()).includes("review: source requires editorial approval"), false);
assert.equal(getRejectionReasons({ ...hindiTownship, cityCode: "chennai" }, new Set()).includes("review: source requires editorial approval"), true);

// Editor decisions
const { addDecision, createEditor } = await import("../src/editor-decisions.js");
const cityCodes = new Set(["mathura", "new_delhi"]);
const link = "https://www.jagran.com/uttar-pradesh/mathura-1.html";
assert.throws(() => addDecision([], { url: "javascript:alert(1)", city: "mathura", decision: "approve", cityCodes }), /full article link/);
assert.throws(() => addDecision([], { url: link, city: "", decision: "approve", cityCodes }), /city code/);
const saved = addDecision([], { url: `${link}?utm_source=x`, city: "Mathura", decision: "approve", cityCodes });
const chosen = createEditor(saved);
const waiting = { newsLink: link, cityCode: "mathura" };
assert.deepEqual(chosen.apply(waiting, ["review: source requires editorial approval", "filter 3: negative", "filter 13: already sent"]), ["filter 13: already sent"]);
assert.deepEqual(chosen.apply({ ...waiting, cityCode: "delhi" }, ["filter 3: negative"]), ["filter 3: negative"]);
assert.ok(expandWithEditorDecisions({ title: "Plots open", description: "", newsLink: link }, chosen).some((item) => item.cityCode === "mathura"));
const changed = addDecision(saved, { url: link, city: "mathura", decision: "reject", cityCodes });
assert.equal(changed.length, 1);
assert.deepEqual(createEditor(changed).apply(waiting, []), ["editor: rejected"]);
assert.equal(createEditor(addDecision([], { url: link, decision: "reject", cityCodes })).decisionFor(waiting), "reject");

// AI check: off without a key, obeys a clear answer, never blocks on failure.
const article = { title: "T", description: "D", cityCode: "noida", articleText: "x" };
const answer = (text, ok = true) => async () => ({ ok, status: ok ? 200 : 529, json: async () => ({ content: [{ type: "text", text }] }) });
assert.equal((await reviewWithAi(article, { fetchImpl: () => assert.fail("must not call") })).publish, true);
assert.equal((await reviewWithAi(article, { apiKey: "k", fetchImpl: answer('{"publish": false, "reason": "politics"}') })).publish, false);
for (const fetchImpl of [answer("not json"), answer("", false), async () => { throw new Error("offline"); }]) {
  const verdict = await reviewWithAi(article, { apiKey: "k", fetchImpl });
  assert.deepEqual([verdict.publish, verdict.checked], [true, false]);
}

fs.rmSync(directory, { recursive: true, force: true });
console.log("Fetching regression passed: source health, resting, article cache, refusals, repeat stories and AI check.");
process.exit(0);
