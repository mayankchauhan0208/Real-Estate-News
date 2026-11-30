import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import * as cheerio from "cheerio";
import {
  applyCityCode,
  classifyArticle,
  cleanArticleFields,
  detectCityCodes,
  expandCityArticles,
  extractMetadataImage,
  getExtraArticleUrls,
  getRejectionReasons,
  localQualityJudge,
  needsLocalQualityReview,
  getSourcePageUrls,
  getSourceAttemptTimeoutMs,
  getSourceUrls,
  getArticleFinalState,
  getArticleTrace,
  getFeedFallbackPageUrl,
  getResponseBodyMaxBytes,
  getSourceRecoveryAliases,
  hasBackfillDateRange,
  isAllowedSource,
  isLikelyFeedUrl,
  isPublishableArticle,
  isWithinBackfillDateRange,
  parseNewsDateValue,
  shouldSkipTitle,
  articleDedupeIds
} from "./index.js";

const sentIds = new Set();
const adminSettings = JSON.parse(readFileSync(new URL("../config/admin-settings.json", import.meta.url), "utf8"));
const adminEnabledCityCodes = Array.isArray(adminSettings.enabledCityCodes) ? adminSettings.enabledCityCodes : [];
const noidaCityEnabled = adminSettings.allCitiesEnabled === true ||
  adminEnabledCityCodes.includes("noida") ||
  ["1", "true", "yes", "on"].includes((process.env.ENABLE_NOIDA_CITY || "").trim().toLowerCase());

assert.equal(parseNewsDateValue("23-09-2026"), "2026-09-22T18:30:00.000Z");
assert.equal(parseNewsDateValue("02 SEP 2026"), "2026-09-01T18:30:00.000Z");
const dateParserModuleUrl = new URL("./index.js", import.meta.url).href;
const utcDateParse = execFileSync(
  process.execPath,
  ["--input-type=module", "--eval", `import { parseNewsDateValue } from ${JSON.stringify(dateParserModuleUrl)}; process.stdout.write(parseNewsDateValue('02 SEP 2026'));`],
  { env: { ...process.env, TZ: "UTC" } }
).toString();
assert.equal(utcDateParse, "2026-09-01T18:30:00.000Z");

// Official portals use explicitly verified recovery URLs only. In particular,
// never invent a www host for a RERA portal because many do not publish it.
assert.deepEqual(getSourceRecoveryAliases("https://rera.bihar.gov.in/publicorder.aspx"), []);
assert.deepEqual(getSourceRecoveryAliases("https://rera.chbonline.in"), []);
assert.deepEqual(getSourceRecoveryAliases("https://rera.py.gov.in/"), ["https://prera.py.gov.in"]);
assert.equal(getResponseBodyMaxBytes("https://www.bptp.com/media"), 8 * 1024 * 1024, "BPTP's verified media listing gets a bounded dedicated HTML allowance");
assert.equal(getResponseBodyMaxBytes("https://example.com/news"), 4 * 1024 * 1024, "generic HTML must retain the anti-starvation body cap");
assert.equal(getResponseBodyMaxBytes("https://rera.wb.gov.in/notice.php"), 1 * 1024 * 1024, "West Bengal RERA keeps its stricter known portal cap");
assert.equal(getSourceAttemptTimeoutMs("https://gujrera.gujarat.gov.in", 90_000), 20_000, "RERA portals reserve bounded time for all configured retry attempts");
assert.equal(getSourceAttemptTimeoutMs("https://gujrera.gujarat.gov.in", 12_000), 12_000, "RERA retry slices never exceed the remaining source budget");
assert.equal(getSourceAttemptTimeoutMs("https://example.com/feed", 90_000), 90_000, "non-RERA sources retain their existing source deadline");

const reportedOffTopicArticles = [
  {
    title: "28 rescued from 4-storey building in Katargam as staircase collapses",
    description: "Residents were rescued after the staircase of a four-storey residential apartment collapsed.",
    newsLink: "https://timesofindia.indiatimes.com/city/surat/28-rescued-from-4-storey-building-in-katargam-as-staircase-collapses/articleshow/134509777.cms",
    cityCode: "surat"
  },
  {
    title: "DMIHER gets nod to become Adani Institute of Higher Education and Research",
    description: "DMIHER gets UGC approval to rename as Adani Institute of Higher Education and Research.",
    newsLink: "https://timesofindia.indiatimes.com/city/nagpur/dmiher-gets-nod-to-become-adani-institute-of-higher-education-and-research/articleshow/134509401.cms",
    cityCode: "nagpur"
  },
  {
    title: "BHU kicks off Tourism Day celebrations with Heritage Walk",
    description: "BHU launched World Tourism Day events with a heritage walk across campus landmarks.",
    newsLink: "https://timesofindia.indiatimes.com/city/varanasi/bhu-kicks-off-tourism-day-celebrations-with-heritage-walk/articleshow/134509805.cms",
    cityCode: "varanasi"
  },
  {
    title: "City expands, but CDP 2040 notification stays in limbo",
    description: "The development authority is preparing a comprehensive development plan, but the notification stays in limbo.",
    newsLink: "https://timesofindia.indiatimes.com/city/bhubaneswar/city-expands-but-cdp-2040-notification-stays-in-limbo/articleshow/134509741.cms",
    cityCode: "bhubaneswar"
  },
  {
    title: "RITES Holds 52nd AGM, Shareholders Approve Final Dividend of R...",
    description: "RITES Limited conducted its 52nd Annual General Meeting and approved a final dividend.",
    newsLink: "https://realtynmore.com/rites-holds-52nd-agm-shareholders-approve-final/",
    cityCode: "gurugram"
  },
  {
    title: "PhysioVeda Academics Launches at AWP 2026 to Transform Continuous Learning for Professionals",
    description: "PhysioVeda Academics launched a continuous learning initiative for professionals.",
    newsLink: "https://example.com/physioveda-academics-launches-awp-2026",
    cityCode: "gurugram"
  },
  {
    title: "Python rescued from car in Jalaun",
    description: "A python was rescued from a car in Jalaun.",
    newsLink: "https://timesofindia.indiatimes.com/city/kanpur/python-rescued-from-car-in-jalaun/articleshow/134000000.cms",
    cityCode: "kanpur"
  },
  {
    title: "NWKRTC launches digital luggage lockers at Hosur bus stand",
    description: "Digital luggage lockers were launched at a bus stand for passenger convenience.",
    newsLink: "https://example.com/hosur/digital-luggage-lockers-bus-stand",
    cityCode: "hosur"
  },
  {
    title: "Haryana government launches correction module for digital revenue records",
    description: "The module corrects minor errors in online land and revenue records across tehsils.",
    articleText: "The initiative simplifies correction of digital revenue records and reduces routine government-service pendency across tehsils.",
    newsLink: "https://www.hindustantimes.com/cities/chandigarh-news/haryana-government-launches-correction-module-for-digital-revenue-records-101790969435309.html",
    cityCode: "chandigarh",
    postedBy: "Hindustan Times"
  },
  {
    title: "Rajasthan CM inaugurates, lays foundation for 1,013 projects worth ₹2,824 crore",
    description: "The projects cover roads, drinking water, power, healthcare and education.",
    articleText: "The government works cover roads, drinking water, power, healthcare and education. No housing, land, property, plot, township or real-estate development is identified.",
    newsLink: "https://infra.economictimes.indiatimes.com/news/urban-infrastructure/rajasthan-cm-inaugurates-lays-foundation-for-1013-projects-worth-2824-crore/134617737",
    cityCode: "jodhpur",
    postedBy: "Latest Infrastructure News : ETInfra.com"
  },
  {
    title: "Adani Group eyes ₹6 lakh crore investment in Maharashtra, ₹2.6 lakh crore projects underway",
    description: "The proposed initiatives span energy, aviation, aero-districts, urban regeneration and data centres.",
    articleText: "The investment plan covers energy, aviation, aero-districts, urban regeneration, data centres and coal gasification. No specific property, housing, plot, land or real-estate event is identified.",
    newsLink: "https://infra.economictimes.indiatimes.com/news/urban-infrastructure/adani-group-eyes-6-lakh-crore-investment-in-maharashtra-2-6-lakh-crore-projects-underway/134633490",
    cityCode: "mumbai",
    postedBy: "Latest Infrastructure News : ETInfra.com"
  }
];

const sportsFeedFalsePositives = [
  "Travis Kelce Investment",
  "Maria Sharapova Fortune",
  "Travis Kelce Mansions"
].map((title, index) => ({
  cityCode: "noida",
  title,
  description: "A sports news article with incidental investment or property language.",
  articleText: "The article is about sports and a celebrity, not a real-estate or development event.",
  newsLink: [
    "https://timesofindia.indiatimes.com/sports/nfl/news/travis-kelce-investment/articleshow/1.cms",
    "https://timesofindia.indiatimes.com/sports/international-sports/maria-sharapova-fortune/articleshow/2.cms",
    "https://timesofindia.indiatimes.com/sports/nfl/news/travis-kelce-mansions/articleshow/3.cms"
  ][index],
  fullArticleRead: true,
  articleReadAttempted: true
}));
for (const sportsArticle of sportsFeedFalsePositives) {
  assert.equal(isPublishableArticle(sportsArticle, sentIds), false);
  assert.ok(getRejectionReasons(sportsArticle, sentIds).some((reason) => /off-topic|real-estate|quality/i.test(reason)));
}

const targetedPrecisionContrasts = [
  {
    name: "generic-vijayawada-metro",
    article: { title: "Vijayawada Light Metro", description: "A proposed light metro route and project cost.", articleText: "The metro will reduce traffic congestion and serve commuters.", newsLink: "https://metrorailnews.in/vijayawada-light-metro-information-route-maps-project-updates/", cityCode: "vijayawada", fullArticleRead: true, articleReadAttempted: true },
    publishable: false
  },
  {
    name: "generic-chennai-metro",
    article: { title: "Chennai Metro Phase II Records Three TBM Breakthroughs", description: "Metro tunnel construction reached another milestone.", articleText: "The TBM breakthrough advances underground metro construction and passenger connectivity.", newsLink: "https://metrorailnews.in/chennai-metro-phase-2-three-tbm-breakthroughs/", cityCode: "chennai", fullArticleRead: true, articleReadAttempted: true },
    publishable: false
  },
  {
    name: "generic-bengaluru-metro",
    article: { title: "Bengaluru Metro Pink Line Clears Another Hurdle", description: "Railway approval was granted for new metro trains.", articleText: "The elevated metro section awaits safety inspection before passenger services begin.", newsLink: "https://metrorailnews.in/bengaluru-metro-pink-line-railway-board-approval/", cityCode: "bangalore", fullArticleRead: true, articleReadAttempted: true },
    publishable: false
  },
  {
    name: "generic-delhi-metro-interview",
    article: { title: "Delhi Metro MD discusses expansion and financial sustainability", description: "An interview about metro operations and expansion.", articleText: "The interview covers passenger convenience, project execution and operations, with no property event.", newsLink: "https://metrorailnews.in/dr-vikas-kumar-delhi-metro-md-interview/", cityCode: "new_delhi", fullArticleRead: true, articleReadAttempted: true },
    publishable: false
  },
  {
    name: "property-linked-tod",
    article: { title: "Metro corridor enables TOD zone and mixed-use development in Gurugram", description: "The transit project unlocks a named mixed-use development zone.", articleText: "The TOD zone will support a named mixed-use development with housing, offices and retail around the corridor.", newsLink: "https://example.com/gurugram-tod-development", cityCode: "gurugram", fullArticleRead: true, articleReadAttempted: true },
    publishable: true
  },
  {
    name: "political-visit-without-property",
    article: { title: "Haryana CM to visit Singapore from October 4-6", description: "The delegation will discuss investment and broad industrial cooperation.", articleText: "The visit covers logistics, semiconductors, manufacturing, aviation and education, with no concrete property event.", newsLink: "https://example.com/haryana-cm-singapore", cityCode: "chandigarh", fullArticleRead: true, articleReadAttempted: true },
    publishable: false
  },
  {
    name: "concrete-authority-property-event",
    article: { title: "Haryana authority approves 200-acre residential township in Gurugram", description: "The authority approved a named housing development parcel.", articleText: "The approved residential township covers a 200-acre development parcel in Gurugram with planned housing and infrastructure.", newsLink: "https://example.com/gurugram-township-approval", cityCode: "gurugram", fullArticleRead: true, articleReadAttempted: true },
    publishable: true
  },
  {
    name: "showroom-without-property-event",
    article: { title: "Jewellery brand announces five new showroom launches", description: "The consumer brand will open new retail outlets.", articleText: "The jewellery company will open showrooms for customers in several cities; no lease, acquisition or development event is reported.", newsLink: "https://example.com/jewellery-showrooms", cityCode: "jaipur", fullArticleRead: true, articleReadAttempted: true },
    publishable: false
  },
  {
    name: "commercial-property-lease",
    article: { title: "Developer leases 2.62 lakh sq ft warehouse in Gurugram", description: "A material commercial property lease was signed.", articleText: "The developer leased 2.62 lakh square feet of warehouse space in Gurugram for five years under a commercial property transaction.", newsLink: "https://example.com/gurugram-warehouse-lease", cityCode: "gurugram", fullArticleRead: true, articleReadAttempted: true },
    publishable: true
  },
  {
    name: "third-party-adverse-rera",
    article: { title: "Odisha RERA freezes bank accounts of 28 promoters for QPR default", description: "The regulator took enforcement action for non-compliance.", articleText: "Odisha RERA froze the promoters' bank accounts for QPR default and regulatory non-compliance.", newsLink: "https://example.com/odisha-rera-freezes-accounts", cityCode: "bhubaneswar", fullArticleRead: true, articleReadAttempted: true },
    publishable: false
  },
  {
    name: "positive-rera-project-event",
    article: { title: "RERA approves new residential project in Noida", description: "A new project received regulatory approval.", articleText: "The RERA authority approved registration of a named residential project in Noida.", newsLink: "https://example.com/noida-rera-project-approval", cityCode: "noida", fullArticleRead: true, articleReadAttempted: true },
    publishable: true
  }
];
for (const { name, article: targetedArticle, publishable: expected } of targetedPrecisionContrasts) {
  assert.equal(isPublishableArticle({
    thumbnailImage: "https://example.com/image.jpg",
    postedBy: "Targeted Contrast Source",
    postedByLogo: "https://example.com/logo.jpg",
    ...targetedArticle
  }, sentIds), expected, `targeted contrast failed: ${name}`);
}

const panchkulaArticle = { title: "Panchkula: 130 plot owners yet to clear dues under HSVP settlement scheme", description: "HSVP flags Panchkula plots.", articleText: "The event concerns plots in Panchkula.", newsLink: "https://example.com/panchkula-plots", cityCode: "gurugram", fullArticleRead: true, articleReadAttempted: true };
assert.deepEqual(detectCityCodes(panchkulaArticle), ["panchkula"]);
const ghaziabadArticle = { title: "Ghaziabad: GDA board clears phase I layout of Harnandipuram Township", description: "Ghaziabad Development Authority approved the township layout.", articleText: "The township is in Ghaziabad near Raj Nagar Extension.", newsLink: "https://example.com/ghaziabad-township", cityCode: "hyderabad", sourceCityCodes: ["noida"], fullArticleRead: true, articleReadAttempted: true };
assert.deepEqual(detectCityCodes(ghaziabadArticle), ["ghaziabad"]);
const foreignPropertyArticle = { title: "Developer pitches Dubai property to Australian investors", description: "The company targets property opportunities in Dubai and Ras Al Khaimah.", articleText: "The UAE developer is marketing residential property in Dubai and Ras Al Khaimah from its Sydney office.", newsLink: "https://example.com/dubai-property-pitch", cityCode: "anand", fullArticleRead: true, articleReadAttempted: true };
assert.deepEqual(detectCityCodes(foreignPropertyArticle), []);
assert.equal(isPublishableArticle(foreignPropertyArticle, sentIds), false);
const foreignMarketWithIndianSurnameArticle = article({
  title: "Dubai housing prices hit four-year high in 2026, up 18% since 2023",
  description: "Dubai real estate prices rose as smaller apartments drove sales, according to an Anarock report.",
  articleText: "Anarock chairman Anuj Puri said Dubai's residential market remains resilient.",
  newsLink: "https://example.com/real-estate/dubai-housing-prices"
});
assert.deepEqual(detectCityCodes(foreignMarketWithIndianSurnameArticle), []);
assert.ok(getRejectionReasons(foreignMarketWithIndianSurnameArticle, sentIds).includes("filter 5: foreign property event has no supported Indian city"));

for (const article of reportedOffTopicArticles) {
  assert.equal(isPublishableArticle(article, sentIds), false, `reported off-topic article must remain rejected: ${article.title}`);
  assert.ok(getRejectionReasons(article, sentIds).length > 0, `reported off-topic article needs an audit reason: ${article.title}`);
}

const politicalCampaignArticle = {
  title: "NDA banks on Himanta's 16 rallies to turn the tide; first starts today",
  description: "CM Himanta Biswa Sarma will begin campaigning for an NDA candidate in the Nagaon parliamentary constituency.",
  newsLink: "https://timesofindia.indiatimes.com/city/guwahati/nda-banks-on-himantas-16-rallies-to-turn-the-tide-first-starts-today/articleshow/134524565.cms",
  cityCode: "nagaon"
};
assert.equal(isPublishableArticle(politicalCampaignArticle, sentIds), false);
assert.ok(getRejectionReasons(politicalCampaignArticle, sentIds).length > 0);

const productionPrecisionFailures = [
  {
    title: "Amit Shah to visit Pune on Nov 15",
    description: "The political leader will visit Pune for a public programme.",
    articleText: "The visit concerns party meetings and a public address, with no property event.",
    newsLink: "https://example.com/pune/amit-shah-visit",
    cityCode: "pune",
    expectedReason: /filter 4: not positive target real-estate\/project news/
  },
  {
    title: "Gautam Buddh Nagar orders strict GRAP 3 enforcement",
    description: "The district administration issued air-quality enforcement directions.",
    articleText: "Officials will enforce pollution-control restrictions across Noida.",
    newsLink: "https://example.com/noida/grap-enforcement",
    cityCode: "noida",
    expectedReason: /filter 4: not positive target real-estate\/project news/
  },
  {
    title: "IIT कानपुर के वैज्ञानिकों ने खोजा डायबिटीज का नया तंत्र, मिनटों में इंसुलिन का स्राव रोक सकती हैं इम्यून सेल्स",
    description: "Researchers reported a medical discovery involving diabetes and insulin.",
    articleText: "The research concerns insulin secretion and medical treatment.",
    newsLink: "https://example.com/kanpur/diabetes-research",
    cityCode: "kanpur",
    expectedReason: /filter 4: not positive target real-estate\/project news/
  },
  {
    title: "Ujjain gets Rs 950-crore infrastructure boost ahead of Simhastha 2028",
    description: "The package covers civic infrastructure for the event.",
    articleText: "The works cover roads, transport and visitor facilities for the religious gathering.",
    newsLink: "https://example.com/ujjain/infrastructure-boost",
    cityCode: "ujjain",
    expectedReason: /POSITIVE_INFRASTRUCTURE_WITHOUT_SUFFICIENT_REAL_ESTATE_NEXUS/
  },
  {
    title: "BDA :: Bhubaneswar Development Authority",
    description: "BDA",
    articleText: "Tender No: 620/EM Closing Date: 19-11-2026.",
    newsLink: "https://bda.gov.in/tenders",
    cityCode: "bhubaneswar",
    expectedReason: /filter 1: spam\/menu page/
  }
];
for (const failedPublication of productionPrecisionFailures) {
  const reasons = getRejectionReasons({
    ...failedPublication,
    postedBy: "Production Precision Fixture",
    thumbnailImage: "https://example.com/image.jpg",
    postedByLogo: "https://example.com/logo.jpg",
    fullArticleRead: true,
    articleReadAttempted: true
  }, sentIds);
  assert.ok(reasons.some((reason) => failedPublication.expectedReason.test(reason)), `production false positive must be rejected by the intended gate: ${failedPublication.title}`);
}

const shalimarBaghMisroute = {
  title: "DDA plans new convention centre in Shalimar Bagh",
  description: "The Delhi NCR authority is considering a PPP convention centre in Shalimar Bagh.",
  articleText: "The DDA proposal is for Shalimar Bagh in Delhi.",
  newsLink: "https://example.com/ncr/dda-shalimar-bagh-convention-centre",
  cityCode: "faridabad",
  postedBy: "Production Precision Fixture",
  thumbnailImage: "https://example.com/image.jpg",
  postedByLogo: "https://example.com/logo.jpg",
  fullArticleRead: true,
  articleReadAttempted: true
};
assert.ok(getRejectionReasons(shalimarBaghMisroute, sentIds).some((reason) => /outside-city conflict|explicit event city conflicts/i.test(reason)));

const kwEtArticle = {
  title: "KW Group buys 1.5-acre land in Ghaziabad for Rs 134 crore to build luxury homes",
  description: "KW Group acquired land for a luxury housing project in Ghaziabad.",
  articleText: "The developer acquired a 1.5-acre land parcel in Ghaziabad for a luxury housing project.",
  newsLink: "https://example.com/et/kw-group-ghaziabad-land",
  cityCode: "ghaziabad"
};
const kwHtArticle = {
  title: "KW Group acquires 1.5-acre land parcel in Ghaziabad for Rs 134 crore, plans ultra-luxury housing project",
  description: "The developer plans a luxury housing project after its Ghaziabad land acquisition.",
  articleText: "KW Group acquired a land parcel in Ghaziabad for a luxury housing development.",
  newsLink: "https://example.com/ht/kw-group-ghaziabad-acquisition",
  cityCode: "ghaziabad"
};
const kwSentIds = new Set(articleDedupeIds(kwEtArticle));
assert.ok(getRejectionReasons(kwHtArticle, kwSentIds).includes("filter 13: already sent"), "cross-source paraphrase must be semantically deduped");
const kwDifferentAcquisition = {
  ...kwHtArticle,
  title: "KW Group acquires 2-acre land parcel in Ghaziabad for a housing project",
  newsLink: "https://example.com/other/kw-group-ghaziabad-acquisition"
};
assert.equal(articleDedupeIds(kwDifferentAcquisition).some((id) => kwSentIds.has(id)), false, "semantic dedupe must not collapse a distinct property event");
const kwDifferentValueAcquisition = {
  ...kwHtArticle,
  title: "KW Group acquires 1.5-acre land parcel in Ghaziabad for Rs 150 crore to build luxury homes",
  newsLink: "https://example.com/other/kw-group-ghaziabad-different-value"
};
assert.equal(articleDedupeIds(kwDifferentValueAcquisition).some((id) => kwSentIds.has(id)), false, "semantic dedupe must not collapse equal-size acquisitions with different transaction values");
const kwDifferentSector = {
  ...kwHtArticle,
  title: "KW Group acquires 1.5-acre land parcel in Sector 60 Ghaziabad for a housing project",
  newsLink: "https://example.com/other/kw-group-ghaziabad-sector-60"
};
const kwSectorFifty = {
  ...kwHtArticle,
  title: "KW Group acquires 1.5 acres land parcel in Sector 50 Ghaziabad for a housing project",
  newsLink: "https://example.com/other/kw-group-ghaziabad-sector-50"
};
assert.equal(articleDedupeIds(kwDifferentSector).some((id) => articleDedupeIds(kwSectorFifty).includes(id)), false, "semantic dedupe must include sector alongside matching land area");

assert.match(
  getRejectionReasons(reportedOffTopicArticles[1], sentIds)[0],
  /filter 4: not positive target real-estate\/project news/
);

const feedOnlyNoidaArticle = {
  title: "New residential project approved near Noida airport",
  description: "A developer received approval for a new residential project and will begin construction.",
  newsLink: "https://example.com/noida-residential-project",
  cityCode: "noida",
  postedBy: "Example Realty"
};
assert.equal(isPublishableArticle(feedOnlyNoidaArticle, sentIds), false);
assert.ok(getRejectionReasons(feedOnlyNoidaArticle, sentIds).includes("review: FULL_ARTICLE_UNAVAILABLE"));

assert.equal(getArticleFinalState({ articleReadAttempted: false }, ["filter 5: no allowed city match"]), "CITY_UNMAPPED");
assert.equal(getArticleFinalState({ articleReadAttempted: false }, ["filter 4: not positive target real-estate/project news"]), "REJECTED_RELEVANCE");
const traceFixture = getArticleTrace({
  title: "Residential project approved in Gurugram",
  description: "A new residential project was approved.",
  articleText: "A readable article body with sufficient project detail.",
  newsLink: "https://example.com/gurugram/project",
  sourceUrl: "https://example.com/news",
  cityCode: "gurugram",
  publishedAt: "2026-09-30T00:00:00.000Z",
  fetchedAt: "2026-09-30T00:00:00.000Z",
  thumbnailImage: "https://example.com/image.jpg",
  articleReadAttempted: true,
  fullArticleRead: true
}, [], { finalState: "CANDIDATE", candidate: true });
assert.equal(traceFixture.finalState, "CANDIDATE");
assert.equal(traceFixture.articleUrl, "https://example.com/gurugram/project");
assert.equal(traceFixture.thumbnail, "found");

function normalizeSmokeSourceUrl(value) {
  const raw = String(value || "").trim();
  try {
    const url = new URL(raw);
    url.hash = "";
    return url.toString().replace(/\/+$/, "").toLowerCase();
  } catch {
    return raw.replace(/\/+$/, "").toLowerCase();
  }
}

const disabledSmokeSourceUrls = new Set(
  (Array.isArray(adminSettings.disabledSourceUrls) ? adminSettings.disabledSourceUrls : [])
    .map(normalizeSmokeSourceUrl)
);

function expectedNoidaSource(url) {
  return noidaCityEnabled && !disabledSmokeSourceUrls.has(normalizeSmokeSourceUrl(url));
}
function article(overrides = {}) {
  return cleanArticleFields({
    title: "Dwarka Expressway luxury housing project launched in Gurugram",
    description:
      "A developer launched a residential project on Dwarka Expressway with improved connectivity and infrastructure.",
    articleText:
      "The Gurugram project includes housing, connectivity, infrastructure upgrades, and residential development.",
    isActive: true,
    newsLink: "https://example.com/gurugram/dwarka-expressway-project-launch",
    thumbnailImage: "https://example.com/image.jpg",
    postedBy: "Example News",
    postedByLogo: "https://example.com/logo.png",
    createdAt: "2026-06-20T00:00:00.000Z",
    publishedAt: "2026-06-20T00:00:00.000Z",
    fetchedAt: "2026-06-20T00:00:00.000Z",
    articleReadAttempted: true,
    fullArticleRead: true,
    ...overrides
  });
}

function publishable(overrides = {}) {
  return applyCityCode(article(overrides));
}

function reasons(overrides = {}) {
  return getRejectionReasons(publishable(overrides), sentIds);
}

assert.equal(publishable().cityCode, "gurugram");
assert.equal(isPublishableArticle(publishable(), sentIds), true);

const delhiNcrArticle = article({
  title: "Delhi NCR office market grows as Gurugram demand strengthens",
  description: "Delhi NCR commercial office development and real estate investment continue to grow in Gurugram.",
  articleText: "The Delhi NCR office market is supported by Gurugram connectivity, commercial projects, infrastructure and real estate investment.",
  newsLink: "https://example.com/delhi-ncr/gurugram-office-market-growth"
});
assert.ok(detectCityCodes(delhiNcrArticle).includes("gurugram"));
assert.ok(!detectCityCodes(delhiNcrArticle).includes("new_delhi"));

const sourceAssignedCityArticle = article({
  title: "Gurugram residential project receives approval after strong investor demand",
  description: "The Gurugram residential project received authority approval and will add new housing supply.",
  articleText: "The Gurugram project includes residential development, infrastructure and new housing investment.",
  sourceCityCodes: ["gurugram"],
  newsLink: "https://example.com/gurugram/source-assigned-project"
});
assert.deepEqual(detectCityCodes(sourceAssignedCityArticle), ["gurugram"]);

const statewidePolicyFromCityDeskArticle = article({
  title: "Haryana introduces new ownership-rights law for village residents",
  description: "The state law sets a process for recording ownership rights.",
  articleText: "The Haryana law applies statewide and describes a process for ownership records.",
  sourceCityCodes: ["rohtak"],
  sourceUrl: "https://example.com/haryana/rohtak",
  newsLink: "https://example.com/haryana/statewide-ownership-law"
});
assert.deepEqual(
  detectCityCodes(statewidePolicyFromCityDeskArticle), [],
  "A state-wide policy carried by a city desk must not inherit that desk's city route"
);

const agriculturalDigitalMappingArticle = article({
  title: "AI soil mapping begins across six Haryana districts to improve farming",
  description: "Digital soil mapping will guide crop nutrients and irrigation for farmers.",
  articleText: "The agriculture initiative records soil fertility and crop nutrient needs for farmers.",
  sourceCityCodes: ["karnal"],
  newsLink: "https://example.com/karnal-agricultural-soil-mapping"
});
assert.equal(isPublishableArticle(agriculturalDigitalMappingArticle, sentIds), false);

const sourceScopeCacheArticle = article({
  title: "Housing market report shows registrations rising",
  description: "A current residential market report covers property registrations and unsold inventory.",
  articleText: "The market report covers residential registrations, housing inventory and developer activity.",
  newsLink: "https://example.com/source-scope-cache"
});
assert.deepEqual(detectCityCodes(sourceScopeCacheArticle), []);
assert.deepEqual(
  applyCityCode({ ...sourceScopeCacheArticle, sourceCityCodes: ["thane"] }).cityCode,
  "",
  "Configured source scope cannot route a cityless article after an earlier geo lookup"
);

const palwalLocalityRoutingArticle = article({
  title: "Hodal housing project receives approval and adds new homes",
  description: "The residential project in Hodal will add new housing supply in Palwal district.",
  articleText: "The development includes housing, infrastructure and investment in Hodal and Palwal district.",
  newsLink: "https://example.com/palwal/hodal-housing-project"
});
assert.deepEqual(detectCityCodes(palwalLocalityRoutingArticle), ["palwal"]);

const neemranaLocalityRoutingArticle = article({
  title: "शाहजहांपुर नीमराना में औद्योगिक भूखंडों के लिए नया विकास प्रस्ताव मंजूर",
  description: "नीमराना कॉरिडोर में औद्योगिक विकास और प्लॉट आवंटन से निवेश को बढ़ावा मिलेगा।",
  articleText: "शाहजहांपुर नीमराना में औद्योगिक क्षेत्र के भूखंडों और विकास कार्यों के प्रस्ताव को मंजूरी दी गई।",
  newsLink: "https://example.com/neemrana/shahjahanpur-industrial-plot-development"
});
assert.deepEqual(detectCityCodes(neemranaLocalityRoutingArticle), ["neemrana"]);

const hyderabadCorridorArticle = article({
  title: "Kokapet development corridor attracts new residential investment",
  description: "The Hyderabad project expands housing and infrastructure near Kokapet.",
  articleText: "The project adds residential development, connectivity and investment in Kokapet, Hyderabad.",
  newsLink: "https://example.com/hyderabad/kokapet-development"
});
assert.deepEqual(detectCityCodes(hyderabadCorridorArticle), ["hyderabad"]);

const puneMetroCorridorArticle = article({
  title: "Wagholi ring road corridor attracts new housing investment",
  description: "The Pune metropolitan region is seeing residential development around Wagholi and the ring road.",
  articleText: "New housing, infrastructure and investment activity is planned around Wagholi, Pune.",
  newsLink: "https://example.com/pune/wagholi-ring-road"
});
assert.deepEqual(detectCityCodes(puneMetroCorridorArticle), ["pune"]);

const noidaSectorArticle = article({
  title: "Sector 62 housing project receives approval",
  description: "The residential project will add new housing supply.",
  articleText: "The project includes residential development and investment in the sector.",
  newsLink: "https://example.com/sector-62-housing-project"
});
assert.deepEqual(detectCityCodes(noidaSectorArticle), []);

const lucknowGrowthCorridorArticle = article({
  title: "Gomti Nagar Extension gains new residential investment",
  description: "The Lucknow growth corridor is seeing new housing and infrastructure activity.",
  articleText: "Developers announced a positive residential project near Gomti Nagar Extension and Shaheed Path, Lucknow.",
  newsLink: "https://example.com/lucknow/gomti-nagar-extension"
});
assert.deepEqual(detectCityCodes(lucknowGrowthCorridorArticle), ["lucknow"]);

const puneMbaAdmissionsArticle = article({
  title: "SIBM Pune launches new MBA programme in HRM and integrated AI analytics",
  description: "Applications are open through SNAP 2026 for the two-year residential programme.",
  articleText: "The university institute announced admissions for students to the new academic programme.",
  newsLink: "https://example.com/pune/sibm-mba-admissions"
});
assert.deepEqual(detectCityCodes(puneMbaAdmissionsArticle), []);

const officialReraRelease = article({
  title: "UP RERA orders recovery in a registered housing project",
  description: "The official UP RERA press release records an order concerning a housing project.",
  articleText: "This is an official RERA press release and may describe an adverse regulatory action.",
  cityCode: "palwal",
  sourceCityCodes: ["palwal"],
  sourceUrl: "https://up-rera.in/PressRelease",
  newsLink: "https://up-rera.in/PressRelease#release-up-rera-order"
});
assert.equal(isPublishableArticle(officialReraRelease, sentIds), false);
assert.ok(getRejectionReasons(officialReraRelease, sentIds).some((reason) => reason.includes("filter 19")));

const marathiRealEstateArticle = article({
  title: "मुंबईत नवीन गृहनिर्माण प्रकल्पाला मंजुरी",
  description: "मुंबईतील नवीन प्रकल्पामुळे घरांची आणि गुंतवणुकीची संधी वाढणार आहे.",
  articleText: "हा सकारात्मक गृहनिर्माण प्रकल्प, जमीन विकास आणि गुंतवणुकीशी संबंधित आहे.",
  cityCode: "mumbai",
  sourceCityCodes: ["mumbai"],
  sourceUrl: "https://example.com/marathi-real-estate",
  newsLink: "https://example.com/marathi-real-estate/article"
});
assert.equal(isPublishableArticle(marathiRealEstateArticle, sentIds), true);

const lastProductionRunFalsePositives = [
  article({
    title: "Allahabad HC bars construction, 3rd-party rights on Jaypee Greens land in Greater Noida",
    description: "The Allahabad High Court directed the immediate freezing of all new construction and third-party rights across 236 acres.",
    articleText: "The court heard a writ petition over land allotted for the Jaypee Greens Golf Course in Greater Noida and froze construction, external development and third-party rights.",
    newsLink: "https://example.com/noida/jaypee-greens-construction-freeze"
  }),
  article({
    title: "गुरुग्राम में मलबा प्रबंधन योजना को मिली मंजूरी, अब बिना अनुमति के काम पर लगेगी रोक",
    description: "निर्माण और तोड़फोड़ मलबे के लिए वेस्ट मैनेजमेंट प्लान और पोर्टल पंजीकरण अनिवार्य होगा।",
    articleText: "नियम उल्लंघन पर कड़ी कार्रवाई, जुर्माना और परियोजना बंद होगी। नगर निगम ने सीएंडडी वेस्ट प्रबंधन लागू किया है।",
    newsLink: "https://example.com/gurugram/cd-waste-enforcement"
  }),
  article({
    title: "युवा पीढ़ी के लिए नए अवतार में आएगी श्रीरामचरितमानस, पहली बार छपेगा खास एडिशन",
    description: "गीताप्रेस नई पीढ़ी के लिए आधुनिक संस्करण प्रकाशित कर रहा है।",
    articleText: "पुस्तक के नए संस्करण में रंगीन चित्र और मखमली जिल्द शामिल है।",
    newsLink: "https://example.com/gorakhpur/ramcharitmanas-edition"
  }),
  article({
    title: "होडल के गांवों में सड़क, ड्रेनेज और स्ट्रीट लाइट की मरम्मत परियोजनाओं को गति",
    description: "स्मार्ट रोड, आरएमसी सड़क, ड्रेनेज और स्ट्रीट लाइट के लिए नगर निकाय बैठक हुई।",
    articleText: "गांव बेधा और गढ़ी में सड़क निर्माण, ड्रेनेज और मरम्मत कार्य प्रस्तावित हैं।",
    newsLink: "https://example.com/palwal/hodal-civic-works"
  }),
  article({
    title: "Panchayat administrators in Uttar Pradesh to get six-month extension",
    description: "Cabinet approval of a draft ordinance paves the way for panchayat polls after assembly elections.",
    articleText: "The amendment would extend the tenure of administrators before the next panchayat election.",
    newsLink: "https://example.com/lucknow/panchayat-administrators-extension"
  }),
  article({
    title: "Madras HC upholds NGT's decision to ban construction in Pallikaranai",
    description: "The High Court upheld a planning freeze prohibiting construction around the Pallikaranai marshland.",
    articleText: "The tribunal decision barred construction across a one kilometre radius after petitions challenging the restriction were dismissed.",
    newsLink: "https://example.com/chennai/pallikaranai-construction-ban"
  })
].map((productionArticle) => applyCityCode(productionArticle));
for (const productionFalsePositive of lastProductionRunFalsePositives) {
  assert.equal(isPublishableArticle(productionFalsePositive, sentIds), false, `last-run false positive must be rejected: ${productionFalsePositive.title}`);
}
const lastProductionRunValidPositive = publishable({
  title: "Puravankara to invest Rs 1,000 crore in housing project in Kochi",
  description: "Puravankara will develop a residential project in Edappally, Kochi, comprising 1,056 apartments.",
  articleText: "Purva Cityspire is an 18-acre integrated township with six residential towers and an investment of Rs 1,000 crore.",
  newsLink: "https://example.com/kochi/puravankara-housing-project"
});
assert.deepEqual(getRejectionReasons(lastProductionRunValidPositive, new Set()), []);

assert.deepEqual(detectCityCodes(article({
  title: "नागपूरमध्ये नवीन गृहनिर्माण प्रकल्पाला मंजुरी",
  description: "नागपूरच्या निवासी प्रकल्पात नवीन घरांची भर पडेल.",
  articleText: "नागपूरमध्ये जमीन विकास आणि गृहनिर्माण प्रकल्पासाठी मंजुरी देण्यात आली.",
  newsLink: "https://example.com/nagpur/housing-project"
})), ["nagpur"]);
assert.deepEqual(detectCityCodes(article({
  title: "અમદાવાદમાં નવા રહેણાંક પ્રોજેક્ટને મંજૂરી",
  description: "અમદાવાદમાં આવાસ અને રિયલ એસ્ટેટ વિકાસ માટે મંજૂરી મળી.",
  articleText: "અમદાવાદના નવા રહેણાંક પ્રોજેક્ટથી ઘર પુરવઠો વધશે.",
  newsLink: "https://example.com/ahmedabad/housing-project"
})), ["ahmedabad"]);
assert.deepEqual(detectCityCodes(article({
  title: "ଭୁବନେଶ୍ୱରରେ ଆବାସନ ପ୍ରକଳ୍ପ ପାଇଁ ଜମି ବିକାଶ ପ୍ରସ୍ତାବ",
  description: "ଭୁବନେଶ୍ୱରରେ ନୂତନ ଆବାସନ ପ୍ରକଳ୍ପ ହେବ।",
  articleText: "ଭୁବନେଶ୍ୱର ରିଅଲ ଏଷ୍ଟେଟ ଏବଂ ଆବାସନ ବିକାଶ ପ୍ରକଳ୍ପ।",
  newsLink: "https://example.com/bhubaneswar/housing-project"
})), ["bhubaneswar"]);
const gujaratiGenericProjectArticle = article({
  title: "અમદાવાદમાં નવા પ્રોજેક્ટ અંગે ચર્ચા",
  description: "શહેરના સામાન્ય વિકાસ મુદ્દે બેઠક યોજાઈ.",
  articleText: "અમદાવાદમાં યોજાયેલી બેઠકમાં સામાન્ય વહીવટી પ્રોજેક્ટ અંગે ચર્ચા થઈ.",
  newsLink: "https://example.com/ahmedabad/generic-project"
});
assert.deepEqual(detectCityCodes(gujaratiGenericProjectArticle), []);
assert.equal(isPublishableArticle(gujaratiGenericProjectArticle, sentIds), false);

assert.equal(isAllowedSource("https://www.moneycontrol.com/news/business/real-estate/"), true);
assert.equal(isAllowedSource("https://www.moneycontrol.com/news/business/"), true);
assert.equal(isAllowedSource("https://www.aninews.in/category/business/"), true);
assert.equal(isAllowedSource("https://www.lokmattimes.com/business/"), true);
assert.equal(isAllowedSource("https://www.business-standard.com/search?q=REAL%20ESTATE"), true);
assert.equal(isAllowedSource("https://www.business-standard.com/topic/real-estate"), true);
assert.equal(isAllowedSource("https://economictimes.indiatimes.com/industry/services/property-/-cstruction"), true);
assert.equal(isAllowedSource("https://realty.economictimes.indiatimes.com/"), true);
assert.equal(isAllowedSource("https://economictimes.indiatimes.com/news/company/corporate-trends"), true);
assert.equal(isAllowedSource("https://realty.economictimes.indiatimes.com/news/residential"), true);
assert.equal(isAllowedSource("https://realty.economictimes.indiatimes.com/news/commercial"), true);
assert.equal(isAllowedSource("https://realty.economictimes.indiatimes.com/news/infrastructure"), true);
assert.equal(isAllowedSource("https://realty.economictimes.indiatimes.com/news/industry"), true);
assert.equal(isAllowedSource("https://timesofindia.indiatimes.com/real-estate"), true);
assert.equal(isAllowedSource("https://timesofindia.indiatimes.com/real-estate/news"), true);
assert.equal(isAllowedSource("https://www.constructionworld.in/"), true);
assert.equal(isAllowedSource("https://www.constructionworld.in/latest-construction-news/real-estate-news"), true);
assert.equal(isAllowedSource("https://www.businessoffood.in/category/food-service/"), true);
assert.equal(isAllowedSource("https://indianinfrastructure.com/"), true);
assert.equal(isAllowedSource("https://urbantransportnews.com/"), true);
assert.equal(isAllowedSource("https://www.metrorailnews.in/"), true);
assert.equal(isAllowedSource("https://themetrorailguy.com/"), true);
assert.equal(isAllowedSource("https://news.railanalysis.com/"), true);
assert.equal(isAllowedSource("https://www.delhimetrorail.com/"), true);
assert.equal(isAllowedSource("https://ncrtc.in/"), true);
assert.equal(isAllowedSource("https://hsvphry.org.in/"), true);
assert.equal(isAllowedSource("https://haryanarera.gov.in"), true);
assert.equal(isAllowedSource("https://tcpharyana.gov.in"), true);
assert.equal(isAllowedSource("https://mohua.gov.in"), true);
assert.equal(isAllowedSource("https://www.pib.gov.in"), true);
assert.equal(isAllowedSource("https://dda.gov.in"), true);
assert.equal(isAllowedSource("https://gmda.gov.in"), true);
assert.equal(isAllowedSource("https://nhai.gov.in"), true);
assert.equal(isAllowedSource("https://www.bptp.com/media"), true);
assert.equal(isAllowedSource("https://www.dlf.in/media"), true);
assert.equal(isAllowedSource("https://m3mindia.com/media"), true);
assert.equal(isAllowedSource("https://smartworlddevelopers.com/media"), true);
assert.equal(isAllowedSource("https://www.signatureglobal.in/"), true);
assert.equal(isAllowedSource("https://www.centralpark.in/media.php"), true);
assert.equal(isAllowedSource("https://www.godrejproperties.com/media/press"), true);
assert.equal(isAllowedSource("https://in.emaar.com/en/media/"), true);
assert.equal(isAllowedSource("https://www.whitelandcorporation.com/"), true);
assert.equal(isAllowedSource("https://www.whitelandcorp.com"), true);
assert.equal(isAllowedSource("https://maxestates.in/news_and_media"), true);
assert.equal(isAllowedSource("https://www.birlaestates.com/media-centre.aspx"), true);
assert.equal(isAllowedSource("https://www.puriconstructions.com/"), true);
assert.equal(isAllowedSource("https://www.omaxe.com/"), true);
assert.equal(isAllowedSource("https://www.rpsgroupindia.com/"), true);
assert.equal(isAllowedSource("https://www.magicbricks.com/news/feed"), true);
assert.equal(isAllowedSource("https://www.hindustantimes.com/feeds/rss/cities/gurugram-news/rssfeed.xml"), true);
assert.equal(isAllowedSource("https://www.hindustantimes.com/feeds/rss/cities/faridabad-news/rssfeed.xml"), true);
assert.equal(isAllowedSource("https://www.amarujala.com/rss/faridabad.xml"), true);
assert.equal(isAllowedSource("https://www.amarujala.com/rss/real-estate.xml"), true);
assert.equal(isAllowedSource("https://faridabad.nic.in/department/faridabad-metropolitan-development-authority-fmda"), true);
assert.equal(isAllowedSource("https://propnewstime.com/sub-category/location/Faridabad"), true);
assert.equal(isAllowedSource("https://bptpltd.com/updates/"), true);
assert.equal(isAllowedSource("https://economictimes.indiatimes.com/topic/faridabad-realty"), true);
assert.equal(isAllowedSource("https://www.hindustantimes.com/feeds/rss/real-estate/rssfeed.xml"), true);
assert.equal(isAllowedSource("https://economictimes.indiatimes.com/rssfeeds/13357019.cms"), true);
assert.equal(isAllowedSource("https://timesofindia.indiatimes.com/rssfeeds/6547154.cms"), true);
assert.equal(isAllowedSource("https://indianexpress.com/section/cities/delhi/"), true);
assert.equal(isAllowedSource("https://indianexpress.com/section/cities/goa/"), true);
assert.equal(getFeedFallbackPageUrl("https://indianexpress.com/section/cities/delhi/feed/"), "https://indianexpress.com/section/cities/delhi/");
assert.equal(getFeedFallbackPageUrl("https://example.com/rss.xml"), "https://example.com/");
assert.equal(isAllowedSource("https://realty.economictimes.indiatimes.com/rss/topstories"), true);
assert.equal(isAllowedSource("https://www.business-standard.com/rss/content/real-estate-22310.rss"), true);
assert.equal(isAllowedSource("https://www.business-standard.com/rss/latest.rss"), true);
assert.equal(isAllowedSource("https://swarajyamag.com/stories.rss"), true);
assert.equal(isAllowedSource("https://realtynmore.com/feed/"), true);
assert.equal(isAllowedSource("https://realtyquarter.com/feed/"), true);
assert.equal(isAllowedSource("https://timesofindia.indiatimes.com/rssfeeds/8021716.cms"), true);
assert.equal(isAllowedSource("https://www.hindustantimes.com/feeds/rss/cities/noida-news/rssfeed.xml"), true);
assert.equal(isAllowedSource("https://realty.economictimes.indiatimes.com/tag/noida"), true);
assert.equal(isAllowedSource("https://realty.economictimes.indiatimes.com/tag/greater%2Bnoida"), true);
assert.equal(isAllowedSource("https://realty.economictimes.indiatimes.com/amp/tag/greater%2Bnoida"), true);
assert.equal(isAllowedSource("https://realty.economictimes.indiatimes.com/tag/jewar"), true);
assert.equal(isAllowedSource("https://realty.economictimes.indiatimes.com/tag/yamuna%2Bexpressway"), true);
assert.equal(isAllowedSource("https://realty.economictimes.indiatimes.com/tag/noida%2Bauthority"), true);
assert.equal(isAllowedSource("https://realty.economictimes.indiatimes.com/rss/residential"), true);
assert.equal(isAllowedSource("https://realty.economictimes.indiatimes.com/rss/commercial"), true);
assert.equal(isAllowedSource("https://www.hindustantimes.com/cities/noida-news"), true);
assert.equal(isAllowedSource("https://www.hindustantimes.com/topic/noida-authority/news"), true);
assert.equal(isAllowedSource("https://www.niairport.in/en/company/news/overview/news-overview"), true);
assert.equal(isAllowedSource("https://www.yamunaexpresswayauthority.com/web/announcement/"), true);
assert.equal(isAllowedSource("https://up-rera.in"), true);
assert.equal(isAllowedSource("https://noidaauthorityonline.in"), true);
assert.equal(isAllowedSource("https://www.abacorp.in"), true);
assert.equal(isAllowedSource("https://www.acegroupindia.com"), true);
assert.equal(isAllowedSource("https://www.gaursonsindia.com"), true);
assert.equal(isAllowedSource("https://www.sayahomes.com"), true);
assert.equal(isAllowedSource("https://www.sikka.in"), true);
assert.equal(isAllowedSource("https://www.supertechlimited.com"), true);
assert.equal(isAllowedSource("https://gnida.up.gov.in/en/news"), true);
assert.equal(isAllowedSource("https://gnida.up.gov.in/en/announcements"), true);
assert.equal(isAllowedSource("https://www.atsgreens.com/blog"), true);
assert.equal(isAllowedSource("https://www.mahagunindia.com/media"), true);
assert.equal(isAllowedSource("https://countygroup.in/"), true);
assert.equal(isAllowedSource("https://www.prateekgroup.com/blog"), true);
assert.equal(isAllowedSource("https://www.gulshangroup.com/"), true);
assert.equal(isAllowedSource("https://www.aba-corp.com/"), true);
assert.equal(isAllowedSource("https://indianexpress.com/about/noida-authority/"), true);
assert.equal(isAllowedSource("https://timesofindia.indiatimes.com/city/noida"), true);
assert.equal(isAllowedSource("https://housing.com/news/"), true);
assert.equal(isAllowedSource("https://www.squareyards.com/blog"), true);
assert.equal(
  isPublishableArticle(
    publishable({
      title: "Commercial Projects",
      description: "Commercial projects category page.",
      articleText: "Commercial projects category page.",
      newsLink: "https://maxestates.in/category/commercial/"
    }),
    sentIds
  ),
  false
);
assert.equal(
  isPublishableArticle(
    publishable({
      title: "Online Allotte Payment Services",
      description: "Citizen payment services page.",
      articleText: "Online allotte payment services and citizen portal.",
      newsLink: "https://www.yamunaexpresswayauthority.com/web/citizen-services/citizen-portal-ots-system/"
    }),
    sentIds
  ),
  false
);
assert.equal(isLikelyFeedUrl("https://www.hindustantimes.com/real-estate"), false);
assert.equal(isLikelyFeedUrl("https://realty.economictimes.indiatimes.com/tag/gurugram"), false);
assert.equal(isLikelyFeedUrl("https://example.com/feed"), true);
assert.equal(isLikelyFeedUrl("https://example.com/rss.xml"), true);
assert.equal(isLikelyFeedUrl("https://timesofindia.indiatimes.com/rssfeeds/6547154.cms"), true);
assert.equal(isLikelyFeedUrl("https://economictimes.indiatimes.com/rssfeeds/13357019.cms"), true);
assert.equal(isLikelyFeedUrl("https://realty.economictimes.indiatimes.com/rss/topstories"), true);
assert.deepEqual(getSourcePageUrls("https://realty.economictimes.indiatimes.com/tag/faridabad").slice(0, 3), [
  "https://realty.economictimes.indiatimes.com/tag/faridabad",
  "https://realty.economictimes.indiatimes.com/tag/faridabad/2",
  "https://realty.economictimes.indiatimes.com/tag/faridabad/3"
]);
assert.deepEqual(getSourcePageUrls("https://propnewstime.com/").slice(0, 3), [
  "https://propnewstime.com/",
  "https://propnewstime.com/page/2/",
  "https://propnewstime.com/page/3/"
]);
assert.deepEqual(getSourcePageUrls("https://www.hindustantimes.com/real-estate").slice(0, 3), [
  "https://www.hindustantimes.com/real-estate",
  "https://www.hindustantimes.com/real-estate/page-2",
  "https://www.hindustantimes.com/real-estate/page-3"
]);
assert.deepEqual(getSourcePageUrls("https://www.hindustantimes.com/cities/noida-news").slice(0, 3), [
  "https://www.hindustantimes.com/cities/noida-news",
  "https://www.hindustantimes.com/cities/noida-news/page-2",
  "https://www.hindustantimes.com/cities/noida-news/page-3"
]);
assert.deepEqual(getSourcePageUrls("https://www.hindustantimes.com/topic/noida-authority/news").slice(0, 3), [
  "https://www.hindustantimes.com/topic/noida-authority/news",
  "https://www.hindustantimes.com/topic/noida-authority/news/page-2",
  "https://www.hindustantimes.com/topic/noida-authority/news/page-3"
]);
assert.deepEqual(getSourcePageUrls("https://indianexpress.com/about/noida-authority/").slice(0, 3), [
  "https://indianexpress.com/about/noida-authority/",
  "https://indianexpress.com/about/noida-authority/page/2/",
  "https://indianexpress.com/about/noida-authority/page/3/"
]);

assert.equal(
  extractMetadataImage(
    cheerio.load(`
      <html><body><article><figure><img data-src="/article-image.jpg" /></figure></article></body></html>
    `)
  ),
  "/article-image.jpg"
);

assert.equal(
  extractMetadataImage(
    cheerio.load(`
      <html>
        <head><meta property="og:image" content="https://example.com/logo.svg" /></head>
        <body><img id="zoom_class" src="https://example.com/story.png" alt="Story Image" /></body>
      </html>
    `)
  ),
  "https://example.com/story.png"
);

assert.equal(
  extractMetadataImage(
    cheerio.load(`
      <html>
        <head><meta property="og:image" content="https://example.com/story-real.png" /></head>
        <body><article><img src="data:image/svg+xml;base64,placeholder" data-src="https://example.com/story-real.png" /></article></body>
      </html>
    `)
  ),
  "https://example.com/story-real.png"
);

assert.equal(
  extractMetadataImage(
    cheerio.load(`
      <html><head><script type="application/ld+json">{"@type":"NewsArticle","image":{"url":"https://example.com/news.jpg"}}</script></head></html>
    `)
  ),
  "https://example.com/news.jpg"
);

assert.equal(
  extractMetadataImage(
    cheerio.load(`
      <html>
        <head><meta property="og:image" content="https://www.hindustantimes.com/ht-img/img/2026/06/26/550x309/rrts.jpg" /></head>
        <body><article><img src="https://www.hindustantimes.com/static-content/1y/ht/artShare@2x.png" /></article></body>
      </html>
    `)
  ),
  "https://www.hindustantimes.com/ht-img/img/2026/06/26/550x309/rrts.jpg"
);

assert.equal(
  extractMetadataImage(
    cheerio.load(`
      <html>
        <body><article><img src="https://www.hindustantimes.com/static-content/1y/ht/1x1-white.png" data-src="https://www.hindustantimes.com/ht-img/img/2026/06/26/400x225/rrts.jpg" /></article></body>
      </html>
    `)
  ),
  "https://www.hindustantimes.com/ht-img/img/2026/06/26/400x225/rrts.jpg"
);

assert.equal(
  isPublishableArticle(
    publishable({
      title: "BPTP to invest Rs 1,100 crore in Greater Faridabad housing project",
      description:
        "BPTP will invest Rs 1,100 crore to develop a residential housing project in Greater Faridabad.",
      articleText:
        "BPTP will invest in a Greater Faridabad residential project with new housing inventory in Neharpar. Related links mention Mumbai and Noida market updates.",
      newsLink:
        "https://realty.economictimes.indiatimes.com/news/residential/bptp-to-invest-rs-1100-crore-in-greater-faridabad-housing-project"
    }),
    sentIds
  ),
  true
);

assert.equal(
  isWithinBackfillDateRange(
    article({ publishedAt: "2026-06-30T08:00:00.000Z" }),
    { from: new Date("2026-06-30T00:00:00.000Z"), to: new Date("2026-07-13T23:59:59.999Z") }
  ),
  true
);

assert.equal(
  isWithinBackfillDateRange(
    article({ publishedAt: "2026-06-29T23:59:59.000Z" }),
    { from: new Date("2026-06-30T00:00:00.000Z"), to: new Date("2026-07-13T23:59:59.999Z") }
  ),
  false
);

assert.equal(
  cleanArticleFields(
    article({
      title: "Oberoi Realty bets big on GurugramJul 8, 2026 11:09 AM IST"
    })
  ).title,
  "Oberoi Realty bets big on Gurugram"
);

assert.equal(
  cleanArticleFields(
    article({
      title: "DLF's net profit rose to Rs 794 crore in Q1FY27",
      postedBy: "Property / C'struction - Services - Industry - The Economic Times",
      newsLink:
        "https://economictimes.indiatimes.com/industry/services/property-/-cstruction/dlfs-net-profit-rose-to-rs-794-crore-in-q1fy27/articleshow/132831340.cms"
    })
  ).postedBy,
  "The Economic Times"
);

assert.equal(
  cleanArticleFields(
    article({
      postedBy: "Noida News Today, Latest Noida News Headlines & Live Updates - Times of India",
      newsLink: "https://timesofindia.indiatimes.com/city/noida"
    })
  ).postedBy,
  "Times of India"
);

assert.equal(
  cleanArticleFields(
    article({
      thumbnailImage: "",
      newsLink: "https://economictimes.indiatimes.com/industry/services/property-/-cstruction/dlf-profit/articleshow/1.cms"
    })
  ).thumbnailImage,
  "https://www.google.com/s2/favicons?domain=economictimes.indiatimes.com&sz=128"
);

assert.equal(
  cleanArticleFields(
    article({
      postedByLogo: "",
      newsLink: "https://timesofindia.indiatimes.com/city/noida/example/articleshow/1.cms"
    })
  ).postedByLogo,
  "https://www.google.com/s2/favicons?domain=timesofindia.indiatimes.com&sz=128"
);

const longHeadlineArticle = cleanArticleFields(
  article({
    title:
      "Noida Expressway luxury housing demand rises strongly as airport connectivity, metro access, premium projects and market data support buyer confidence"
  })
);
assert.equal(longHeadlineArticle.title.length <= 120, true);
assert.equal(longHeadlineArticle.title.endsWith("..."), true);

assert.match(
  reasons({
    title: "Realtynmore, 2nd Floor, Ofis Square, The Iconic Corenthum, Sector 62, Noida, Uttar Pradesh 201301",
    description: "Realtynmore, 2nd Floor, Ofis Square, The Iconic Corenthum, Sector 62, Noida, Uttar Pradesh 201301",
    cityCode: "noida",
    newsLink: "https://realtynmore.com/contact/"
  }).join("; "),
  /spam\/menu page/
);

assert.match(
  reasons({
    title: "Property / C'struction",
    description: "Services - Industry - The Economic Times",
    newsLink: "https://economictimes.indiatimes.com/industry/services/property-/-cstruction"
  }).join("; "),
  /spam\/menu page/
);

assert.equal(
  isWithinBackfillDateRange(
    article({
      createdAt: "",
      publishedAt: "Jul 10, 2026 10:24 PM IST",
      fetchedAt: "2026-07-13T06:18:00.000Z"
    }),
    { from: new Date("2026-07-10T00:00:00.000Z"), to: new Date("2026-07-10T23:59:59.999Z") }
  ),
  true
);

assert.equal(
  isWithinBackfillDateRange(
    article({
      createdAt: "",
      publishedAt: "",
      fetchedAt: "2026-07-13T06:18:00.000Z"
    }),
    { from: new Date("2026-06-30T00:00:00.000Z"), to: new Date("2026-07-13T23:59:59.999Z") }
  ),
  false
);

assert.equal(hasBackfillDateRange({ from: new Date("2026-06-25T00:00:00.000Z"), to: null }), true);
assert.equal(hasBackfillDateRange({ from: null, to: null }), false);
assert.equal(shouldSkipTitle(article({ title: "Existing reposted title" }), new Set(["existing reposted title"])), true);
assert.equal(shouldSkipTitle(article({ title: "Different title" }), new Set(["existing reposted title"])), false);

const noidaDedupeIds = articleDedupeIds(
  article({
    title: "Noida Airport connectivity boosts real estate demand",
    cityCode: "noida",
    newsLink: "https://example.com/news/noida-airport-connectivity?utm_source=tagListing"
  })
);
const noidaDuplicateDedupeIds = articleDedupeIds(
  article({
    title: "Noida Airport connectivity boosts real estate demand!",
    cityCode: "noida",
    newsLink: "https://example.com/news/noida-airport-connectivity?utm_medium=homepage"
  })
);
assert.equal(noidaDuplicateDedupeIds.some((id) => noidaDedupeIds.includes(id)), true);
assert.equal(
  articleDedupeIds(
    article({
      title: "Noida Airport connectivity boosts real estate demand",
      cityCode: "gurugram",
      newsLink: "https://example.com/news/noida-airport-connectivity?utm_medium=homepage",
      sharedCityArticle: true
    })
  ).some((id) => noidaDedupeIds.includes(id)),
  false
);

process.env.EXTRA_ARTICLE_URLS = "https://example.com/one, https://example.com/two; https://example.com/three";
assert.deepEqual(getExtraArticleUrls(), [
  "https://example.com/one",
  "https://example.com/two",
  "https://example.com/three"
]);
delete process.env.EXTRA_ARTICLE_URLS;

process.env.SOURCE_URLS = "https://www.bptp.com/media, https://hsvphry.org.in/";
assert.deepEqual(getSourceUrls(), ["https://www.bptp.com/media", "https://hsvphry.org.in/"]);
delete process.env.SOURCE_URLS;

assert.equal(
  isPublishableArticle(
    publishable({
      title: "DLF Q2 results: Net profit rises 54% QoQ to Rs 1,180 crore",
      description: "DLF reported stronger revenue and earnings in its real estate business.",
      articleText: "DLF, the Gurugram-based real estate developer, reported higher net profit and sales bookings.",
      newsLink:
        "https://www.moneycontrol.com/news/business/real-estate/dlf-q2-results-net-profit-rises-54-qoq-to-rs-1-180-crore-yearly-profits-dips-14-13643536.html"
    }),
    sentIds
  ),
  false
);

const dlfRemunerationArticle = publishable({
  title: "DLF Chairman Rajiv Singh's remuneration rises 20% to Rs 44.06 cr in FY26",
  description:
    "DLF Chairman Rajiv Singh's remuneration rose in FY26, reflecting a positive corporate update for the real estate company.",
  articleText:
    "DLF is a major real estate developer. The company update covers chairman remuneration and annual compensation.",
  newsLink:
    "https://m.economictimes.com/news/company/corporate-trends/dlf-chairman-rajiv-singhs-remuneration-rises-20-to-rs-44-06-cr-in-fy26/amp_articleshow/132342357.cms"
});

assert.deepEqual(detectCityCodes(dlfRemunerationArticle), ["gurugram"]);
assert.equal(isPublishableArticle(dlfRemunerationArticle, sentIds), true);
assert.equal(classifyArticle(dlfRemunerationArticle), "developer_corporate_positive");

const bptpFaridabadCorporateArticle = publishable({
  title: "BPTP plans new launches in Greater Faridabad as real estate demand rises",
  description: "BPTP leadership said Greater Faridabad remains a growth market for residential projects.",
  articleText: "The developer is scouting land and planning new launches in Greater Faridabad.",
  newsLink: "https://example.com/bptp-greater-faridabad-new-launches"
});

assert.deepEqual(detectCityCodes(bptpFaridabadCorporateArticle), ["faridabad"]);
assert.equal(isPublishableArticle(bptpFaridabadCorporateArticle, sentIds), true);

const bptpConfidenceArticle = publishable({
  title: "BPTP Ranks Among North India's Top 3 Developers, Kabul Chawla Says Customer Confidence Remains the Company's Greatest Strength",
  description: "BPTP leadership said customer confidence supports the company's Delhi NCR real estate growth.",
  articleText: "BPTP Media update for Delhi NCR real estate, Faridabad and Gurugram project markets.",
  newsLink: "https://cms.bptp.com/new/bptp-ranks-among-north-indias-top-3-developers-kabul-chawla-says-customer-confidence-remains-the-companys-greatest-strength/"
});

assert.deepEqual(detectCityCodes(bptpConfidenceArticle).sort(), []);
assert.equal(isPublishableArticle(bptpConfidenceArticle, sentIds), false);
assert.match(
  getRejectionReasons(bptpConfidenceArticle, sentIds).join("; "),
  /outside-city conflict|target region missing or weak|no allowed city match/
);

const bptpSkynestAwardArticle = publishable({
  title: "BPTP's Skynest Wins Landmark High-Rise Development of the Year at ET NOW Realty Conclave & Awards 2026",
  description: "BPTP's Skynest project in Greater Faridabad won a real estate development award.",
  articleText: "The award highlights Skynest, BPTP's high-rise residential project in Sector 80, Greater Faridabad.",
  newsLink: "https://cms.bptp.com/pressrelease/bptps-skynest-wins-landmark-high-rise-development-of-the-year-at-et-now-realty-conclave-awards-2026/"
});

assert.deepEqual(detectCityCodes(bptpSkynestAwardArticle), ["faridabad"]);
assert.equal(isPublishableArticle(bptpSkynestAwardArticle, sentIds), true);
assert.equal(classifyArticle(bptpSkynestAwardArticle), "project_development");

const bptpNoidaArticle = publishable({
  title: "BPTP Capital City, Sector 94, Noida, Receives Recognised Sustainability Certifications",
  description: "The update is about BPTP Capital City in Sector 94, Noida.",
  articleText: "BPTP media real estate update.",
  newsLink: "https://cms.bptp.com/pressrelease/bptp-capital-city-sector-94-noida-receives-recognised-sustainability-certifications/"
});

assert.deepEqual(detectCityCodes(bptpNoidaArticle), []);
assert.equal(isPublishableArticle(bptpNoidaArticle, sentIds), false);

const m3mNoidaArticle = publishable({
  title: "M3M India announces the launch of Jacob & Co Residences, Noida, with Rs 2,100 crore investment",
  description: "The official developer update is about a Noida residential project.",
  articleText: "M3M Media real estate update for Noida.",
  newsLink: "https://m3mindia.com/media/m3m-india-announces-the-launch-of-jacob-co-residences-noida"
});

assert.deepEqual(detectCityCodes(m3mNoidaArticle), noidaCityEnabled ? ["noida"] : []);
assert.equal(isPublishableArticle(m3mNoidaArticle, sentIds), noidaCityEnabled);

const gaursNoidaArticle = publishable({
  title: "Gaurs Group plans new residential launches in Greater Noida West",
  description: "Gaurs Group said buyer confidence and infrastructure growth support new projects in Greater Noida West.",
  articleText: "The developer update focuses on Noida Extension, Greater Noida West, new launches and residential demand.",
  newsLink: "https://example.com/gaurs-group-greater-noida-west-launches"
});

assert.deepEqual(detectCityCodes(gaursNoidaArticle), noidaCityEnabled ? ["noida"] : []);
assert.equal(isPublishableArticle(gaursNoidaArticle, sentIds), noidaCityEnabled);

const gaursFaridabadArticle = publishable({
  title: "Gaurs Group plans new residential project in Faridabad",
  description: "Gaurs Group said Faridabad is a growth market for real estate and new residential launches.",
  articleText: "The developer update focuses on Faridabad housing demand, project development and infrastructure growth.",
  newsLink: "https://example.com/gaurs-group-faridabad-residential-project"
});

assert.deepEqual(detectCityCodes(gaursFaridabadArticle), ["faridabad"]);
assert.equal(isPublishableArticle(gaursFaridabadArticle, sentIds), true);

const tataFaridabadArticle = publishable({
  title: "Tata Realty plans residential project in Faridabad",
  description: "Tata Realty said Faridabad is a growth market for residential real estate development.",
  articleText: "The company update focuses on Faridabad housing demand, project development and infrastructure growth.",
  newsLink: "https://example.com/tata-realty-faridabad-residential-project"
});

assert.deepEqual(detectCityCodes(tataFaridabadArticle), ["faridabad"]);
assert.equal(isPublishableArticle(tataFaridabadArticle, sentIds), true);

const tataProjectsNoidaArticle = publishable({
  title: "Tata Projects wins contract for Noida airport terminal expansion",
  description: "Tata Projects will execute infrastructure expansion work connected to Noida airport development.",
  articleText: "The project update focuses on Noida airport infrastructure, construction and regional real estate growth.",
  newsLink: "https://example.com/tata-projects-noida-airport-terminal-expansion"
});

assert.deepEqual(detectCityCodes(tataProjectsNoidaArticle), []);
assert.equal(isPublishableArticle(tataProjectsNoidaArticle, sentIds), false);

const tataPlaySpotifyArticle = publishable({
  title: "Tata Play partners Spotify to offer four-month Premium trial",
  description: "Tata Play subscribers can access a Spotify premium trial as part of an entertainment partnership.",
  articleText: "The article is about music streaming, subscription offers, entertainment and OTT services, not real estate or infrastructure development.",
  newsLink: "https://economictimes.indiatimes.com/industry/media/entertainment/tata-play-partners-spotify-premium-trial"
});

assert.deepEqual(detectCityCodes(tataPlaySpotifyArticle), []);
assert.equal(isPublishableArticle(tataPlaySpotifyArticle, sentIds), false);
assert.match(getRejectionReasons(tataPlaySpotifyArticle, sentIds).join("; "), /spam\/menu page|not positive target real-estate|no allowed city match/);

const centralParkAwardArticle = publishable({
  title: "Central Park recognised across three categories at Times Realty Awards 2026",
  description: "Central Park was recognised for Trusted Real Estate Brand and luxury development excellence.",
  articleText: "Central Park Media official real estate media update.",
  newsLink: "https://www.goodhomes.co.in/home-and-design-trends/meet-the-winners-of-the-times-realty-awards-north-2026-9621.html"
});

assert.deepEqual(detectCityCodes(centralParkAwardArticle), ["gurugram"]);
assert.equal(isPublishableArticle(centralParkAwardArticle, sentIds), true);
assert.equal(classifyArticle(centralParkAwardArticle), "project_development");

const signatureLeadershipArticle = publishable({
  title: "Signature Global sees Gurugram as core growth market, plans new launches",
  description: "The developer's MD said Gurugram will remain central to its market expansion.",
  articleText: "Signature Global is scouting land and planning new launches in Gurugram.",
  newsLink: "https://example.com/signature-global-gurugram-growth-market"
});

assert.deepEqual(detectCityCodes(signatureLeadershipArticle), ["gurugram"]);
assert.equal(isPublishableArticle(signatureLeadershipArticle, sentIds), true);
assert.equal(classifyArticle(signatureLeadershipArticle), "leadership_confidence");

const dlfSeniorLivingArticle = publishable({
  title: "DLF aims to create a meaningful offering for seniors in Gurugram",
  description: "DLF leadership said senior living can become a positive real estate offering in Gurugram.",
  articleText: "The developer discussed housing, community facilities and healthcare amenities for senior living.",
  newsLink: "https://example.com/dlf-senior-living-gurugram-offering"
});

assert.deepEqual(detectCityCodes(dlfSeniorLivingArticle), ["gurugram"]);
assert.equal(isPublishableArticle(dlfSeniorLivingArticle, sentIds), true);
assert.equal(classifyArticle(dlfSeniorLivingArticle), "leadership_confidence");

assert.match(
  reasons({
    title: "Signature Global pre-sales decline 25% to Rs 1,970 crore in Q1 FY27",
    description: "The developer reported a drop in pre-sales during the quarter.",
    articleText: "The Gurugram developer reported lower bookings and pre-sales decline.",
    newsLink: "https://example.com/signature-global-pre-sales-decline"
  }).join("; "),
  /negative\/crime\/utility concern news/
);

const dlfLuxuryTransactionArticle = publishable({
  title: "Business leader buys apartment in DLF The Dahlias in Gurugram for Rs 95 crore",
  description: "The luxury apartment transaction highlights demand for premium Gurugram real estate.",
  articleText: "The apartment is in DLF The Dahlias in Gurugram.",
  newsLink: "https://example.com/dlf-dahlias-gurugram-apartment-purchase"
});

assert.deepEqual(detectCityCodes(dlfLuxuryTransactionArticle), ["gurugram"]);
assert.equal(isPublishableArticle(dlfLuxuryTransactionArticle, sentIds), true);
assert.equal(classifyArticle(dlfLuxuryTransactionArticle), "luxury_transaction");

const dlfLuxuryEcosystemArticle = publishable({
  title: "DLF MD reflects on ecosystem that defines luxury, Rs 100 Cr Gurugram apartments",
  description: "The DLF MD said Gurugram luxury apartments are supported by a mature real estate ecosystem.",
  articleText:
    "The article mentions Delhi NCR, Mumbai and other cities only as wider luxury-market context, while the core focus is Gurugram.",
  newsLink:
    "https://www.hindustantimes.com/real-estate/100-crore-apartments-in-gurugram-are-the-product-of-an-ecosystem-years-in-the-making-dlf-md-aakash-ohri-101782554459997.html"
});

assert.deepEqual(detectCityCodes(dlfLuxuryEcosystemArticle), ["gurugram"]);
assert.equal(isPublishableArticle(dlfLuxuryEcosystemArticle, sentIds), true);
assert.equal(classifyArticle(dlfLuxuryEcosystemArticle), "leadership_confidence");

const gurugramOfficeStockArticle = publishable({
  title: "Gurugram surpasses 100 million sq ft office stock, becoming North India's largest market",
  description: "Gurugram office market growth highlights commercial real estate momentum in the city.",
  articleText: "The milestone reflects strong commercial property demand and office space expansion in Gurugram.",
  newsLink:
    "https://economictimes.indiatimes.com/industry/services/property-/-cstruction/gurugram-surpasses-100-million-sq-ft-office-stock-becoming-north-indias-largest-market/articleshow/132573095.cms"
});

assert.deepEqual(detectCityCodes(gurugramOfficeStockArticle), ["gurugram"]);
assert.equal(isPublishableArticle(gurugramOfficeStockArticle, sentIds), true);
assert.equal(classifyArticle(gurugramOfficeStockArticle), "positive_city_market");

assert.match(
  reasons({
    title: "Police probe dispute over apartment purchase in DLF The Dahlias in Gurugram",
    description: "Police said the property dispute involved a luxury apartment transaction.",
    articleText: "The case involves a complaint and police investigation.",
    newsLink: "https://example.com/dlf-dahlias-police-dispute"
  }).join("; "),
  /negative\/crime\/utility concern news/
);

const hsvpPipelineArticle = publishable({
  title: "HSVP commercial auction pipeline opens new commercial sites in Faridabad",
  description: "The development authority listed sector demarcation and social infrastructure sites.",
  articleText: "The Faridabad auction includes commercial sites, social infrastructure and TOD-related mixed-use development opportunities.",
  newsLink: "https://example.com/hsvp-faridabad-commercial-auction-pipeline"
});

assert.deepEqual(detectCityCodes(hsvpPipelineArticle), ["faridabad"]);
assert.equal(isPublishableArticle(hsvpPipelineArticle, sentIds), true);
assert.equal(classifyArticle(hsvpPipelineArticle), "authority_pipeline");

const officialHsvpPipelineArticle = publishable({
  title: "HSVP July e-auction demarcation plan lists Faridabad sites in Sector 84, Sector 89, Sector 97, Sector 98",
  description:
    "HSVP's July 2026 e-auction material lists Faridabad social infrastructure sites in multiple sectors, adding a positive authority-backed development pipeline signal.",
  articleText:
    "The official authority pipeline includes sector demarcation, infrastructure and auction site details for Faridabad.",
  newsLink: "https://hsvphry.org.in/documents/notices/NEWS_202607041240_d0827b76.pdf"
});

assert.deepEqual(detectCityCodes(officialHsvpPipelineArticle), ["faridabad"]);
assert.equal(isPublishableArticle(officialHsvpPipelineArticle, sentIds), false);
assert.match(
  getRejectionReasons(officialHsvpPipelineArticle, sentIds).join("; "),
  /direct media\/PDF link/
);

const connectivityCatalystArticle = publishable({
  title: "Metro corridor improves Faridabad-Noida-Ghaziabad connectivity for real estate growth",
  description: "The connectivity catalyst is expected to support Faridabad property development.",
  articleText: "The corridor improves infrastructure access and supports Faridabad real estate growth.",
  newsLink: "https://example.com/faridabad-noida-ghaziabad-metro-connectivity"
});

assert.deepEqual(
  detectCityCodes(connectivityCatalystArticle),
  noidaCityEnabled ? ["faridabad", "noida"] : ["faridabad"]
);
assert.equal(isPublishableArticle(connectivityCatalystArticle, sentIds), true);
assert.equal(classifyArticle(connectivityCatalystArticle), "connectivity_catalyst");

assert.deepEqual(
  detectCityCodes(
    article({
      title: "Oberoi Realty launches premium project in Gurugram",
      description: "The developer said the Gurugram project expands its residential portfolio.",
      articleText: "The article body mentions Delhi NCR as wider market context, but no Faridabad project.",
      newsLink: "https://example.com/gurugram/oberoi-realty-project"
    })
  ),
  ["gurugram"]
);

const dlfDahliasTransactionArticle = publishable({
  title: "Delhi NCR-based businessman buys four apartments in DLF's The Dahlias in Gurugram",
  description: "The luxury housing transaction highlights demand for premium Gurugram real estate.",
  articleText: "The apartments are in DLF's The Dahlias in Gurugram.",
  newsLink:
    "https://www.moneycontrol.com/news/business/real-estate/delhi-ncr-based-businessman-buys-four-apartments-in-dlf-s-the-dahlias-in-gurugram-for-rs-380-crore-13643229.html"
});

assert.deepEqual(detectCityCodes(dlfDahliasTransactionArticle).sort(), ["gurugram"]);
assert.equal(isPublishableArticle(dlfDahliasTransactionArticle, sentIds), true);

assert.equal(
  isPublishableArticle(
    publishable({
      title:
        "How DLF The Arbour contributed to the evolution of Golf Course Extension Road as a luxury housing corridor",
      description:
        "The luxury housing corridor on Golf Course Extension Road has seen premium residential development.",
      articleText:
        "DLF The Arbour contributed to luxury housing demand and residential development along Golf Course Extension Road.",
      newsLink:
        "https://propnewstime.com/how-dlf-the-arbour-contributed-to-the-evolution-of-golf-course-extension-road"
    }),
    sentIds
  ),
  true
);

assert.equal(
  publishable({
    title: "Luxury project launched on SPR with improved connectivity",
    description: "The Southern Peripheral Road residential project adds new premium housing inventory.",
    articleText: "SPR is a Gurugram growth corridor for residential development.",
    newsLink: "https://example.com/spr-luxury-project"
  }).cityCode,
  "gurugram"
);

const delhiNcrPremiumHousingArticle = publishable({
  title: "Delhi NCR housing sales rise with premium launches",
  description: "Delhi NCR residential launches and sales improved with new real estate projects.",
  articleText: "Premium housing demand increased across Delhi NCR.",
  newsLink: "https://example.com/delhi-ncr-housing-sales"
});

assert.deepEqual(detectCityCodes(delhiNcrPremiumHousingArticle), []);
assert.equal(isPublishableArticle(delhiNcrPremiumHousingArticle, sentIds), false);

const ncrHeadlineWithConcreteGurugramProject = publishable({
  title: "M3M invests in new branded residences in NCR",
  description: "M3M will develop an ultra-luxury residential project in Gurugram with 120 homes.",
  articleText: "The branded residential project at Sector 111 on Dwarka Expressway in Gurugram involves a concrete housing development and new residences.",
  newsLink: "https://example.com/gurugram/m3m-branded-residences"
});
assert.deepEqual(detectCityCodes(ncrHeadlineWithConcreteGurugramProject), ["gurugram"]);
assert.equal(isPublishableArticle(ncrHeadlineWithConcreteGurugramProject, sentIds), true);

const panvelTownshipArticle = publishable({
  title: "Developer signs agreement for a 165-acre mixed-use township in Panvel",
  description: "The Panvel development will add residential and commercial space in the Mumbai region.",
  articleText: "The developer will construct a named mixed-use township at Panvel with residential homes, commercial space and supporting infrastructure.",
  newsLink: "https://example.com/navi-mumbai/panvel-township"
});
assert.deepEqual(detectCityCodes(panvelTownshipArticle), ["navi_mumbai"]);
assert.equal(isPublishableArticle(panvelTownshipArticle, sentIds), true);

const naviMumbaiArticle = publishable({
  title: "Navi Mumbai residential project receives approval",
  description: "The Navi Mumbai development will add new homes and commercial space.",
  articleText: "The approved Navi Mumbai project will create housing supply and supporting infrastructure.",
  newsLink: "https://example.com/navi-mumbai/project-approval"
});
assert.deepEqual(
  detectCityCodes(naviMumbaiArticle),
  ["navi_mumbai"],
  "Navi Mumbai must not also route to Mumbai merely because the name contains Mumbai"
);

const osmanSagarArticle = publishable({
  title: "Hyderabad authority approves housing development near Osman Sagar",
  description: "The Hyderabad residential project will add new homes near Osman Sagar.",
  articleText: "The Hyderabad development near Osman Sagar includes residential housing and property investment.",
  newsLink: "https://example.com/hyderabad/osman-sagar-development"
});
assert.deepEqual(
  detectCityCodes(osmanSagarArticle),
  ["hyderabad"],
  "Osman Sagar must not route to the unrelated Sagar city"
);

const kotaChhattisgarhArticle = publishable({
  title: "Kota Chhattisgarh housing project receives approval",
  description: "A residential project in Kota Chhattisgarh will add new housing supply.",
  articleText: "The Kota Chhattisgarh development includes residential homes, property investment and new infrastructure.",
  newsLink: "https://example.com/kota-chhattisgarh/housing-project"
});
assert.deepEqual(
  detectCityCodes(kotaChhattisgarhArticle),
  ["kota_chhattisgarh"],
  "Kota Chhattisgarh must not also route to Rajasthan's Kota"
);

const genuineMumbaiAndNaviMumbaiArticle = publishable({
  title: "Mumbai and Navi Mumbai developers announce separate housing projects",
  description: "New residential projects will add homes in Mumbai and Navi Mumbai.",
  articleText: "A Mumbai project and a separate Navi Mumbai development will each add residential housing inventory.",
  newsLink: "https://example.com/mumbai-and-navi-mumbai/housing-projects"
});
assert.deepEqual(
  detectCityCodes(genuineMumbaiAndNaviMumbaiArticle).sort(),
  ["mumbai", "navi_mumbai"],
  "A genuine two-city announcement must remain multi-city"
);

for (const [location, expectedCity] of [
  ["Himayat Sagar", "hyderabad"],
  ["Rewari", "rewari"],
  ["Durgapur", "durgapur"],
  ["Sindhudurg", "sindhudurg"],
  ["Kolhapur", "kolhapur"],
  ["Thiruvananthapuram", "trivandrum"],
  ["Prayagraj", "allahabad"]
]) {
  const overlapArticle = publishable({
    title: `${location} residential project receives authority approval`,
    description: `A named housing development in ${location} will add homes and commercial space.`,
    articleText: `The ${location} project has received authority approval for a named residential development, adding homes and commercial space.`,
    newsLink: `https://example.com/${expectedCity}/overlapping-city-name-project`
  });
  assert.deepEqual(
    detectCityCodes(overlapArticle),
    [expectedCity],
    `${location} must resolve only to its supported city route`
  );
}

const noidaDominantNcrArticle = publishable({
  title: "Delhi NCR developer plans new residential launches",
  description: "The developer said infrastructure growth is supporting premium housing demand.",
  articleText:
    "The full article focuses on Noida Extension and Greater Noida West. Noida homebuyers are seeing better connectivity near Noida airport, while Greater Noida projects continue to attract real estate demand.",
  newsLink: "https://example.com/delhi-ncr-developer-noida-extension-launches"
});

assert.deepEqual(
  detectCityCodes(noidaDominantNcrArticle).sort(),
  noidaCityEnabled ? ["noida"] : []
);
assert.equal(isPublishableArticle(noidaDominantNcrArticle, sentIds), noidaCityEnabled);

assert.equal(
  isPublishableArticle(
    publishable({
      title: "Delhi NCR developer launches residential project on Dwarka Expressway",
      description: "The residential project on Dwarka Expressway adds premium housing inventory.",
      articleText: "The project is located on Dwarka Expressway in Gurugram.",
      newsLink: "https://example.com/dwarka-expressway-project-launch"
    }),
    sentIds
  ),
  true
);

const rrtsCorridorArticle = publishable({
  title: "NCRTC submits DPR of RRTS connecting Gurugram, Faridabad and Noida",
  description:
    "The regional rapid transit corridor will improve infrastructure connectivity for Gurugram and Faridabad.",
  articleText:
    "The proposed RRTS corridor connects Gurugram and Faridabad with Noida, with most local development benefits focused on Gurugram and Faridabad.",
  newsLink: "https://example.com/ncrtc-rrts-gurugram-faridabad-noida-dpr",
  thumbnailImage: "https://example.com/rrts.jpg"
});

assert.deepEqual(
  detectCityCodes(rrtsCorridorArticle).sort(),
  noidaCityEnabled ? ["faridabad", "gurugram", "noida"] : ["faridabad", "gurugram"]
);
assert.equal(isPublishableArticle(rrtsCorridorArticle, sentIds), true);

const noidaRrtsReasons = reasons({
    title: "Noida and Greater Noida RRTS corridor gets new DPR",
    description: "The regional rapid transit corridor focuses on Noida and Greater Noida.",
    articleText: "The Noida infrastructure project does not include Gurugram or Faridabad as project cities.",
    newsLink: "https://example.com/noida-greater-noida-rrts-dpr"
  }).join("; ");

if (noidaCityEnabled) {
  const godrejNoidaLandArticle = publishable({
    title: "Godrej Properties acquires 4.95-acre land parcel in Noida for Rs 331.75 crore",
    description: "The developer won a bid for a land parcel in Noida for a real estate project.",
    articleText: "The Noida land acquisition will support a residential development project.",
    newsLink: "https://realty.economictimes.indiatimes.com/news/industry/godrej-properties-wins-bid-for-495-acre-land-in-noida-for-33175-crore/132105197"
  });

  assert.deepEqual(detectCityCodes(godrejNoidaLandArticle), ["noida"]);
  assert.equal(isPublishableArticle(godrejNoidaLandArticle, sentIds), true);

  const greaterNoidaPlotRateArticle = publishable({
    title: "Greater Noida authority revises property rates across all categories",
    description: "Commercial and residential plot rates were revised ahead of Noida airport opening.",
    articleText: "The authority update supports Greater Noida real estate development and airport-linked growth.",
    newsLink: "https://www.hindustantimes.com/cities/noida-news/greater-noida-authority-revises-property-rates"
  });

  assert.deepEqual(detectCityCodes(greaterNoidaPlotRateArticle), ["noida"]);
  assert.equal(isPublishableArticle(greaterNoidaPlotRateArticle, sentIds), true);

  const noidaAirportPlotsArticle = publishable({
    title: "Over 1.1 lakh applicants vie for 973 plots off Noida airport",
    description: "YEIDA's plot scheme near Noida International Airport saw strong demand.",
    articleText: "The plots near Noida airport are part of an authority-backed development pipeline.",
    newsLink: "https://realty.economictimes.indiatimes.com/news/industry/over-1-lakh-applicants-vie-for-plots-off-noida-airport"
  });

  assert.deepEqual(detectCityCodes(noidaAirportPlotsArticle), ["noida"]);
  assert.equal(isPublishableArticle(noidaAirportPlotsArticle, sentIds), true);

  assert.equal(
    isPublishableArticle(
      publishable({
        title: "Hybon expects revenue to grow 20-25% in FY27; to invest Rs 100 crore in Pilkhuwa facility",
        description: "The investment is for a Pilkhuwa facility outside the target cities.",
        articleText: "The company update is not about Noida, Gurugram or Faridabad real estate development.",
        newsLink: "https://realty.economictimes.indiatimes.com/news/allied-industries/hybon-targets-20-25-revenue-growth-in-fy27-with-100-crore-expansion/132013992"
      }),
      sentIds
    ),
    false
  );

  const noidaRrtsArticle = publishable({
    title: "Noida and Greater Noida RRTS corridor gets new DPR",
    description: "The regional rapid transit corridor focuses on Noida and Greater Noida.",
    articleText: "The Noida infrastructure project supports Noida property and development.",
    newsLink: "https://example.com/noida-greater-noida-rrts-dpr-property"
  });

  assert.deepEqual(detectCityCodes(noidaRrtsArticle), ["noida"]);
  assert.equal(isPublishableArticle(noidaRrtsArticle, sentIds), true);

  const noidaIndustrialLaunchArticle = publishable({
    title: "CM Yogi to inaugurate Noida authority HQ, launch Rs 6,785 crore industrial projects",
    description: "The authority headquarters and industrial projects add a positive development pipeline for Noida.",
    articleText: "The launch includes Noida Authority infrastructure and industrial projects for the city.",
    newsLink: "https://www.hindustantimes.com/cities/noida-news/cm-yogi-to-inaugurate-noida-authority-hq-launch-industrial-projects"
  });

  assert.deepEqual(detectCityCodes(noidaIndustrialLaunchArticle), ["noida"]);
  assert.equal(isPublishableArticle(noidaIndustrialLaunchArticle, sentIds), true);

  const noidaCommercialKioskArticle = publishable({
    title: "Street market near GIP mall: Noida authority to allot 19 kiosks",
    description: "The authority allotment adds organized commercial kiosks near a Noida retail hub.",
    articleText: "The Noida authority will allot kiosks as a commercial development update.",
    newsLink: "https://www.hindustantimes.com/cities/noida-news/street-market-near-gip-mall-noida-authority-to-allot-19-kiosks"
  });

  assert.deepEqual(detectCityCodes(noidaCommercialKioskArticle), ["noida"]);
  assert.equal(isPublishableArticle(noidaCommercialKioskArticle, sentIds), true);

  const noidaDepotAutoWaitArticle = publishable({
    title: "Getting off Depot station? Long wait to get an auto home",
    description: "Noida Depot metro station last-mile connectivity update around the station.",
    articleText: "Noida Depot metro station last-mile connectivity around the station.",
    newsLink:
      "https://timesofindia.indiatimes.com/city/noida/getting-off-depot-station-long-wait-to-get-an-auto-home/articleshow/132939408.cms"
  });

  assert.equal(isPublishableArticle(noidaDepotAutoWaitArticle, sentIds), false);
  assert.match(getRejectionReasons(noidaDepotAutoWaitArticle, sentIds).join("; "), /negative\/crime\/utility concern news/);

  const noidaSportsComplexArticle = publishable({
    title: "Noida to spend Rs 145 crore on building sports complex in Sector 123",
    description: "The sports complex is a positive social infrastructure project for Noida sectors.",
    articleText: "The Noida project supports social infrastructure and sector development.",
    newsLink: "https://www.hindustantimes.com/cities/noida-news/noida-to-spend-145-crore-on-building-sports-complex-in-sector-123"
  });

  assert.deepEqual(detectCityCodes(noidaSportsComplexArticle), ["noida"]);
  assert.equal(isPublishableArticle(noidaSportsComplexArticle, sentIds), true);

  const noidaNegativeBuilderArticle = publishable({
    title: "CBI files chargesheet against Noida builder and bank officials",
    description: "The article is about a legal case and alleged builder fraud.",
    articleText: "The chargesheet and fraud case are negative real estate news.",
    newsLink: "https://www.hindustantimes.com/cities/noida-news/cbi-files-chargesheet-against-noida-builder"
  });

  assert.equal(isPublishableArticle(noidaNegativeBuilderArticle, sentIds), false);

  const noidaTwoSistersCrimeArticle = publishable({
    title: "Two sisters chased and harassed by men in Thar in Noida",
    description:
      "A group of men allegedly chased and harassed two sisters travelling by scooter near a Noida metro station.",
    articleText:
      "Police registered a case after the sisters alleged harassment, lewd comments and threatening behaviour by the men.",
    newsLink:
      "https://timesofindia.indiatimes.com/city/noida/two-sisters-chased-harassed-by-men-in-thar-in-noida/amp_articleshow/133577917.cms"
  });

  assert.deepEqual(detectCityCodes(noidaTwoSistersCrimeArticle), []);
  assert.equal(isPublishableArticle(noidaTwoSistersCrimeArticle, sentIds), false);
  assert.match(
    getRejectionReasons(noidaTwoSistersCrimeArticle, sentIds).join("; "),
    /negative\/crime\/utility concern news|not positive target real-estate/
  );
} else {
  assert.match(noidaRrtsReasons, /no allowed city match|outside-city conflict|outside region/);
}

assert.equal(
  isPublishableArticle(
    publishable({
      title: "Premium housing sales rise with new launches",
      description: "Residential launches and sales improved with new real estate projects.",
      articleText: "The report says Delhi NCR premium housing demand increased with new launches.",
      newsLink: "https://example.com/body-only-housing-sales"
    }),
    sentIds
  ),
  false
);

assert.match(
  reasons({
    title: "DLF reports higher profit on real estate sales",
    description: "The developer reported higher revenue and bookings without mentioning a target city.",
    articleText: "The company discussed national real estate results.",
    newsLink: "https://example.com/dlf-results-no-city"
  }).join("; "),
  /no allowed city match|target region missing|not positive target real-estate/
);

assert.match(
  reasons({
    title: "Developer unveils strong residential growth plan",
    description: "The company announced new homes and commercial expansion.",
    articleText: "The body mentions Gurugram as one of several operating markets, but the article is a broad company update.",
    newsLink: "https://example.com/company-growth-plan"
  }).join("; "),
  /target region missing|no allowed city match/
);

assert.match(
  reasons({
    title: "Faridabad leads Hry in ABHA IDs registrations as Gurugram slips to second",
    description:
      "The district logged 1.37 million registrations between 2021 and June 2026 as Haryana achieved 63.2% coverage under the national digital health mission.",
    articleText:
      "The page body has related links about property registration and housing projects, but this article is about health registrations.",
    newsLink: "https://www.hindustantimes.com/cities/gurugram-news/faridabad-leads-hry-in-abha-ids-registrations"
  }).join("; "),
  /not positive target real-estate/
);

assert.equal(
  applyCityCode(
    article({
      title: "Bengaluru infrastructure-led growth drives real estate expansion",
      description: "Bengaluru real estate market update.",
      articleText: "Bengaluru infrastructure and real estate expansion update."
    })
  ).cityCode,
  "bangalore"
);

assert.match(
  reasons({
    title: "West Bengal CM Halts Commercial Construction Projects Following Warehouse Fire",
    description: "West Bengal halted commercial construction projects after a warehouse incident.",
    articleText: "The construction and real estate update is about Kolkata and West Bengal, not Gurugram or Faridabad.",
    newsLink:
      "https://realty.economictimes.indiatimes.com/news/industry/west-bengal-cm-halts-commercial-construction-projects"
  }).join("; "),
  /not positive target real-estate|no allowed city match|outside-city conflict|outside region/
);

assert.match(
  reasons({
    title: "Real estate approvals need faster coordination: Karnataka RERA chairman",
    description: "Karnataka RERA chairman discussed approvals.",
    articleText: "The update is about Karnataka RERA approvals and not Gurugram or Faridabad.",
    newsLink: "https://example.com/karnataka-rera-real-estate-approvals"
  }).join("; "),
  /negative\/crime\/utility concern news|no allowed city match|outside-city conflict|outside region/
);

assert.match(
  reasons({
    title: "Bombay High Court Affirms Right to Unilateral Deemed Conveyance Over Future TDR",
    description: "Bombay High Court ruling on conveyance.",
    articleText: "The case is linked to Bombay and not to Gurugram or Faridabad."
  }).join("; "),
  /no allowed city match|outside-city conflict|outside region/
);


assert.equal(
  extractMetadataImage(
    cheerio.load(`
      <html>
        <body>
          <article>
            <div class="author profile"><img src="https://example.com/uploads/mayank-profile-photo.jpg" width="90" height="90" alt="Author profile" /></div>
            <figure class="story lead"><img src="https://example.com/uploads/faridabad-project-site.jpg" width="640" height="360" alt="Faridabad project site" /></figure>
          </article>
        </body>
      </html>
    `)
  ),
  "https://example.com/uploads/faridabad-project-site.jpg"
);

assert.equal(
  extractMetadataImage(
    cheerio.load(`
      <html>
        <head><meta property="og:image" content="https://example.com/publisher-profile.jpg" /></head>
        <body><main><figure><img src="https://example.com/news/real-estate-launch-640x360.jpg" alt="Project launch" /></figure></main></body>
      </html>
    `)
  ),
  "https://example.com/news/real-estate-launch-640x360.jpg"
);assert.equal(
  isPublishableArticle(
    publishable({
      title: "Bengaluru's Future: Infrastructure-Led Growth Drives Real Estate Expansion",
      description: "Bengaluru infrastructure-led real estate growth.",
      articleText: "Bengaluru market expansion update."
    }),
    sentIds
  ),
  true
);

assert.match(
  reasons({
    title: "Bengaluru's Urban Growth Needs Focused Planning, Not Unchecked Expansion",
    description: "Bengaluru urban planning update.",
    articleText: "Bengaluru planning and expansion update."
  }).join("; "),
  /no allowed city match|outside-city conflict|outside region|negative\/crime\/utility concern|civic\/planning item/
);

assert.match(
  reasons({
    title: "NCR housing market records strong premium demand",
    description: "Housing sales grew across NCR with new launches and residential demand.",
    articleText: "The report discusses Noida, Greater Noida and Ghaziabad without Gurugram or Faridabad.",
    newsLink: "https://example.com/ncr-housing-market"
  }).join("; "),
  /no allowed city match|outside-city conflict|outside region/
);

const ncrOfficeLeasingArticle = publishable({
  title: "NCR office leasing dips 1% to 7.2 million sq ft in H1 2026: Report",
  description:
    "Commercial office leasing in NCR remained steady at 7.2 million sq ft, supporting business activity across Delhi NCR.",
  articleText:
    "The NCR office market report covers commercial office space, leasing, occupier demand and real estate activity in Delhi NCR.",
  newsLink:
    "https://realty.economictimes.indiatimes.com/news/commercial/ncr-office-leasing-declines-slightly-to-72-million-sq-ft-in-h1-2026/132356292"
});

assert.deepEqual(detectCityCodes(ncrOfficeLeasingArticle), []);
assert.equal(isPublishableArticle(ncrOfficeLeasingArticle, sentIds), false);
const gurugramFocusedNcrOfficeArticle = publishable({
  title: "NCR office leasing grows as Gurugram drives occupier demand",
  description:
    "Commercial office leasing in NCR remained strong with Gurugram driving most real estate demand.",
  articleText:
    "The report says Gurugram accounted for the bulk of new commercial office leasing in Delhi NCR.",
  newsLink: "https://example.com/ncr-office-leasing-gurugram"
});

assert.deepEqual(detectCityCodes(gurugramFocusedNcrOfficeArticle), ["gurugram"]);
assert.equal(isPublishableArticle(gurugramFocusedNcrOfficeArticle, sentIds), true);

const gurugramFaridabadNcrOfficeArticle = publishable({
  title: "NCR office leasing improves in Gurugram and Faridabad corridors",
  description:
    "Commercial office leasing in NCR improved across Gurugram and Faridabad real estate corridors.",
  articleText:
    "The report discusses Gurugram and Faridabad as the main commercial office markets in Delhi NCR.",
  newsLink: "https://example.com/ncr-office-leasing-gurugram-faridabad"
});

assert.deepEqual(detectCityCodes(gurugramFaridabadNcrOfficeArticle).sort(), ["faridabad", "gurugram"]);
assert.equal(isPublishableArticle(gurugramFaridabadNcrOfficeArticle, sentIds), true);

const faridabadJewarArticle = publishable({
  title: "How Jewar Airport could trigger a Gurugram-like boom in Faridabad",
  description:
    "Faridabad is poised for rapid transformation driven by Noida International Airport and the proposed Faridabad-Jewar Expressway.",
  articleText:
    "Improved connectivity, infrastructure upgrades and attractive pricing are drawing investor interest and signalling a new era of development for Faridabad. The article compares Gurugram's airport-led growth and quotes BPTP leadership on Faridabad's demand shift.",
  newsLink:
    "https://economictimes.indiatimes.com/industry/services/property-/-cstruction/how-jewar-airport-could-trigger-a-gurugram-like-boom-in-faridabad/articleshow/132137532.cms",
  thumbnailImage: "https://img.etimg.com/thumb/msid-132137553,width-1200,height-630,imgsize-195266,overlay-economictimes/articleshow.jpg"
});

assert.deepEqual(detectCityCodes(faridabadJewarArticle), ["faridabad"]);
assert.equal(isPublishableArticle(faridabadJewarArticle, sentIds), true);

const faridabadsImageHeadlineArticle = publishable({
  title: "Beyond Noida and Gurugram How Faridabads infrastructure inflection is redefining NCRs real estate hierarchy",
  description:
    "The media headline discusses Faridabads infrastructure inflection and NCR real estate growth.",
  articleText:
    "The positive update highlights Faridabad real estate development, connectivity and infrastructure growth.",
  newsLink:
    "https://cms.bptp.com/wp-content/uploads/2026/07/Beyond-Noida-and-Gurugram-How-Faridabads-infrastructure-inflection-is-redefining-NCRs-real-estate-hierarchy-scaled.jpg"
});

assert.equal(detectCityCodes(faridabadsImageHeadlineArticle).includes("faridabad"), true);
assert.equal(isPublishableArticle(faridabadsImageHeadlineArticle, sentIds), false);
assert.match(
  getRejectionReasons(faridabadsImageHeadlineArticle, sentIds).join("; "),
  /direct media\/PDF link/
);

assert.match(
  reasons({
    title: "Days after two foresters assaulted, 1 acre of protected Aravali land cleared in Faridabad",
    description: "Protected Aravali land was cleared after two foresters were assaulted.",
    articleText: "The report mentions assault, protected land clearing, forest officials and environmental damage.",
    newsLink:
      "https://timesofindia.indiatimes.com/city/gurgaon/days-after-two-foresters-assaulted-1-acre-of-protected-aravali-land-cleared-in-faridabad/articleshow/132247476.cms"
  }).join("; "),
  /negative\/crime\/utility concern news|spam\/menu page/
);

const gurugramPositiveMarketArticle = publishable({
    title: "Gurugram housing demand to remain steady in 2026 despite global uncertainty",
    description: "A market report says demand remained steady in Gurugram.",
    articleText: "The report discusses market trends and buyer demand, not a specific project launch.",
    newsLink: "https://example.com/gurugram-housing-demand-market-report"
});

assert.deepEqual(detectCityCodes(gurugramPositiveMarketArticle), ["gurugram"]);
assert.equal(isPublishableArticle(gurugramPositiveMarketArticle, sentIds), true);
assert.equal(classifyArticle(gurugramPositiveMarketArticle), "positive_city_market");

const faridabadPositiveMarketArticle = publishable({
  title: "Faridabad emerges as a strong real estate destination in NCR",
  description: "The report says Faridabad property market is gaining momentum with housing demand.",
  articleText: "Faridabad real estate growth is supported by infrastructure and better connectivity.",
  newsLink: "https://example.com/faridabad-strong-real-estate-destination"
});

assert.deepEqual(detectCityCodes(faridabadPositiveMarketArticle), ["faridabad"]);
assert.equal(isPublishableArticle(faridabadPositiveMarketArticle, sentIds), true);
assert.equal(classifyArticle(faridabadPositiveMarketArticle), "positive_city_market");

// General precision boundary: commentary, generic policy discussion and
// ordinary industrial operations must not become publishable through feed
// context or broad real-estate vocabulary alone.
for (const commentaryArticle of [
  publishable({
    title: "India's next urban challenge lies in managing the rural-urban transition: NIUA",
    description: "A research commentary discusses urban transition and infrastructure planning.",
    articleText: "The conference discussion covers rural-urban transition, climate resilience and planning across India, without a named property event.",
    newsLink: "https://example.com/noida/niua-rural-urban-transition",
    sourceCityCodes: ["noida"]
  }),
  publishable({
    title: "Branded residences must deliver long-term value beyond the brand name: Industry leaders",
    description: "A panel discusses design, execution and resale value in branded residences.",
    articleText: "Industry leaders speaking at a conference discuss branded residences and long-term value, without a named project, launch or transaction.",
    newsLink: "https://example.com/noida/branded-residences-panel",
    sourceCityCodes: ["noida"]
  }),
  publishable({
    title: "India is moving towards a multi-city real-estate model",
    description: "An interview discusses Tier-2 markets and changing demand.",
    articleText: "In an interview, a research report and industry perspective discuss Tier-2 cities, infrastructure and property trends without a discrete city event.",
    newsLink: "https://example.com/gurugram/tier-2-interview",
    sourceCityCodes: ["gurugram"]
  }),
  publishable({
    title: "Building plan approvals in Chandigarh go fully online",
    description: "The administration rolls out an online building-plan approval system.",
    articleText: "The policy system provides dashboards, SMS alerts and self-certification across residential, commercial and industrial categories, without a named property event.",
    newsLink: "https://example.com/chandigarh/online-building-plan-approvals"
  }),
  publishable({
    title: "Regulation must build trust for buyers, developers and investors: Delhi RERA",
    description: "A RERA official discusses confidence, disclosures and regulation.",
    articleText: "Speaking at a conference, the RERA official offers broad policy commentary about trust and accountability without a concrete project or regulatory action.",
    newsLink: "https://example.com/new-delhi/rera-commentary"
  }),
  publishable({
    title: "Rapidise plans fourfold Manesar capacity expansion with INR 200 crore investment",
    description: "An electronics manufacturer will expand production capacity at its plant.",
    articleText: "The electronics company will add manufacturing capacity, SMT lines and production of server and AI boards at its existing facilities, without acquiring or developing industrial real estate.",
    newsLink: "https://example.com/gurugram/rapidise-manesar-factory-expansion"
  })
]) {
  assert.equal(isPublishableArticle(commentaryArticle, sentIds), false, commentaryArticle.title);
  assert.deepEqual(detectCityCodes(commentaryArticle), [], commentaryArticle.title);
}

const implementedPropertyRegulation = publishable({
  title: "Gurugram property registration fee change takes effect for redevelopment projects",
  description: "The implemented rule changes registration charges for identified redevelopment projects in Gurugram.",
  articleText: "The state formally implemented the property registration rule for named redevelopment projects in Gurugram, changing the applicable charges for those transactions.",
  newsLink: "https://example.com/gurugram/property-registration-rule-redevelopment",
  cityCode: "gurugram",
  sourceCityCodes: ["gurugram"],
  postedBy: "Example Realty"
});
assert.equal(isPublishableArticle(implementedPropertyRegulation, sentIds), true);

const industrialRealEstateContrast = publishable({
  title: "Developer acquires 40-acre industrial land parcel for logistics park in Gurugram",
  description: "The developer will build a logistics park on the acquired industrial land in Gurugram.",
  articleText: "The developer acquired a specific industrial land parcel and will develop a logistics park with warehouse space in Gurugram.",
  newsLink: "https://example.com/gurugram/industrial-land-logistics-park"
});
assert.equal(isPublishableArticle(industrialRealEstateContrast, sentIds), true);

const faridabadRealEstateRiseArticle = publishable({
  title: "Faridabad's Real Estate Rise: From Industrial Town to Modern Urban Hub",
  description: "Faridabad real estate rise is being driven by infrastructure development and improving connectivity.",
  articleText:
    "The article highlights Faridabad's modern urban hub growth, attractive pricing and investor interest in the city market.",
  newsLink: "https://www.bptp.com/media/faridabads-real-estate-rise-from-industrial-town-to-modern-urban-hub"
});

assert.deepEqual(detectCityCodes(faridabadRealEstateRiseArticle), ["faridabad"]);
assert.equal(isPublishableArticle(faridabadRealEstateRiseArticle, sentIds), true);
assert.equal(classifyArticle(faridabadRealEstateRiseArticle), "positive_city_market");

const faridabadInfraRealtyHubArticle = publishable({
  title: "Real Estate: How Infra Development Is Turning Faridabad Into an Emerging NCR Realty Hub",
  description: "Infrastructure development, connectivity and buyer interest are improving Faridabad's real estate market.",
  articleText:
    "The city-focused market story explains how Faridabad is becoming an emerging realty hub with positive housing demand.",
  newsLink: "https://www.bptp.com/media/how-infra-development-is-turning-faridabad-into-emerging-ncr-realty-hub"
});

assert.deepEqual(detectCityCodes(faridabadInfraRealtyHubArticle), ["faridabad"]);
assert.equal(isPublishableArticle(faridabadInfraRealtyHubArticle, sentIds), true);

// Permanent boundary regression: positive civic infrastructure is not
// real-estate news unless the full article establishes a property/land/project
// consequence. This is the production Amar Ujala false-positive pattern.
const faridabadElectricityOnlyArticle = publishable({
  title: "Faridabad infrastructure will be expanded to improve electricity supply in industrial areas",
  description: "Substations, transformers and electricity connections will improve power reliability.",
  articleText:
    "The electricity distribution network will be strengthened with substations, transformers and improved voltage and load management in Faridabad industrial areas. The work concerns power supply reliability.",
  newsLink: "https://example.com/faridabad/electricity-infrastructure-industrial-areas"
});
assert.equal(isPublishableArticle(faridabadElectricityOnlyArticle, sentIds), false);
assert.match(
  reasons(faridabadElectricityOnlyArticle).join("; "),
  /POSITIVE_INFRASTRUCTURE_WITHOUT_SUFFICIENT_REAL_ESTATE_NEXUS/
);

const faridabadPropertyLinkedInfrastructureArticle = publishable({
  title: "New expressway interchange to unlock plotted development near Faridabad",
  description: "The interchange will connect a named residential plots project and new sector development.",
  articleText:
    "The expressway interchange will provide access to the named residential plots project and the authority's new sector development. The developer is preparing the land parcel and plotted township connected to the corridor.",
  newsLink: "https://example.com/faridabad/expressway-plotted-development"
});
assert.equal(isPublishableArticle(faridabadPropertyLinkedInfrastructureArticle, sentIds), true);
assert.equal(classifyArticle(faridabadInfraRealtyHubArticle), "positive_city_market");

const noidaPositiveMarketArticle = publishable({
  title: "Noida infrastructure-led growth turns city into emerging real estate market",
  description: "Noida housing demand and investor interest are rising with infrastructure development.",
  articleText:
    "The article is a positive city-market update about Noida real estate expansion, connectivity and investment potential.",
  newsLink: "https://example.com/noida-infrastructure-led-growth-real-estate-market"
});

assert.deepEqual(detectCityCodes(noidaPositiveMarketArticle), ["noida"]);
assert.equal(isPublishableArticle(noidaPositiveMarketArticle, sentIds), true);
assert.equal(classifyArticle(noidaPositiveMarketArticle), "positive_city_market");

assert.match(
  reasons({
    title: "Noida, Gurugram lead capital appreciation and increase in rental yields in residential real estate",
    description: "The report says both cities recorded strong capital appreciation and rental yields.",
    articleText: "The residential real estate market data highlights positive growth in Noida and Gurugram.",
    newsLink: "https://economictimes.indiatimes.com/industry/services/property-/-cstruction/noida-gurugram-lead-capital-appreciation/articleshow/132853098.cms"
  }).join("; "),
  /^$/
);

assert.match(
  reasons({
    title: "Hyd: To-let Boards Rise As Rental Mkt Gets Competitive",
    description: "Hyderabad's rental housing market is becoming increasingly competitive as rental supply grows faster than tenant demand.",
    articleText: "Rental supply is growing faster than tenant demand, increasing vacancy and pressure on rents in Hyderabad.",
    newsLink: "https://example.com/hyderabad-rental-oversupply"
  }).join("; "),
  /negative/i,
  "adverse rental-market oversupply must not publish as positive real-estate news"
);

assert.match(
  reasons({
    title: "Gurugram's built-up area expands 64% in a decade: GIS study",
    description: "The built-up area expansion signals infrastructure growth and real estate market momentum in Gurugram.",
    articleText: "The city has seen positive development, housing demand and infrastructure-led real estate growth.",
    newsLink: "https://realty.economictimes.indiatimes.com/news/infrastructure/gurugrams-urban-expansion-built-up-area-grows-64-in-10-years/132817244"
  }).join("; "),
  /^$/
);

assert.match(
  reasons({
    title: "M3M India to invest Rs 600 crore in developing Capital Financial Center in Gurugram",
    description: "The developer investment will add a commercial real estate project in Gurugram.",
    articleText: "M3M is developing Capital Financial Center as a Gurugram commercial realty project.",
    newsLink: "https://economictimes.indiatimes.com/industry/services/property-/-cstruction/m3m-india-to-invest-rs-600-crore-in-developing-capital-financial-center-in-gurugram/articleshow/132732493.cms"
  }).join("; "),
  /^$/
);

if (noidaCityEnabled) {
  assert.match(
    reasons({
      title: "EPE-Yamuna Expressway interchange to open from October 15: NHAI",
      description: "The interchange will improve Noida and Yamuna Expressway connectivity.",
      articleText: "The infrastructure update strengthens access to Noida airport and enables planned residential and commercial development along Greater Noida real estate corridors.",
      newsLink: "https://www.hindustantimes.com/cities/noida-news/epeyamuna-expressway-interchange-to-open-from-october-15-nhai-101785436659383.html"
    }).join("; "),
    /^$/
  );

  assert.match(
    reasons({
      title: "Things to check before buying any flat",
      description: "A generic buyer guide without a Noida sector, project, market data or connectivity signal.",
      articleText: "This blog gives general advice for homebuyers.",
      cityCode: "noida",
      newsLink: "https://prateekgroup.com/blog/things-to-check-before-buying-any-flat/"
    }).join("; "),
    /weak Noida developer blog signal/
  );
}

assert.match(
  reasons({
    title: "Global disruptions create a 'spring effect', says Vikas Oberoi of Oberoi Realty",
    description: "The company discusses its Gurugram expansion plans.",
    articleText: "The article mentions a Gurugram project, but the headline is broad market commentary.",
    newsLink: "https://example.com/oberoi-realty-bets-on-gurugram-despite-global-uncertainty"
  }).join("; "),
  /spam\/menu page/
);

assert.match(
  reasons({
    title: "Oberoi Realty reports bookings worth Rs 8,109 crore for its first Gurugram project",
    description: "The company reported bookings for its first Gurugram project.",
    articleText: "The Gurugram project bookings update includes the specific project context.",
    newsLink: "https://example.com/oberoi-realty-gurugram-project-bookings"
  }).join("; "),
  /^$/
);

assert.match(
  reasons({
    title: "Oberoi Realty bets big on Delhi-NCR with Rs 6,000 crore luxury Gurugram project",
    description:
      "The Mumbai developer is expanding its residential portfolio with a premium Gurugram project in Delhi-NCR.",
    articleText:
      "The Gurugram project adds ultra-luxury residences and supports Delhi-NCR real estate growth. Mumbai is mentioned only as developer context.",
    newsLink: "https://example.com/oberoi-realty-delhi-ncr-gurugram-project"
  }).join("; "),
  /^$/
);

assert.deepEqual(
  detectCityCodes(
    publishable({
      title: "Oberoi Realty bets big on Delhi-NCR with Rs 6,000 crore luxury Gurugram project",
      description:
        "The Mumbai developer is expanding its residential portfolio with a premium Gurugram project in Delhi-NCR.",
      articleText:
        "The Gurugram project adds ultra-luxury residences and supports Delhi-NCR real estate growth.",
      newsLink: "https://example.com/oberoi-realty-delhi-ncr-gurugram-project"
    })
  ),
  ["gurugram"]
);

assert.match(
  reasons({
    title: "Gurugram RERA approves 51 real estate projects worth Rs 38,000 crore in H1 2026",
    description: "The approvals cover new Gurugram real estate projects and development activity.",
    articleText: "The approved projects add residential and commercial development in Gurugram.",
    newsLink: "https://example.com/gurugram-rera-approves-projects-worth-rs-38000-crore"
  }).join("; "),
  /^$/
);

const gurugramHindiPositiveArticle = publishable({
  cityCode: "gurugram",
  title: "गुरुग्राम में लग्जरी आवासीय परियोजना लॉन्च, रियल एस्टेट बाजार में निवेश बढ़ा",
  description: "गुरुग्राम में नई आवासीय परियोजना और इंफ्रास्ट्रक्चर विकास से रियल एस्टेट बाजार को बढ़ावा मिला।",
  articleText: "यह सकारात्मक खबर गुरुग्राम के हाउसिंग, निवेश और परियोजना विकास पर केंद्रित है।",
  newsLink: "https://www.amarujala.com/haryana/gurugram/luxury-residential-project-launch-gurugram"
});
assert.deepEqual(detectCityCodes(gurugramHindiPositiveArticle), ["gurugram"]);
assert.equal(isPublishableArticle(gurugramHindiPositiveArticle, sentIds), true);

const hindiGenericReasons = reasons({
  title: "फरीदाबाद में नई योजना के लाभार्थी",
  description: "फरीदाबाद में 50 परिवारों को लाभ मिला",
  postedBy: "Faridabad News In Hindi, Amarujala.com",
  newsLink: "https://www.amarujala.com/haryana/faridabad/news"
}).join("; ");
assert.match(hindiGenericReasons, /not positive target real-estate\/project news|target region missing|no specific project\/development signal/);
assert.doesNotMatch(hindiGenericReasons, /spam\/menu page|unsupported language\/script|non-English\/Hindi content/);

assert.match(
  reasons({
    title: "नोएडा में प्रॉपर्टी विवाद में हत्या",
    description: "नोएडा में प्रॉपर्टी विवाद में हत्या का मामला सामने आया।",
    articleText: "पुलिस ने जमीन विवाद में हत्या की जांच शुरू की।",
    newsLink: "https://www.amarujala.com/uttar-pradesh/noida/property-dispute-murder-noida"
  }).join("; "),
  /negative\/crime\/utility concern news/
);

assert.match(
  reasons({
    title: "Cap on diesel bulk buying triggers power backup worries for condos",
    description: "Gurugram condos face power backup worries due to diesel bulk buying cap.",
    articleText: "Residents worry about generator and power backup issues in condominiums."
  }).join("; "),
  /negative\/crime\/utility concern news/
);

assert.match(
  reasons({
    title: "Faridabad sector 24 construction company catches fire, no casualty",
    description: "A short circuit caused a fire at a construction company in Faridabad.",
    articleText: "Fire officials said the short circuit caused smoke at the site."
  }).join("; "),
  /negative\/crime\/utility concern news/
);


assert.match(
  reasons({
    title: "Gurugram Global City awaits buyers as Haryana plans another in Faridabad",
    description: "The earlier project is yet to fully take shape and not a single plot has been sold.",
    articleText: "The report raises concern about demand before another Faridabad Global City project is planned.",
    newsLink: "https://propnewstime.com/latestnewsstories/faridabad-global-city-awaits-buyers"
  }).join("; "),
  /negative\/crime\/utility concern news/
);
assert.match(
  reasons({
    title: "Yellow alert for thunderstorms in Haryana till June 24",
    description: "According to IMD data, thunderstorms and rain are expected in Gurugram.",
    articleText: "Weather officials issued a yellow alert for rain in Haryana.",
    newsLink: "https://timesofindia.indiatimes.com/city/gurgaon/yellow-alert/articleshow/131841000.cms",
    postedBy: "Gurgaon News: Latest Updates, Breaking Headlines & City News - Times of India"
  }).join("; "),
  /negative\/crime\/utility concern news|spam\/menu page/
);

assert.match(
  reasons({
    title: "Fresh survey to focus on existing built-up areas, not new claims in Haryana",
    description: "SC-appointed panel will review Aravali built-up areas in Gurugram and Faridabad.",
    articleText: "The survey is about existing claims and not a new project launch.",
    newsLink: "https://timesofindia.indiatimes.com/city/gurgaon/fresh-survey/articleshow/131841001.cms",
    postedBy: "Gurgaon News: Latest Updates, Breaking Headlines & City News - Times of India"
  }).join("; "),
  /negative\/crime\/utility concern news|spam\/menu page/
);

assert.match(
  reasons({
    title: "CAQM, pollution boards inspect sites for air monitors in Ggm, Fbad",
    description: "Pollution boards inspected air monitors in Gurugram and Faridabad.",
    articleText: "CAQM pollution monitoring update for the city.",
    newsLink: "https://www.hindustantimes.com/cities/gurugram-news/caqm-pollution-board"
  }).join("; "),
  /negative\/crime\/utility concern news|spam\/menu page/
);

assert.match(
  reasons({
    title: "Traffic jam on Sohna E-way triggered by leak in water pipeline",
    description: "Traffic jam and water pipeline leak on Sohna E-way.",
    articleText: "Commuters faced delays after a pipeline leak.",
    newsLink: "https://www.hindustantimes.com/cities/gurugram-news/traffic-jam-pipeline"
  }).join("; "),
  /negative\/crime\/utility concern news|spam\/menu page/
);

assert.match(
  reasons({
    title: "Gurugram: Two missing links force seven km detour to e-way for Vatika commuters",
    description: "Commuters face a long detour due to missing road links near Gurugram.",
    articleText: "Residents said the missing links force a seven km detour to the expressway.",
    newsLink: "https://realty.economictimes.indiatimes.com/news/infrastructure/gurugram-two-missing-links-force-detour"
  }).join("; "),
  /negative\/crime\/utility concern news/
);

assert.match(
  reasons({
    title: "Gurugram civic body plans to seal properties, auction assets over unpaid GRAP challans",
    description: "The civic body may seal properties and auction assets over unpaid challans.",
    articleText: "The update concerns enforcement action and unpaid GRAP challans.",
    newsLink: "https://realty.economictimes.indiatimes.com/news/industry/mcg-to-seal-properties-auction-assets"
  }).join("; "),
  /negative\/crime\/utility concern news/
);

assert.match(
  reasons({
    title: "Property sales, registrations barred in Valley View Estate in Gurugram as licence lapses",
    description: "Property sales and registrations were barred after the development licence lapsed.",
    articleText: "The article is about a lapsed licence and barred transactions in Gurugram.",
    newsLink: "https://realty.economictimes.indiatimes.com/news/regulatory/property-sales-barred"
  }).join("; "),
  /negative\/crime\/utility concern news/
);

assert.match(
  reasons({
    title: "GRAP-4 in action, so what? Construction waste lies in open in Gurugram",
    description: "The report discusses GRAP-4 and construction dust concerns.",
    articleText: "Pollution and construction dust concerns continue under GRAP restrictions.",
    newsLink: "https://realty.economictimes.indiatimes.com/news/infrastructure/grap-4-gurugram"
  }).join("; "),
  /negative\/crime\/utility concern news/
);

assert.match(
  reasons({
    title: "Haryana women's commission chief plans stronger grievance redressal",
    description: "Grievance redressal update in Gurugram.",
    articleText: "The commission discussed complaint handling.",
    newsLink: "https://www.hindustantimes.com/cities/gurugram-news/grievance-redressal"
  }).join("; "),
  /negative\/crime\/utility concern news|spam\/menu page/
);

assert.deepEqual(
  reasons({
    title: "Mumbai real estate project launched by developer",
    description: "Mumbai housing project launched with new residential towers.",
    articleText: "The project is in Mumbai and not in Gurugram or Faridabad.",
    newsLink: "https://example.com/mumbai/project-launch"
  }),
  [],
  "A concrete Mumbai property launch must publish to its mapped Mumbai route"
);

assert.deepEqual(
  detectCityCodes({
    title: "ग्वालियर में नई आवासीय परियोजना का शुभारंभ",
    description: "ग्वालियर में रियल एस्टेट डेवलपर ने नई हाउसिंग परियोजना लॉन्च की।",
    articleText: "ग्वालियर में डेवलपर ने नई आवासीय परियोजना शुरू की। इस हाउसिंग प्रोजेक्ट में फ्लैट और प्लॉट होंगे।",
    fullArticleRead: true,
    articleReadAttempted: true,
    newsLink: "https://example.com/gwalior-housing-project"
  }),
  ["gwalior"],
  "A Hindi Gwalior property event must route to the supported Gwalior city feed"
);

assert.match(
  reasons({
    title: "Housr Introduces Zero-Deposit Rentals For Premium Co-Living Across India",
    description: "The rental product is available across India.",
    articleText: "The article mentions Gurugram only as one operating market.",
    newsLink: "https://realtynmore.com/housr-introduces-zero-deposit-rentals-for-premium-co-living-across-india/"
  }).join("; "),
  /spam\/menu page|target region missing|no allowed city match/
);

assert.match(
  reasons({
    title: "How Infrastructure and Urban Growth Are Driving Retail Expansion in NCR Markets",
    description:
      "New Delhi, June 25, 2026: NCR retail geography revolved around South Delhi and Central Gurugram.",
    articleText: "The article compares South Delhi with Central Gurugram retail markets.",
    newsLink: "https://realtynmore.com/how-infrastructure-and-urban-growth-ncr-markets/"
  }).join("; "),
  /outside region/
);

assert.match(
  reasons({
    title: "Gurugram luxury project launch sees strong buyer interest",
    description: "The Gurugram residential project adds premium housing near Golf Course Road.",
    articleText:
      "The Gurugram project focuses on premium residential development in Gurugram. The report also compares demand with Bengaluru.",
    newsLink: "https://example.com/gurugram-project-launch"
  }).join("; "),
  /^$/
);

const reach3RoadsArticle = publishable({
  title: "Reach 3Roads Expands its Retail and F&B Mix with SQR and Café By Soul",
  description:
    "Reach 3Roads in Sector 70, Gurugram, has expanded its retail and F&B mix with SQR and Cafe By Soul.",
  articleText:
    "The new brands complement Reach 3Roads' tenant mix and strengthen the open-air retail destination in Gurugram.",
  newsLink: "https://www.businessoffood.in/reach-3roads-expands-its-retail-and-fb-mix-with-sqr-and-cafe-by-soul/",
  postedBy: "Business of Food Bureau"
});

assert.equal(classifyArticle(reach3RoadsArticle), "commercial_retail_project");
assert.deepEqual(detectCityCodes(reach3RoadsArticle), ["gurugram"]);
assert.equal(isPublishableArticle(reach3RoadsArticle, sentIds), true);
assert.match(
  reasons({
    title: "Faridabad housing project launch adds new inventory",
    description: "The Faridabad residential project adds new apartments in Greater Faridabad.",
    articleText:
      "The Faridabad launch focuses on Greater Faridabad and Neharpar. The article also mentions Mumbai market trends.",
    newsLink: "https://example.com/faridabad-project-launch"
  }).join("; "),
  /^$/
);

assert.match(
  reasons({
    title: "Gurugram luxury project launch sees strong buyer interest",
    description: "The Gurugram residential project adds premium housing near Golf Course Road.",
    articleText:
      "Police said a fire and short circuit injured workers at the project site.",
    newsLink: "https://example.com/gurugram-project-severe-body-negative"
  }).join("; "),
  /negative\/crime\/utility concern news/
);

const selectedCityModeCheck = JSON.parse(
  execFileSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      "const mod=await import('./src/index.js'); console.log(JSON.stringify({mumbai:mod.detectCityCodes({title:'Mumbai real estate project launched',description:'Mumbai residential housing project',articleText:'Mumbai real estate residential project launch',newsLink:'https://example.com/mumbai'}),indore:mod.detectCityCodes({title:'Indore real estate project launched',description:'Indore residential housing project',articleText:'Indore real estate residential project launch',newsLink:'https://example.com/indore'}),sources:mod.getSourceUrls().length}));"
    ],
    {
      cwd: process.cwd(),
      env: { ...process.env, ENABLED_CITY_CODES: "mumbai,pune", ENABLE_NOIDA_CITY: "" },
      encoding: "utf8"
    }
  )
);
assert.deepEqual(selectedCityModeCheck.mumbai, ["mumbai"]);
assert.deepEqual(selectedCityModeCheck.indore, []);
assert.equal(selectedCityModeCheck.sources > 0, true);

console.log("Filter smoke tests passed.");


const bangaloreBodyDominantProjectArticle = publishable({
  title: "Embassy Developments to invest Rs 2,000 cr in 85-acre residential project phase 1",
  description: "The developer will invest in a large residential project with approved housing phases.",
  articleText: "Bangalore is the focus of the project. The Bangalore residential real estate development includes new housing towers, investment and a project pipeline.",
  newsLink: "https://example.com/embassy-developments-residential-project-phase-1"
});
assert.deepEqual(detectCityCodes(bangaloreBodyDominantProjectArticle), ["bangalore"]);
assert.equal(isPublishableArticle(bangaloreBodyDominantProjectArticle, sentIds), true);

for (const badArticle of [
  {
    title: "Advocates’ mass leave today",
    description: "Kanpur Nagar advocates will abstain from judicial work.",
    articleText: "The report is about lawyers and court work, not real estate development.",
    newsLink: "https://timesofindia.indiatimes.com/city/kanpur/advocates-mass-leave-today/articleshow/134418300.cms"
  },
  {
    title: "Rhino comeback in Manas: From 0 to over 50; community-led effort rebuilds herd",
    description: "The wildlife report is about rhinos returning to Manas National Park.",
    articleText: "Guwahati is mentioned in a city news page, but this is wildlife news, not property or infrastructure development.",
    newsLink: "https://timesofindia.indiatimes.com/city/guwahati/all-starts-with-mainao-once-lost-to-poaching-rhinos-breeding-again-in-manas/articleshow/134418533.cms"
  },
  {
    title: "HC frees Ghaziabad woman from father's custody to join Muslim husband",
    description: "The high court allowed a woman to join her husband.",
    articleText: "This is a legal custody and marriage story, not Ghaziabad real estate development.",
    newsLink: "https://www.hindustantimes.com/india-news/allahabad-hc-frees-ghaziabad-woman-from-fathers-custody-to-join-muslim-husband-101790149509615.html"
  },
  {
    title: "Birds return as KMDA stops Sarobar clean-up after alarm raised by birders",
    description: "The civic body stopped clean-up after birders raised concern.",
    articleText: "The Kolkata story is about birds and a water body, not a real estate or infrastructure project.",
    newsLink: "https://timesofindia.indiatimes.com/city/kolkata/birds-return-as-kmda-stops-sarobar-clean-up-after-alarm-raised-by-birders/articleshow/134419464.cms"
  },
  {
    title: "CM to open Rs8cr women’s shelter home in Gorakhpur today",
    description: "The chief minister will inaugurate a women’s shelter home.",
    articleText: "This is a welfare shelter home update, not housing market, real estate project or investor-focused development.",
    newsLink: "https://timesofindia.indiatimes.com/city/varanasi/cm-to-open-rs8cr-womens-shelter-home-in-gorakhpur-today/articleshow/134419312.cms"
  },
  {
    title: "Faridabad News: आज से श्राद्धपक्ष शुरू, 15 दिन तक नहीं हो सकेंगे शुभ कार्य",
    description: "Shraddh Paksha begins today; no auspicious activities can be performed for 15 days.",
    articleText: "Faridabad local religious calendar update about Shraddh Paksha and auspicious activities.",
    newsLink: "https://www.amarujala.com/delhi-ncr/faridabad/shraddh-paksha-begins-today-no-auspicious-ac"
  },
  {
    title: "Haryana: Charuni to block Delhi-Chandigarh highway in Kurukshetra today",
    description: "The report is about a highway blockade and protest.",
    articleText: "This Kurukshetra highway blockade is protest news, not real estate development or infrastructure launch.",
    newsLink: "https://www.hindustantimes.com/cities/chandigarh-news/haryana-charuni-to-block-delhi-chandigarh-highway-in-kurukshetra-today-101790019883277.html"
  }
]) {
  assert.match(
    reasons(badArticle).join("; "),
    /spam\/menu page|negative\/crime\/utility concern news|not positive target real-estate\/project news/
  );
}


const localJudgePositiveHindiArticle = publishable({
  title: "गुरुग्राम में नया रियल एस्टेट प्रोजेक्ट लॉन्च, 500 करोड़ रुपये का निवेश",
  description: "गुरुग्राम में आवासीय प्रोजेक्ट और इंफ्रास्ट्रक्चर विकास से रियल एस्टेट बाजार को बढ़ावा मिलेगा.",
  articleText: "गुरुग्राम रियल एस्टेट परियोजना में निवेश, आवास, मेट्रो कनेक्टिविटी और विकास शामिल है.",
  newsLink: "https://example.com/gurugram-hindi-real-estate-project"
});
assert.equal(isPublishableArticle(localJudgePositiveHindiArticle, sentIds), true);

const localJudgeSpamArticle = publishable({
  title: "Faridabad News: आज से श्राद्धपक्ष शुरू, 15 दिन तक नहीं हो सकेंगे शुभ कार्य",
  description: "Shraddh Paksha begins today; no auspicious activities can be performed for 15 days.",
  articleText: "Faridabad local religious calendar update about Shraddh Paksha and auspicious activities.",
  newsLink: "https://www.amarujala.com/delhi-ncr/faridabad/shraddh-paksha-begins-today-no-auspicious-ac"
});
assert.match(getRejectionReasons(localJudgeSpamArticle, sentIds).join("; "), /filter 17: local quality judge rejected article|spam\/menu page/);

const disputedPublicLandArticle = publishable({
  title: "Mumbai: BMC plan to hand public Bandra plots to SRA developer sparks controversy",
  description: "Citizens raise concerns and a corporator urges cancellation over public access issues.",
  articleText: "BMC proposes handing over public recreation-ground and dispensary plots to an SRA project developer. Citizens questioned the necessity and public representatives urged cancellation, citing transparency and public access issues.",
  newsLink: "https://example.com/mumbai-bandra-public-land-transfer-controversy"
});
assert.match(getRejectionReasons(disputedPublicLandArticle, sentIds).join("; "), /negative\/crime\/utility concern news|adverse property\/court event/i);

const disputedArbitrationArticle = publishable({
  title: "Bombay HC stays arbitral award against MMRDA and in favour of Lodha in Wadala project",
  description: "The court granted a conditional stay after an award required compensation for losses in the Wadala development matter.",
  articleText: "The Bombay High Court granted a conditional stay in an active arbitration dispute. The arbitral award required MMRDA to compensate the developer for financial losses connected with the Wadala project.",
  newsLink: "https://example.com/mumbai-wadala-arbitration-compensation-dispute"
});
assert.match(getRejectionReasons(disputedArbitrationArticle, sentIds).join("; "), /negative\/crime\/utility concern news|adverse property\/court event/i);

const borderlineReviewArticle = publishable({
  title: "Faridabad real estate sentiment improves among homebuyers",
  description: "Brief Faridabad property update with limited details.",
  articleText: "Faridabad real estate sentiment and property buyer interest are improving, but no concrete project launch is named.",
  newsLink: "https://example.com/faridabad-real-estate-sentiment"
});
const borderlineDecision = localQualityJudge(borderlineReviewArticle);
assert.equal(borderlineDecision.approved, true);
assert.equal(needsLocalQualityReview(borderlineReviewArticle), true);
assert.match(getRejectionReasons(borderlineReviewArticle, sentIds).join("; "), /filter 9: no specific project\/development signal/);

const palwalLocalityArticle = publishable({
  title: "New logistics park approved near Prithla in Haryana",
  description: "The Prithla development will add industrial and logistics infrastructure in Palwal district.",
  articleText: "The project includes warehouses, roads and investment near Prithla and Hathin in Palwal district.",
  newsLink: "https://example.com/prithla-palwal-logistics-park"
});
assert.deepEqual(detectCityCodes(palwalLocalityArticle), ["palwal"]);

const alternateCityNameArticle = publishable({
  title: "Bengaluru residential project receives launch approval",
  description: "A new housing development is planned in Bengaluru.",
  articleText: "The Bengaluru real estate project includes residential construction and infrastructure investment.",
  newsLink: "https://example.com/bengaluru-residential-project"
});
assert.deepEqual(detectCityCodes(alternateCityNameArticle), ["bangalore"]);

const gurgaonAliasArticle = publishable({
  title: "Gurgaon office project receives development approval",
  description: "A commercial real estate project is planned in Gurgaon.",
  articleText: "The Gurgaon project includes office space, infrastructure and investment.",
  newsLink: "https://example.com/gurgaon-office-project"
});
assert.deepEqual(detectCityCodes(gurgaonAliasArticle), ["gurugram"]);

const gurugramWarehouseLeaseArticle = publishable({
  title: "Innovist leases 2.6 lakh sq ft warehouse space in Gurugram",
  description: "Innovist has leased warehouse space in Gurugram for a five-year commercial logistics operation.",
  articleText: "The Gurugram warehouse lease covers 2.6 lakh sq ft and supports the city's commercial real estate market.",
  newsLink: "https://example.com/innovist-gurugram-warehouse-lease"
});
assert.equal(isPublishableArticle(gurugramWarehouseLeaseArticle, sentIds), true);

const kurnoolFlightAcademyArticle = publishable({
  title: "Kurnool gets India's approval as Andhra Pradesh launches first DGCA-certified flight training facility",
  description: "The aviation academy was inaugurated at Kurnool Airport for flight training.",
  articleText: "The DGCA-certified flight training facility is an aviation academy, not a real-estate development.",
  newsLink: "https://example.com/kurnool-flight-training-facility"
});
assert.equal(isPublishableArticle(kurnoolFlightAcademyArticle, sentIds), false);

const pimpriWaterShortageArticle = publishable({
  title: "Pimpri Chinchwad civic body officials to visit housing societies to fix water crunch",
  description: "Officials will inspect housing societies after residents faced water shortages and tanker dependence.",
  articleText: "The update concerns water supply and tanker shortages, not a property development project.",
  newsLink: "https://example.com/pune-pimpri-water-crunch"
});
assert.equal(isPublishableArticle(pimpriWaterShortageArticle, sentIds), false);

const housingFinanceStakeArticle = publishable({
  cityCode: "puri",
  title: "Carlyle-led investors invest Rs 2,027 crore in Nido Home Finance and acquire a 58.26% stake",
  description: "The transaction concerns a housing finance company and an investor stake acquisition.",
  articleText: "This is a financial services transaction, not a property development or infrastructure project.",
  newsLink: "https://example.com/puri-home-finance-stake-acquisition"
});
assert.equal(isPublishableArticle(housingFinanceStakeArticle, sentIds), false);

const methanolFacilityArticle = publishable({
  cityCode: "gandhinagar",
  title: "India to set up first port-based e-methanol facility at Kandla",
  description: "The industrial energy facility will produce e-methanol at Kandla port.",
  articleText: "This is a chemical manufacturing facility, not real-estate or urban infrastructure development.",
  newsLink: "https://example.com/kandla-e-methanol-facility"
});
assert.equal(isPublishableArticle(methanolFacilityArticle, sentIds), false);

const foreignProjectArticle = publishable({
  cityCode: "gurugram",
  title: "UAE developer Eagle Hills unveils $12 billion project in the Maldives",
  description: "The developer announced a large property project in the Maldives.",
  articleText: "The project is outside India and has no Gurugram development connection.",
  newsLink: "https://example.com/maldives-property-project"
});
assert.equal(isPublishableArticle(foreignProjectArticle, sentIds), false);

const unreadableRealEstateArticle = publishable({
  title: "BPTP targets major real estate growth and rental income",
  description: "BPTP plans a major real estate development and rental portfolio expansion.",
  articleText: "",
  articleReadAttempted: true,
  fullArticleRead: false,
  articleReadError: "article page timed out",
  newsLink: "https://example.com/bptp-growth-plan"
});
assert.equal(isPublishableArticle(unreadableRealEstateArticle, sentIds), false);
assert.ok(getRejectionReasons(unreadableRealEstateArticle, sentIds).includes("review: FULL_ARTICLE_EXTRACTION_FAILED"));

const feedOnlyRealEstateArticle = publishable({
  title: "New residential project announced in Gurugram",
  description: "A developer announced a residential project and new housing investment in Gurugram.",
  articleText: "",
  articleReadAttempted: false,
  fullArticleRead: false,
  newsLink: "https://example.com/gurugram/residential-project"
});
assert.equal(isPublishableArticle(feedOnlyRealEstateArticle, sentIds), false);
assert.ok(getRejectionReasons(feedOnlyRealEstateArticle, sentIds).includes("review: FULL_ARTICLE_UNAVAILABLE"));

const genericTransportArticle = publishable({
  cityCode: "surat",
  title: "Surat-Udaipur Vande Bharat service begins next week",
  description: "The new train service will operate six days a week with revised timings.",
  articleText: "The article covers train operations, passenger service and timetable details with no property or development consequence.",
  articleReadAttempted: true,
  fullArticleRead: true,
  newsLink: "https://example.com/surat/vande-bharat-service"
});
assert.equal(isPublishableArticle(genericTransportArticle, sentIds), false);

const genericKochiMetroConstruction = publishable({
  cityCode: "kochi",
  title: "Kochi metro phase-II construction to be completed in August 2027",
  description: "Kochi Metro Phase II covers track laying, station development, electrical systems and land acquisition.",
  articleText: "Kochi Metro Rail Ltd reviewed track laying, station construction, electrical installations, signalling, land acquisition and Water Metro works. The article contains transport construction and operations only.",
  newsLink: "https://realty.economictimes.indiatimes.com/news/infrastructure/kochi-metro-phase-ii-construction-to-be-completed-in-august-2027/134633393",
  publishedAt: "2026-10-02T09:30:00.000Z"
});
assert.equal(isPublishableArticle(genericKochiMetroConstruction, sentIds), false);
assert.ok(getRejectionReasons(genericKochiMetroConstruction, sentIds).includes("filter 4: not positive target real-estate/project news"));

for (const navigationTitle of [
  "CLICK TO SUBSCRIBE",
  "Completed Projects",
  "Screen Reader Access",
  "Online Public Services",
  "Right to Information",
  "E-Auction Archives",
  "Allottee Online Services",
  "Ongoing Projects",
  "Delivered Projects",
  "Residential Projects",
  "New Projects in Noida"
]) {
  const navigationArticle = publishable({
    title: navigationTitle,
    description: "Real estate projects and residential properties.",
    articleText: "Navigation and portfolio menu content only.",
    publishedAt: "",
    newsLink: `https://example.com/projects/${navigationTitle.toLowerCase().replaceAll(" ", "-")}`
  });
  assert.equal(isPublishableArticle(navigationArticle, sentIds), false, navigationTitle);
  assert.ok(getRejectionReasons(navigationArticle, sentIds).some((reason) => /spam\/menu|not positive target|FULL_ARTICLE|date/i.test(reason)), navigationTitle);
}

const busOperationsArticle = publishable({
  cityCode: "gorakhpur",
  title: "Double-decker electric bus service begins between Gorakhpur and Maharajganj",
  description: "The new bus service will improve public transport connectivity between the two cities.",
  articleText: "The announcement concerns bus operations and route timings, not a real-estate or property development project.",
  newsLink: "https://example.com/gorakhpur-electric-bus-service"
});
assert.equal(isPublishableArticle(busOperationsArticle, sentIds), false);

const railwayOperationsArticle = publishable({
  cityCode: "gujarat",
  title: "LNG train launched in Gujarat with railway projects",
  description: "The railway programme includes a new LNG train and transport infrastructure investments.",
  articleText: "The item concerns railway operations and transport projects, with no housing, land, property, or real-estate development.",
  newsLink: "https://example.com/gujarat-lng-train"
});
assert.equal(isPublishableArticle(railwayOperationsArticle, sentIds), false);

const waterMetroOperationsArticle = publishable({
  cityCode: "goa",
  title: "Goa forms SPV to implement water metro network",
  description: "The special purpose vehicle will oversee implementation of a water metro network.",
  articleText: "The announcement concerns public transport operations and does not identify a property or real-estate development.",
  newsLink: "https://example.com/goa-water-metro-network"
});
assert.equal(isPublishableArticle(waterMetroOperationsArticle, sentIds), false);

const pinkSaheliTransportServiceArticle = publishable({
  cityCode: "new_delhi",
  title: "Delhi makes Pink Saheli cards mandatory for women's free bus travel from today",
  description: "Women must carry the Pink Saheli smart card to continue free travel on Delhi buses.",
  articleText: "The Delhi Transport Corporation is replacing paper tickets with Pink Saheli cards for women's free bus travel. The policy covers cards, fares and passenger eligibility, not property or development.",
  postedBy: "ETInfra",
  newsLink: "https://infra.economictimes.indiatimes.com/news/urban-transportation/delhi-makes-pink-saheli-cards-mandatory-for-womens-free-bus-travel/000000000",
  publishedAt: "2026-10-02T00:00:00.000Z"
});
assert.equal(isPublishableArticle(pinkSaheliTransportServiceArticle, sentIds), false);
assert.ok(getRejectionReasons(pinkSaheliTransportServiceArticle, sentIds).some((reason) => /not positive target|operational|off-topic/i.test(reason)));

for (const transportTitle of [
  "Delhi expands free bus travel through Pink Saheli cards",
  "Metro fares revised for daily commuters",
  "Airport passenger operations resume after upgrade",
  "City parking operations move to digital ticketing",
  "Toll operations begin on the new highway",
  "Rail fares and train schedules change this week"
]) {
  assert.equal(isPublishableArticle(publishable({ cityCode: "new_delhi", title: transportTitle, description: "The update concerns passenger operations, fares or ticketing.", articleText: "This is public transport service information with no housing, land, property, project, township or development nexus.", newsLink: `https://example.com/transport/${transportTitle.toLowerCase().replaceAll(" ", "-")}` }), sentIds), false, transportTitle);
}

for (const propertyInfrastructureArticle of [
  publishable({ cityCode: "noida", title: "Noida Expressway unlocks new residential sectors and land parcels", description: "The expressway directly enables a new housing development corridor.", articleText: "The expressway connects new residential sectors and land parcels, enabling township development and new housing supply in Noida.", newsLink: "https://example.com/noida/expressway-residential-sectors" }),
  publishable({ cityCode: "hyderabad", title: "Metro corridor opens Hyderabad development zone for commercial projects", description: "The corridor supports a defined commercial development zone.", articleText: "The metro corridor unlocks a development zone with commercial projects and office space around the station in Hyderabad.", newsLink: "https://example.com/hyderabad/metro-development-zone" }),
  publishable({ cityCode: "noida", title: "Airport-linked township development advances near Noida", description: "The airport project is tied to a named township and land development plan.", articleText: "The airport-linked land plan advances township development, logistics plots and residential projects near Noida.", newsLink: "https://example.com/noida/airport-township-development" }),
  publishable({ cityCode: "faridabad", title: "New sector road opens to support Faridabad residential development", description: "The road serves a defined new residential sector.", articleText: "The road opening supports a new residential sector, housing plots and property development in Faridabad.", newsLink: "https://example.com/faridabad/new-sector-road-housing" })
]) {
  assert.equal(isPublishableArticle(propertyInfrastructureArticle, sentIds), true, propertyInfrastructureArticle.title);
}

const validatedMultiCityArticle = publishable({
  title: "Residential development expands across Surat and Udaipur",
  description: "The developer announced housing projects in Surat and Udaipur.",
  articleText: "The Surat residential project adds new housing and commercial development. The Udaipur residential project adds new housing and investment in the city.",
  newsLink: "https://example.com/surat-udaipur-residential-development"
});
const validatedMultiCityRows = expandCityArticles(validatedMultiCityArticle);
assert.equal(validatedMultiCityRows.length, 2);
assert.ok(validatedMultiCityRows.every((row) => row.multiCityValidation === "MULTI_CITY_VALIDATED"));

const unverifiedMultiCityArticle = publishable({
  title: "Residential development expands across Surat and Udaipur",
  description: "The developer announced housing projects in Surat and Udaipur.",
  articleText: "",
  articleReadAttempted: false,
  fullArticleRead: false,
  newsLink: "https://example.com/surat-udaipur-residential-development-unverified"
});
const unverifiedMultiCityRows = expandCityArticles(unverifiedMultiCityArticle);
assert.equal(unverifiedMultiCityRows.length, 1);
assert.equal(unverifiedMultiCityRows[0].multiCityValidation, "EXTRA_CITY_REMOVED");
assert.deepEqual(unverifiedMultiCityRows[0].suppressedCityCodes, ["udaipur"]);

const transportHeadquartersArticle = publishable({
  cityCode: "new_delhi",
  title: "Delhi to build new DTC headquarters at ₹128 crore cost over two years",
  description: "The Delhi Transport Corporation will construct a new headquarters at IP Estate Bus Depot.",
  articleText: "The new building is for DTC bus operations and public transport administration, with no property-market or development consequence.",
  newsLink: "https://example.com/delhi-dtc-headquarters"
});
assert.equal(isPublishableArticle(transportHeadquartersArticle, sentIds), false);

for (const adverseTitle of [
  "ATS buyers object to revised Noida Sector 152 Sports City layout",
  "Noida: Allottees challenge ATS's revised Sports City plan over nine commercial sites",
  "Uttarakhand GST department recovers ₹2.25 crore as tax evasion from Eden Senior Living & Wellness"
]) {
  assert.equal(isPublishableArticle(publishable({
    cityCode: adverseTitle.includes("Uttarakhand") ? "dehradun" : "noida",
    title: adverseTitle,
    description: "The article reports objections, adverse action or tax irregularities involving a real-estate project.",
    articleText: "The report concerns buyer objections, an adverse regulatory action and no positive development milestone.",
    newsLink: `https://example.com/adverse/${adverseTitle.toLowerCase().replaceAll(" ", "-")}`
  }), sentIds), false, adverseTitle);
}

const adverseAuthorityInsolvencyArticle = publishable({
  cityCode: "noida",
  title: "NCLAT rejects Noida authority plea for secured creditor status in insolvency case",
  description: "Homebuyers are relieved from further payments after the tribunal rejected the development authority's claim.",
  articleText: "The National Company Law Appellate Tribunal rejected the Noida and Greater Noida authorities' plea for secured creditor status in the insolvency proceedings of a real-estate developer. The authorities were treated as unsecured creditors and homebuyers were relieved from further payments.",
  newsLink: "https://example.com/noida/nclat-authority-secured-creditor-plea-rejected"
});
assert.equal(isPublishableArticle(adverseAuthorityInsolvencyArticle, sentIds), false);
assert.ok(getRejectionReasons(adverseAuthorityInsolvencyArticle, sentIds).includes("filter 3: negative/crime/utility concern news"));

const positiveAuthorityProjectApproval = publishable({
  cityCode: "noida",
  title: "Noida authority approves new residential project with infrastructure plan",
  description: "The development authority approved a residential project and its supporting infrastructure plan.",
  articleText: "The development authority approved the residential project after reviewing the site plan, housing units and infrastructure works for the new development in Noida.",
  newsLink: "https://example.com/noida/authority-approves-residential-project"
});
assert.equal(isPublishableArticle(positiveAuthorityProjectApproval, sentIds), true);

const constructiveSportsCityRecovery = publishable({
  cityCode: "noida",
  title: "Noida authority clears five facilities in Sector 150 Sports City project",
  description: "The Noida Authority approved detailed maps for sports facilities, clearing the way for wider project development.",
  articleText: "The Noida Authority approved detailed maps for a tennis centre, indoor sports hall, swimming centre and playfield in the Sector 150 Sports City project. The approval allows named developers to proceed with construction and supports wider development for the project. The project had remained stalled for years amid planning and regulatory hurdles, and homebuyers had awaited progress. Earlier Supreme Court orders addressed the historical dispute.",
  newsLink: "https://example.com/noida/sector-150-sports-city-facilities-approved"
});
assert.equal(
  isPublishableArticle(constructiveSportsCityRecovery, sentIds),
  true,
  "A current property approval must remain publishable when only historical body context is adverse"
);

const activeSportsCityDispute = publishable({
  cityCode: "noida",
  title: "Noida Sports City project faces fresh court challenge from homebuyers",
  description: "Homebuyers have challenged the project layout and sought a stay on construction.",
  articleText: "Homebuyers filed a fresh court challenge against the Noida Sports City project and requested a stay on construction. The dispute concerns alleged violations and unresolved project delays.",
  newsLink: "https://example.com/noida/sports-city-fresh-court-challenge"
});
assert.equal(
  isPublishableArticle(activeSportsCityDispute, sentIds),
  false,
  "An active Sports City dispute must remain blocked despite the project's property relevance"
);

const ambiguousMultiCityCorporateArticle = publishable({
  cityCode: "pune",
  title: "Developer plans major investment across multiple markets",
  description: "The group plans residential and commercial projects across Maharashtra and West Bengal.",
  articleText: "The developer plans a World Trade Center mixed-use project in Kolkata and new residential and commercial projects in Pune. The long-term pipeline includes launches, construction and development potential in both cities.",
  fullArticleRead: true,
  newsLink: "https://example.com/industry/multi-market-development"
});
assert.equal(isPublishableArticle(ambiguousMultiCityCorporateArticle, sentIds), false);
assert.ok(getRejectionReasons(ambiguousMultiCityCorporateArticle, sentIds).includes("review: ambiguous multi-city geo evidence"));

const explicitlyScopedCityArticle = publishable({
  cityCode: "pune",
  title: "Pune residential project adds new homes and commercial space",
  description: "The Pune project adds new housing supply and commercial development.",
  articleText: "The Pune residential project adds new homes and commercial space, with construction scheduled to begin this year.",
  fullArticleRead: true,
  newsLink: "https://example.com/pune/residential-project"
});
assert.equal(isPublishableArticle(explicitlyScopedCityArticle, sentIds), true);

const authoritativeSnippetOnlyArticle = publishable({
  cityCode: "noida",
  title: "Noida luxury housing market shifts focus to serviced residences",
  description: "Infrastructure and global connectivity are reshaping residential demand, said a developer executive.",
  articleText: "Noida luxury housing market shifts focus to serviced residences. Know More Smartworld Media official real estate media update.",
  authoritativeContent: true,
  fullArticleRead: false,
  articleReadAttempted: false,
  newsLink: "https://example.com/noida/developer-media-snippet"
});
assert.equal(isPublishableArticle(authoritativeSnippetOnlyArticle, sentIds), false);
assert.ok(getRejectionReasons(authoritativeSnippetOnlyArticle, sentIds).some((reason) => /FULL_ARTICLE|SNIPPET|INSUFFICIENT/i.test(reason)));

const hardFilterBeforeReviewArticle = article({
  cityCode: "faridabad",
  title: "Faridabad buyer dispute delays housing project while article remains unreadable",
  description: "Homebuyers complain about a stalled project and the detail page is unavailable.",
  articleText: "",
  articleReadAttempted: true,
  fullArticleRead: false,
  articleReadError: "detail timeout",
  newsLink: "https://example.com/faridabad/stalled-buyer-dispute"
});
const hardFilterBeforeReviewReasons = getRejectionReasons(hardFilterBeforeReviewArticle, sentIds);
assert.equal(getArticleFinalState(hardFilterBeforeReviewArticle, hardFilterBeforeReviewReasons), "REJECTED_NEGATIVE");

const reviewOnlyArticle = publishable({
  articleReadAttempted: false,
  fullArticleRead: false,
  title: "Dwarka Expressway luxury housing project launched in Gurugram",
  description: "A developer launched a residential project on Dwarka Expressway with improved connectivity and infrastructure.",
  articleText: "The Gurugram project includes housing, connectivity, infrastructure upgrades, and residential development.",
  newsLink: "https://example.com/gurugram/review-only-project"
});
const reviewOnlyReasons = getRejectionReasons(reviewOnlyArticle, sentIds);
assert.equal(getArticleFinalState(reviewOnlyArticle, reviewOnlyReasons), "REVIEW");

const gurugramSprArticle = publishable({
  cityCode: "new_delhi",
  sourceCityCodes: ["new_delhi"],
  title: "GMDA floats ₹776 crore SPR elevated road project tender, CM holds project review",
  description: "Gurugram: The Gurugram Metropolitan Development Authority floated a tender for an elevated road through Gurugram sectors 69, 70, 71 and 72.",
  articleText: "The Southern Peripheral Road project runs from Vatika Chowk to Dwarka Expressway through Gurugram sectors and is intended to improve access and traffic flow.",
  newsLink: "https://www.hindustantimes.com/cities/gurugram-news/gmda-floats-776-crore-spr-elevated-road-project-tender-cm-holds-project-review-101790963074198.html"
});
assert.equal(applyCityCode(gurugramSprArticle).cityCode, "");
assert.equal(isPublishableArticle(gurugramSprArticle, sentIds), false);
