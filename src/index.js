import { createArticleCache } from "./article-cache.js";
import { createStoryMatcher } from "./story-match.js";
import { createEditor, decisionUrlKey, readDecisions } from "./editor-decisions.js";
import { reviewWithAi } from "./ai-review.js";
import { publishGuardReason } from "./publish-guard.js";
import { NOT_APP_CITIES, fromAppCityCode, toAppCityCode } from "./app-city-codes.js";
import crypto from "node:crypto";
import { execFile as execFileCallback } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import * as cheerio from "cheerio";
import Parser from "rss-parser";
import { citySourceRules, workbookCityRules } from "./city-config.js";
import { ingestDocumentEvidence } from "./document-ingestion.js";
import {
  acquireSchedulerLock,
  buildCycleSnapshot,
  completeShard,
  createSchedulerState,
  cycleProgress,
  readJson,
  releaseSchedulerLock,
  getPendingSources,
  selectShard,
  startOrResumeCycle,
  writeJsonAtomic
} from "./source-monitor-scheduler.js";
import {
  ledgerHasMatch,
  loadPublicationLedger,
  publishWithPublicationLedger
} from "./publication-ledger.js";
import { createGitHubPublicationClaimStore } from "./github-publication-claim.js";

const userAgent =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36";
const execFile = promisify(execFileCallback);

const parser = new Parser({
  timeout: 10000,
  headers: {
    "User-Agent": userAgent
  }
});

// Historical backfills use an isolated state directory so they cannot reset
// or overwrite the normal current-news scheduler checkpoint.
const stateDir = path.resolve(process.env.NEWS_STATE_DIR || ".state");
const sentNewsPath = path.join(stateDir, "sent-news.json");
const sentNewsSeedPath = path.resolve("data", "sent-news-seed.json");
// Publication history is deliberately outside NEWS_STATE_DIR. Backfill keeps
// scheduler/frontier state isolated, but normal and backfill share this one
// publication identity ledger for cross-mode dedupe.
const publicationLedgerPath = path.resolve(process.env.PUBLICATION_LEDGER_PATH || path.join(".state", "publication-ledger.json"));
const publicationLedgerSeedPath = path.resolve("data", "publication-ledger-seed.json");
const distributedPublicationClaimStore = createGitHubPublicationClaimStore();
let sharedPublicationLedger = null;
const runReportsDir = path.resolve(process.env.NEWS_RUN_REPORTS_DIR || "reports", "runs");
const sourceResultsPath = path.join(stateDir, "source-monitor-results.json");
const adminSettingsPath = path.resolve("config", "admin-settings.json");
const adminSettings = readAdminSettings();

function sourceTelemetryId(sourceUrl = "") {
  return normalizeSourceUrl(sourceUrl) || sourceUrl || "unknown-source";
}

function sourceTelemetryHost(sourceUrl = "") {
  try {
    return new URL(sourceUrl).hostname;
  } catch {
    return "unknown-host";
  }
}

function getMemorySnapshot() {
  const memory = process.memoryUsage();
  return {
    rss: memory.rss,
    heapUsed: memory.heapUsed,
    heapTotal: memory.heapTotal,
    external: memory.external,
    arrayBuffers: memory.arrayBuffers
  };
}

function createRunTelemetry(meta = {}) {
  const startedAt = Date.now();
  const progressPath = path.join(runReportsDir, `news-progress-${process.pid}.json`);
  const state = {
    version: 1,
    status: "RUNNING",
    startedAt: new Date(startedAt).toISOString(),
    updatedAt: new Date(startedAt).toISOString(),
    pid: process.pid,
    mode: meta.mode || "unknown",
    commitSha: meta.commitSha || "",
    allowedSources: Number(meta.allowedSources || 0),
    selectedSources: Number(meta.selectedSources || 0),
    elapsedMs: 0,
    activeWorkers: 0,
    lastCompletedSource: "",
    lastCompletedStage: "",
    currentSources: [],
    workerLifecycle: {
      activeSourceWorkers: 0,
      activeDetailWorkers: 0,
      timedOutButNotSettled: 0,
      abortedButNotCleaned: 0,
      registrySize: 0,
      peakActiveSourceWorkers: 0,
      peakStaleWorkers: 0
    },
    counts: {
      started: 0,
      completed: 0,
      failed: 0,
      timeout: 0,
      deferred: 0,
      links: 0,
      articleAttempts: 0,
      readable: 0,
      fresh: 0,
      relevant: 0,
      geoValid: 0,
      review: 0,
      duplicates: 0,
      candidates: 0,
      published: 0,
      apiFailures: 0
    },
    sources: {},
    events: []
  };
  let writeChain = Promise.resolve();
  let heartbeatTimer;

  const persist = () => {
    state.updatedAt = new Date().toISOString();
    state.elapsedMs = Date.now() - startedAt;
    const snapshot = JSON.parse(JSON.stringify(state));
    writeChain = writeChain
      .then(async () => {
        await fs.mkdir(runReportsDir, { recursive: true });
        await writeJsonAtomic(progressPath, snapshot);
      })
      .catch(() => {});
    return writeChain;
  };

  const refreshWorkers = () => {
    if (state.workerLifecycle) {
      state.activeWorkers = Number(state.workerLifecycle.activeSourceWorkers || 0);
      state.currentSources = state.workerLifecycle.currentSources || [];
      return;
    }
    state.currentSources = Object.values(state.sources)
      .filter((source) => source.status === "RUNNING")
      .map((source) => ({ sourceId: source.sourceId, stage: source.stage, elapsedMs: Date.now() - source.startedAtMs }));
    state.activeWorkers = state.currentSources.length;
  };

  const emit = async (type, fields = {}) => {
    const event = { type, timestamp: new Date().toISOString(), ...fields };
    state.events.push(event);
    if (state.events.length > 200) state.events.splice(0, state.events.length - 200);
    const sourceId = fields.sourceId;
    if (type === "WORKER_LIFECYCLE" && fields.workerLifecycle) {
      state.workerLifecycle = { ...state.workerLifecycle, ...fields.workerLifecycle };
      state.currentSources = fields.workerLifecycle.currentSources || state.currentSources;
      state.activeWorkers = Number(fields.workerLifecycle.activeSourceWorkers || 0);
      state.workerLifecycle.peakActiveSourceWorkers = Math.max(
        state.workerLifecycle.peakActiveSourceWorkers,
        Number(state.workerLifecycle.activeSourceWorkers || 0)
      );
      state.workerLifecycle.peakStaleWorkers = Math.max(
        state.workerLifecycle.peakStaleWorkers,
        Number(state.workerLifecycle.timedOutButNotSettled || 0) + Number(state.workerLifecycle.abortedButNotCleaned || 0)
      );
    }
    if (sourceId) {
      const source = state.sources[sourceId] || {
        sourceId,
        sourceHost: fields.sourceHost || "unknown-host",
        sourceUrl: fields.sourceUrl || "",
        startedAtMs: Date.now(),
        status: "RUNNING",
        stage: "unknown"
      };
      state.sources[sourceId] = source;
      if (type === "SOURCE_START") {
        Object.assign(source, { status: "RUNNING", stage: "select", startedAtMs: Date.now(), startedAt: event.timestamp });
        state.counts.started += 1;
      } else if (type === "SOURCE_STAGE") {
        source.stage = fields.stage || source.stage;
      } else if (["SOURCE_END", "SOURCE_FAIL", "SOURCE_TIMEOUT"].includes(type)) {
        source.status = fields.status || (type === "SOURCE_TIMEOUT" ? "TIMEOUT_ACCOUNTED" : type === "SOURCE_FAIL" ? "FAILED_ACCOUNTED" : "COMPLETED");
        source.stage = fields.stage || source.stage;
        source.elapsedMs = fields.elapsedMs ?? Date.now() - source.startedAtMs;
        if (type === "SOURCE_END") state.counts.completed += 1;
        if (type === "SOURCE_FAIL") state.counts.failed += 1;
        if (type === "SOURCE_TIMEOUT") state.counts.timeout += 1;
        if (fields.status === "DEFERRED") state.counts.deferred += 1;
        state.lastCompletedSource = sourceId;
        state.lastCompletedStage = source.stage;
        state.counts.links += Number(fields.linksDiscovered || 0);
        state.counts.articleAttempts += Number(fields.articlesAttempted || 0);
        state.counts.readable += Number(fields.articlesReadable || 0);
        state.counts.fresh += Number(fields.fresh || 0);
        state.counts.relevant += Number(fields.relevant || 0);
        state.counts.geoValid += Number(fields.geoValid || 0);
        state.counts.review += Number(fields.review || 0);
        state.counts.duplicates += Number(fields.duplicates || 0);
        state.counts.candidates += Number(fields.candidates || 0);
      }
    }
    refreshWorkers();
    if (type === "HEARTBEAT" || ["SOURCE_END", "SOURCE_FAIL", "SOURCE_TIMEOUT"].includes(type)) await persist();
    else void persist();
  };

  heartbeatTimer = setInterval(() => {
    void emit("HEARTBEAT", {
      elapsedMs: Date.now() - startedAt,
      completedSources: state.counts.completed + state.counts.failed + state.counts.timeout,
      remainingSources: Math.max(0, state.selectedSources - (state.counts.completed + state.counts.failed + state.counts.timeout)),
      activeWorkers: state.activeWorkers,
      currentSources: state.currentSources
    });
  }, 15000);
  heartbeatTimer.unref?.();

  return {
    path: progressPath,
    emit,
    async finish(status = "COMPLETE") {
      clearInterval(heartbeatTimer);
      state.status = status;
      refreshWorkers();
      await persist();
      await writeChain;
    },
    async flush() {
      await persist();
      await writeChain;
    },
    snapshot() {
      refreshWorkers();
      return JSON.parse(JSON.stringify(state));
    }
  };
}

const defaultSources = [
  "https://www.magicbricks.com/news/feed",
  "https://www.hindustantimes.com/real-estate",
  "https://www.hindustantimes.com/feeds/rss/cities/gurugram-news/rssfeed.xml",
  "https://www.hindustantimes.com/topic/faridabad/news",
  "https://www.hindustantimes.com/feeds/rss/cities/faridabad-news/rssfeed.xml",
  "https://www.hindustantimes.com/feeds/rss/real-estate/rssfeed.xml",
  "https://economictimes.indiatimes.com/industry/services/property-/-cstruction",
  "https://economictimes.indiatimes.com/rssfeeds/13357019.cms",
  "https://economictimes.indiatimes.com/news/company/corporate-trends",
  "https://www.cnbctv18.com/real-estate/",
  "https://timesofindia.indiatimes.com/real-estate/news",
  "https://timesofindia.indiatimes.com/rssfeeds/6547154.cms",
  "https://indianexpress.com/section/cities/delhi/",
  "https://realty.economictimes.indiatimes.com/tag/gurugram",
  "https://realty.economictimes.indiatimes.com/tag/faridabad",
  "https://realty.economictimes.indiatimes.com/news/residential",
  "https://realty.economictimes.indiatimes.com/news/commercial",
  "https://realty.economictimes.indiatimes.com/news/infrastructure",
  "https://realty.economictimes.indiatimes.com/news/industry",
  "https://realty.economictimes.indiatimes.com/rss/topstories",
  "https://www.moneycontrol.com/news/business/real-estate/",
  "https://www.business-standard.com/topic/real-estate",
  "https://www.constructionworld.in/latest-construction-news/real-estate-news",
  "https://www.outlookmoney.com/topic/real-estate",
  "https://www.tribuneindia.com/topic/real-estate",
  "https://swarajyamag.com/stories.rss",
  "https://www.businessoffood.in/category/food-service/",
  "https://torbitrealty.com/category/news/city-updates/gurugram/",
  "https://indianinfrastructure.com/",
  "https://urbantransportnews.com/",
  "https://www.metrorailnews.in/",
  "https://themetrorailguy.com/",
  "https://news.railanalysis.com/",
  "https://www.delhimetrorail.com/",
  "https://ncrtc.in/",
  "https://realtynmore.com/latest-news/",
  "https://realtynmore.com/feed/",
  "https://realtynxt.com/",
  "https://www.track2realty.track2media.com/",
  "https://propnewstime.com/",
  "https://realtyquarter.com/feed/",
  "https://hsvphry.org.in/",
  "https://haryanarera.gov.in",
  "https://tcpharyana.gov.in",
  "https://mohua.gov.in",
  "https://www.pib.gov.in",
  "https://dda.gov.in",
  "https://gmda.gov.in",
  "https://nhai.gov.in",
  "https://www.bptp.com/media",
  "https://www.dlf.in/media",
  "https://m3mindia.com/media",
  "https://smartworlddevelopers.com/media",
  "https://www.signatureglobal.in/",
  "https://www.centralpark.in/media.php",
  "https://www.godrejproperties.com/media/press",
  "https://in.emaar.com/en/media/",
  "https://www.whitelandcorporation.com/",
  "https://www.whitelandcorp.com",
  "https://maxestates.in/news_and_media",
  "https://www.birlaestates.com/media-centre.aspx",
  "https://www.puriconstructions.com/",
  "https://www.omaxe.com/",
  "https://www.rpsgroupindia.com/"
];

function isLegacyNoidaCityEnabled() {
  return ["1", "true", "yes", "on"].includes((process.env.ENABLE_NOIDA_CITY || "").trim().toLowerCase());
}

const legacyDefaultCityCodes = ["faridabad", "gurugram"];

const CITY_ALIAS_OVERRIDES = {
  faridabad: ["फरीदाबाद", "ग्रेटर फरीदाबाद", "नहरपार", "greater faridabad", "neharpar"],
  gurugram: ["gurgaon", "gurgaon district", "गुरुग्राम", "गुड़गांव", "millennium city", "cyber city", "manesar", "manasar", "मानेसर", "sohna", "सोहना", "pataudi", "patudi", "patodi", "पटौदी", "pataudi mandi", "dwarka expressway", "golf course road", "golf course extension road", "southern peripheral road", "spr", "badshahpur", "farrukh nagar", "farrukhnagar", "wazirabad", "kadipur", "harsaru"],
  faridabad: ["फरीदाबाद", "ग्रेटर फरीदाबाद", "नहरपार", "greater faridabad", "neharpar", "ballabgarh", "बल्लभगढ़", "nit faridabad", "old faridabad", "imt faridabad", "faridabad bypass", "sector 75 faridabad", "sector 80 faridabad", "sector 85 faridabad", "sector 88 faridabad", "sector 89 faridabad", "sector 97 faridabad", "sector 98 faridabad"],
  noida: ["greater noida", "ग्रेटर नोएडा", "gautam buddha nagar", "gautam budh nagar", "dadri", "दादरी", "jewar", "जेवर", "yamuna expressway", "यमुना एक्सप्रेसवे", "yeida", "noida authority", "greater noida authority", "noida expressway", "noida greater noida expressway", "sector 62 noida", "sector 150 noida", "film city noida", "knowledge park greater noida", "logix noida", "techzone greater noida", "pari chowk", "noida airport", "greater noida west", "noida international airport"],
  ghaziabad: ["indirapuram", "raj nagar extension", "nh 24 ghaziabad", "wave city ghaziabad", "crossings republik", "eastern peripheral expressway ghaziabad", "वासुंधरा गाजियाबाद"],
  lucknow: ["gomti nagar extension", "sushant golf city", "shaheed path lucknow", "amar shaheed path", "lucknow outer ring road", "sultanpur road lucknow", "chinhat", "लखनऊ"],
  kanpur: ["kanpur nagar", "panki", "kalyanpur kanpur", "kanpur outer ring road", "जीटी रोड कानपुर"],
  agra: ["agra-lucknow expressway agra", "yamuna expressway agra", "sikandra agra", "taj nagri", "आगरा"],
  meerut: ["delhi meerut expressway", "meerut bypass", "modipuram", "partapur", "meerut smart city", "मेरठ"],
  palwal: ["palwal district", "पलवल", "prithla", "पृथला", "hathin", "हथीन", "hodal", "होडल", "badoli", "badoli block", "hassanpur", "hassanpur block", "kmp expressway palwal", "delhi mumbai expressway palwal", "palwal industrial area"],
  rohtak: ["rohtak district", "sampla", "meham", "kalanaur", "rohtak bypass", "sector 1 rohtak"],
  panipat: ["panipat district", "samalkha", "israna", "madlauda", "panipat refinery", "panipat tehsil"],
  karnal: ["karnal district", "assandh", "gharaunda", "indri", "nilokheri", "karnal bypass", "sector 32 karnal"],
  sonipat: ["sonipat district", "gohana", "kharkhoda", "rai", "murthal", "kundli", "kundli manesar palwal", "kmp sonipat"],
  rewari: ["rewari district", "dharuhera", "bawal", "kosli", "bawal industrial area", "nh 48 rewari"],
  hisar: ["hissar", "हिसार"],
  mahendragarh: ["narnaul", "नारनौल"],
  nuh: ["mewat", "मेवात"],
  yamunanagar: ["yamuna nagar", "यमुनानगर"],
  charkhi_dadri: ["charkhi dadri", "चरखी दादरी"],
  bangalore: ["bengaluru", "ಬೆಂಗಳೂರು", "whitefield", "sarjapur road", "electronic city", "devanahalli", "outer ring road bengaluru", "north bangalore", "hebbal", "yelahanka", "kr puram", "tumkur road bengaluru", "aerospace park devanahalli"],
  mumbai: ["bombay", "मुंबई"],
  navi_mumbai: ["new mumbai"],
  chennai: ["madras", "चेन्नई", "omr", "old mahabalipuram road", "sholinganallur", "siruseri", "porur", "chennai peripheral ring road", "guindy", "perungudi", "velachery", "pallavaram", "sriperumbudur chennai region"],
  kolkata: ["calcutta", "कोलकाता"],
  kochi: ["cochin", "kakkanad", "infopark kochi", "edappally", "ernakulam kochi corridor", "कोच्चि"],
  trivandrum: ["thiruvananthapuram", "technopark", "kazhakootam", "attingal", "तिरुवनंतपुरम"],
  allahabad: ["prayagraj", "प्रयागराज", "इलाहाबाद"],
  varanasi: ["banaras", "काशी"],
  mysore: ["mysuru", "hebbal industrial area mysuru", "koorgalli", "mysuru bengaluru highway", "मैसूरु"],
  patna: ["पाटलिपुत्र", "patna city", "danapur", "bihta", "patna bypass", "patna ring road"],
  delhi: ["old delhi", "delhi city", "पुरानी दिल्ली", "दिल्ली", "नई दिल्ली", "नरेला", "भलस्वा", "जखीरा"],
  visakhapatnam: ["vizag", "విశాఖపట్నం"],
  vijayawada: ["bezawada", "विजयवाड़ा"],
  rajahmundry: ["rajamahendravaram", "राजमहेंद्रवरम"],
  tirupati: ["tirumala", "तिरुपति"],
  anantapur: ["anantapuramu", "अनंतपुर"],
  guwahati: ["dispur", "guwahati metropolitan", "jalukbari", "lokhra", "khanapara", "narengi", "guwahati bypass"],
  raipur: ["nava raipur", "naya raipur", "रायपुर"],
  bhilai: ["bhilai nagar", "भिलाई"],
  ahmedabad: ["amdavad", "ahmedabad metro", "अहमदाबाद", "sg highway", "sanand", "shela", "bopal", "gift city road", "shela bopal", "changodar", "asali", "dholera ahmedabad region"],
  vadodara: ["baroda", "vadodara metro", "savli", "makarpura", "maneja", "halol vadodara region", "वडोदरा"],
  gandhinagar: ["gift city", "gandhinagar capital region"],
  dholera: ["dholera sir", "dholera smart city"],
  vapi: ["vapi gidc", "vapi silvassa corridor", "pardi", "umargam"],
  jamshedpur: ["tatanagar", "जमशेदपुर"],
  ranchi: ["ranchi city", "रांची"],
  indore: ["rau", "indore super corridor", "sanwer road indore", "pithampur indore region", "indore bypass", "इंदौर"],
  bhopal: ["new bhopal", "kolar road bhopal", "mandideep bhopal region", "bairagarh", "भोपाल"],
  gwalior: ["lashkar", "morar", "gwalior bypass", "ग्वालियर"],
  jabalpur: ["vijay nagar jabalpur", "madan mahal", "jabalpur bypass", "जबलपुर"],
  ujjain: ["ujjain city", "उज्जैन"],
  mohali: ["sas nagar", "sahibzada ajit singh nagar", "aerocity mohali", "it city mohali", "kharar mohali region", "मोहाली"],
  ludhiana: ["ferozepur road ludhiana", "pakhowal road", "ludhiana bypass", "लुधियाना"],
  amritsar: ["अमृतसर"],
  coimbatore: ["kovai", "saravanampatti", "neelambur", "coimbatore bypass", "tidel park coimbatore", "कोयंबटूर"],
  tiruchirappalli: ["trichy", "திருச்சிராப்பள்ளி"],
  thoothukudi: ["tuticorin", "தூத்துக்குடி"],
  hyderabad: ["cyberabad", "secunderabad", "హైదరాబాద్", "kokapet", "gachibowli", "kondapur", "raidurg", "neopolis", "shamshabad", "hyderabad regional ring road", "narsingi", "tellapur", "financial district hyderabad", "adibatla", "bachupally", "medchal hyderabad region", "musi", "musi riverfront", "uppal", "medipally", "ghatkesar", "medchal-malkajgiri", "osman sagar", "himayat sagar", "gandhi sarovar", "bapughat", "nanakramguda"],
  warangal: ["hanamkonda", "వరంగల్"],
  kolkata: ["calcutta", "new town kolkata", "कोलकाता", "কলকাতা", "rajarhat", "salt lake", "action area new town", "kolkata east west metro"],
  mumbai: ["bombay", "mumbai metropolitan region", "mmr", "मुंबई", "bkc", "bandra kurla complex", "powai", "lower parel", "andheri east", "goregaon east", "malad west"],
  pune: ["poona", "pimpri chinchwad", "hinjewadi", "wakad", "kharadi", "पुणे", "wagholi", "pune ring road", "magarpatta", "baner", "balewadi", "ravet", "tathawade", "chakan pune region", "lohegaon", "hadapsar", "aundh", "pashan"],
  navi_mumbai: ["new mumbai", "पनवेल", "ulwe", "kharghar", "taloja", "airoli", "vashi", "navi mumbai airport"],
  thane: ["thane west", "thane east", "ठाणे", "ghodbunder road", "mira road", "bhayandar", "mumbra", "dombivli east"],
  kalyan_dombivli: ["kalyan", "dombivli", "kalyan dombivli"],
  aurangabad: ["chhatrapati sambhajinagar", "छत्रपती संभाजीनगर"],
  nagpur: ["orange city", "mihan", "butibori", "hingna", "wardha road nagpur", "nagpur outer ring road", "नागपुर"],
  nashik: ["nasik", "नाशिक"],
  jaipur: ["pink city", "jagatpura", "mansarovar extension", "ajmer road jaipur", "tonk road jaipur", "sitapura industrial area", "जयपुर"],
  bhiwadi: ["bhiwadi neemrana region", "bhiwadi alwar bypass", "khushkhera", "tapukara", "bhiwadi industrial area"],
  neemrana: ["neemrana japanese zone", "neemrana industrial area", "behror neemrana corridor", "nh 48 neemrana", "epip neemrana", "nic(m) neemrana", "majrakath neemrana", "keshwana neemrana", "ghiloth neemrana", "shahjahanpur neemrana", "नीमराना", "शाहजहांपुर नीमराना", "केशवाना नीमराना", "घिलोट नीमराना"],
  dehradun: ["doon valley", "देहरादून"],
  haridwar: ["हरिद्वार"],
  pondicherry: ["puducherry", "पुडुचेरी"]
};

// These are event-locality routes, not source defaults.  They deliberately
// outrank broader metropolitan labels when an article names the locality as
// the site of a concrete property event.
const CONCRETE_LOCALITY_CITY_ROUTES = {
  panvel: "navi_mumbai"
};

const regionalRealEstateKeywords = [
  // Marathi, Gujarati, Bengali, Tamil, Telugu, Kannada, Malayalam, Punjabi, and Odia.
  "गृहनिर्माण", "स्थावर मालमत्ता", "मालमत्ता", "प्रकल्प", "जमीन", "गुंतवणूक", "मंजुरी", "बांधकाम", "विकास",
  "મિલકત", "આવાસ", "પ્રોજેક્ટ", "જમીન", "રોકાણ", "મંજૂરી", "બાંધકામ", "વિકાસ",
  "আবাসন", "সম্পত্তি", "প্রকল্প", "জমি", "বিনিয়োগ", "অনুমোদন", "নির্মাণ", "উন্নয়ন",
  "வீடு", "நிலம்", "சொத்து", "திட்டம்", "கட்டுமானம்", "முதலீடு", "அனுமதி", "வளர்ச்சி",
  "ఇల్లు", "భూమి", "ఆస్తి", "ప్రాజెక్ట్", "నిర్మాణం", "పెట్టుబడి", "అనుమతి", "అభివృద్ధి",
  "ಮನೆ", "ಜಮೀನು", "ಆಸ್ತಿ", "ಯೋಜನೆ", "ನಿರ್ಮಾಣ", "ಹೂಡಿಕೆ", "ಅನುಮತಿ", "ಅಭಿವೃದ್ಧಿ",
  "വീട്", "ഭൂമി", "സ്വത്ത്", "പദ്ധതി", "നിർമ്മാണം", "നിക്ഷേപം", "അനുമതി", "വികസനം",
  "ਘਰ", "ਜ਼ਮੀਨ", "ਜਾਇਦਾਦ", "ਪ੍ਰੋਜੈਕਟ", "ਨਿਰਮਾਣ", "ਨਿਵੇਸ਼", "ਮਨਜ਼ੂਰੀ", "ਵਿਕਾਸ",
  "ଘର", "ଜମି", "ସମ୍ପତ୍ତି", "ପ୍ରକଳ୍ପ", "ନିର୍ମାଣ", "ନିବେଶ", "ଅନୁମୋଦନ", "ବିକାଶ"
];

const supportedIndianScriptPattern = /[\u0900-\u097F\u0980-\u09FF\u0A00-\u0A7F\u0A80-\u0AFF\u0B00-\u0B7F\u0B80-\u0BFF\u0C00-\u0C7F\u0C80-\u0CFF\u0D00-\u0D7F]/u;

function enrichCityRuleAliases(rule) {
  const codeAlias = String(rule.code || "").replaceAll("_", " ").trim().toLowerCase();
  const nameAlias = String(rule.name || "").trim().toLowerCase();
  const genericDelhiDisplayCity = rule.code === "delhi";
  const generatedAliases = [
    genericDelhiDisplayCity ? "" : codeAlias,
    genericDelhiDisplayCity ? "" : nameAlias,
    nameAlias ? `${nameAlias} city` : "",
    nameAlias ? `${nameAlias} district` : ""
  ];
  const aliases = CITY_ALIAS_OVERRIDES[rule.code] || [];
  return {
    ...rule,
    keywords: [...new Set([...(rule.keywords || []), ...generatedAliases, ...aliases].map((value) => String(value || "").trim()).filter(Boolean))]
  };
}

const allCityRules = workbookCityRules.map(enrichCityRuleAliases);
const allCityCodeSet = new Set(allCityRules.map((rule) => rule.code));
const enabledCityCodeSet = getEnabledCityCodeSet();
const cityRules = allCityRules.filter((rule) => enabledCityCodeSet.has(rule.code));

function getGeographicAliasAudit() {
  const owners = new Map();
  for (const rule of allCityRules) {
    for (const keyword of rule.keywords || []) {
      const alias = String(keyword || "").trim().toLowerCase();
      if (!alias) continue;
      const codes = owners.get(alias) || [];
      codes.push(rule.code);
      owners.set(alias, codes);
    }
  }
  return [...owners.entries()]
    .map(([alias, codes]) => ({ alias, owners: [...new Set(codes)] }))
    .filter((item) => item.owners.length > 1);
}

function getEnabledCityCodeSet() {
  const requestedCityCodes = splitDelimitedValues(env("ENABLED_CITY_CODES"))
    .map((code) => code.toLowerCase())
    .filter(Boolean);
  const adminEnabledCityCodes = Array.isArray(adminSettings.enabledCityCodes)
    ? adminSettings.enabledCityCodes.map((code) => String(code || "").trim().toLowerCase()).filter(Boolean)
    : [];
  const disabledCityCodes = new Set([
    ...(Array.isArray(adminSettings.disabledCityCodes) ? adminSettings.disabledCityCodes : []),
    ...splitDelimitedValues(env("DISABLED_CITY_CODES"))
  ].map((code) => String(code || "").trim().toLowerCase()).filter(Boolean));

  const enabled = requestedCityCodes.length > 0
    ? new Set(
      requestedCityCodes.includes("all")
        ? allCityRules.map((rule) => rule.code)
        : requestedCityCodes.filter((code) => allCityCodeSet.has(code))
    )
    : adminSettings.allCitiesEnabled === true
      ? new Set(allCityRules.map((rule) => rule.code))
      : new Set(
        adminEnabledCityCodes.length > 0
          ? adminEnabledCityCodes.filter((code) => allCityCodeSet.has(code))
          : [
            ...legacyDefaultCityCodes,
            ...(isLegacyNoidaCityEnabled() ? ["noida"] : [])
          ]
      );

  for (const code of disabledCityCodes) {
    enabled.delete(code);
  }

  return enabled;
}

function isNoidaCityEnabled() {
  return enabledCityCodeSet.has("noida");
}

function getActiveCitySources() {
  return citySourceRules
    .filter((rule) => enabledCityCodeSet.has(rule.code))
    .flatMap((rule) => rule.urls);
}

const gurugramCorridorKeywords = [
  "dwarka expressway",
  "elevated spr",
  "golf course road",
  "golf course extension road",
  "southern peripheral road",
  "spr"
];
const targetInfrastructureCorridorKeywords = [
  "dpr",
  "highway",
  "metro corridor",
  "ncrtc",
  "rapid rail",
  "regional rapid transit",
  "rrts",
  "namo bharat",
  "transit corridor"
];
const ncrCommercialOfficeKeywords = [
  "commercial leasing",
  "commercial office",
  "gross office leasing",
  "office leasing",
  "office market",
  "office space"
];
const faridabadJewarGrowthKeywords = [
  "faridabad-jewar expressway",
  "jewar airport",
  "jewar expressway",
  "noida international airport"
];
const positiveGrowthCatalystKeywords = [
  "appreciation catalyst",
  "attractive pricing",
  "boom",
  "connectivity",
  "development",
  "emerging realty hub",
  "growth",
  "विकास",
  "infra development",
  "infrastructure development",
  "infrastructure-led growth",
  "infrastructure led growth",
  "infrastructure upgrades",
  "investor",
  "investor interest",
  "premier real estate destination",
  "sector 150 gains traction",
  "poised for rapid transformation",
  "real estate market",
  "transformation"
];
const positiveCityMarketKeywords = [
  "100 mn sq ft office market",
  "built-up area expands",
  "built up area expands",
  "capital appreciation",
  "3 crore budget",
  "home buyer",
  "home-buyer",
  "city rise",
  "demand remains resilient",
  "drives ncr housing market",
  "emerging market",
  "emerging ncr realty hub",
  "emerging real estate market",
  "emerging realty hub",
  "emerges as a strong real estate destination",
  "gaining momentum",
  "growth market",
  "housing demand",
  "housing market",
  "luxury senior living hub",
  "senior living hub",
  "homebuyers are looking beyond",
  "infra development",
  "infrastructure development",
  "infrastructure inflection",
  "infrastructure-led growth",
  "infrastructure led growth",
  "investment destination",
  "investment potential",
  "investor interest",
  "premier real estate destination",
  "sector 150 gains traction",
  "largest market",
  "market momentum",
  "modern urban hub",
  "office market",
  "office milestone",
  "office stock",
  "market remains resilient",
  "property market",
  "rental yield",
  "rental yields",
  "real estate destination",
  "real estate hotspot",
  "realty destination",
  "real estate expansion",
  "real estate growth",
  "real estate hierarchy",
  "real estate market",
  "real estate rise",
  "premium housing market",
  "redefining ncr",
  "realty hub",
  "strong real estate destination"
];

const requiredPayloadFields = [
  "title",
  "description",
  "cityCode",
  "newsLink",
  "thumbnailImage",
  "postedBy",
  "createdAt",
  "postedByLogo"
];

const ncrKeywords = ["delhi ncr"];
const ncrCityCodes = isNoidaCityEnabled() ? ["gurugram", "faridabad", "noida"] : ["gurugram", "faridabad"];
const ncrDelhiCityCodes = enabledCityCodeSet.has("new_delhi") ? ["new_delhi"] : [];
const targetCityKeywords = [...cityRules.flatMap((rule) => rule.keywords), ...ncrKeywords];
const reraKeywords = ["rera", "hrera", "h-rera", "real estate regulatory authority"];
const courtKeywords = [
  "court",
  "courts",
  "hc",
  "interim",
  "restrain",
  "restrained",
  "restraining",
  "supreme court",
  "high court",
  "tribunal",
  "nclt",
  "nclat",
  "case",
  "cases",
  "litigation",
  "order",
  "judgment",
  "judgement",
  "plea",
  "petition"
];
const realEstateKeywords = [
  "affordable housing",
  "apartment",
  "appreciation",
  "approval",
  "मंजूरी",
  "builder",
  "carpet area",
  "commercial property",
  "commercial real estate",
  "leased",
  "leasing",
  "warehouse",
  "warehousing",
  "logistics park",
  "sq ft",
  "कमर्शियल रियल एस्टेट",
  "connectivity",
  "corridor",
  "developer",
  "development",
  "development authority",
  "dlf",
  "dwelling",
  "expressway",
  "एक्सप्रेसवे",
  "flat",
  "floor",
  "growth corridor",
  "highway",
  "homebuyer",
  "homebuyers",
  "housing",
  "हाउसिंग",
  "घर खरीदार",
  "होमबायर",
  "infra",
  "infrastructure",
  "इंफ्रास्ट्रक्चर",
  "बुनियादी ढांचा",
  "investment",
  "निवेश",
  "inaugurated",
  "land parcel",
  "जमीन",
  "भूमि",
  "launch",
  "लॉन्च",
  "शुरू",
  "launched",
  "launches",
  "lease",
  "luxury housing",
  "luxury homes",
  "master plan",
  "metro",
  "मेट्रो",
  "new project",
  "new project launch",
  "office space",
  "price appreciation",
  "plot",
  "possession",
  "project",
  "परियोजना",
  "प्रोजेक्ट",
  "property",
  "प्रॉपर्टी",
  "संपत्ति",
  "rapid rail",
  "real estate",
  "रियल एस्टेट",
  "रियल्टी",
  "realty",
  "redevelopment",
  "registry",
  "residential",
  "आवासीय",
  "rrts",
  "sector",
  "stamp duty",
  "township",
  "transit-oriented development"
];
const promotionalRealEstateKeywords = [
  "affordable housing",
  "appreciation",
  "approval",
  "मंजूरी",
  "approved",
  "मंजूर",
  "allotment",
  "allotments",
  "bookings",
  "customer confidence",
  "commercial property",
  "commercial real estate",
  "leased",
  "leasing",
  "warehouse",
  "warehousing",
  "logistics park",
  "sq ft",
  "कमर्शियल रियल एस्टेट",
  "completion",
  "पूरा",
  "connectivity",
  "corridor",
  "delivered",
  "delivery",
  "डिलीवरी",
  "develop",
  "developed",
  "developer",
  "development",
  "expansion",
  "expressway",
  "एक्सप्रेसवे",
  "earnings",
  "growth",
  "विकास",
  "growth corridor",
  "highway",
  "housing",
  "हाउसिंग",
  "घर खरीदार",
  "होमबायर",
  "infra",
  "infrastructure",
  "इंफ्रास्ट्रक्चर",
  "बुनियादी ढांचा",
  "inaugurated",
  "investment",
  "निवेश",
  "launch",
  "लॉन्च",
  "शुरू",
  "launched",
  "launches",
  "luxury housing",
  "luxury homes",
  "luxury living",
  "metro",
  "मेट्रो",
  "new project",
  "new project launch",
  "ncrtc",
  "premium housing",
  "premium housing market",
  "office space",
  "possession",
  "profit",
  "net profit",
  "price appreciation",
  "project",
  "परियोजना",
  "प्रोजेक्ट",
  "rapid rail",
  "real estate",
  "रियल एस्टेट",
  "रियल्टी",
  "realty",
  "redevelopment",
  "regional rapid transit",
  "residential",
  "आवासीय",
  "results",
  "revenue",
  "rrts",
  "sales",
  "township"
];
const tataRealEstateCompanyKeywords = [
  "tata housing",
  "tata realty",
  "tata realty and infrastructure",
  "tata value homes",
  "tata projects",
  "tril"
];

const realEstateCompanyKeywords = [
  "dlf",
  "dlf homes",
  "dlf ltd",
  "bptp",
  "bptp ltd",
  "gaurs",
  "gaur group",
  "gaursons",
  "gaursons india",
  "gaurs group",
  "godrej properties",
  ...tataRealEstateCompanyKeywords,
  "lodha",
  "macrotech",
  "prestige estates",
  "brigade enterprises",
  "sobha",
  "oberoi realty",
  "phoenix mills",
  "signature global",
  "anant raj",
  "eldeco",
  "ashiana housing",
  "kolte-patil",
  "mahindra lifespace",
  "m3m",
  "raymond realty",
  "smartworld",
  "elan",
  "whiteland",
  "tulip",
  "tulip group",
  "central park",
  "emaar india",
  "emaar",
  "omaxe",
  "puri constructions",
  "puri",
  "rps",
  "srs"
];
const nationalBusinessKeywords = [
  "q1",
  "q2",
  "q3",
  "q4",
  "quarter",
  "quarterly",
  "net profit",
  "profit",
  "revenue",
  "sales",
  "pre-sales",
  "presales",
  "booking",
  "bookings",
  "earnings",
  "results",
  "ipo",
  "shares",
  "stock",
  "market cap",
  "fundraise",
  "fund raising",
  "investment",
  "निवेश",
  "acquisition",
  "merger"
];
const targetRealEstateCorporateCompanies = [
  {
    code: "gurugram",
    keywords: ["dlf", "dlf homes", "dlf ltd"]
  },
  {
    code: "",
    keywords: ["bptp", "bptp ltd"]
  },
  {
    code: "",
    keywords: tataRealEstateCompanyKeywords
  },
  {
    code: "gurugram",
    keywords: [
      "m3m",
      "signature global",
      "smartworld",
      "elan",
      "whiteland",
      "tulip",
      "tulip group",
      "central park",
      "emaar india",
      "emaar"
    ]
  },
  {
    code: "noida",
    keywords: ["gaurs", "gaur group", "gaursons", "gaursons india", "gaurs group"]
  },
  {
    code: "faridabad",
    keywords: ["omaxe", "puri", "puri constructions", "rps", "srs"]
  }
];
const positiveCorporateRealEstateKeywords = [
  "chairman",
  "ceo",
  "compensation",
  "fy",
  "pay",
  "remuneration",
  "salary"
];
const leadershipBusinessConfidenceKeywords = [
  "aims to create",
  "chairman",
  "ceo",
  "managing director",
  "md",
  "growth market",
  "market expansion",
  "scouts land",
  "scouting land",
  "plans new launches",
  "plans launches",
  "launch pipeline",
  "new launches",
  "offering",
  "core growth market",
  "as important as",
  "bets big",
  "customer confidence",
  "top developer",
  "top developers"
];
const luxuryTransactionKeywords = [
  "apartment purchase",
  "apartments",
  "buys",
  "bought",
  "crore apartment",
  "luxury apartment",
  "luxury apartments",
  "premium apartment",
  "record deal",
  "transaction"
];
const gurugramLuxuryProjectKeywords = [
  "the dahlias",
  "dlf dahlias",
  "the camellias",
  "dlf camellias",
  "the arbour",
  "dlf arbour",
  "the magnolias",
  "dlf magnolias",
  "three sixty north",
  "360 north"
];
const authorityPipelineKeywords = [
  "commercial auction",
  "commercial sites",
  "demarcation",
  "development authority",
  "gnida",
  "hsvp",
  "huda",
  "mixed land use",
  "mixed-use policy",
  "new commercial sites",
  "noida authority",
  "plot scheme",
  "plot allottees",
  "project pipeline",
  "plots",
  "sector demarcation",
  "social infrastructure",
  "tod",
  "transit-oriented development",
  "yeida"
];
const connectivityCatalystKeywords = [
  "connectivity catalyst",
  "expressway",
  "एक्सप्रेसवे",
  "interchange",
  "jewar connectivity",
  "noida airport",
  "noida international airport",
  "metro corridor",
  "metro extension",
  "metro line",
  "spr",
  "southern peripheral road",
  "golf course extension road",
  "golf course road",
  "dwarka expressway",
  "elevated spr",
  "sohna road",
  "faridabad-noida-ghaziabad",
  "fng corridor"
];
const specificProjectKeywords = [
  "acquires land",
  "adds new inventory",
  "allotment",
  "allotments",
  "auction",
  "airport-linked",
  "authority hq",
  "allottees",
  "branded residences",
  "capital appreciation",
  "3 crore budget",
  "home buyer",
  "home-buyer",
  "charging stations",
  "commercial project",
  "commercial sites",
  "commercial plot",
  "commercial plots",
  "complete construction",
  "construction extension",
  "industrial project",
  "industrial projects",
  "develop land",
  "developed a residential",
  "developing a residential",
  "development project",
  "deliver all",
  "delivery by",
  "double-decker road corridor",
  "development of the year",
  "dwarka expressway",
  "elevated spr",
  "golf course extension road",
  "golf course road",
  "gurugram project",
  "group housing project",
  "flyover",
  "hand over",
  "hands over",
  "housing project",
  "land deal",
  "land auction",
  "industrial plots",
  "inaugurate noida authority hq",
  "inaugurates noida authority hq",
  "investment board",
  "investment board nod",
  "kiosks",
  "landmark high-rise development",
  "first gurugram project",
  "first faridabad project",
  "bookings worth",
  "land acquisition",
  "land parcel",
  "जमीन",
  "भूमि",
  "land rates",
  "luxury project",
  "lease",
  "leases",
  "leased",
  "leasing",
  "warehouse",
  "warehousing",
  "logistics park",
  "office space",
  "sq ft",
  "new benchmark",
  "hospitality living",
  "metro extension",
  "metro line",
  "metro corridor approval",
  "metro station",
  "outbids competitors",
  "given approval from central body",
  "mixed-use development",
  "new commercial sites",
  "new noida",
  "new project",
  "faridabad project",
  "new real estate projects",
  "noida project",
  "noida projects",
  "plot rates",
  "plot scheme",
  "plot allottees",
  "project pipeline",
  "plots off noida airport",
  "plotted township",
  "premium housing market",
  "property hotspot",
  "pumped into new real estate projects",
  "steel span",
  "possession",
  "project launch",
  "project pipeline supports",
  "road corridor",
  "project takes shape",
  "rapid rail",
  "real estate projects",
  "regional rapid transit",
  "rental yield",
  "rental yields",
  "rrts",
  "projects worth",
  "residential development",
  "residential project",
  "senior living",
  "retail destination",
  "retail hub",
  "retail project",
  "retail and f&b mix",
  "retail and f&b offerings",
  "tenant mix",
  "records",
  "records sales",
  "sector demarcation",
  "social infrastructure",
  "sports complex",
  "underpass",
  "sold out",
  "township",
  "tod",
  "transit-oriented development",
  "traffic booths",
  "ultra-luxury residences",
  "unveils homes",
  "unveils luxury",
  "unveils project",
  "unveils residential",
  "unveils township"
];
const broadNonProjectKeywords = [
  "across india",
  "all about",
  "amid global uncertainty",
  "annual report",
  "buyers should know",
  "calculator",
  "cities where",
  "company update",
  "demand to remain",
  "earnings call",
  "explained",
  "global uncertainty",
  "housing data",
  "housing demand",
  "housing market recovery",
  "india's housing",
  "india’s housing",
  "india's office leasing",
  "india’s office leasing",
  "looking to buy a home",
  "marketing spends",
  "market recovery",
  "market report",
  "markets",
  "office leasing",
  "pan india",
  "pan-india",
  "quarterly update",
  "q1 fy",
  "q2 fy",
  "q3 fy",
  "q4 fy",
  "recovery",
  "records sales",
  "retail expansion",
  "retail sector",
  "sales dip",
  "sales fall",
  "sales value",
  "sector records",
  "what buyers should know",
  "what the housing data suggests",
  "consider these four options"
];
const blockedTitleKeywords = [
  "about us",
  "admission",
  "admissions",
  "actor",
  "actress",
  "advertise",
  "air monitor",
  "air monitors",
  "commodity rate",
  "commodity rates",
  "gold price",
  "gold rate",
  "e-methanol",
  "methanol facility",
  "chemical facility",
  "silver price",
  "silver rate",
  "spotify",
  "tata play",
  "premium trial",
  "streaming date",
  "ott release",
  "appoints",
  "appointed",
  "across india",
  "aravali",
  "awards",
  "brand awareness",
  "business head",
  "built-up areas",
  "caqm",
  "careers",
  "college",
  "conference",
  "contact us",
  "digital branding",
  "education & careers",
  "ecological stress",
  "environment",
  "expo",
  "fish death",
  "fish deaths",
  "gallery",
  "global disruptions",
  "grievance",
  "grievance redressal",
  "integrated campaigns",
  "looking to buy a home",
  "login",
  "marketing spends",
  "newsletter",
  "names",
  "nationwide",
  "panel",
  "pan india",
  "pan-india",
  "pollution",
  "photo gallery",
  "photos",
  "privacy policy",
  "preity zinta",
  "register",
  "school",
  "sewage",
  "spring effect",
  "survey",
  "traffic jam",
  "subscription",
  "terms of use",
  "consider these four options",
  "ug admission",
  "video",
  "videos",
  "virtual engagement",
  "water pipeline",
  "water crunch",
  "water shortage",
  "water tanker",
  "water tankers",
  "water supply",
  "waterbody",
  "maldives",
  "webinar"
];
const nonProjectCorporateKeywords = [
  "annual general meeting",
  "agm",
  "dividend",
  "financial services",
  "home finance",
  "housing finance",
  "nbfc",
  "stake",
  "stake acquisition",
  "shareholders approve",
  "shareholder approval",
  "quarterly results"
];
const nonProjectLocalNewsKeywords = [
  "academics",
  "academic learning",
  "celebrations",
  "heritage walk",
  "higher education",
  "institute of",
  "research institute",
  "aviation academy",
  "dgca",
  "flight training",
  "flight school",
  "tourism day",
  "tourism event",
  "ugc",
  "university",
  "world tourism",
  "workshop"
];
const blockedExactTitles = [
  "bbd gurgaon",
  "commercial projects",
  "latest news",
  "online allotte payment services",
  "property / c'struction",
  "real estate news",
  "terms of use"
];
const blockedUrlParts = [
  "/about",
  "/advertise",
  "/awards",
  "/campaign",
  "/career",
  "/category/commercial",
  "/conference",
  "/contact",
  "/citizen-services",
  "/education",
  "/event",
  "/markets/gold-rate",
  "/markets/silver-rate",
  "gold-rate-in-",
  "silver-rate-in-",
  "/gallery",
  "/login",
  "/newsletter",
  "/payment",
  "/photo",
  "/photos",
  "/privacy",
  "/register",
  "/subscription",
  "/terms",
  "unauthorised-pg",
  "unauthorised-pgs",
  "unauthorized-pg",
  "unauthorized-pgs",
  "/video",
  "/videos",
  "/webinar"
];
const negativeNewsKeywords = [
  "accident",
  "accused",
  "alert",
  "arrest",
  "arrested",
  "aropi",
  "आरोपी",
  "assault",
  "attack",
  "aatmahatya",
  "आत्महत्या",
  "barred",
  "banned",
  "bankruptcy",
  "body found",
  "boycott",
  "built-up areas",
  "caqm",
  "cancel",
  "canceled",
  "cancelled",
  "cheated",
  "cheating",
  "chased",
  "collapse",
  "collapses",
  "collapsed",
  "complaint",
  "शिकायत",
  "complaints",
  "crime",
  "apradh",
  "अपराध",
  "criminal",
  "crisis",
  "crash",
  "detour",
  "debarred",
  "demolish",
  "demolished",
  "demolition",
  "diesel",
  "death",
  "maut",
  "मौत",
  "dead",
  "default",
  "defaults",
  "delay",
  "delayed",
  "delays",
  "demolition death",
  "dies",
  "died",
  "dispute",
  "disputes",
  "dues",
  "encroachment",
  "eviction",
  "fir",
  "एफआईआर",
  "fine",
  "fined",
  "fish deaths",
  "fraud",
  "dhokha",
  "धोखा",
  "धोखाधड़ी",
  "frauds",
  "grievance",
  "grievances",
  "grap",
  "genset",
  "generator",
  "harass",
  "harassed",
  "harassment",
  "hospital",
  "illegal",
  "avaidh",
  "अवैध",
  "imd",
  "injured",
  "jail",
  "killed",
  "lawsuit",
  "legal",
  "co-op court",
  "cooperative court",
  "sue",
  "sues",
  "suing",
  "litigation",
  "murder",
  "hatya",
  "हत्या",
  "notice",
  "notices",
  "penalty",
  "police",
  "पुलिस",
  "pollution",
  "powercut",
  "protest",
  "protests",
  "rain",
  "rainfall",
  "rape",
  "balatkar",
  "बलात्कार",
  "raid",
  "raided",
  "revoked",
  "scam",
  "sc-appointed",
  "sealed",
  "seized",
  "shooting",
  "sister",
  "sisters",
  "stalled",
  "stranded",
  "strike",
  "summon",
  "summoned",
  "steep hike",
  "stuck",
  "suicide",
  "suicides",
  "tax hike",
  "thunderstorm",
  "threat",
  "threaten",
  "threatened",
  "unable",
  "unpaid",
  "violation",
  "violations",
  "violence",
  "weather",
  "yellow alert",
  "yet to fully take shape",
  "worries",
  "worry"
];
const negativePhraseKeywords = [
  "accused of",
  "bear the brunt",
  "broken roads",
  "builder arrested",
  "builder suicide",
  "builder ne aatmahatya",
  "बिल्डर ने आत्महत्या",
  "market crash",
  "buyers stranded",
  "awaits buyers",
  "caqm pollution",
  "cheated homebuyers",
  "buyers object",
  "allottees challenge",
  "raise objections",
  "raising alarm",
  "unauthorized commercial",
  "tax evasion",
  "tax liability",
  "gst irregularities",
  "improper input tax credit",
  "circle rates surge",
  "construction ban",
  "construction halted",
  "construction stopped",
  "diesel bulk buying",
  "died by suicide",
  "ne aatmahatya ki",
  "ने आत्महत्या की",
  "dies by suicide",
  "director arrested",
  "eow complaint",
  "chased and harassed",
  "fraud case",
  "dhokhadhadi ka mamla",
  "धोखाधड़ी का मामला",
  "harassed by men",
  "homebuyer complaint",
  "homebuyers bear the brunt",
  "homebuyers stranded",
  "homebuyer suicide",
  "housing project halted",
  "housing project suspended",
  "in limbo",
  "notification stays in limbo",
  "notification pending",
  "imd data",
  "left in lurch",
  "lewd comments",
  "licence lapses",
  "license lapses",
  "long wait to get an auto",
  "long wait for auto",
  "last-mile connectivity issue",
  "last mile connectivity issue",
  "missing links",
  "murdered over property",
  "property vivad mein hatya",
  "प्रॉपर्टी विवाद में हत्या",
  "जमीन विवाद में हत्या",
  "not new claims",
  "payment default",
  "power backup",
  "power backup worries",
  "power outage",
  "power supply issue",
  "poor upkeep",
  "pre-sales decline",
  "pre-sales drop",
  "presales decline",
  "presales drop",
  "policy remains constrained",
  "property sales barred",
  "property tax",
  "property dispute murder",
  "zameen vivad mein hatya",
  "property dispute mein hatya",
  "property registration crisis",
  "property registration stuck",
  "project delayed",
  "project delay",
  "project halted",
  "project stalled",
  "project stuck",
  "project suspended",
  "rera complaint",
  "rera order",
  "rera penalty",
  "sc-appointed panel",
  "seal properties",
  "auction assets",
  "grap challan",
  "grap challans",
  "short circuit",
  "registry stalled",
  "registration stalled",
  "real estate agent killed",
  "real estate broker killed",
  "sales decline",
  "unchecked expansion",
  "needs focused planning",
  "not a single plot",
  "sales drop",
  "strike hits",
  "sexual harassment",
  "suicide due to property",
  "property ke karan aatmahatya",
  "प्रॉपर्टी के कारण आत्महत्या",
  "suicide over property",
  "traffic jam",
  "seven km detour",
  "water pipeline",
  "yellow alert",
  "yet to fully take shape"
];
const severeBodyNegativeKeywords = [
  "accident",
  "arrest",
  "arrested",
  "aropi",
  "आरोपी",
  "assault",
  "attack",
  "aatmahatya",
  "आत्महत्या",
  "body found",
  "cheated",
  "cheating",
  "chased",
  "collapse",
  "crime",
  "apradh",
  "अपराध",
  "criminal",
  "death",
  "maut",
  "मौत",
  "dead",
  "dies",
  "died",
  "fir",
  "एफआईआर",
  "fire",
  "fraud",
  "dhokha",
  "धोखा",
  "धोखाधड़ी",
  "harass",
  "harassed",
  "harassment",
  "injured",
  "jail",
  "killed",
  "murder",
  "hatya",
  "हत्या",
  "police",
  "पुलिस",
  "pistol",
  "rape",
  "balatkar",
  "बलात्कार",
  "scam",
  "shooting",
  "sister",
  "sisters",
  "suicide",
  "threatened",
  "violence"
];
const severeBodyNegativePhrases = [
  "builder arrested",
  "builder suicide",
  "builder ne aatmahatya",
  "बिल्डर ने आत्महत्या",
  "died by suicide",
  "ne aatmahatya ki",
  "ने आत्महत्या की",
  "dies by suicide",
  "director arrested",
  "chased and harassed",
  "fraud case",
  "dhokhadhadi ka mamla",
  "धोखाधड़ी का मामला",
  "harassed by men",
  "homebuyer suicide",
  "lewd comments",
  "murdered over property",
  "property vivad mein hatya",
  "प्रॉपर्टी विवाद में हत्या",
  "जमीन विवाद में हत्या",
  "property dispute murder",
  "zameen vivad mein hatya",
  "property dispute mein hatya",
  "real estate agent killed",
  "real estate broker killed",
  "short circuit",
  "sexual harassment",
  "suicide due to property",
  "property ke karan aatmahatya",
  "प्रॉपर्टी के कारण आत्महत्या",
  "suicide over property",
  "unauthorised pg",
  "unauthorised pgs",
  "unauthorized pg",
  "unauthorized pgs",
  "unfulfilled promises"
];
const baseOutsideCityKeywords = [
  "ahmedabad",
  "andhra",
  "bengaluru",
  "bangalore",
  "bengal",
  "bhopal",
  "bhubaneswar",
  "bihar",
  "bombay",
  "chandigarh",
  "chennai",
  "coimbatore",
  "delhi",
  "goa",
  "gujarat",
  "ghaziabad",
  "haridwar",
  "hyderabad",
  "indore",
  "jaipur",
  "kerala",
  "kolkata",
  "lucknow",
  "maharashtra",
  "mumbai",
  "new delhi",
  "noida",
  "greater noida",
  "pallikaranai",
  "patna",
  "pilkhuwa",
  "perumbakkam",
  "perungudi",
  "phuket",
  "pune",
  "rajasthan",
  "singapore",
  "tamil nadu",
  "telangana",
  "uttar pradesh"
];
const outsideCityKeywords = baseOutsideCityKeywords.filter((keyword) =>
  !isNoidaCityEnabled() || !["greater noida", "noida", "uttar pradesh"].includes(keyword)
);
const allLocationKeywords = [
  ...targetCityKeywords,
  ...outsideCityKeywords
];
const blockedSourceUrlParts = [
  "aninews.in",
  "content.magicbricks.com",
  "financialexpress.com/about/real-estate",
  "business-standard.com/search",
  "hindustantimes.com/cities/gurugram-news",
  "lokmattimes.com",
  "rprealtyplus.com",
  "99acres.com/articles",
  "timesofindia.indiatimes.com/city/gurgaon",
  "timesofindia.indiatimes.com/city/faridabad",
  "tribuneindia.com/news/haryana",
  "indianexpress.com/section/cities/delhi",
  "thehindu.com/news/cities/delhi"
];

function normalizeSourceUrl(value) {
  const raw = String(value || "").trim();
  if (!raw) return "";
  try {
    const url = new URL(raw);
    url.hash = "";
    return url.toString().replace(/\/+$/, "").toLowerCase();
  } catch {
    return raw.replace(/\/+$/, "").toLowerCase();
  }
}

const configuredSourceCityCodes = new Map();

// A small set of verified official migrations/aliases. The original URL stays
// the source identity, while the recovery URL keeps coverage alive when a
// government portal changes hostnames or a site adds/removes www.
const sourceRecoveryAliases = new Map([
  ["https://jharera.jharkhand.gov.in", ["https://jharera.jharkhand.gov.in/home"]],
  ["https://jharera.jharkhand.gov.in/home", ["https://jharera.jharkhand.gov.in"]],
  ["https://jda.rajasthan.gov.in", ["https://www.jda.rajasthan.gov.in/content/raj/udh/jda---jaipur/en/home.html"]],
  ["https://www.jda.rajasthan.gov.in/content/raj/udh/jda---jaipur/en/home.html", ["https://jda.rajasthan.gov.in"]],
  ["https://maharera.maharashtra.gov.in", ["https://maharera.mahaonline.gov.in"]],
  ["https://maharera.mahaonline.gov.in", ["https://maharera.maharashtra.gov.in"]],
  ["https://mmrda.maharashtra.gov.in/en", ["https://mmrda.maharashtra.gov.in/en/other-services/news-and-announcements", "https://mmrda.maharashtra.gov.in/en/news-and-announcements"]],
  ["https://mmrda.maharashtra.gov.in/en/news-and-announcements/archive", ["https://mmrda.maharashtra.gov.in/en/other-services/news-and-announcements", "https://mmrda.maharashtra.gov.in/en/news-and-announcements"]],
  ["https://mpmetrorail.com", ["https://www.mpmetrorail.com"]],
  ["https://www.mpmetrorail.com", ["https://mpmetrorail.com"]],
  ["https://prera.py.gov.in", ["https://rera.py.gov.in"]],
  ["https://rera.py.gov.in", ["https://prera.py.gov.in"]],
  ["https://nicdc.in", ["https://www.nicdc.in"]],
  ["https://www.nicdc.in", ["https://nicdc.in"]],
  ["https://hsiidc.org.in", ["https://www.hsiidc.org.in"]],
  ["https://www.hsiidc.org.in", ["https://hsiidc.org.in"]],
  ["https://gmada.gov.in", ["https://www.gmada.gov.in"]],
  ["https://www.gmada.gov.in", ["https://gmada.gov.in"]],
  ["https://kmda.wb.gov.in", ["https://www.kmda.wb.gov.in"]],
  ["https://www.kmda.wb.gov.in", ["https://kmda.wb.gov.in"]],
  ["https://indianrailways.gov.in", ["https://indianrailways.gov.in/railwayboard"]],
  ["https://indianrailways.gov.in/railwayboard", ["https://indianrailways.gov.in"]],
  ["https://ltmetro.com/press", ["https://www.ltmetro.com/press/"]]
  , ["https://www.ltmetro.com/press", ["https://ltmetro.com/press"]]
]);

function getSourceRecoveryAliases(sourceUrl) {
  const normalized = normalizeSourceUrl(sourceUrl);
  const configuredAliases = sourceRecoveryAliases.get(normalized) || [];
  const hostAliases = [];

  try {
    const url = new URL(sourceUrl);
    const host = url.hostname.replace(/^www\./, "");
    const pathName = url.pathname.replace(/\/+$/, "");

    // Government and RERA portals frequently publish only one hostname. A
    // speculative www variant can turn a transient portal failure into a
    // deterministic DNS failure and consume the source's recovery budget.
    // Authority migrations belong in sourceRecoveryAliases only after the
    // alternate official endpoint has been verified.
    if (url.protocol === "https:" && host !== "localhost" && host.includes(".") && !isGovernmentPortalUrl(sourceUrl)) {
      const alternateHost = url.hostname.startsWith("www.") ? host : `www.${host}`;
      const alternateUrl = new URL(url.toString());
      alternateUrl.hostname = alternateHost;
      hostAliases.push(alternateUrl.toString());
    }

    if (host === "indianexpress.com") {
      const cityMatch = pathName.match(/^\/section\/cities\/([^/]+)$/);
      if (cityMatch) {
        const citySlug = {
          baroda: "vadodara",
          bangalore: "bengaluru",
          mangaluru: "mangalore",
          "sas-nagar-mohali": "chandigarh"
        }[cityMatch[1]] || cityMatch[1];
        return [
          ...configuredAliases,
          ...hostAliases,
          `https://www.hindustantimes.com/feeds/rss/cities/${citySlug}-news/rssfeed.xml`
        ];
      }

      // A failed regional section (e.g. north-east-india/assam) must not be
      // replaced by a national feed: its stories would arrive labelled as that
      // region's source. National feeds are configured as sources of their own.
      return [...configuredAliases, ...hostAliases];
    }
  } catch {
    // The primary source URL is validated elsewhere; keep configured aliases for malformed inputs.
  }

  return [...configuredAliases, ...hostAliases];
}

function addConfiguredSourceCityCodes(sourceUrl, cityCodes = []) {
  const key = normalizeSourceUrl(sourceUrl);
  if (!key) {
    return;
  }

  const existing = configuredSourceCityCodes.get(key) || [];
  configuredSourceCityCodes.set(key, [...new Set([
    ...existing,
    ...cityCodes.map((code) => String(code || "").trim().toLowerCase()).filter((code) => enabledCityCodeSet.has(code))
  ])]);
}

for (const rule of citySourceRules) {
  for (const sourceUrl of rule.urls || []) {
    addConfiguredSourceCityCodes(sourceUrl, [rule.code]);
  }
}

for (const source of Array.isArray(adminSettings.manualSources) ? adminSettings.manualSources : []) {
  addConfiguredSourceCityCodes(source.url, Array.isArray(source.cityCodes) ? source.cityCodes : []);
}

function getConfiguredSourceCityCodes(sourceUrl) {
  return configuredSourceCityCodes.get(normalizeSourceUrl(sourceUrl)) || [];
}

// Normal ingestion must reach thinly supplied cities early in each resumable
// cycle. This is only an ordering policy: every configured source remains in
// the immutable cycle snapshot and is still attempted at most once per cycle.
function rankCoveragePriorityUrls(sourceUrls, sourceCityCodes = new Map(), explicitPriorityUrls = []) {
  const normalizedSources = [...new Map((sourceUrls || []).map((url) => [normalizeSourceUrl(url), url])).values()];
  const citySourceCounts = new Map();
  for (const source of normalizedSources) {
    for (const cityCode of sourceCityCodes.get(normalizeSourceUrl(source)) || []) {
      citySourceCounts.set(cityCode, (citySourceCounts.get(cityCode) || 0) + 1);
    }
  }
  const explicitRanks = new Map((explicitPriorityUrls || []).map((url, index) => [normalizeSourceUrl(url), index]));
  return normalizedSources
    .map((source) => {
      const key = normalizeSourceUrl(source);
      const cityCounts = (sourceCityCodes.get(key) || [])
        .map((cityCode) => citySourceCounts.get(cityCode) || Number.MAX_SAFE_INTEGER);
      return {
        source,
        explicitRank: explicitRanks.get(key) ?? Number.MAX_SAFE_INTEGER,
        // Unmapped national sources retain normal scheduler order. A mapped
        // source gets a boost only for a city with three or fewer supply paths.
        thinCityCount: cityCounts.length ? Math.min(...cityCounts) : Number.MAX_SAFE_INTEGER
      };
    })
    .sort((left, right) =>
      left.explicitRank - right.explicitRank ||
      left.thinCityCount - right.thinCityCount ||
      normalizeSourceUrl(left.source).localeCompare(normalizeSourceUrl(right.source))
    )
    .map((entry) => entry.source);
}

function getResumableSourcePriorityUrls(sourceUrls) {
  return rankCoveragePriorityUrls(
    sourceUrls,
    configuredSourceCityCodes,
    splitDelimitedValues(env("SOURCE_PRIORITY_URLS"))
  );
}

function sourceControlId(value) {
  let hash = 0;
  for (const char of String(value || "")) hash = ((hash << 5) - hash + char.charCodeAt(0)) | 0;
  return `id-${Math.abs(hash)}`.toLowerCase();
}

function sourceAllowKey(source) {
  try {
    const url = new URL(source);
    return `${url.hostname.replace(/^www\./, "")}${url.pathname.replace(/\/+$/, "")}`.toLowerCase();
  } catch {
    return "";
  }
}

function getDisabledSourceIds() {
  return new Set([
    ...(Array.isArray(adminSettings.disabledSourceIds) ? adminSettings.disabledSourceIds : []),
    ...splitDelimitedValues(env("DISABLED_SOURCE_IDS"))
  ].map((id) => String(id || "").trim().toLowerCase()).filter(Boolean));
}

function getDisabledSourceUrls() {
  return new Set([
    ...(Array.isArray(adminSettings.disabledSourceUrls) ? adminSettings.disabledSourceUrls : []),
    ...splitDelimitedValues(env("DISABLED_SOURCE_URLS"))
  ].map(normalizeSourceUrl).filter(Boolean));
}

const disabledSourceIds = getDisabledSourceIds();
const disabledSourceUrls = getDisabledSourceUrls();

function isSourceDisabledByAdmin(sourceUrl) {
  return disabledSourceIds.has(sourceControlId(sourceUrl)) || disabledSourceUrls.has(normalizeSourceUrl(sourceUrl));
}

const activeDefaultSources = [
  ...defaultSources,
  ...getActiveCitySources()
].filter((source) => !isSourceDisabledByAdmin(source));
const allowedSourceUrlParts = [...activeDefaultSources, ...getSources()]
  .map(sourceAllowKey)
  .filter(Boolean);
const monthNumbers = {
  jan: 0,
  january: 0,
  feb: 1,
  february: 1,
  mar: 2,
  march: 2,
  apr: 3,
  april: 3,
  may: 4,
  jun: 5,
  june: 5,
  jul: 6,
  july: 6,
  aug: 7,
  august: 7,
  sep: 8,
  sept: 8,
  september: 8,
  oct: 9,
  october: 9,
  nov: 10,
  november: 10,
  dec: 11,
  december: 11
};
const monthPattern = Object.keys(monthNumbers).join("|");

function env(name, fallback = "") {
  return process.env[name]?.trim() || fallback;
}

const DEFAULT_NEWS_API_URL = "https://api.propertymaster.com/api/news";
const DEFAULT_NEWS_LIST_API_URL = "https://api.propertymaster.com/api/news/list";

function getNewsApiUrl() {
  return env("APP_API_URL") || DEFAULT_NEWS_API_URL;
}

function getNewsListApiUrl() {
  return env("APP_LIST_API_URL") || env("BROKKET_NEWS_LIST_URL") || DEFAULT_NEWS_LIST_API_URL;
}

async function loadDotEnv() {
  try {
    const content = await fs.readFile(".env", "utf8");

    for (const line of content.split(/\r?\n/)) {
      const trimmed = line.trim();

      if (!trimmed || trimmed.startsWith("#") || !trimmed.includes("=")) {
        continue;
      }

      const [key, ...valueParts] = trimmed.split("=");
      const value = valueParts.join("=").trim().replace(/^["']|["']$/g, "");

      if (key && process.env[key] === undefined) {
        process.env[key] = value;
      }
    }
  } catch (error) {
    if (error.code !== "ENOENT") {
      throw error;
    }
  }
}

function readAdminSettings() {
  try {
    return JSON.parse(readFileSync(adminSettingsPath, "utf8"));
  } catch {
    return {};
  }
}

function isExperimentalManualSource(source = {}) {
  const category = String(source.category || "").trim().toLowerCase();
  const label = String(source.label || "").trim().toLowerCase();
  return category.startsWith("regional-") || /regional\s+p2/.test(label);
}

function getSources() {
  const requestedCategory = String(env("SOURCE_CATEGORY") || "").trim().toLowerCase();
  const manualSourceUrls = Array.isArray(adminSettings.manualSources)
    ? adminSettings.manualSources
      .filter((source) => source && source.enabled !== false)
      .filter((source) => {
        const mode = getRegionalSourceMode(source.url);
        if (mode === "OFF") return false;
        // Regional and other experimental sources require explicit opt-in;
        // sourceMode controls review/publish behavior after selection.
        return getBooleanEnv("ENABLE_EXPERIMENTAL_SOURCES") || !isExperimentalManualSource(source);
      })
      .filter((source) => {
        if (!requestedCategory) return true;
        const category = String(source.category || "").toLowerCase();
        const label = String(source.label || "").toLowerCase();
        const regional = category.startsWith("regional-") || /regional|hindi|marathi|gujarati|bengali|tamil|telugu|kannada|malayalam|punjabi|odia/.test(label);
        return requestedCategory === "regional" ? regional : category === requestedCategory;
      })
      .filter((source) => {
        const cityCodes = Array.isArray(source.cityCodes)
          ? source.cityCodes.map((code) => String(code || "").trim().toLowerCase()).filter(Boolean)
          : [];
        return cityCodes.length === 0 || cityCodes.some((code) => enabledCityCodeSet.has(code));
      })
      .map((source) => String(source.url || "").trim())
      .filter(Boolean)
      .filter((source) => !isSourceDisabledByAdmin(source))
    : [];

  const sources = [
    ...manualSourceUrls,
    ...splitDelimitedValues(env("MANUAL_SOURCE_URLS")).filter((source) => !isSourceDisabledByAdmin(source))
  ];
  const priority = splitDelimitedValues(env("SOURCE_PRIORITY_URLS"));
  if (!priority.length) return sources;
  const prioritySet = new Set(priority.map((source) => normalizeSourceUrl(source)));
  return [
    ...priority.filter((source) => sources.some((candidate) => normalizeSourceUrl(candidate) === normalizeSourceUrl(source))),
    ...sources.filter((source) => !prioritySet.has(normalizeSourceUrl(source)))
  ];
}

function splitDelimitedValues(value) {
  return value
    .split(/[\n,;]+/)
    .map((item) => item.trim())
    .filter(Boolean);
}

function getSourceUrls() {
  const sourceUrls = splitDelimitedValues(env("SOURCE_URLS"));

  if (sourceUrls.length > 0) {
    return [...new Set(sourceUrls.filter((source) => !isSourceDisabledByAdmin(source)))];
  }

  const requestedCategory = String(env("SOURCE_CATEGORY") || "").trim();
  const defaults = requestedCategory ? [] : activeDefaultSources;
  return [...new Set([...defaults, ...getSources()])];
}

function getExtraArticleUrls() {
  return splitDelimitedValues(env("EXTRA_ARTICLE_URLS"));
}

function getTargetCityCodeFilter() {
  const allowedCityCodes = new Set(cityRules.map((rule) => rule.code));
  return new Set(
    splitDelimitedValues(env("TARGET_CITY_CODES"))
      .map((cityCode) => cityCode.toLowerCase())
      .filter((cityCode) => allowedCityCodes.has(cityCode))
  );
}

function isAllowedExtraArticleUrl(articleUrl) {
  const normalized = articleUrl.toLowerCase();

  if (blockedSourceUrlParts.some((part) => normalized.includes(part))) {
    return false;
  }

  try {
    const url = new URL(articleUrl);
    return ["http:", "https:"].includes(url.protocol);
  } catch {
    return false;
  }
}

function isAllowedSource(source) {
  if (!source || isSourceDisabledByAdmin(source)) {
    return false;
  }

  try {
    const url = new URL(source);
    return ["http:", "https:"].includes(url.protocol);
  } catch {
    return false;
  }
}

function isLikelyFeedUrl(sourceUrl) {
  try {
    const url = new URL(sourceUrl);
    const pathName = url.pathname.toLowerCase();
    const query = url.search.toLowerCase();

    return (
      pathName.endsWith(".xml") ||
      pathName.endsWith(".rss") ||
      pathName.endsWith(".atom") ||
      /(^|\/)(rss|rssfeeds|feed|feeds|atom)(\/|$)/i.test(pathName) ||
      /[?&](output|format)=(rss|xml|atom)\b/i.test(query)
    );
  } catch {
    return false;
  }
}

function getFeedFallbackPageUrl(sourceUrl) {
  try {
    const url = new URL(sourceUrl);
    const original = url.toString();
    const pathName = url.pathname;
    const cleanedPath = pathName
      .replace(/\/(feed|feeds|rss|atom)\/?$/i, "/")
      .replace(/\/rssfeed\.xml$/i, "/")
      .replace(/\/(rss|atom)\.xml$/i, "/");

    if (cleanedPath !== pathName) {
      url.pathname = cleanedPath;
      url.search = "";
      url.hash = "";
      const cleaned = url.toString();
      return cleaned === original ? "" : cleaned;
    }

    return "";
  } catch {
    return "";
  }
}

function getPositiveIntegerEnv(name, fallback) {
  const value = Number.parseInt(env(name, String(fallback)), 10);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

function getNonNegativeIntegerEnv(name, fallback = 0) {
  const value = Number.parseInt(env(name, String(fallback)), 10);
  return Number.isFinite(value) && value >= 0 ? value : fallback;
}

function getMaxItemsPerSource() {
  if (getBooleanEnv("BACKFILL_EXHAUSTIVE") && hasBackfillDateRange(getBackfillDateRange())) {
    return Number.MAX_SAFE_INTEGER;
  }
  return getPositiveIntegerEnv("MAX_ITEMS_PER_SOURCE", 300);
}

function getMaxPagesPerSource() {
  if (getBooleanEnv("BACKFILL_EXHAUSTIVE") && hasBackfillDateRange(getBackfillDateRange())) {
    // Zero means discover pagination until the source stops yielding new links.
    // The normal scheduler keeps its conservative five-page ceiling below.
    return 0;
  }
  return Math.min(getPositiveIntegerEnv("MAX_PAGES_PER_SOURCE", 5), 5);
}

function getMaxItemsPerRun() {
  if (getBooleanEnv("BACKFILL_EXHAUSTIVE") && hasBackfillDateRange(getBackfillDateRange())) {
    return Number.MAX_SAFE_INTEGER;
  }
  return getPositiveIntegerEnv("MAX_ITEMS_PER_RUN", 30);
}

function getBuildVersion() {
  return env("BUILD_VERSION", "local-dev");
}

function getCommitSha() {
  return env("GITHUB_SHA", "");
}

function getSourceStrategyName() {
  return env(
    "SOURCE_STRATEGY",
    getBooleanEnv("USE_RESUMABLE_SOURCE_SCHEDULER")
      ? "resumable-source-cycle"
      : getBooleanEnv("AUTO_SOURCE_BATCH")
        ? "rotating-source-batch"
        : "full-source-coverage"
  );
}

function applySourceBatch(sourceUrls) {
  const offset = getNonNegativeIntegerEnv("SOURCE_OFFSET", 0);
  const limit = Number.parseInt(env("SOURCE_LIMIT", "0"), 10);
  const safeLimit = Number.isFinite(limit) && limit > 0 ? limit : 0;

  if (offset !== 0 || safeLimit !== 0) {
    return sourceUrls.slice(offset, safeLimit > 0 ? offset + safeLimit : undefined);
  }

  if (!getBooleanEnv("AUTO_SOURCE_BATCH")) {
    return sourceUrls;
  }

  const batchCount = Math.min(getPositiveIntegerEnv("SOURCE_BATCH_COUNT", 1), 24);
  if (batchCount <= 1) {
    return sourceUrls;
  }

  const explicitIndex = Number.parseInt(env("SOURCE_BATCH_INDEX", ""), 10);
  const timeSlotIndex = getAutomaticSourceBatchIndex(Date.now(), batchCount);
  const batchIndex = Number.isFinite(explicitIndex) && explicitIndex >= 0
    ? explicitIndex % batchCount
    : timeSlotIndex % batchCount;
  const batchedSources = sourceUrls.filter((_, index) => index % batchCount === batchIndex);

  console.log(
    `Auto source batch: processing batch ${batchIndex + 1}/${batchCount} with ${batchedSources.length} of ${sourceUrls.length} sources.`
  );

  return batchedSources;
}

function getAutomaticSourceBatchIndex(timestampMs = Date.now(), batchCount = 1) {
  const intervalMinutes = Math.max(1, getPositiveIntegerEnv("SOURCE_BATCH_INTERVAL_MINUTES", 60));
  return Math.floor(Number(timestampMs) / (intervalMinutes * 60 * 1000)) % Math.max(1, batchCount);
}

function getSourceConcurrency() {
  return Math.min(getPositiveIntegerEnv("SOURCE_CONCURRENCY", 20), 20);
}

function getBackfillSourceConcurrency() {
  return Math.min(getPositiveIntegerEnv("BACKFILL_SOURCE_CONCURRENCY", 4), 4);
}

function getBackfillDetailBatchLimit() {
  return Math.min(getPositiveIntegerEnv("MAX_BACKFILL_DETAIL_BATCH", 16), 64);
}

function isExhaustiveBackfill(options = {}) {
  // The main runner keeps the historical source-fetch telemetry label for
  // parity with normal ingestion. Backfill mode is determined by its explicit
  // date/exhaustive contract, not by that display label.
  return getBooleanEnv("BACKFILL_EXHAUSTIVE") && hasBackfillDateRange(getBackfillDateRange());
}

function backfillFrontierKey(value = "") {
  return crypto.createHash("sha256").update(normalizeArticleUrlForDedupe(value) || String(value)).digest("hex");
}

function createBackfillDetailFrontier(sourceUrl, options = {}) {
  if (!isExhaustiveBackfill(options)) return null;
  const sourceKey = backfillFrontierKey(sourceUrl);
  const root = path.join(stateDir, "backfill-frontier", sourceKey);
  const identityDir = path.join(root, "identities");
  const terminalDir = path.join(root, "terminal");
  const pendingPath = path.join(root, "pending.jsonl");
  const checkpointPath = path.join(root, "checkpoint.json");
  const inProgressPath = path.join(root, "in-progress.json");
  mkdirSync(identityDir, { recursive: true });
  mkdirSync(terminalDir, { recursive: true });

  const readJsonLines = (filePath) => {
    if (!existsSync(filePath)) return [];
    return readFileSync(filePath, "utf8").split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line));
  };
  const writeJsonLines = (filePath, rows) => {
    const temporaryPath = `${filePath}.tmp-${process.pid}`;
    writeFileSync(temporaryPath, rows.length ? `${rows.map((row) => JSON.stringify(row)).join("\n")}\n` : "");
    renameSync(temporaryPath, filePath);
  };
  const identityPath = (link) => path.join(identityDir, `${backfillFrontierKey(link)}.json`);
  const terminalPath = (link) => path.join(terminalDir, `${backfillFrontierKey(link)}.json`);
  const checkpoint = existsSync(checkpointPath) ? JSON.parse(readFileSync(checkpointPath, "utf8")) : { batchNumber: 0, listingCursor: 0, detailsDiscovered: 0, detailsCompleted: 0 };
  const recovered = existsSync(inProgressPath) ? readJsonLines(inProgressPath) : [];
  if (recovered.length) {
    writeJsonLines(pendingPath, [...recovered, ...readJsonLines(pendingPath)]);
    writeFileSync(inProgressPath, "");
  }
  let pending = readJsonLines(pendingPath);
  let maxPending = pending.length;

  const persistCheckpoint = (fields = {}) => {
    Object.assign(checkpoint, fields, { updatedAt: new Date().toISOString() });
    writeJsonFileSync(checkpointPath, checkpoint);
  };
  const enqueue = (candidate) => {
    const identity = identityPath(candidate.link);
    if (existsSync(identity) || existsSync(terminalPath(candidate.link))) return false;
    writeFileSync(identity, JSON.stringify({ sourceUrl, canonicalUrl: normalizeArticleUrlForDedupe(candidate.link), stableId: stableId(candidate) }));
    appendFileSync(pendingPath, `${JSON.stringify(candidate)}\n`);
    pending.push(candidate);
    maxPending = Math.max(maxPending, pending.length);
    checkpoint.detailsDiscovered += 1;
    persistCheckpoint({ listingCursor: checkpoint.listingCursor, detailsDiscovered: checkpoint.detailsDiscovered });
    return true;
  };
  const takeBatch = (limit) => {
    const batch = pending.splice(0, limit);
    writeJsonLines(pendingPath, pending);
    writeJsonLines(inProgressPath, batch);
    return batch;
  };
  const completeBatch = (batch, results, fields = {}) => {
    for (const [index, candidate] of batch.entries()) {
      const result = results[index];
      writeFileSync(terminalPath(candidate.link), JSON.stringify({
        sourceUrl,
        canonicalUrl: normalizeArticleUrlForDedupe(candidate.link),
        stableId: result?.id || stableId(candidate),
        state: "TERMINAL",
        title: result?.title || candidate.title,
        publishedAt: result?.publishedAt || candidate.publishedAt || null
      }));
    }
    writeFileSync(inProgressPath, "");
    checkpoint.detailsCompleted += batch.length;
    checkpoint.batchNumber += 1;
    persistCheckpoint(fields);
  };
  return {
    checkpoint,
    enqueue,
    takeBatch,
    completeBatch,
    pendingCount: () => pending.length,
    maxPending: () => maxPending,
    paths: { root, pendingPath, checkpointPath, identityDir, terminalDir }
  };
}

function writeJsonFileSync(filePath, value) {
  const temporaryPath = `${filePath}.tmp-${process.pid}`;
  writeFileSync(temporaryPath, JSON.stringify(value, null, 2));
  renameSync(temporaryPath, filePath);
}

function backfillStreamArticleKey(article) {
  return `${article.id || stableId(article)}|${article.cityCode || ""}`;
}

function createBackfillTerminalStream() {
  const root = path.join(stateDir, "backfill-terminal");
  const identityDir = path.join(root, "identities");
  const recordsPath = path.join(root, "records.jsonl");
  mkdirSync(identityDir, { recursive: true });
  const identityPath = (article) => path.join(identityDir, `${backfillFrontierKey(backfillStreamArticleKey(article))}.json`);
  const project = (article, reasons, decision) => ({
    schemaVersion: 2,
    id: article.id || stableId(article),
    title: String(article.title || "").slice(0, 500),
    description: String(article.description || "").slice(0, 1200),
    articleText: String(article.articleText || "").slice(0, 12000),
    newsLink: article.newsLink || "",
    sourceUrl: article.sourceUrl || "",
    detailUrl: article.detailUrl || "",
    listingUrl: article.listingUrl || "",
    documentUrl: article.documentUrl || "",
    documentEvidenceUrl: article.documentEvidenceUrl || "",
    thumbnailImage: article.thumbnailImage || "",
    postedBy: article.postedBy || "",
    postedByLogo: article.postedByLogo || "",
    sourceName: article.sourceName || article.postedBy || "",
    source: article.source || "",
    publishedAt: article.publishedAt || article.createdAt || null,
    createdAt: article.createdAt || article.publishedAt || null,
    cityCode: article.cityCode || "",
    cityCodes: Array.isArray(article.cityCodes) ? article.cityCodes.slice(0, 8) : [],
    language: article.language || "",
    languageScript: article.languageScript || "",
    fullArticleRead: article.fullArticleRead === true,
    articleReadAttempted: article.articleReadAttempted === true,
    authoritativeContent: article.authoritativeContent === true,
    officialDocumentRead: article.officialDocumentRead === true,
    directDocumentVerified: article.directDocumentVerified === true,
    extractionMethod: article.extractionMethod || "",
    thumbnailExtractionMethod: article.thumbnailExtractionMethod || "",
    ocr: article.ocr || null,
    regionalSource: article.regionalSource === true,
    sourceMode: article.sourceMode || "",
    authorityEventType: article.authorityEventType || "",
    authorityJurisdiction: article.authorityJurisdiction || "",
    cityConfidence: article.cityConfidence || "",
    sharedCityArticle: article.sharedCityArticle === true,
    decision,
    reasons: reasons.slice(0, 12),
    canonicalUrl: normalizeArticleUrlForDedupe(article.newsLink || "")
  });
  return {
    append(article, reasons, decision) {
      const identity = identityPath(article);
      if (existsSync(identity)) return null;
      const record = project(article, reasons, decision);
      writeFileSync(identity, JSON.stringify({ id: record.id, canonicalUrl: record.canonicalUrl, cityCode: record.cityCode }));
      appendFileSync(recordsPath, `${JSON.stringify(record)}\n`);
      return record;
    },
    readRecords() {
      if (!existsSync(recordsPath)) return [];
      return readFileSync(recordsPath, "utf8").split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line));
    },
    paths: { root, recordsPath, identityDir }
  };
}

function getArticleMetadataConcurrency() {
  return Math.min(getPositiveIntegerEnv("ARTICLE_METADATA_CONCURRENCY", 10), 10);
}

function getFetchTimeoutMs() {
  return Math.min(getPositiveIntegerEnv("FETCH_TIMEOUT_MS", 20000), 30000);
}

function getArticleMetadataTimeoutMs() {
  return Math.min(getPositiveIntegerEnv("ARTICLE_METADATA_TIMEOUT_MS", 12000), 30000);
}

function getSourceTimeoutMs() {
  return Math.min(getPositiveIntegerEnv("SOURCE_FETCH_TIMEOUT_MS", 90000), 90000);
}

function getSourceRetryAttempts() {
  return Math.min(getPositiveIntegerEnv("SOURCE_RETRY_ATTEMPTS", 4), 4);
}

function isReraAuthoritySource(sourceUrl) {
  try {
    const host = new URL(sourceUrl).hostname.replace(/^www\./, "").toLowerCase();
    return host.includes("rera") && (host.endsWith(".gov.in") || host.endsWith("mahaonline.gov.in"));
  } catch {
    return false;
  }
}

function getSourceAttemptTimeoutMs(sourceUrl, remainingMs, timeoutMsOverride = getSourceTimeoutMs()) {
  // RERA portals frequently fail before a 90-second request expires. Reserve
  // bounded slices so all four configured attempts can actually occur.
  const perAttemptLimit = isReraAuthoritySource(sourceUrl) ? 20_000 : timeoutMsOverride;
  return Math.max(1, Math.min(perAttemptLimit, timeoutMsOverride, remainingMs));
}

function getSourceCleanupReserveMs() {
  return Math.max(30_000, getPositiveIntegerEnv("SOURCE_CLEANUP_RESERVE_MS", 180_000));
}

function getSourceMinimumSafeStartWindowMs() {
  return Math.max(250, getPositiveIntegerEnv("SOURCE_MINIMUM_SAFE_START_WINDOW_MS", 1_000));
}

function createBudgetExhaustedError(message = "source budget exhausted") {
  return Object.assign(new Error(message), { sourceStatus: "BUDGET_EXHAUSTED" });
}

function createSourceExecutionTimeoutError(message = "source execution deadline reached") {
  return Object.assign(new Error(message), { sourceStatus: "SOURCE_EXECUTION_TIMEOUT" });
}

function isSourceExecutionTimeout(error) {
  return error?.sourceStatus === "SOURCE_EXECUTION_TIMEOUT";
}

function isBudgetAborted(signal) {
  return Boolean(signal?.aborted);
}

function throwIfSourceBudgetExhausted(options = {}) {
  if (isBudgetAborted(options.signal)) {
    throw createBudgetExhaustedError("global source budget exhausted");
  }

  if (options.deadlineAt && options.deadlineAt - Date.now() <= getSourceMinimumSafeStartWindowMs()) {
    if (options.executionStarted === true) {
      throw createSourceExecutionTimeoutError("source execution deadline reached before next operation");
    }
    throw createBudgetExhaustedError("source budget exhausted before operation");
  }
}

async function waitForSourceRetry(delayMs, signal) {
  if (signal?.aborted) {
    throw createBudgetExhaustedError("global source budget exhausted during retry delay");
  }

  await new Promise((resolve, reject) => {
    let timer;
    const abortHandler = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abortHandler);
      reject(createBudgetExhaustedError("global source budget exhausted during retry delay"));
    };

    const finish = () => {
      signal?.removeEventListener("abort", abortHandler);
      resolve();
    };

    timer = setTimeout(finish, delayMs);
    timer.unref?.();
    signal?.addEventListener("abort", abortHandler, { once: true });
  });
}

function getRegionalSourceMode(sourceUrl) {
  const source = (Array.isArray(adminSettings.manualSources) ? adminSettings.manualSources : [])
    .find((item) => normalizeSourceUrl(item?.url) === normalizeSourceUrl(sourceUrl));
  const configured = String(source?.sourceMode || "").trim().toUpperCase();
  if (["AUTO_PUBLISH", "ACTIVE_FOR_REVIEW", "OFF"].includes(configured)) return configured;
  // Experimental sources are opt-in at discovery time, but a qualifying
  // article must use the same deterministic publish gates as every other
  // source. Editorial review remains available through an explicit
  // sourceMode: ACTIVE_FOR_REVIEW configuration.
  return "AUTO_PUBLISH";
}

function isRegionalSource(sourceUrl) {
  const source = (Array.isArray(adminSettings.manualSources) ? adminSettings.manualSources : [])
    .find((item) => normalizeSourceUrl(item?.url) === normalizeSourceUrl(sourceUrl));
  return isExperimentalManualSource(source || {});
}

function isGovernmentPortalUrl(sourceUrl = "") {
  try {
    const host = new URL(sourceUrl).hostname.replace(/^www\./, "");
    return /(?:^|\.)gov\.in$/i.test(host) || /rera|jharera|hprera|ukrera/i.test(host);
  } catch {
    return false;
  }
}

function getFetchTimeoutForUrl(sourceUrl = "") {
  return isGovernmentPortalUrl(sourceUrl)
    ? Math.min(Math.max(getFetchTimeoutMs(), 25000), 30000)
    : getFetchTimeoutMs();
}

function isRetryableSourceError(error) {
  const message = String(error?.message || error || "");
  if (/\bHTTP\s+(400|401|404|405|406|410|415|422)\b/i.test(message)) return false;
  if (/unsupported|malformed|invalid\s+(url|endpoint)|permanent/i.test(message)) return false;
  // 429 means "slow down": asking again at once only prolongs the block.
  if (/\bHTTP\s+429\b/i.test(message)) return false;
  return /\bHTTP\s+(408|425|5\d\d)\b|timeout|timed?\s*out|fetch failed|network|reset|econn|tls|socket|aborted/i.test(message);
}

function getDefaultLookbackDays() {
  return getPositiveIntegerEnv("DEFAULT_LOOKBACK_DAYS", 20);
}

const RUN_MODE = Object.freeze({
  NORMAL_CURRENT: "NORMAL_CURRENT",
  BACKFILL: "BACKFILL"
});

function getBooleanEnv(name, fallback = false) {
  const value = env(name);

  if (!value) {
    return fallback;
  }

  return ["1", "true", "yes", "y", "on"].includes(value.toLowerCase());
}

function parseDateBoundary(value, endOfDay = false) {
  const input = env(value);

  if (!input) {
    return null;
  }

  const normalized = /^\d{4}-\d{2}-\d{2}$/.test(input)
    ? `${input}T${endOfDay ? "23:59:59.999" : "00:00:00.000"}Z`
    : input;
  const date = new Date(normalized);

  if (Number.isNaN(date.getTime())) {
    throw new Error(`${value} must be a valid date or ISO timestamp.`);
  }

  return date;
}

function hasExplicitBackfillInputs() {
  return Boolean(String(env("BACKFILL_FROM") || "").trim() || String(env("BACKFILL_TO") || "").trim());
}

function getRunMode() {
  const requested = String(env("RUN_MODE") || "").trim().toUpperCase();
  const explicitBackfill = hasExplicitBackfillInputs();

  if (requested === RUN_MODE.NORMAL_CURRENT || requested === "NORMAL") {
    return RUN_MODE.NORMAL_CURRENT;
  }

  if (requested === RUN_MODE.BACKFILL || getBooleanEnv("BACKFILL_MODE") || explicitBackfill) {
    return RUN_MODE.BACKFILL;
  }

  if (!requested) {
    return RUN_MODE.NORMAL_CURRENT;
  }

  throw new Error(`Unsupported RUN_MODE: ${requested}. Use NORMAL_CURRENT or BACKFILL.`);
}

function getBackfillDateRange() {
  let from = parseDateBoundary("BACKFILL_FROM");
  let to = parseDateBoundary("BACKFILL_TO", true);

  if (from && to && from > to) {
    throw new Error("BACKFILL_FROM must be before or equal to BACKFILL_TO.");
  }

  return { from, to };
}

function getCurrentNewsFreshnessRange(now = new Date()) {
  const to = new Date(now);
  const from = new Date(to.getTime() - getDefaultLookbackDays() * 24 * 60 * 60 * 1000);
  return { from, to };
}

function assertRunModeContract(runMode, backfillDateRange) {
  const hasRange = hasBackfillDateRange(backfillDateRange);
  const explicitBackfill = hasExplicitBackfillInputs();

  if (runMode === RUN_MODE.NORMAL_CURRENT && (hasRange || explicitBackfill || getBooleanEnv("BACKFILL_MODE"))) {
    throw new Error("NORMAL_MODE_HISTORICAL_RANGE_FORBIDDEN");
  }

  if (runMode === RUN_MODE.BACKFILL && !hasRange) {
    throw new Error("BACKFILL_MODE_REQUIRES_EXPLICIT_DATE_RANGE");
  }
}

function getArticleDate(article) {
  const value =
    toIsoDate(article.publishedAt) ||
    toIsoDate(article.createdAt);

  return value ? new Date(value) : null;
}

function isWithinBackfillDateRange(article, dateRange) {
  if (!dateRange.from && !dateRange.to) {
    return true;
  }

  const articleDate = getArticleDate(article);

  if (!articleDate) {
    return false;
  }

  return (!dateRange.from || articleDate >= dateRange.from) && (!dateRange.to || articleDate <= dateRange.to);
}

function hasBackfillDateRange(dateRange) {
  return Boolean(dateRange.from || dateRange.to);
}

function formatArticleDate(article) {
  const articleDate = getArticleDate(article);
  return articleDate ? articleDate.toISOString().slice(0, 10) : "unknown-date";
}

function logDateExcludedPublishableArticles(articles, dateRange, filterSentIds, skipTitleSet) {
  if (!getBooleanEnv("DATE_EXCLUDED_AUDIT", false) || !hasBackfillDateRange(dateRange)) {
    return;
  }

  const dateExcludedArticles = uniqueByDedupeIds(
    articles
      .filter((article) => !isWithinBackfillDateRange(article, dateRange))
      .filter((article) => !shouldSkipTitle(article, skipTitleSet))
      .filter((article) => isPublishableArticle(article, filterSentIds))
      .sort((a, b) => new Date(b.publishedAt || b.createdAt || 0) - new Date(a.publishedAt || a.createdAt || 0))
  ).slice(0, 25);

  if (dateExcludedArticles.length === 0) {
    return;
  }

  console.log(`Date-excluded publishable articles: ${dateExcludedArticles.length} clean articles outside backfill window.`);
  for (const article of dateExcludedArticles) {
    console.log(
      `Date-excluded publishable (${article.cityCode || "no-city"}, ${formatArticleDate(article)}): ${article.title} | ${
        article.newsLink || ""
      }`
    );
  }
}

function isTargetLookingArticle(article) {
  const primaryAndUrl = `${getArticlePrimaryText(article)} ${getArticleUrlText(article)}`;
  const hasTargetCityAndRealEstateSignal =
    hasWholeWordKeyword(primaryAndUrl, targetCityKeywords) &&
    (
      hasKeyword(primaryAndUrl, realEstateKeywords) ||
      hasKeyword(primaryAndUrl, promotionalRealEstateKeywords) ||
      hasKeyword(primaryAndUrl, realEstateCompanyKeywords)
    );

  return (
    hasTargetCityAndRealEstateSignal ||
    hasKeyword(primaryAndUrl, realEstateCompanyKeywords) ||
    hasKeyword(primaryAndUrl, authorityPipelineKeywords) ||
    hasKeyword(primaryAndUrl, connectivityCatalystKeywords) ||
    hasKeyword(primaryAndUrl, gurugramLuxuryProjectKeywords)
  );
}

function isActionableMissedNewsCandidate(article, reasons) {
  const hasOutsideConflict = reasons.some((reason) =>
    [
      "filter 7: outside region in title/description",
      "filter 8: outside-city conflict"
    ].includes(reason)
  );
  const primaryAndUrl = `${getArticlePrimaryText(article)} ${getArticleUrlText(article)}`;
  const hasStrongTargetCompanyContext =
    Boolean(article.cityCode) &&
    hasTargetRegionInPrimaryText(article) &&
    hasKeyword(primaryAndUrl, realEstateCompanyKeywords);
  const articleType = classifyArticle(article);
  const hasMappedDeveloperContext =
    Boolean(getTargetRealEstateCorporateCompany(article)) &&
    getCorporateCompanyCityCodes(article).length > 0 &&
    hasKeyword(primaryAndUrl, ["real estate", "realty", "developer", "project", "launch", "land", "market"]);
  const hasAuditTargetContext =
    Boolean(article.cityCode) ||
    (articleType !== "unclassified" && hasMappedDeveloperContext);

  if (
    !hasAuditTargetContext ||
    !isTargetLookingArticle(article) ||
    isBlockedArticle(article) ||
    hasDisallowedLanguage(article) ||
    isNegativeNews(article) ||
    (hasOutsideConflict && !hasStrongTargetCompanyContext)
  ) {
    return false;
  }

  if (articleType !== "unclassified" && articleType !== "reject_negative") {
    return true;
  }

  return (
    reasons.some((reason) =>
      [
        "filter 4: not positive target real-estate/project news",
        "filter 5: no allowed city match",
        "filter 6: target region missing or weak",
        "filter 9: no specific project/development signal",
        "filter 10: broad market/company update, not city project news"
      ].includes(reason)
    ) &&
    !hasOutsideConflict
  );
}

function collectMissedNewsAudit(articles, filterSentIds, skipTitleSet) {
  const missedCandidates = [];
  const seenTitles = new Set();

  for (const article of articles) {
    if (!article.title || shouldSkipTitle(article, skipTitleSet)) {
      continue;
    }

    const reasons = getRejectionReasons(article, filterSentIds)
      .filter((reason) => reason !== "filter 13: already sent");

    if (reasons.length === 0 || !isActionableMissedNewsCandidate(article, reasons)) {
      continue;
    }

    const normalizedTitle = normalizeTitle(article.title);

    if (seenTitles.has(normalizedTitle)) {
      continue;
    }

    seenTitles.add(normalizedTitle);
    missedCandidates.push({ article, reasons });
  }

  return missedCandidates;
}

function logMissedNewsAudit(missedCandidates, limit = 20) {
  if (!getBooleanEnv("MISSED_NEWS_AUDIT", false) || missedCandidates.length === 0) {
    return;
  }

  if (missedCandidates.length === 0) {
    return;
  }

  console.log(`Missed-news audit: ${missedCandidates.length} target-looking rejected articles.`);

  for (const { article, reasons } of missedCandidates.slice(0, limit)) {
    console.log(
      `Missed-news audit candidate (${classifyArticle(article)}, ${article.cityCode || "no-city"}): ${
        article.title
      } | ${reasons.join("; ")} | ${article.newsLink || ""}`
    );
  }
}

function getArticleFinalState(article, reasons = [], context = {}) {
  if (context.finalState) return context.finalState;
  if (context.publishError) return "PUBLISH_FAILED";
  if (reasons.some((reason) => reason.includes("duplicate") || reason.includes("already reposted"))) return "DUPLICATE";
  if (reasons.some((reason) => reason.includes("no allowed city"))) return "CITY_UNMAPPED";
  if (reasons.some((reason) => reason.includes("outside-city"))) return "OUTSIDE_CITY";
  if (reasons.some((reason) => reason.includes("outside region"))) return "OUTSIDE_REGION";
  if (reasons.some((reason) => reason.includes("negative"))) return "REJECTED_NEGATIVE";
  if (reasons.some((reason) => reason.includes("no specific project"))) return "REJECTED_NO_PROJECT_SIGNAL";
  if (reasons.some((reason) => reason.includes("not positive"))) return "REJECTED_RELEVANCE";
  if (article.articleReadAttempted && article.fullArticleRead !== true && article.articleReadError) return "ARTICLE_EXTRACTION_FAILED";
  if (reasons.some((reason) => reason.startsWith("filter "))) return "REJECTED";
  if (reasons.some((reason) => reason.startsWith("review:"))) return "REVIEW";
  return context.candidate ? "CANDIDATE" : "REVIEW";
}

function getArticleTrace(article, reasons = [], context = {}) {
  const sourceUrl = article.sourceUrl || "";
  const articleUrl = article.newsLink || article.url || "";
  const sourceTrace = article.sourceTrace || {};
  const primaryText = `${article.title || ""} ${article.description || ""}`.trim();
  const locationTerms = [...new Set((primaryText.match(/[A-Za-z][A-Za-z -]{2,40}/g) || [])
    .filter((term) => /city|district|sector|road|highway|expressway|airport|metro|authority|township|corridor/i.test(term)))];

  return {
    sourceId: article.sourceId || stableId(sourceUrl || articleUrl),
    sourceName: article.sourceName || article.postedBy || "",
    sourceMode: article.sourceMode || "AUTO_PUBLISH",
    regionalSource: article.regionalSource === true,
    sourceType: sourceTrace.sourceType || (isLikelyFeedUrl(sourceUrl) ? "RSS_OR_ATOM" : "HTML_OR_SPECIALIZED"),
    configuredUrl: sourceTrace.configuredUrl || sourceUrl,
    actualFetchedUrl: sourceTrace.actualFetchedUrl || sourceUrl,
    listingUrl: article.listingUrl || sourceTrace.listingUrl || sourceUrl,
    articleUrl,
    canonicalUrl: article.canonicalUrl || articleUrl,
    discoveryTimestamp: article.fetchedAt || "",
    publicationDate: article.publishedAt || "",
    publicationDateExtractionMethod: article.publicationDateExtractionMethod || "not-captured",
    sourceFetchResult: sourceTrace.fetchResult || "success",
    httpStatus: sourceTrace.httpStatus || "not-captured",
    redirectChain: sourceTrace.redirectChain || [],
    attemptNumber: sourceTrace.attempts || "not-captured",
    fallbackUsed: sourceTrace.recovered === true,
    fetchDurationMs: sourceTrace.fetchDurationMs || "not-captured",
    articleLinkDiscoveryMethod: article.articleLinkDiscoveryMethod || (isLikelyFeedUrl(sourceUrl) ? "RSS_OR_ATOM" : "HTML_GENERIC_EXTRACTOR"),
    listingExtraction: article.listingExtraction || "not-captured",
    fullArticleFetch: article.articleReadAttempted ? (article.fullArticleRead ? "success" : "failed") : "not-attempted",
    articleExtractionMethod: article.articleExtractionMethod || (article.articleReadAttempted ? "HTML_CONTENT_EXTRACTOR" : "not-captured"),
    articleTextLength: (article.articleText || "").length,
    readability: article.fullArticleRead === true ? "readable" : article.articleReadAttempted ? "insufficient-or-failed" : "not-attempted",
    language: article.language || "not-captured",
    languageScript: article.languageScript || "not-captured",
    languageConfidence: Number(article.languageConfidence || 0),
    languageDetectionMethod: article.languageDetectionMethod || "not-captured",
    thumbnail: article.thumbnailImage ? "found" : "not-found",
    thumbnailExtractionMethod: article.thumbnailImage ? (article.thumbnailExtractionMethod || "metadata-or-fallback") : "not-captured",
    relevance: context.relevance || (reasons.some((reason) => reason.includes("not positive")) ? "rejected" : "not-captured"),
    relevanceReason: context.relevanceReason || "not-captured",
    negativeContent: context.negativeContent || (reasons.some((reason) => reason.includes("negative")) ? "detected" : "not-captured"),
    negativeEvidence: context.negativeEvidence || "not-captured",
    projectSignal: context.projectSignal || "not-captured",
    projectSignalEvidence: context.projectSignalEvidence || "not-captured",
    locationsDetected: article.detectedLocations || locationTerms,
    locationEvidence: article.locationEvidence || primaryText.slice(0, 500),
    aliasMatched: article.aliasMatched || [],
    districtMatched: article.districtMatched || [],
    localityMatched: article.localityMatched || [],
    sectorMatched: article.sectorMatched || [],
    authorityMatched: article.authorityMatched || [],
    corridorMatched: article.corridorMatched || [],
    cityCodes: article.cityCode ? [article.cityCode] : [],
    cityRoutingEvidence: article.cityRoutingEvidence || "not-captured",
    cityConfidence: article.cityConfidence || (article.cityCode ? "mapped" : "unmapped"),
    evidenceReviewReason: getArticleEvidenceReviewReason(article),
    multiCityValidation: article.multiCityValidation || "SINGLE_CITY",
    suppressedCityCodes: article.suppressedCityCodes || [],
    duplicateResult: context.duplicateResult || "not-captured",
    duplicateEvidence: context.duplicateEvidence || "not-captured",
    finalState: getArticleFinalState(article, reasons, context),
    finalReason: context.finalReason || reasons.join("; ") || "candidate passed filters",
    publishAttempt: context.publishAttempt || "not-attempted",
    publishResult: context.publishResult || "not-attempted"
  };
}

function reportArticle(article, context = {}) {
  const reasons = context.reasons || [];
  const decisionPassed = reasons.length === 0;
  return {
    title: article.title || "",
    description: (article.description || "").slice(0, 500),
    cityCode: article.cityCode || "",
    classification: classifyArticle(article),
    publishedAt: article.publishedAt || "",
    newsLink: article.newsLink || "",
    postedBy: article.postedBy || "",
    sourceName: article.sourceName || article.postedBy || "",
    sourceUrl: article.sourceUrl || "",
    fullArticleRead: article.fullArticleRead === true,
    articleReadAttempted: article.articleReadAttempted === true,
    authoritativeContent: article.authoritativeContent === true,
    articleReadError: article.articleReadError || "",
    articleTextExcerpt: (article.articleText || "").slice(0, 1200),
    decisionEvidence: {
      passed: decisionPassed,
      reasons,
      articleTextLength: (article.articleText || "").length,
      fullArticleRead: article.fullArticleRead === true,
      cityCode: article.cityCode || "",
      dedupeIds: articleDedupeIds(article)
    },
    trace: getArticleTrace(article, reasons, context)
  };
}

function mapToObject(map) {
  return Object.fromEntries([...map.entries()].sort((a, b) => a[0].localeCompare(b[0])));
}

function articleReportKey(article) {
  return [article.cityCode || "", article.newsLink || "", normalizeTitle(article.title || "")].join("|");
}

function buildRunAnalytics(expandedArticles, readyArticles, postedArticles, skipTitleSet, sentIds, getReasons = null) {
  const readyKeys = new Set(readyArticles.map(articleReportKey));
  const postedKeys = new Set(postedArticles.map(articleReportKey));
  const byCity = new Map();
  const rejectedArticles = [];
  const needsReviewArticles = [];
  const rejectionAuditLimit = Math.max(0, Number(process.env.REJECTION_AUDIT_LIMIT || 5000));
  let rejectedArticleTotal = 0;

  for (const article of expandedArticles) {
    const cityCode = article.cityCode || "unknown";
    const row = byCity.get(cityCode) || {
      cityCode,
      expanded: 0,
      readyToPost: 0,
      posted: 0,
      rejected: 0,
      rejectionReasons: {}
    };

    row.expanded += 1;
    const key = articleReportKey(article);

    if (readyKeys.has(key)) {
      row.readyToPost += 1;
    }

    if (postedKeys.has(key)) {
      row.posted += 1;
    }

    const reasons = getReasons
      ? getReasons(article)
      : shouldSkipTitle(article, skipTitleSet)
        ? ["manual skip: title already reposted"]
        : getRejectionReasons(article, sentIds);

    if (reasons.length > 0) {
      row.rejected += 1;
      rejectedArticleTotal += 1;
      for (const reason of reasons) {
        row.rejectionReasons[reason] = (row.rejectionReasons[reason] || 0) + 1;
      }
      const qualityDecision = localQualityJudge(article);
      if ((article.sourceMode === "ACTIVE_FOR_REVIEW" || needsLocalQualityReview(article) || isFullArticleReviewRequired(article)) &&
          !reasons.includes("editor: rejected") && needsReviewArticles.length < (failedRuleCount(reasons) <= 2 ? 1000 : 300)) {
        needsReviewArticles.push({
          article: reportArticle(article, { reasons }),
          reasons,
          decision: qualityDecision
        });
      }
      if (rejectedArticles.length < rejectionAuditLimit) {
        rejectedArticles.push({ article: reportArticle(article, { reasons }), reasons });
      }
    }

    byCity.set(cityCode, row);
  }

  // Keep the most borderline stories, not whichever happened to come first.
  needsReviewArticles.sort((a, b) => failedRuleCount(a.reasons) - failedRuleCount(b.reasons));
  needsReviewArticles.splice(300);

  const cityBreakdown = [...byCity.values()].sort((a, b) =>
    (b.readyToPost + b.posted + b.rejected + b.expanded) - (a.readyToPost + a.posted + a.rejected + a.expanded)
  );

  const coverageRows = new Map(cityBreakdown.map((row) => [row.cityCode, row]));
  const coverageAlerts = cityRules
    .map((rule) => coverageRows.get(rule.code) || { cityCode: rule.code, expanded: 0, readyToPost: 0, posted: 0, rejected: 0 })
    .filter((row) => row.expanded === 0 || (row.readyToPost + row.posted === 0 && row.rejected > 0))
    .map((row) => ({
      cityCode: row.cityCode,
      severity: row.expanded === 0 ? "warning" : "review",
      reason: row.expanded === 0 ? "no articles reached this city" : "all fetched articles were rejected",
      expanded: row.expanded,
      readyToPost: row.readyToPost,
      posted: row.posted,
      rejected: row.rejected
    }));

  return {
    readyToPostCount: readyArticles.length,
    rejectedArticleCount: rejectedArticleTotal,
    needsReviewCount: needsReviewArticles.length,
    cityBreakdown,
    coverageAlerts,
    rejectedArticles,
    needsReviewArticles
  };
}

function buildRegionalMetrics(expandedArticles, getReasons) {
  const regional = expandedArticles.filter((article) => article.regionalSource === true);
  const modeCounts = { AUTO_PUBLISH: 0, ACTIVE_FOR_REVIEW: 0, OFF: 0 };
  for (const article of regional) modeCounts[article.sourceMode || "AUTO_PUBLISH"] = (modeCounts[article.sourceMode || "AUTO_PUBLISH"] || 0) + 1;
  const languages = [...new Set(regional.map((article) => String(article.language || "").trim()).filter(Boolean))];
  const rows = regional.map((article) => ({ article, reasons: getReasons(article) }));
  const hardReject = rows.filter(({ reasons }) => reasons.some((reason) => reason.startsWith("filter "))).length;
  const review = rows.filter(({ reasons }) => reasons.some((reason) => reason.startsWith("review:"))).length;
  const wouldAutoPublish = rows.filter(({ article, reasons }) => article.sourceMode !== "OFF" && reasons.length === 0).length;
  const relevanceRejectPattern = /^filter 4:|POSITIVE_INFRASTRUCTURE_WITHOUT_SUFFICIENT_REAL_ESTATE_NEXUS|^filter 9:|^filter 10:|^filter 14:|^filter 17:/i;
  const adverseRejectPattern = /^filter 3:/i;
  const geoRejectPattern = /^filter (5|6|7|8|16):|^review: (?:NO_SUPPORTED_EVENT_CITY|ambiguous multi-city geo evidence|uncertain event geography)/i;
  return {
    configured: modeCounts,
    attempted: 0,
    linksDiscovered: 0,
    articlesExtracted: regional.length,
    languagesObserved: languages,
    current: regional.length,
    relevantSafe: rows.filter(({ reasons }) => !reasons.some((reason) => relevanceRejectPattern.test(reason) || adverseRejectPattern.test(reason))).length,
    hardRejected: hardReject,
    geoValid: rows.filter(({ article, reasons }) => Boolean(article.cityCode) && !reasons.some((reason) => geoRejectPattern.test(reason))).length,
    geoUncertain: rows.filter(({ article, reasons }) => !article.cityCode || reasons.some((reason) => geoRejectPattern.test(reason))).length,
    review,
    wouldAutoPublish,
    published: 0
  };
}

function incrementFunnelCounter(row, key, amount = 1) {
  row[key] = (row[key] || 0) + amount;
}

function createFunnelRow(key) {
  return {
    key,
    sourceSelected: 0,
    attempted: 0,
    success: 0,
    discovered: 0,
    articleAttempted: 0,
    readable: 0,
    dateValid: 0,
    relevancePass: 0,
    negativeReject: 0,
    offtopicReject: 0,
    insufficientReject: 0,
    genericInfraReject: 0,
    geoReview: 0,
    manualReview: 0,
    apiFailure: 0,
    linksDiscovered: 0,
    articleFetchAttempted: 0,
    articleFetchSuccess: 0,
    fullArticleReadable: 0,
    reliableDate: 0,
    fresh: 0,
    relevance: 0,
    negative: 0,
    offTopic: 0,
    insufficient: 0,
    genericInfrastructure: 0,
    geoValid: 0,
    geoUncertain: 0,
    review: 0,
    duplicate: 0,
    candidate: 0,
    published: 0
  };
}

function funnelDimensionKey(article, dimension) {
  if (dimension === "city") return article.cityCode || "unknown";
  if (dimension === "source") return article.sourceUrl || article.sourceName || "unknown";
  if (dimension === "language") return article.language || "not-captured";
  if (dimension === "contentType") return article.sourceTrace?.sourceType || (isLikelyFeedUrl(article.sourceUrl || "") ? "RSS_OR_ATOM" : "HTML_OR_SPECIALIZED");
  return "unknown";
}

function applyArticleFunnelOutcome(row, article, reasons, readyKeys, postedKeys, includeDiscovery = true) {
  if (includeDiscovery) {
    incrementFunnelCounter(row, "discovered");
    incrementFunnelCounter(row, "linksDiscovered");
    if (article.articleReadAttempted) {
      incrementFunnelCounter(row, "articleAttempted");
      incrementFunnelCounter(row, "articleFetchAttempted");
    }
    if (article.fullArticleRead === true) {
      incrementFunnelCounter(row, "readable");
      incrementFunnelCounter(row, "articleFetchSuccess");
    }
  }
  if (article.fullArticleRead === true && (article.articleText || "").length > 0) incrementFunnelCounter(row, "fullArticleReadable");
  if (article.publishedAt) {
    incrementFunnelCounter(row, "dateValid");
    incrementFunnelCounter(row, "reliableDate");
    incrementFunnelCounter(row, "fresh");
  }
  if (article.cityCode) incrementFunnelCounter(row, "geoValid");
  else {
    incrementFunnelCounter(row, "geoReview");
    incrementFunnelCounter(row, "geoUncertain");
  }
  const relevanceRejected = reasons.some((reason) =>
    /^filter 4:|POSITIVE_INFRASTRUCTURE_WITHOUT_SUFFICIENT_REAL_ESTATE_NEXUS|^filter 9:|^filter 10:|^filter 14:|^filter 17:/i.test(reason)
  );
  const negativeRejected = reasons.some((reason) => /^filter 3:/i.test(reason));
  const offtopicRejected = reasons.some((reason) => /^filter 4:|^filter 7:|^filter 8:/i.test(reason));
  const insufficientRejected = reasons.some((reason) => /^review:|^filter (11|12|15):/i.test(reason));
  const genericInfrastructureRejected = reasons.some((reason) => /infrastructure|real_estate_nexus/i.test(reason));
  if (!relevanceRejected) {
    incrementFunnelCounter(row, "relevancePass");
    incrementFunnelCounter(row, "relevance");
  }
  if (negativeRejected) {
    incrementFunnelCounter(row, "negativeReject");
    incrementFunnelCounter(row, "negative");
  }
  if (offtopicRejected) {
    incrementFunnelCounter(row, "offtopicReject");
    incrementFunnelCounter(row, "offTopic");
  }
  if (insufficientRejected) {
    incrementFunnelCounter(row, "insufficientReject");
    incrementFunnelCounter(row, "insufficient");
  }
  if (genericInfrastructureRejected) {
    incrementFunnelCounter(row, "genericInfraReject");
    incrementFunnelCounter(row, "genericInfrastructure");
  }
  if (reasons.some((reason) => /^review:/i.test(reason))) {
    incrementFunnelCounter(row, "manualReview");
    incrementFunnelCounter(row, "review");
  }
  if (reasons.some((reason) => /duplicate|already sent|already reposted/i.test(reason))) incrementFunnelCounter(row, "duplicate");
  if (readyKeys.has(articleReportKey(article))) incrementFunnelCounter(row, "candidate");
  if (postedKeys.has(articleReportKey(article))) incrementFunnelCounter(row, "published");
}

function buildFunnelTelemetry({ allSelectedSources, selectedSources, sourceResults, failedSources, expandedArticles, readyArticles, postedArticles, apiFailures = [], getReasons }) {
  const readyKeys = new Set(readyArticles.map(articleReportKey));
  const postedKeys = new Set(postedArticles.map(articleReportKey));
  const dimensions = { city: new Map(), source: new Map(), language: new Map(), contentType: new Map() };
  const totals = createFunnelRow("TOTAL");
  const ensure = (dimension, key) => {
    if (!dimensions[dimension].has(key)) dimensions[dimension].set(key, createFunnelRow(key));
    return dimensions[dimension].get(key);
  };

  for (const source of allSelectedSources || []) {
    const row = ensure("source", source);
    incrementFunnelCounter(row, "sourceSelected");
    if ((selectedSources || []).includes(source)) incrementFunnelCounter(row, "attempted");
  }

  for (const result of sourceResults || []) {
    const row = ensure("source", result.source);
    if (!result.error) incrementFunnelCounter(row, "success");
    const articleCount = Number(result.articleCount ?? result.articles?.length ?? 0);
    const articleAttemptCount = Number(result.articleAttemptCount ?? result.articles?.filter((article) => article.articleReadAttempted).length ?? 0);
    const readableArticleCount = Number(result.readableArticleCount ?? result.articles?.filter((article) => article.fullArticleRead === true).length ?? 0);
    if (articleCount) incrementFunnelCounter(row, "linksDiscovered", articleCount);
    if (articleAttemptCount) incrementFunnelCounter(row, "articleFetchAttempted", articleAttemptCount);
    if (readableArticleCount) incrementFunnelCounter(row, "articleFetchSuccess", readableArticleCount);
  }

  for (const failed of failedSources || []) {
    const row = ensure("source", failed.source);
    row.failure = row.failure || {};
    incrementFunnelCounter(row.failure, failed.status || "failed");
  }

  for (const article of expandedArticles || []) {
    const reasons = getReasons(article);
    applyArticleFunnelOutcome(totals, article, reasons, readyKeys, postedKeys);
    for (const dimension of Object.keys(dimensions)) {
      applyArticleFunnelOutcome(ensure(dimension, funnelDimensionKey(article, dimension)), article, reasons, readyKeys, postedKeys, dimension !== "source");
    }
  }
  totals.apiFailure = Array.isArray(apiFailures) ? apiFailures.length : Number(apiFailures || 0);

  const sameEventGroups = new Map();
  for (const article of expandedArticles || []) {
    const normalized = normalizeTitle(article.title || "");
    if (!article.cityCode || normalized.length < 24) continue;
    const key = `${article.cityCode}|${normalized}`;
    const group = sameEventGroups.get(key) || [];
    group.push({ cityCode: article.cityCode, title: article.title || "", newsLink: article.newsLink || "", sourceUrl: article.sourceUrl || "" });
    sameEventGroups.set(key, group);
  }

  return {
    version: 1,
    semantics: "Explicit stage counters are current-run observations: discovered, articleAttempted, readable, dateValid, fresh, relevancePass, negativeReject, offtopicReject, insufficientReject, genericInfraReject, geoValid, geoReview, duplicate, candidate, manualReview, published, apiFailure. Possible same-event groups are telemetry only and never suppress publication.",
    totals,
    dimensions: Object.fromEntries(Object.entries(dimensions).map(([name, rows]) => [name, [...rows.values()].sort((a, b) => a.key.localeCompare(b.key))])),
    possibleSameEventGroups: [...sameEventGroups.entries()]
      .filter(([, group]) => group.length > 1)
      .slice(0, 500)
      .map(([key, articles]) => ({ key, count: articles.length, articles }))
  };
}
function safeReportFileName(date = new Date()) {
  return `news-run-${date.toISOString().replace(/[:.]/g, "-")}`;
}

async function writeRunReport(report) {
  await fs.mkdir(runReportsDir, { recursive: true });
  const fileName = safeReportFileName();
  const jsonPath = path.join(runReportsDir, `${fileName}.json`);
  const markdownPath = path.join(runReportsDir, `${fileName}.md`);
  const fetchedTotal = report.sources.reduce((sum, source) => sum + source.count, 0);
  const markdownLines = [
    "# News Run Report",
    "",
    `- Mode: ${report.mode}`,
    `- Build version: ${report.buildVersion || "unknown"}`,
    `- Commit: ${report.commitSha || "local"}`,
    `- Source strategy: ${report.sourceStrategy || "default"}`,
    `- Window: ${report.window.from || "beginning"} to ${report.window.to || "now"}`,
    `- Allowed sources: ${report.allSelectedSourceCount ?? report.sourceCount ?? report.sources.length}`,
    `- Selected sources: ${report.selectedSourceCount ?? report.sourceCount ?? report.sources.length}`,
    `- Sources fetched: ${report.sources.length}`,
    `- Items fetched: ${fetchedTotal}`,
    `- Source failures: ${report.failures.length}`,
    `- New candidates: ${report.candidates.length}`,
    `- Posted: ${report.posted.length}`,
    `- Dry run: ${report.dryRun}`,
    "",
    "## Skipped By Reason",
    ...Object.entries(report.skippedByReason).map(([reason, count]) => `- ${reason}: ${count}`),
    "",
    "## Needs Full-Article Review",
    ...(report.needsReviewArticles?.length
      ? report.needsReviewArticles.map((item) =>
          `- [${item.article.cityCode || "no-city"}] ${item.article.title} | ${item.reasons.join("; ")} | ${item.article.articleReadError || "manual review required"} | ${item.article.newsLink || ""}`
        )
      : ["- None"]),
    "",
    "## Failed Sources",
    ...(report.failures.length
      ? report.failures.map((failure) => `- ${failure.source}: ${failure.error}`)
      : ["- None"]),
    "",
    "## Posted Or Dry-Run Candidates",
    ...(report.posted.length
      ? report.posted.map((article) => `- [${article.cityCode}] ${article.title} | ${article.newsLink}`)
      : report.candidates.map((article) => `- [${article.cityCode}] ${article.title} | ${article.newsLink}`)),
    "",
    "## Missed-News Candidates",
    ...(report.missedCandidates.length
      ? report.missedCandidates.map(
          (item) => `- [${item.article.cityCode || "no-city"}] ${item.article.title} | ${item.reasons.join("; ")} | ${item.article.newsLink || ""}`
        )
      : ["- None"])
  ];

  await fs.writeFile(jsonPath, JSON.stringify(report, null, 2));
  await fs.writeFile(markdownPath, `${markdownLines.join("\n")}\n`);
  console.log(`Run report written: ${jsonPath}`);
  console.log(`Run report written: ${markdownPath}`);
}

function getSourcePageUrls(sourceUrl) {
  const maxPages = getMaxPagesPerSource();

  if (maxPages <= 1) {
    return [sourceUrl];
  }

  try {
    const url = new URL(sourceUrl);
    const normalizedPath = url.pathname.replace(/\/+$/, "");

    if (url.hostname === "realty.economictimes.indiatimes.com" && normalizedPath.startsWith("/tag/")) {
      return Array.from({ length: maxPages }, (_, index) => {
        if (index === 0) {
          return sourceUrl;
        }

        const pageUrl = new URL(sourceUrl);
        pageUrl.pathname = `${normalizedPath}/${index + 1}`;
        return pageUrl.toString();
      });
    }

    if (url.hostname === "www.hindustantimes.com" && ["/real-estate", "/cities/noida-news"].includes(normalizedPath)) {
      return Array.from({ length: maxPages }, (_, index) => {
        if (index === 0) {
          return sourceUrl;
        }

        const pageUrl = new URL(sourceUrl);
        pageUrl.pathname = `${normalizedPath}/page-${index + 1}`;
        return pageUrl.toString();
      });
    }

    if (url.hostname === "www.hindustantimes.com" && normalizedPath.startsWith("/topic/")) {
      return Array.from({ length: maxPages }, (_, index) => {
        if (index === 0) {
          return sourceUrl;
        }

        const pageUrl = new URL(sourceUrl);
        pageUrl.pathname = `${normalizedPath}/page-${index + 1}`;
        return pageUrl.toString();
      });
    }

    if (url.hostname === "indianexpress.com" && normalizedPath.startsWith("/about/")) {
      return Array.from({ length: maxPages }, (_, index) => {
        if (index === 0) {
          return sourceUrl;
        }

        const pageUrl = new URL(sourceUrl);
        pageUrl.pathname = `${normalizedPath}/page/${index + 1}/`.replace(/\/{2,}/g, "/");
        return pageUrl.toString();
      });
    }

    const wordpressPagedHosts = new Set([
      "torbitrealty.com",
      "realtynmore.com",
      "realtynxt.com",
      "www.track2realty.track2media.com",
      "propnewstime.com"
    ]);

    if (wordpressPagedHosts.has(url.hostname)) {
      return Array.from({ length: maxPages }, (_, index) => {
        if (index === 0) {
          return sourceUrl;
        }

        const pageUrl = new URL(sourceUrl);
        pageUrl.pathname = `${normalizedPath || ""}/page/${index + 1}/`.replace(/\/{2,}/g, "/");
        return pageUrl.toString();
      });
    }
  } catch {
    return [sourceUrl];
  }

  return [sourceUrl];
}

function getPaginatedSourcePageUrl(sourceUrl, pageIndex) {
  if (pageIndex <= 0) return sourceUrl;

  try {
    const url = new URL(sourceUrl);
    const normalizedPath = url.pathname.replace(/\/+$/, "");
    const pageNumber = pageIndex + 1;

    if (url.hostname === "realty.economictimes.indiatimes.com" && normalizedPath.startsWith("/tag/")) {
      url.pathname = `${normalizedPath}/${pageNumber}`;
      return url.toString();
    }

    if (url.hostname === "www.hindustantimes.com" &&
      (["/real-estate", "/cities/noida-news"].includes(normalizedPath) || normalizedPath.startsWith("/topic/"))) {
      url.pathname = `${normalizedPath}/page-${pageNumber}`;
      return url.toString();
    }

    if (url.hostname === "indianexpress.com" && normalizedPath.startsWith("/about/")) {
      url.pathname = `${normalizedPath}/page/${pageNumber}/`.replace(/\/{2,}/g, "/");
      return url.toString();
    }

    const wordpressPagedHosts = new Set([
      "torbitrealty.com",
      "realtynmore.com",
      "realtynxt.com",
      "www.track2realty.track2media.com",
      "propnewstime.com"
    ]);

    if (wordpressPagedHosts.has(url.hostname)) {
      url.pathname = `${normalizedPath || ""}/page/${pageNumber}/`.replace(/\/{2,}/g, "/");
      return url.toString();
    }
  } catch {
    return null;
  }

  return null;
}

function isHsvpSource(sourceUrl) {
  try {
    return new URL(sourceUrl).hostname.replace(/^www\./, "") === "hsvphry.org.in";
  } catch {
    return false;
  }
}

function isBptpMediaSource(sourceUrl) {
  try {
    const url = new URL(sourceUrl);
    return url.hostname.replace(/^www\./, "") === "bptp.com" && url.pathname.replace(/\/+$/, "") === "/media";
  } catch {
    return false;
  }
}

function isOfficialDeveloperMediaSource(sourceUrl) {
  try {
    const url = new URL(sourceUrl);
    const host = url.hostname.replace(/^www\./, "");
    const pathName = url.pathname.replace(/\/+$/, "") || "/";

    return (
      (host === "dlf.in" && pathName === "/media") ||
      (host === "m3mindia.com" && pathName === "/media") ||
      (host === "smartworlddevelopers.com" && pathName === "/media") ||
      (host === "signatureglobal.in" && pathName === "/") ||
      (host === "centralpark.in" && pathName === "/media.php")
    );
  } catch {
    return false;
  }
}

function getSkipTitleSet() {
  return new Set(
    env("SKIP_TITLES")
      .split(/\r?\n|\|\|/g)
      .map((title) => normalizeTitle(title))
      .filter(Boolean)
  );
}

function shouldSkipTitle(article, skipTitleSet) {
  return skipTitleSet.size > 0 && skipTitleSet.has(normalizeTitle(article.title));
}

async function mapWithConcurrency(items, limit, mapper) {
  const results = new Array(items.length);
  let index = 0;

  async function worker() {
    while (index < items.length) {
      const currentIndex = index;
      index += 1;
      results[currentIndex] = await mapper(items[currentIndex], currentIndex);
    }
  }

  const workerCount = Math.min(limit, items.length);
  await Promise.all(Array.from({ length: workerCount }, () => worker()));

  return results;
}

async function fetchWithTimeout(url, options = {}, timeoutMs = getFetchTimeoutMs()) {
  throwIfSourceBudgetExhausted(options);
  const remainingMs = options.deadlineAt ? options.deadlineAt - Date.now() : timeoutMs;
  const effectiveTimeoutMs = Math.min(timeoutMs, remainingMs);
  if (effectiveTimeoutMs <= getSourceMinimumSafeStartWindowMs()) {
    throw createBudgetExhaustedError("source budget exhausted before network request");
  }
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), effectiveTimeoutMs);
  const externalSignal = options.signal;
  const signal = externalSignal && typeof AbortSignal !== "undefined" && AbortSignal.any
    ? AbortSignal.any([controller.signal, externalSignal])
    : controller.signal;

  if (externalSignal && !AbortSignal.any) {
    if (externalSignal.aborted) controller.abort();
    else externalSignal.addEventListener("abort", () => controller.abort(), { once: true });
  }

  try {
    void options.telemetry?.emit("SOURCE_STAGE", {
      sourceId: sourceTelemetryId(options.sourceUrl || url),
      sourceUrl: options.sourceUrl || url,
      stage: "network-request"
    });
    return await fetch(url, {
      ...options,
      signal
    });
  } finally {
    clearTimeout(timeout);
  }
}

async function readResponseBodyWithTimeout(response, mode = "text", options = {}) {
  throwIfSourceBudgetExhausted(options);
  const configuredTimeoutMs = Math.min(getPositiveIntegerEnv("FETCH_TIMEOUT_MS", 20000), 30000);
  const remainingMs = options.deadlineAt ? options.deadlineAt - Date.now() : configuredTimeoutMs;
  const timeoutMs = Math.min(configuredTimeoutMs, remainingMs);
  if (timeoutMs <= getSourceMinimumSafeStartWindowMs()) {
    throw createBudgetExhaustedError("source budget exhausted before response body read");
  }
  const reader = response.body?.getReader();
  void options.telemetry?.emit("SOURCE_STAGE", {
    sourceId: sourceTelemetryId(options.sourceUrl || response.url),
    sourceUrl: options.sourceUrl || response.url,
    stage: mode === "arrayBuffer" ? "document-body-read" : "response-body-read"
  });
  // Keep HTML ingestion bounded before a large document reaches synchronous
  // parsers such as cheerio. Some authority portals serve oversized pages
  // with bundled scripts and media metadata; those pages must fail as an
  // external-source problem instead of starving the other source workers.
  const maxBytes = getResponseBodyMaxBytes(response.url || options.sourceUrl || "", mode);
  const readBody = reader
    ? (async () => {
      const chunks = [];
      let totalBytes = 0;

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;

        totalBytes += value.byteLength;
        if (totalBytes > maxBytes) {
          await reader.cancel();
          throw new Error(`response body exceeded ${maxBytes} bytes`);
        }
        chunks.push(value);
      }

      const combined = new Uint8Array(totalBytes);
      let offset = 0;
      for (const chunk of chunks) {
        combined.set(chunk, offset);
        offset += chunk.byteLength;
      }

      return mode === "arrayBuffer" ? combined.buffer : new TextDecoder().decode(combined);
    })()
    : (mode === "arrayBuffer" ? response.arrayBuffer() : response.text());
  let timeout;
  let abortHandler;

  const cancelBody = () => {
    try {
      const cancellation = reader?.cancel() || response.body?.cancel();
      cancellation?.catch(() => {});
      return cancellation;
    } catch {
      return undefined;
    }
  };

  const timeoutPromise = new Promise((_, reject) => {
    timeout = setTimeout(() => {
      cancelBody();
      reject(new Error(`response body timed out after ${timeoutMs}ms`));
    }, timeoutMs);
  });

  let abortPromise;

  if (options.signal) {
    abortPromise = new Promise((_, reject) => {
      abortHandler = () => {
        cancelBody();
        reject(new Error("response body aborted"));
      };
    });
    if (options.signal.aborted) {
      abortHandler();
    } else {
      options.signal.addEventListener("abort", abortHandler, { once: true });
    }
  }

  try {
    return await Promise.race([readBody, timeoutPromise, abortPromise].filter(Boolean));
  } finally {
    clearTimeout(timeout);
    if (abortHandler) {
      options.signal.removeEventListener("abort", abortHandler);
    }
  }
}

function getResponseBodyMaxBytes(sourceUrl = "", mode = "text") {
  if (mode === "arrayBuffer") return 20 * 1024 * 1024;

  try {
    const host = new URL(sourceUrl).hostname.toLowerCase().replace(/^www\./, "");
    if (host === "rera.wb.gov.in") return 1 * 1024 * 1024;
    // BPTP's verified Next.js media listing is currently about 6 MB and is
    // parsed by a dedicated, bounded adapter. Keep this exception scoped so
    // generic HTML sources retain the 4 MB anti-starvation protection.
    if (host === "bptp.com") return 8 * 1024 * 1024;
  } catch {
    // Keep the general bound when the response URL is unavailable or invalid.
  }

  return 4 * 1024 * 1024;
}

function formatDuration(ms) {
  if (ms < 1000) {
    return `${ms}ms`;
  }

  return `${(ms / 1000).toFixed(1)}s`;
}

function stableId(article) {
  const value = [
    article.newsLink,
    article.url,
    article.title,
    article.postedBy,
    article.source,
    article.cityCode
  ]
    .filter(Boolean)
    .join("|")
    .toLowerCase();

  return crypto.createHash("sha256").update(value).digest("hex");
}

function normalizeTitle(value = "") {
  return value
    .normalize("NFKC")
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function normalizeArticleUrlForDedupe(rawUrl = "") {
  if (!rawUrl) return "";

  try {
    const url = new URL(rawUrl);
    url.protocol = "https:";
    url.hostname = url.hostname.toLowerCase().replace(/^www\./, "").replace(/^m\./, "");
    url.hash = "";
    for (const key of [...url.searchParams.keys()]) {
      if (/^(utm_|fbclid$|gclid$|ocid$|ved$|ref$|source$)/i.test(key)) url.searchParams.delete(key);
    }
    const sortedParams = [...url.searchParams.entries()].sort(([a], [b]) => a.localeCompare(b));
    url.search = "";
    for (const [key, value] of sortedParams) url.searchParams.append(key, value);
    url.pathname = url.pathname
      .replace(/\/amp(?:\/?|$)/i, "/")
      .replace(/\/+/g, "/")
      .replace(/\/$/, "");
    return url.toString().toLowerCase();
  } catch {
    return String(rawUrl).trim().toLowerCase().replace(/[?#].*$/, "").replace(/\/$/, "");
  }
}

// Scripts people read in each state or UT. Devanagari covers Hindi and Marathi.
const stateScripts = {
  "Uttar Pradesh": ["Devanagari"], "Madhya Pradesh": ["Devanagari"], "Rajasthan": ["Devanagari"],
  "Haryana": ["Devanagari"], "Bihar": ["Devanagari"], "Jharkhand": ["Devanagari"], "Chhattisgarh": ["Devanagari"],
  "Uttarakhand": ["Devanagari"], "Himachal Pradesh": ["Devanagari"], "Delhi": ["Devanagari"],
  "Chandigarh": ["Devanagari", "Gurmukhi"], "Punjab": ["Gurmukhi", "Devanagari"],
  "Jammu and Kashmir": ["Devanagari"], "Maharashtra": ["Devanagari"], "Goa": ["Devanagari"],
  "Gujarat": ["Gujarati"], "Dadra and Nagar Haveli and Daman and Diu": ["Gujarati"],
  "Tamil Nadu": ["Tamil"], "Puducherry": ["Tamil"], "Karnataka": ["Kannada"],
  "Andhra Pradesh": ["Telugu"], "Telangana": ["Telugu"], "Kerala": ["Malayalam"], "Lakshadweep": ["Malayalam"],
  "West Bengal": ["Bengali"], "Tripura": ["Bengali"], "Assam": ["Bengali"], "Odisha": ["Odia"]
};
const cityStateByCode = new Map(workbookCityRules.map((rule) => [rule.code, rule.state]));

function isNativeLanguageForCity(article = {}) {
  const { language, script } = detectArticleLanguage(article);
  if (!language || language === "en" || language === "not-captured") return false;
  return (stateScripts[cityStateByCode.get(article.cityCode)] || []).includes(script);
}

function detectArticleLanguage(article = {}) {
  const text = `${article.title || ""} ${article.description || ""} ${article.articleText || ""}`.normalize("NFKC");
  const scripts = [
    ["Devanagari", /[\u0900-\u097F]/g, "hi"],
    ["Gujarati", /[\u0A80-\u0AFF]/g, "gu"],
    ["Gurmukhi", /[\u0A00-\u0A7F]/g, "pa"],
    ["Bengali", /[\u0980-\u09FF]/g, "bn"],
    ["Kannada", /[\u0C80-\u0CFF]/g, "kn"],
    ["Telugu", /[\u0C00-\u0C7F]/g, "te"],
    ["Tamil", /[\u0B80-\u0BFF]/g, "ta"],
    ["Malayalam", /[\u0D00-\u0D7F]/g, "ml"],
    ["Odia", /[\u0B00-\u0B7F]/g, "or"]
  ];
  const counts = scripts.map(([script, pattern, language]) => [script, language, (text.match(pattern) || []).length]);
  const [script, defaultLanguage, count] = counts.sort((a, b) => b[2] - a[2])[0] || ["", "", 0];
  const latinCount = (text.match(/[A-Za-z]/g) || []).length;
  if (!count && !latinCount) return { language: "not-captured", script: "not-captured", confidence: 0, method: "no-script-evidence" };
  if (!count || latinCount > count * 2) return { language: "en", script: "Latin", confidence: latinCount ? 1 : 0, method: "unicode-script-ratio" };
  const sourceHint = `${article.sourceName || ""} ${article.postedBy || ""} ${article.sourceUrl || ""}`.toLowerCase();
  const language = defaultLanguage === "hi" && /marathi|maharashtra|मराठी|महाराष्ट्र/.test(sourceHint) ? "mr" : defaultLanguage;
  return { language, script, confidence: Math.min(1, count / Math.max(1, count + latinCount)), method: "unicode-script-ratio" };
}

function titleCityId(article) {
  const value = [normalizeTitle(article.title), article.cityCode].filter(Boolean).join("|");

  return crypto.createHash("sha256").update(value).digest("hex");
}

function canonicalUrlId(article) {
  const rawUrl = article.newsLink || article.url;

  if (!rawUrl) {
    return "";
  }

  try {
    return crypto.createHash("sha256").update(normalizeArticleUrlForDedupe(rawUrl)).digest("hex");
  } catch {
    return crypto.createHash("sha256").update(rawUrl.toLowerCase()).digest("hex");
  }
}

function canonicalUrlCityId(article) {
  const rawUrl = article.newsLink || article.url;

  if (!rawUrl || !article.cityCode) {
    return "";
  }

  try {
    return crypto
      .createHash("sha256")
      .update(`${normalizeArticleUrlForDedupe(rawUrl)}|${article.cityCode}`)
      .digest("hex");
  } catch {
    return crypto.createHash("sha256").update(`${rawUrl.toLowerCase()}|${article.cityCode}`).digest("hex");
  }
}

function titleOnlyId(article) {
  const title = normalizeTitle(article.title);

  return title ? crypto.createHash("sha256").update(title).digest("hex") : "";
}

function eventFingerprintId(article) {
  const city = String(article.cityCode || "").trim().toLowerCase();
  const rawTitle = String(article.title || "");
  const rawBody = String(article.description || "");
  const title = normalizeStoryText(rawTitle);
  const text = `${rawTitle} ${rawBody}`;

  if (!city || !title) {
    return "";
  }

  const entityAliases = [
    [/\b(?:yamuna expressway authority|yeida)\b/i, "yeida"],
    [/\bpuravankara\b/i, "puravankara"],
    [/\bralith(?: realty)?\b/i, "ralith"],
    [/\bdlf\b/i, "dlf"],
    [/\bsaroj poddar(?: group)?\b/i, "saroj-poddar"]
  ];
  const entity = entityAliases.find(([pattern]) => pattern.test(text))?.[1] || "";
  if (!entity) {
    return "";
  }

  const eventTypes = [
    [/\b(?:land buy|land parcel|land acquisition|land purchase)\b/i, "land-acquisition"],
    [/\b(?:housing|hotel) plots?\b/i, "housing-hotel-plots"],
    [/\b(?:built[- ]up )?villa\b/i, "villa-launch"],
    [/\b(?:senior living|aureva)\b/i, "senior-living-sale"],
    [/\b(?:real estate )?debt aif\b|\bkeventer\b/i, "real-estate-aif"]
  ];
  const eventType = eventTypes.find(([pattern]) => pattern.test(text))?.[1] || "";
  if (!eventType) {
    return "";
  }

  const stableFacts = [...new Set(
    [...text.matchAll(/(?:₹|rs\.?\s*)\s*([\d,.]+)\s*(?:crore|cr|lakh)?|\b([\d,.]+)\s*(?:crore|cr)\b/gi)]
      .map((match) => (match[1] || match[2] || "").replace(/,/g, ""))
      .filter(Boolean)
  )].sort((a, b) => Number(a) - Number(b));
  const location = [
    [/\bgreater noida\b/i, "greater-noida"],
    [/\bnoida international airport\b/i, "noida-airport"],
    [/\bpanipat\b/i, "panipat"],
    [/\baureva\b/i, "aureva"]
  ].find(([pattern]) => pattern.test(text))?.[1] || "";
  const scope = eventType === "real-estate-aif" ? "national" : city;

  // These event classes have a stable entity/event/scope identity even when
  // publishers omit the project name or format transaction facts differently.
  const stableEventWithoutFacts = eventType === "real-estate-aif" ||
    (eventType === "senior-living-sale" && city === "gurugram");
  const fingerprintLocation = stableEventWithoutFacts ? "" : location;

  // A fingerprint is emitted only when the entity/event pair is specific
  // enough to survive different publisher wording without merging routine
  // same-developer stories. Numeric facts strengthen transaction clusters;
  // named project/event types are sufficient for the villa/plot variants.
  if (!fingerprintLocation && stableFacts.length === 0 && !stableEventWithoutFacts) {
    return "";
  }

  const factKey = fingerprintLocation || stableEventWithoutFacts ? "" : stableFacts.slice(0, 2).join(",");
  return `event:${entity}|${eventType}|${scope}|${fingerprintLocation}|${factKey}`;
}

function sourceSlugCityId(article) {
  const rawUrl = article.newsLink || article.url;

  if (!rawUrl || !article.cityCode) {
    return "";
  }

  try {
    const url = new URL(rawUrl);
    const slug = url.pathname
      .toLowerCase()
      .replace(/\/+$/, "")
      .split("/")
      .filter(Boolean)
      .at(-1)
      ?.replace(/\.(html|htm|amp)$/i, "")
      .replace(/[^a-z0-9]+/g, " ")
      .replace(/\s+/g, " ")
      .trim();

    if (!slug || slug.length < 12) {
      return "";
    }

    const host = url.hostname.replace(/^www\./, "").toLowerCase();
    return crypto.createHash("sha256").update(`${host}|${slug}|${article.cityCode}`).digest("hex");
  } catch {
    return "";
  }
}

function articleDedupeIds(article) {
  const cityScopedIds = [eventFingerprintId(article), titleCityId(article), canonicalUrlCityId(article), sourceSlugCityId(article), storyClusterId(article), semanticStoryClusterId(article)];
  const articleScopedIds = article.sharedCityArticle ? [] : [canonicalUrlId(article), titleOnlyId(article)];

  // A validated multi-city event intentionally becomes one city-feed copy per
  // city. Its discovery ID belongs to the source article and is therefore
  // global; retaining it here would collapse Hyderabad and Bengaluru copies
  // before the city-scoped URL/title/event identities get a chance to work.
  const sourceArticleId = article.sharedCityArticle ? "" : article.id;
  return [sourceArticleId, ...cityScopedIds, ...articleScopedIds].filter(Boolean);
}

function stripHtml(value = "") {
  const text = value
    .replace(/<[^>]*>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&quot;/gi, '"')
    .replace(/&apos;/gi, "'")
    .replace(/&rsquo;/gi, "'")
    .replace(/&lsquo;/gi, "'")
    .replace(/&rdquo;/gi, '"')
    .replace(/&ldquo;/gi, '"')
    .replace(/&ndash;/gi, "-")
    .replace(/&mdash;/gi, "-")
    .replace(/&#39;/g, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_, code) => String.fromCodePoint(Number.parseInt(code, 16)))
    .replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(Number.parseInt(code, 10)))
    .replace(/\s+/g, " ")
    .trim();

  return text;
}

function cleanText(value = "", maxLength = 600) {
  const text = stripHtml(String(value))
    .replace(/[\u200B-\u200D\uFEFF]/g, "")
    .replace(/\s*[\r\n]+\s*/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  if (text.length <= maxLength) {
    return text;
  }

  return truncateWithEllipsis(text, maxLength);
}

function truncateWithEllipsis(value = "", maxLength = 120) {
  const text = String(value).trim();

  if (text.length <= maxLength) {
    return text;
  }

  const suffix = "...";
  const truncated = text
    .slice(0, Math.max(0, maxLength - suffix.length))
    .replace(/\s+\S*$/, "")
    .trim();

  return `${truncated || text.slice(0, maxLength - suffix.length).trim()}${suffix}`;
}

function cleanTitle(value = "") {
  return cleanText(value, 120)
    .replace(/\s+[|-]\s+(latest news|news|real estate news)$/i, "")
    .replace(/^(watch|photos?|video):\s*/i, "")
    .replace(new RegExp(`\\s*(?:${monthPattern})\\.?\\s+\\d{1,2},?\\s+\\d{4}.*$`, "i"), "")
    .replace(new RegExp(`\\s*\\d{1,2}\\s+(?:${monthPattern})\\.?\\s+\\d{4}.*$`, "i"), "")
    .trim();
}

function cleanArticleFields(article) {
  const title = cleanTitle(article.title);
  const description = cleanText(article.description, 180) || title;
  const fallbackLogo = safeFallbackLogo(article.newsLink || article.url);

  return {
    ...article,
    title,
    description,
    articleText: cleanText(article.articleText, 5000),
    newsLink: cleanText(article.newsLink, 1000),
    thumbnailImage: cleanText(article.thumbnailImage, 1000) || fallbackLogo,
    postedBy: cleanPublisherName(article.postedBy, article.newsLink || article.url),
    postedByLogo: cleanText(article.postedByLogo, 1000) || fallbackLogo
  };
}

function pickFirst(...values) {
  return values.find((value) => typeof value === "string" && value.trim())?.trim() || "";
}

function isGenericDescription(value = "") {
  const normalized = cleanText(value, 120).toLowerCase();
  return ["your description", "description", "article description", "news description"].includes(normalized);
}

function pickDescription(...values) {
  return values.find((value) => typeof value === "string" && value.trim() && !isGenericDescription(value))?.trim() || "";
}

function parseSrcset(value = "") {
  return String(value)
    .split(",")
    .map((entry) => entry.trim().split(/\s+/)[0])
    .find(Boolean) || "";
}

function getNestedValue(object, pathParts) {
  return pathParts.reduce((value, key) => value?.[key], object);
}

function getThumbnail(item) {
  return pickFirst(
    item.enclosure?.url,
    item["media:content"]?.url,
    item["media:thumbnail"]?.url,
    getNestedValue(item, ["media:content", "$", "url"]),
    getNestedValue(item, ["media:thumbnail", "$", "url"])
  );
}

function getPublisherLogo(feed) {
  return pickFirst(feed.image?.url, feed.itunes?.image, feed.logo);
}

function getPublisherName(sourceUrl, pageTitle = "") {
  const host = new URL(sourceUrl).hostname.replace(/^www\./, "");
  const names = {
    "business-standard.com": "Business Standard",
    "cnbctv18.com": "CNBC TV18",
    "economictimes.indiatimes.com": "The Economic Times",
    "hindustantimes.com": "Hindustan Times",
    "indianexpress.com": "The Indian Express",
    "moneycontrol.com": "Moneycontrol",
    "outlookmoney.com": "Outlook Money",
    "propnewstime.com": "Prop News Time",
    "realty.economictimes.indiatimes.com": "ET Realty",
    "realtynmore.com": "RealtyNMore",
    "timesofindia.indiatimes.com": "Times of India",
    "torbitrealty.com": "Torbit Realty",
    "tribuneindia.com": "The Tribune"
  };

  return names[host] || stripHtml(pageTitle).split("|")[0].trim() || host;
}

function cleanPublisherName(value = "", sourceUrl = "") {
  let hostPublisher = "";

  try {
    hostPublisher = sourceUrl ? getPublisherName(sourceUrl) : "";
  } catch {
    hostPublisher = "";
  }

  if (hostPublisher && !/^[a-z0-9.-]+\.[a-z]{2,}$/i.test(hostPublisher)) {
    return hostPublisher;
  }

  const text = cleanText(value, 160);
  const publisherAliases = [
    ["The Economic Times", /\b(the\s+)?economic\s+times\b/i],
    ["ET Realty", /\bet\s+realty\b|\brealty\.economictimes\b/i],
    ["Times of India", /\btimes\s+of\s+india\b/i],
    ["Hindustan Times", /\bhindustan\s+times\b/i],
    ["The Indian Express", /\bindian\s+express\b/i],
    ["Moneycontrol", /\bmoneycontrol\b/i],
    ["CNBC TV18", /\bcnbc\s*tv\s*18\b/i],
    ["RealtyNMore", /\brealtynmore\b/i],
    ["Prop News Time", /\bprop\s*news\s*time\b/i]
  ];
  const alias = publisherAliases.find(([, pattern]) => pattern.test(text));

  if (alias) {
    return alias[0];
  }

  return text
    .split(/\s+[|-]\s+/)
    .at(-1)
    ?.replace(/\s*:\s*(latest|breaking).*$/i, "")
    .trim()
    .slice(0, 48) || text.slice(0, 48) || hostPublisher;
  // Last resort above: the site's own domain, so a story whose feed names no
  // publisher (news-search feeds, some local sites) is not dropped for it.
}

function getFallbackLogo(sourceUrl) {
  const host = new URL(sourceUrl).hostname;
  return `https://www.google.com/s2/favicons?domain=${encodeURIComponent(host)}&sz=128`;
}

function safeFallbackLogo(sourceUrl = "") {
  try {
    return sourceUrl ? getFallbackLogo(sourceUrl) : "";
  } catch {
    return "";
  }
}

function absoluteUrl(value, baseUrl) {
  if (!value) {
    return "";
  }

  try {
    const url = new URL(value, baseUrl);
    return ["http:", "https:"].includes(url.protocol) ? url.toString() : "";
  } catch {
    return "";
  }
}

function isHttpUrl(value) {
  try {
    const url = new URL(value);
    return ["http:", "https:"].includes(url.protocol);
  } catch {
    return false;
  }
}

function parseNewsDateValue(value) {
  if (!value) {
    return "";
  }

  const raw = String(value)
    .replace(/\b(updated|published|last updated|posted)\s*(on|at)?\s*:?\s*/gi, " ")
    .replace(/\b(\d{1,2})(st|nd|rd|th)\b/gi, "$1")
    .replace(/\s+/g, " ")
    .trim();

  const numericDate = raw.match(/\b(\d{1,2})[-/](\d{1,2})[-/](\d{4})\b/);

  if (numericDate) {
    const day = Number.parseInt(numericDate[1], 10);
    const month = Number.parseInt(numericDate[2], 10);
    const year = Number.parseInt(numericDate[3], 10);
    const date = new Date(Date.UTC(year, month - 1, day) - 330 * 60 * 1000);

    if (month >= 1 && month <= 12 && day >= 1 && day <= 31 && !Number.isNaN(date.getTime())) {
      return date.toISOString();
    }
  }

  const monthFirst = raw.match(
    new RegExp(
      `(${monthPattern})\\.?\\s+(\\d{1,2}),?\\s+(\\d{4})(?:\\s+(\\d{1,2}):(\\d{2})\\s*(AM|PM)?)?`,
      "i"
    )
  );

  if (monthFirst) {
    return buildNewsDateIso({
      year: monthFirst[3],
      monthName: monthFirst[1],
      day: monthFirst[2],
      hour: monthFirst[4],
      minute: monthFirst[5],
      meridiem: monthFirst[6]
    });
  }

  const dayFirst = raw.match(
    new RegExp(
      `(\\d{1,2})\\s+(${monthPattern})\\.?\\s+(\\d{4})(?:,?\\s+(\\d{1,2}):(\\d{2})\\s*(AM|PM)?)?`,
      "i"
    )
  );

  if (dayFirst) {
    return buildNewsDateIso({
      year: dayFirst[3],
      monthName: dayFirst[2],
      day: dayFirst[1],
      hour: dayFirst[4],
      minute: dayFirst[5],
      meridiem: dayFirst[6]
    });
  }

  // Only delegate unambiguous timestamps to the host parser. Browser and
  // Node runtimes disagree on plain dates such as "02 SEP 2026"; those are
  // handled above as India-local publication dates.
  const normalized = raw.replace(/\bIST\b/i, "+05:30");
  const directDate = new Date(normalized);
  if (!Number.isNaN(directDate.getTime())) {
    return directDate.toISOString();
  }

  return "";
}

function buildNewsDateIso({ year, monthName, day, hour = "0", minute = "0", meridiem = "" }) {
  const month = monthNumbers[String(monthName).toLowerCase().replace(/\.$/, "")];
  let hours = Number.parseInt(hour || "0", 10);
  const minutes = Number.parseInt(minute || "0", 10);

  if (meridiem) {
    const period = meridiem.toLowerCase();

    if (period === "pm" && hours < 12) {
      hours += 12;
    } else if (period === "am" && hours === 12) {
      hours = 0;
    }
  }

  const date = new Date(Date.UTC(Number(year), month, Number(day), hours, minutes) - 330 * 60 * 1000);

  return Number.isNaN(date.getTime()) ? "" : date.toISOString();
}

function extractPublishedAtFromText(value = "") {
  return parseNewsDateValue(value);
}

function toIsoDate(value) {
  if (!value) {
    return "";
  }

  const parsedNewsDate = parseNewsDateValue(value);

  if (parsedNewsDate) {
    return parsedNewsDate;
  }

  const date = new Date(value);

  if (Number.isNaN(date.getTime())) {
    return "";
  }

  return date.toISOString();
}

function getCreatedAt(article) {
  const createdAt =
    toIsoDate(article.createdAt) ||
    toIsoDate(article.publishedAt) ||
    toIsoDate(article.fetchedAt) ||
    new Date().toISOString();

  return article.sharedCityArticle ? startOfDayIso(createdAt) : createdAt;
}

function startOfDayIso(value) {
  const date = new Date(value);

  if (Number.isNaN(date.getTime())) {
    return value;
  }

  date.setUTCHours(0, 0, 0, 0);
  return date.toISOString();
}

function detectCityCode(article) {
  const primaryText = getArticlePrimaryText(article);

  const primaryMatch = cityRules.find((rule) =>
    hasWholeWordKeyword(primaryText, rule.keywords)
  );

  if (primaryMatch) {
    return primaryMatch.code;
  }

  const articleMatch = cityRules.find((rule) => hasStrongArticleCityMatch(article, rule));

  return articleMatch?.code || "";
}

function getArticleSearchText(article) {
  return [article.title, article.description, article.articleText, article.newsLink]
    .join(" ")
    .toLowerCase();
}

function getArticlePrimaryText(article) {
  return [article.title, article.description].join(" ").toLowerCase();
}

function getArticleBodyText(article) {
  return (article.articleText || "").toLowerCase();
}

function getArticleEventCoreText(article) {
  const body = String(article.articleText || "").split(
    /\b(?:related stor(?:y|ies)|recommended|read more|also read|trending|popular stories|top stories|more from|you may also like)\b|(?:यह भी पढ़ें|संबंधित खबरें|अन्य खबरें|ट्रेंडिंग)/iu
  )[0];
  return `${article.title || ""} ${article.description || ""} ${body}`.normalize("NFKC").toLowerCase();
}

function getArticleUrlText(article) {
  return (article.newsLink || "").toLowerCase();
}

function getArticleHost(article) {
  try {
    return new URL(article.newsLink || article.url || "").hostname.replace(/^www\./, "").toLowerCase();
  } catch {
    return "";
  }
}

function isDirectMediaUrl(value = "") {
  try {
    const url = new URL(value);
    return /\.(avif|gif|jpe?g|png|svg|webp|bmp|pdf)(\?.*)?$/i.test(url.pathname);
  } catch {
    return /\.(avif|gif|jpe?g|png|svg|webp|bmp|pdf)(\?.*)?$/i.test(String(value));
  }
}

function isPdfDocumentUrl(value = "") {
  try {
    return /\.pdf$/i.test(new URL(String(value || "")).pathname);
  } catch {
    return /\.pdf(?:[?#]|$)/i.test(String(value || ""));
  }
}

function isLikelyDocumentEndpoint(value = "") {
  return isPdfDocumentUrl(value) || /(?:view|download|get|show)(?:file|document|doc)|document(?:id|no|number)?=/i.test(String(value || ""));
}

function extractLinkedDocumentUrl($, articleUrl) {
  return $("a[href]")
    .map((_, element) => absoluteUrl($(element).attr("href"), articleUrl))
    .get()
    .find((value) => isLikelyDocumentEndpoint(value)) || "";
}

function hasNewsArticlePageLink(article) {
  return isHttpUrl(article.newsLink || article.url || "") && !isDirectMediaUrl(article.newsLink || article.url || "");
}

function isNonArticlePortalPage(article) {
  const title = String(article.title || "").trim();
  const url = String(article.newsLink || article.url || "");
  // Developer brochure pages, such as /residential/mumbai-properties/<project>/.
  if (/\/residential\/[a-z-]+-properties\/[^/?#]+\/?(?:[?#]|$)/i.test(url)) return true;

  // Fixed "about this organisation" pages carry a page date but are never news.
  if (/\/(?:history|about(?:-us)?|introduction|objectives?|organi[sz]ation(?:-structure)?|functions|contact(?:-us)?|vision(?:-(?:and-)?mission)?|disclaimer|privacy-policy|faqs?)\/?(?:[?#]|$)/i.test(url)) return true;
  const titleAndUrl = `${title} ${url}`;
  const portalTitle = /\b(?:status|search results?|lookup|data correction|project extension|registration status|online application|application forms?|dashboard|login|sign in|navigation|home page|category index|notice board)\b/i.test(title);
  const portalPath = /\/(?:home|login|signin|dashboard|search|lookup|datacorrection|projectextension|registrationstatus|projectregistrationstatus)(?:[/?#]|$)/i.test(url);
  const formOrListingTitle = /\b(?:online application forms?|vacant houses?|project registration|project extension|ulb project|data correction)\b/i.test(title);
  const discreteEvent = /\b(?:approv(?:e|ed|es)|launch(?:ed|es)?|inaugur|order|circular|press release|training session|allot(?:ted|ment)|auction|acquir(?:e|ed|es)|sanction(?:ed|s)?)\b/i.test(titleAndUrl);

  return (portalTitle || portalPath || formOrListingTitle) && !discreteEvent;
}

function isStronglyOffTopicHeadline(article) {
  const title = String(article.title || "").trim();
  const titleAndUrl = `${title} ${getArticleUrlText(article)}`;
  const offTopicHeadline = /\b(?:openai|gpt\b|wellness band|smartphone|laptop|tablet|smartwatch|gaming console|software update|technology news|tech news|tech launch|tech solutions?|gadget|it stocks?|stock valuations?|stock market|asian games|olympics?|cricket|football|gold medal|ai investment|artificial intelligence investment|turn .* investment into productivity)\b/i.test(titleAndUrl);
  const propertyHeadline = /\b(?:real estate|realty|property|housing|residential|commercial|land parcel|plot|township|developer|builder|project)\b/i.test(title);

  return offTopicHeadline && !propertyHeadline;
}

function isEventCenteredWithoutConcretePropertyEvent(article) {
  const text = `${getArticlePrimaryText(article)} ${getArticleBodyText(article)}`;
  const eventCentered = /\b(?:seminar|conference|workshop|webinar|awareness session|training session|capacity[- ]building session|stakeholder meeting|industry discussion|panel discussion|knowledge session|expo participation|event participation|ceremonial event)\b/i.test(text);
  return eventCentered && !hasConcreteMaterialPropertyEvent(article);
}

function isTechnologyPartnershipWithoutConcretePropertyEvent(article) {
  const text = `${getArticlePrimaryText(article)} ${getArticleBodyText(article)}`;
  // A commercial JDA can legitimately be described as a partnership. Keep
  // this exclusion limited to an actual technology or research collaboration.
  const collaboration = /\b(?:memorandum of understanding|MoU|innovation program|technology partnership|smart[- ]city technology program|proptech collaboration|proptech partnership|urban[- ]tech initiative|startup program|research collaboration|software partnership|platform partnership|technology solutions?)\b/i.test(text);
  return collaboration && !hasConcreteMaterialPropertyEvent(article);
}

function isReraDocumentSource(article) {
  const sourceText = `${article.sourceUrl || ""} ${article.feedUrl || ""} ${article.newsLink || ""} ${article.listingUrl || ""} ${article.detailUrl || ""} ${article.documentUrl || ""}`;
  return isPressReleaseDocumentSource(sourceText);
}

function isOfficialReraPressRelease(article) {
  if (!isReraDocumentSource(article)) {
    return false;
  }

  const sourceText = `${article.sourceUrl || ""} ${article.feedUrl || ""} ${article.newsLink || ""} ${article.listingUrl || ""} ${article.detailUrl || ""} ${article.documentUrl || ""}`;
  const host = getArticleHost(article);
  const officialHost = host === "up-rera.in" ||
    host.endsWith(".rera.gov.in") ||
    host.endsWith(".rera.nic.in") ||
    (host.includes("rera") && !/(economictimes|realty|timesofindia|hindustantimes)/i.test(host));
  const pressReleasePath = /press\s*[-_]?release|pressrelease/i.test(sourceText);

  return officialHost && pressReleasePath;
}

function classifyOfficialReraEvent(article) {
  if (!isOfficialReraPressRelease(article)) return "NOT_RERA";
  const text = `${getArticlePrimaryText(article)} ${getArticleBodyText(article)}`;
  const adverse = /\b(?:complaint|hearing|penalt(?:y|ies)|refund|recovery|revocation|revoked|cancel(?:led|lation)|enforcement|non-compliance|dispute|litigation|arrest|attachment)\b/i.test(text);
  const routine = /\b(?:qpr|quarterly progress report|digital certificate|training|webinar|examination|exam|recruitment|result|procurement|furniture|holiday|office order|routine compliance|filing procedure|submission instruction|general circular)\b/i.test(text) ||
    /\b(?:architect|engineer|chartered accountant|CA)\b.{0,100}\b(?:qpr|certificate|filing|submission|compliance)\b/i.test(text);
  const meaningful = /\b(?:project|phase)\s+(?:registration|registered|approval|approved)|\b(?:approves?|approved|registers?|registered)\b.{0,100}\b(?:real estate|housing|residential|commercial|project|projects|phase|development)\b|\b(?:development approval|project amendment|project revival|registration certificate|project certificate|occupancy certificate|completion certificate)\b/i.test(text);
  if (adverse) return "ADVERSE";
  if (routine) return "ROUTINE_ADMINISTRATIVE";
  return meaningful ? "MEANINGFUL_PROPERTY_EVENT" : "NON_MATERIAL_RERA_NOTICE";
}

function isOfficialContentSource(article) {
  const sourceUrl = article.sourceUrl || article.feedUrl || "";

  return (
    isOfficialReraPressRelease(article) ||
    isHsvpSource(sourceUrl) ||
    isBptpMediaSource(sourceUrl) ||
    isOfficialDeveloperMediaSource(sourceUrl)
  );
}

function isSameOfficialContentHost(article) {
  if (!isOfficialDeveloperMediaSource(article.sourceUrl || article.feedUrl || "")) {
    return true;
  }

  try {
    const sourceHost = new URL(article.sourceUrl || article.feedUrl).hostname.replace(/^www\./, "");
    const articleHost = getArticleHost(article);
    return Boolean(articleHost) && (
      articleHost === sourceHost ||
      articleHost.endsWith(`.${sourceHost}`) ||
      sourceHost.endsWith(`.${articleHost}`)
    );
  } catch {
    return false;
  }
}

function hasAuthoritativeContentEvidence(article) {
  // A source label is never evidence. A readable article or extracted
  // document is the only acceptable substitute for feed/listing metadata.
  if (isDirectMediaUrl(article.newsLink || article.url || "")) {
    return article.officialDocumentRead === true && article.directDocumentVerified === true;
  }
  return article.fullArticleRead === true;
}

function isAuthoritativeSnippetOnly(article) {
  if (article.fullArticleRead === true || article.officialDocumentRead === true) {
    return false;
  }

  const body = getArticleBodyText(article).trim();
  return body.length < 500 && /\b(?:know more|official\s+(?:real\s+estate\s+)?(?:media|newsroom)\s+update|read more)\b/i.test(body);
}

function getArticleEvidenceReviewReason(article) {
  if (hasAuthoritativeContentEvidence(article) ||
      article.fullArticleRead === true) {
    return "";
  }

  if (article.articleReadAttempted !== true) {
    return "FULL_ARTICLE_UNAVAILABLE";
  }

  if (article.fullArticleRead !== true) {
    return article.articleReadError ? "FULL_ARTICLE_EXTRACTION_FAILED" : "INSUFFICIENT_ARTICLE_EVIDENCE";
  }

  return "INSUFFICIENT_ARTICLE_EVIDENCE";
}

function isUpReraPressReleaseSource(sourceUrl = "") {
  return /(?:^|[/.])up-rera\.in\b/i.test(sourceUrl) && /pressrelease|press-release/i.test(sourceUrl);
}

function isPressReleaseDocumentSource(value = "") {
  const sourceText = String(value || "");
  return /rera/i.test(sourceText) && /press\s*[-_]?\s*release|pressrelease/i.test(sourceText);
}

function isPressReleaseListingSource(sourceUrl = "") {
  try {
    const url = new URL(sourceUrl);
    return /press\s*[-_]?\s*release|pressrelease/i.test(`${url.pathname} ${url.search}`);
  } catch {
    return false;
  }
}

function normalizeStoryText(value = "") {
  return normalizeTitle(value)
    .replace(/\bsector\s+(\d+[a-z]?)\b/g, "sector$1")
    .replace(/\b(rs|inr|crore|cr|lakh|mn|million|billion|sq|ft|for|the|and|with|from|over|into|to|of|in|at|by|on|its|their|project|projects|developers|developer|realty|fund|investment|invest|partner|partnership|join|joins|forces|tie|up|scale|living|luxury|ncr)\b/g, " ")
    .replace(/\b\d+\b/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function storyClusterId(article) {
  const title = normalizeStoryText(article.title || "");
  const primaryAndUrl = `${getArticlePrimaryText(article)} ${getArticleUrlText(article)}`;

  if (/\b(smartworld|kotak)\b/i.test(primaryAndUrl) && /\b(800|₹800|rs 800)\b/i.test(primaryAndUrl)) {
    return `smartworld-kotak-800cr|${article.cityCode || ""}`;
  }

  if (/\bdwarka expressway\b/i.test(primaryAndUrl) && /\b(135|price|prices|surge|power corridor)\b/i.test(primaryAndUrl)) {
    return `dwarka-expressway-price-surge|${article.cityCode || ""}`;
  }

  const discriminator = semanticPropertyEventDiscriminator(article);
  return title && title.length >= 18 && discriminator ? `${title}|${discriminator}|${article.cityCode || ""}` : "";
}

function semanticPropertyEventDiscriminator(article) {
  const title = String(article.title || "").normalize("NFKC").toLowerCase().replace(/,/g, " ");
  const parts = [];
  const scale = title.match(/\b(\d+(?:\.\d+)?)\s*[- ]?\s*(acres?|hectares?|sq\.?\s*ft|sqft|square\s+feet)\b/i);
  if (scale) {
    const rawUnit = scale[2].replace(/\W+/g, "").toLowerCase();
    const unit = rawUnit.startsWith("acre") ? "acre" : rawUnit.startsWith("hectare") ? "hectare" : "sqft";
    parts.push(`scale:${scale[1]}-${unit}`);
  }

  const amount = title.match(/(?:₹|\brs\.?|\binr\b)\s*(\d+(?:\.\d+)?)\s*(crore|cr|lakh|million|billion)\b/i);
  if (amount) {
    const rawUnit = amount[2].toLowerCase();
    const unit = rawUnit === "cr" ? "crore" : rawUnit;
    parts.push(`amount:${amount[1]}-${unit}`);
  }

  const sector = title.match(/\bsector\s*[- ]?(\d+[a-z]?)\b/i);
  if (sector) parts.push(`sector:${sector[1].toLowerCase()}`);

  // A concrete value is part of the event identity, not decorative wording.
  // Keep every available marker so equal-size deals with distinct prices (or
  // sectors) cannot suppress each other across publishers.
  return parts.join("|");
}

function semanticStoryClusterId(article) {
  // Cross-publisher syndication often changes verbs and decorative words
  // while describing the same concrete property event.
  if (!article.cityCode) return "";

  const title = normalizeTitle(article.title || "")
    .replace(/\bsector\s+(\d+[a-z]?)\b/g, "sector$1")
    .replace(/\b(?:buys?|bought|purchases?|purchased|acquires?|acquired)\b/g, "acquire")
    .replace(/\b(?:leases?|leased|leasing)\b/g, "lease")
    .replace(/\b(?:launches?|launched|launching)\b/g, "launch")
    .replace(/\b(?:approves?|approved|approving)\b/g, "approve")
    .replace(/\b(?:homes?|apartments?|flats?)\b/g, "housing")
    .replace(/\bland\s+parcels?\b/g, "land")
    .replace(/\b(?:rs|inr)?\s*\d+(?:\s*(?:crore|cr|lakh|million|billion))\b/g, " ")
    .replace(/\b(?:ultra|new|plans?|planning|builds?|to|for|in|at|of|the|a|an|and|with|worth|rs|inr|crore|cr|lakh|acre|acres|sq|ft|project|projects)\b/g, " ");
  const tokens = [...new Set(title.split(/\s+/).filter((token) => token.length >= 3))].sort();
  const hasPropertyEvent = tokens.some((token) => ["acquire", "lease", "launch", "approve", "auction", "allotment", "registration"].includes(token)) &&
    tokens.some((token) => ["land", "housing", "property", "realty", "residential", "commercial", "township", "office", "warehouse", "plot"].includes(token));

  const discriminator = semanticPropertyEventDiscriminator(article);
  if (!hasPropertyEvent || tokens.length < 4 || !discriminator) return "";
  return crypto.createHash("sha256").update(`semantic-story|${article.cityCode}|${discriminator}|${tokens.join("|")}`).digest("hex");
}

function hasSourceCityUrlMismatch(article) {
  const urlText = getArticleUrlText(article);

  if (!urlText || !article.cityCode) {
    return false;
  }

  const cityPathMap = {
    gurugram: ["/noida-news/", "/mumbai-news/", "/bengaluru-news/", "/bangalore-news/", "/chennai-news/", "/kolkata-news/", "/pune-news/", "/delhi-news/"],
    faridabad: ["/noida-news/", "/mumbai-news/", "/bengaluru-news/", "/bangalore-news/", "/chennai-news/", "/kolkata-news/", "/pune-news/", "/delhi-news/"],
    noida: ["/gurugram-news/", "/gurgaon-news/", "/mumbai-news/", "/bengaluru-news/", "/bangalore-news/", "/chennai-news/", "/kolkata-news/", "/pune-news/", "/delhi-news/"]
  };

  const blockedPaths = cityPathMap[article.cityCode] || [];
  if (!blockedPaths.some((part) => urlText.includes(part))) {
    return false;
  }

  const rule = allCityRules.find((cityRule) => cityRule.code === article.cityCode);
  const primaryMentions = rule ? countKeywordMentions(getArticlePrimaryText(article), rule.keywords) : 0;
  return primaryMentions < 2;
}
function isReraRelated(article) {
  const primaryAndUrl = `${getArticlePrimaryText(article)} ${getArticleUrlText(article)}`;
  return !isBlockedArticle(article) && hasKeyword(primaryAndUrl, reraKeywords);
}

function isAdverseReraArticle(article) {
  const primaryAndUrl = `${getArticlePrimaryText(article)} ${getArticleUrlText(article)}`;
  return isReraRelated(article) && hasKeyword(primaryAndUrl, [
    "complaint",
    "complaints",
    "recovery certificate",
    "refund",
    "penalty",
    "violation",
    "non-compliance",
    "default",
    "fraud",
    "illegal",
    "stalled",
    "delayed"
  ]);
}

function isCourtRealEstateRelated(article) {
  const haystack = `${getArticlePrimaryText(article)} ${getArticleUrlText(article)}`;
  return (
    !isBlockedArticle(article) &&
    hasWholeWordKeyword(haystack, courtKeywords) &&
    hasRealEstateEvidence(article)
  );
}

function isAdverseCourtRealEstateArticle(article) {
  const haystack = `${getArticlePrimaryText(article)} ${getArticleUrlText(article)}`;
  const directAdverseDisposition = hasKeyword(haystack, [
    "barred",
    "blocked",
    "fraud",
    "illegal",
    "penalty",
    "restrained",
    "restraining",
    "stay",
    "stayed",
    "terminated",
    "violation"
  ]);
  const disputedFinancialRemedy = hasKeyword(haystack, [
    "arbitration",
    "arbitral",
    "arbitral award",
    "compensation",
    "losses"
  ]) && hasKeyword(haystack, [
    "stay",
    "stayed",
    "award",
    "compensation",
    "losses",
    "claim",
    "dispute"
  ]);

  return isCourtRealEstateRelated(article) && (directAdverseDisposition || disputedFinancialRemedy);
}

// Court and tribunal reports involving development authorities can be adverse
// even when they do not use the older project-specific negative vocabulary.
// Keep this semantic and evidence-based: require a legal forum, an authority
// or insolvency context, and an adverse disposition affecting the property
// matter. This prevents authority-creditor and homebuyer-relief decisions from
// entering the positive feed while preserving approvals and project milestones.
function isAdverseAuthorityLegalArticle(article) {
  const haystack = `${getArticleSearchText(article)} ${getArticleUrlText(article)}`;
  const legalForum = hasWholeWordKeyword(haystack, [
    "court", "tribunal", "nclt", "nclat", "high court", "supreme court"
  ]);
  const authorityOrInsolvency = hasKeyword(haystack, [
    "authority", "development authority", "secured creditor", "unsecured creditor",
    "insolvency", "insolvency proceedings", "resolution plan", "homebuyers"
  ]);
  const adverseDisposition = hasKeyword(haystack, [
    "rejects plea", "rejected plea", "plea rejected", "dismissed plea",
    "claims rejected", "claim rejected", "secured creditor status rejected",
    "relieved from further payments", "unsecured", "insolvency case"
  ]);

  return isCourtRealEstateRelated(article) && legalForum && authorityOrInsolvency && adverseDisposition;
}

function isNationalRealEstateBusinessUpdate(article) {
  const haystack = getArticleSearchText(article);
  const title = article.title || "";

  return (
    !isBlockedArticle(article) &&
    hasTargetRegionEvidence(article) &&
    hasPromotionalRealEstateSignal(article) &&
    hasKeyword(haystack, realEstateCompanyKeywords) &&
    hasKeyword(haystack, nationalBusinessKeywords) &&
    !hasWholeWordKeyword(title, getDisqualifyingOutsideCityKeywords(article))
  );
}

function getTargetRealEstateCorporateCompany(article) {
  const haystack = getArticleSearchText(article);
  return targetRealEstateCorporateCompanies.find((company) => hasWholeWordKeyword(haystack, company.keywords));
}

function detectExplicitTargetCityCodes(article) {
  const titleText = (article.title || "").toLowerCase();
  const titleCityCodes = cityRules
    .filter((rule) => hasWholeWordKeyword(titleText, rule.keywords))
    .map((rule) => rule.code);

  if (titleCityCodes.length > 0) {
    return [...new Set(titleCityCodes)];
  }

  const primaryText = getArticlePrimaryText(article);
  const primaryCityCodes = cityRules
    .filter((rule) => hasWholeWordKeyword(primaryText, rule.keywords))
    .map((rule) => rule.code);

  if (primaryCityCodes.length > 0) {
    return [...new Set(primaryCityCodes)];
  }

  const strongCityCodes = cityRules
    .filter((rule) => hasStrongArticleCityMatch(article, rule))
    .map((rule) => rule.code);

  if (strongCityCodes.length > 0) {
    return [...new Set(strongCityCodes)];
  }

  // A listing path is discovery metadata, not event geography. City routing
  // must be supported by the article's own title, description, or body.
  return [];
}

function detectActionScopedEventCityCodes(article) {
  // A story can name prior operating markets after its actual launch city.
  // Treat only a city in the same lead sentence as a concrete event action as
  // event geography. This preserves true multi-city announcements while
  // stopping "enters Pune ... existing presence in Gurugram" from inheriting
  // the older market.
  const eventActions = /\b(?:enter(?:s|ed|ing)?|launch(?:es|ed|ing)?|expand(?:s|ed|ing|ion)?|open(?:s|ed|ing)?|acquir(?:e|es|ed|ing)|purchas(?:e|es|ed|ing)|lease(?:s|d|ing)?|sell(?:s|ing)?|sold|invest(?:s|ed|ing|ment)?|develop(?:s|ed|ing|ment)?|approv(?:e|es|ed|al)|allot(?:s|ted|ment)?|registr(?:ation|ations|ies|ed|ing)?)\b/i;
  const primarySentences = `${article.title || ""}. ${article.description || ""}`
    .split(/[.!?]+/)
    .map((sentence) => sentence.trim())
    .filter(Boolean);

  const codes = new Set();
  for (const sentence of primarySentences) {
    if (!eventActions.test(sentence)) continue;
    for (const rule of cityRules) {
      if (hasWholeWordKeyword(sentence, rule.keywords)) codes.add(rule.code);
    }
  }
  return [...codes];
}

function isGenericDelhiNcrCityAlias(code, article) {
  if (code !== "new_delhi" || !/\b(?:ncr|delhi\s+ncr)\b/i.test(getArticlePrimaryText(article))) {
    return false;
  }

  const newDelhiRule = allCityRules.find((rule) => rule.code === "new_delhi");
  const specificLocalityKeywords = (newDelhiRule?.keywords || []).filter((keyword) => keyword !== "delhi");
  return !hasWholeWordKeyword(getArticlePrimaryText(article), specificLocalityKeywords);
}
function detectTargetCityCodesFromFullArticle(article) {
  return cityRules
    .filter((rule) => countKeywordMentions(getArticleSearchText(article), rule.keywords) > 0)
    .map((rule) => rule.code);
}
function detectDominantFullArticleCityCodes(article) {
  const fullText = getArticleSearchText(article);
  const counts = cityRules
    .map((rule) => ({
      code: rule.code,
      count: countKeywordMentions(fullText, rule.keywords)
    }))
    .filter((entry) => entry.count > 0 && !["delhi_ncr", "new_delhi"].includes(entry.code));

  if (counts.length === 0) {
    return [];
  }

  const total = counts.reduce((sum, entry) => sum + entry.count, 0);
  const maxCount = Math.max(...counts.map((entry) => entry.count));
  const dominantCodes = counts
    .filter((entry) => entry.count === maxCount && entry.count >= 2 && entry.count / total >= 0.55)
    .map((entry) => entry.code);

  return dominantCodes.length === 1 ? dominantCodes : [];
}
function detectConcreteNcrCityCodesFromFullArticle(article) {
  const fullText = getArticleSearchText(article);
  const counts = ncrCityCodes
    .map((code) => {
      const rule = allCityRules.find((cityRule) => cityRule.code === code);
      return {
        code,
        count: rule ? countKeywordMentions(fullText, rule.keywords) : 0
      };
    })
    .filter((entry) => entry.count > 0);

  if (counts.length === 0) {
    return [];
  }

  const total = counts.reduce((sum, entry) => sum + entry.count, 0);
  const maxCount = Math.max(...counts.map((entry) => entry.count));
  return counts
    .filter((entry) => entry.count === maxCount && entry.count >= 2 && entry.count / total >= 0.6)
    .map((entry) => entry.code);
}
function hasDisabledDominantFullArticleCity(article) {
  const fullText = getArticleSearchText(article);
  const counts = allCityRules
    .map((rule) => ({
      code: rule.code,
      count: countKeywordMentions(fullText, rule.keywords)
    }))
    .filter((entry) => entry.count > 0 && !["delhi_ncr", "new_delhi"].includes(entry.code));

  if (counts.length === 0) {
    return false;
  }

  const total = counts.reduce((sum, entry) => sum + entry.count, 0);
  const maxCount = Math.max(...counts.map((entry) => entry.count));
  const dominantCodes = counts
    .filter((entry) => entry.count === maxCount && entry.count >= 2 && entry.count / total >= 0.55)
    .map((entry) => entry.code);

  return dominantCodes.length === 1 && !enabledCityCodeSet.has(dominantCodes[0]);
}
function getCorporateCompanyCityCodes(article, company = getTargetRealEstateCorporateCompany(article)) {
  if (!company) {
    return [];
  }

  const explicitCityCodes = detectExplicitTargetCityCodes(article);

  if (explicitCityCodes.length > 0) {
    return explicitCityCodes;
  }

  const dominantFullArticleCityCodes = detectDominantFullArticleCityCodes(article);

  if (dominantFullArticleCityCodes.length > 0) {
    return dominantFullArticleCityCodes;
  }

  if (hasDisabledDominantFullArticleCity(article)) {
    return [];
  }

  const primaryAndUrl = `${getArticlePrimaryText(article)} ${getArticleUrlText(article)}`;

  if (
    company.code &&
    !ncrCityCodes.includes(company.code)
  ) {
    return [];
  }

  if (
    company.code &&
    hasWholeWordKeyword(primaryAndUrl, getDisqualifyingOutsideCityKeywords({ ...article, cityCode: company.code }))
  ) {
    return [];
  }

  if (!company.code && /\bdelhi[\s-]?ncr\b/i.test(primaryAndUrl)) {
    return detectConcreteNcrCityCodesFromFullArticle(article);
  }

  if (
    !company.code &&
    hasWholeWordKeyword(primaryAndUrl, outsideCityKeywords.filter((keyword) => !["delhi", "new delhi"].includes(keyword)))
  ) {
    return [];
  }

  if (
    !company.code &&
    hasWholeWordKeyword(primaryAndUrl, ["bptp", "bptp ltd"]) &&
    hasKeyword(primaryAndUrl, ["customer confidence", "top developer", "top developers"])
  ) {
    return detectConcreteNcrCityCodesFromFullArticle(article);
  }

  return company.code ? [company.code] : [];
}

function isTargetRealEstateCorporateUpdate(article) {
  const primaryAndUrl = `${getArticlePrimaryText(article)} ${getArticleUrlText(article)}`;
  const company = getTargetRealEstateCorporateCompany(article);

  return (
    !isBlockedArticle(article) &&
    hasCleanPrimaryAndUrlText(article) &&
    Boolean(company) &&
    getCorporateCompanyCityCodes(article, company).length > 0 &&
    hasKeyword(primaryAndUrl, positiveCorporateRealEstateKeywords) &&
    !hasWholeWordKeyword(primaryAndUrl, getDisqualifyingOutsideCityKeywords(article))
  );
}

function isLeadershipBusinessConfidenceArticle(article) {
  const primaryAndUrl = `${getArticlePrimaryText(article)} ${getArticleUrlText(article)}`;

  return (
    hasCleanPrimaryAndUrlText(article) &&
    Boolean(getTargetRealEstateCorporateCompany(article)) &&
    getCorporateCompanyCityCodes(article).length > 0 &&
    hasKeyword(primaryAndUrl, leadershipBusinessConfidenceKeywords) &&
    hasKeyword(primaryAndUrl, ["real estate", "realty", "developer", "project", "launch", "land", "market"])
  );
}

function isLuxuryTransactionArticle(article) {
  const primaryAndUrl = `${getArticlePrimaryText(article)} ${getArticleUrlText(article)}`;

  return (
    hasCleanPrimaryText(article) &&
    hasKeyword(primaryAndUrl, luxuryTransactionKeywords) &&
    hasKeyword(primaryAndUrl, gurugramLuxuryProjectKeywords) &&
    hasWholeWordKeyword(primaryAndUrl, ["gurugram", "gurgaon"])
  );
}

function isAuthorityPipelineArticle(article) {
  const eventCore = getArticleEventCoreText(article);
  const authorityActor = /\b(?:dda|yeida|noida authority|gnida|pda|lda|hmda|hsvp|hsiidc|rera|development authority|housing board|industrial development authority|planning authority)\b/i.test(eventCore)
    || /(?:विकास प्राधिकरण|आवास बोर्ड|औद्योगिक विकास प्राधिकरण|रेरा)/u.test(eventCore);
  const materialPropertyAction = /\b(?:land (?:allotment|auction|purchase|acquisition)|housing scheme|project approval|layout approval|development plan|township|residential project|commercial project|industrial project|plot allotment|construction|redevelopment|project registration|development work|property acquisition|building project|housing flats?|development parcel|transit-oriented development|tod)\b/i.test(eventCore)
    || /(?:भूमि (?:आवंटन|नीलामी|खरीद|अधिग्रहण)|आवासीय योजना|परियोजना (?:स्वीकृति|पंजीकरण)|भूखंड आवंटन|निर्माण|पुनर्विकास|विकास कार्य|औद्योगिक परियोजना|कमर्शियल परियोजना|फ्लैट)/u.test(eventCore);

  return (
    (hasCleanPrimaryAndUrlText(article) || isOfficialAuthorityPipelineNotice(article)) &&
    hasTargetRegionInTitleOrUrl(article) &&
    authorityActor &&
    materialPropertyAction
  );
}

function isOfficialAuthorityPipelineNotice(article) {
  const primaryText = getArticlePrimaryText(article);
  const urlText = getArticleUrlText(article);

  return (
    /hsvphry\.org\.in\/documents\/notices\/NEWS_/i.test(urlText) &&
    hasWholeWordKeyword(primaryText, ["faridabad"]) &&
    hasKeyword(primaryText, ["auction", "demarcation", "e-auction", "commercial", "community", "infrastructure", "sector", "sites"]) &&
    !hasKeyword(primaryText, negativePhraseKeywords)
  );
}

function isVerifiedAuthorityPropertyEvent(article) {
  const source = `${article.sourceUrl || ""} ${article.newsLink || ""}`;
  const primary = getArticlePrimaryText(article);
  const searchable = getArticleSearchText(article);
  const event = String(article.authorityEventType || "");
  const official = /dda\.gov\.in|idaindore\.org|mhada\.gov\.in|mhada\.mahaonline\.gov\.in|cidco\.maharashtra\.gov\.in|urban\.rajasthan\.gov\.in|hareraggm\.gov\.in|gujrera\.gujarat\.gov\.in/i.test(source);
  const namedAuthority = hasKeyword(searchable, [
    "dda", "delhi development authority", "hmda", "hyderabad metropolitan development authority",
    "delhi government", "delhi govt", "दिल्ली सरकार", "दिल्ली विकास प्राधिकरण", "शहरी विकास मंत्री", "भलस्वा",
    "telangana housing board", "housing board", "mhada", "cidco", "huda", "hsvp", "rera"
  ]);
  const propertyEvent = hasKeyword(searchable, [
    "flat", "flats", "housing", "ews", "residential", "row-house", "row house", "plot", "plots", "land parcel",
    "land auction", "land sale", "lottery", "scheme", "auction", "allotment", "tenement", "redevelopment", "project", "development",
    "इंदिरम्मा", "इंदिरा आवास", "फ्लैट", "आवास योजना", "प्लॉट", "आवासीय", "भूमि", "గృహ", "ఇందిరమ్మ", "టవర్స్", "ప్లాట్లు", "ಭೂಮಿ", "ಮನೆ"
  ]);
  const adverse = hasKeyword(primary, [
    "demolished", "demolition", "fraud", "illegal", "arrested", "stalled", "cancelled", "canceled", "protest", "complaint", "penalty", "dispute",
    "delayed", "delay", "stay", "stayed", "स्थगित", "स्थगिती", "विलंब", "उशिर", "उशीर", "नाराजी", "विरोध", "युद्धजन्य", "अंतरिम आदेश", "चेष्टा"
  ]);
  const authorityIdentityVerified = article.authoritativeContent === true && (official || namedAuthority) || namedAuthority;
  return authorityIdentityVerified && (event || propertyEvent) && propertyEvent && !adverse;
}

function getVerifiedAuthorityEventCityCode(article) {
  if (!isVerifiedAuthorityPropertyEvent(article)) return "";
  const text = getArticleSearchText(article);
  if (hasWholeWordKeyword(text, ["hyderabad", "kokapet", "kphb", "hmda", "hyderabad metropolitan development authority"])) {
    return "hyderabad";
  }
  if (hasWholeWordKeyword(text, ["pune", "tathawade", "पुणे"])) {
    return "pune";
  }
  if (hasWholeWordKeyword(text, ["faridabad", "फरीदाबाद"])) {
    return "faridabad";
  }
  if (hasWholeWordKeyword(text, ["delhi", "new delhi", "dda", "delhi development authority", "ews flats", "karmjeevi awas"])) {
    return "new_delhi";
  }
  if (hasWholeWordKeyword(text, ["mumbai", "mhada", "cidco"])) return "mumbai";
  if (hasWholeWordKeyword(text, ["gurugram", "gurgaon", "hsvp", "huda"])) return "gurugram";
  return "";
}

function isConnectivityCatalystArticle(article) {
  const primaryAndUrl = `${getArticlePrimaryText(article)} ${getArticleUrlText(article)}`;

  return (
    hasCleanPrimaryAndUrlText(article) &&
    (hasTargetRegionInTitleOrUrl(article) || hasNcrMatch(article) || isFaridabadJewarGrowthArticle(article)) &&
    hasKeyword(primaryAndUrl, [...connectivityCatalystKeywords, "flyover", "underpass", "road widening", "elevated road"]) &&
    hasExplicitInfrastructurePropertyNexus(article)
  );
}

function isUnqualifiedConnectivityCatalystArticle(article) {
  const primaryAndUrl = `${getArticlePrimaryText(article)} ${getArticleUrlText(article)}`;

  return (
    hasCleanPrimaryAndUrlText(article) &&
    hasKeyword(primaryAndUrl, [...connectivityCatalystKeywords, "flyover", "underpass", "road widening", "elevated road"]) &&
    hasKeyword(primaryAndUrl, ["infrastructure", "connectivity", "expressway", "flyover", "underpass", "metro", "road", "highway"]) &&
    !isFaridabadJewarGrowthArticle(article) &&
    !isFngConnectivityCatalystArticle(article) &&
    !isTargetDominantInfrastructureCorridor(article) &&
    !hasExplicitInfrastructurePropertyNexus(article)
  );
}

function isTargetCommercialRetailProjectArticle(article) {
  const primaryAndUrl = `${getArticlePrimaryText(article)} ${getArticleUrlText(article)}`;

  return (
    hasCleanPrimaryAndUrlText(article) &&
    hasTargetRegionInPrimaryText(article) &&
    hasKeyword(primaryAndUrl, [
      "commercial complex",
      "commercial project",
      "high-street retail",
      "mall",
      "mixed-use retail",
      "open-air destination",
      "retail and f&b mix",
  "retail and f&b offerings",
      "retail centre",
      "retail center",
      "retail destination",
      "retail hub",
      "retail project",
      "shopping centre",
      "shopping center",
      "tenant mix"
    ]) &&
    hasKeyword(primaryAndUrl, [
      "adds",
      "arrival",
      "expands",
      "expansion",
      "launch",
  "लॉन्च",
  "शुरू",
      "launched",
      "launches",
      "leasing",
      "opens",
      "strengthen"
    ]) &&
    hasKeyword(primaryAndUrl, ["gurugram", "gurgaon", "faridabad", "noida", "delhi ncr"]) &&
    !hasWholeWordKeyword(primaryAndUrl, getDisqualifyingOutsideCityKeywords(article))
  );
}
function isPositiveCityMarketArticle(article) {
  const primaryAndUrl = `${getArticlePrimaryText(article)} ${getArticleUrlText(article)}`;

  return (
    hasCleanPrimaryAndUrlText(article) &&
    hasTargetRegionInTitleOrUrl(article) &&
    hasKeyword(primaryAndUrl, ["real estate", "realty", "property", "housing"]) &&
    hasKeyword(primaryAndUrl, positiveCityMarketKeywords) &&
    !hasWholeWordKeyword(primaryAndUrl, getDisqualifyingOutsideCityKeywords(article))
  );
}

function isOperationalInfrastructureOnlyArticle(article) {
  const primaryAndUrl = `${getArticlePrimaryText(article)} ${getArticleUrlText(article)}`;
  const hasOperationalSignal = hasKeyword(primaryAndUrl, [
    "bus travel",
    "bus card",
    "bus cards",
    "bus pass",
    "bus passes",
    "bus fare",
    "bus fares",
    "free bus",
    "free travel",
    "public transport",
    "public transportation",
    "commuter benefit",
    "metro fare",
    "metro fares",
    "metro card",
    "metro cards",
    "rail fare",
    "rail fares",
    "airport passenger",
    "airport operations",
    "traffic management",
    "parking operations",
    "toll operations",
    "ticketing",
    "bus service",
    "electric bus",
    "bus route",
    "double-decker",
    "lng train",
    "railway projects",
    "railway project",
    "street lights",
    "streetlight",
    "water metro",
    "metro network",
    "bus stand",
    "bus station",
    "luggage locker",
    "luggage lockers",
    "train service",
    "train services",
    "railway control",
    "railway timetable",
    "vande bharat",
    "flight operations",
    "airline service",
    "passenger traffic",
    "passenger numbers",
    "road maintenance",
    "road repair",
    "traffic diversion",
    "metro operations",
    "metro service",
    "metro timetable"
  ]);
  const transportAdministrationSignal = hasKeyword(primaryAndUrl, [
    "dtc headquarters",
    "transport headquarters",
    "public transport headquarters",
    "transport corporation",
    "bus depot",
    "fleet operations"
  ]);
  return (hasOperationalSignal || transportAdministrationSignal) && !hasMeaningfulPropertyNexus(article);
}

function isUnqualifiedTransportOrCivicDevelopmentArticle(article) {
  const primaryAndUrl = `${getArticlePrimaryText(article)} ${getArticleUrlText(article)}`;
  const bodyBeforePromotionalTail = getArticleBodyText(article).split(
    /\b(?:top rated projects|property options|explore all projects|disclaimer:)\b/i
  )[0];
  const evidenceArticle = {
    ...article,
    articleText: bodyBeforePromotionalTail,
    fullArticleText: bodyBeforePromotionalTail
  };
  const text = getArticleSearchText(evidenceArticle);
  const telecomHeadline = hasKeyword(primaryAndUrl, ["5g", "telecom", "telecom sector", "mobile subscribers"]);
  const telecomOnly = telecomHeadline &&
    !hasKeyword(getArticlePrimaryText(article), [
      "real estate", "realty", "property", "housing", "residential", "commercial",
      "office space", "land parcel", "plots", "township", "project development"
    ]);

  if (telecomOnly) {
    return true;
  }
  const transportOrCivicSignal = hasKeyword(text, [
    "railway network", "railway infrastructure", "railway projects", "railway project",
    "railway station", "railway line", "rail line", "road project", "model route",
    "flyover", "underpass", "metro phase", "metro corridor", "metro line", "bridge",
    "civic maintenance", "corpus fund", "public facilities", "public health",
    "telecom sector", "5g", "mobile subscribers", "broadband subscribers", "digital transformation"
  ]);

  if (!transportOrCivicSignal) {
    return false;
  }

  // Generic transport headlines must carry the property/development object
  // in the headline or description itself. Body copy and SEO appendices often
  // add speculative "real-estate impact" sections to an otherwise ordinary
  // road story; those cannot create the nexus after the fact.
  const headlinePropertyNexus = hasKeyword(getArticlePrimaryText(evidenceArticle), [
    "real estate", "realty", "property", "housing", "residential", "commercial",
    "land parcel", "plots", "township", "mixed-use", "development zone",
    "property market", "office development", "retail development", "logistics park",
    "industrial park", "warehouse", "warehousing"
  ]);
  if (!headlinePropertyNexus) {
    return true;
  }

  return (
    !hasExplicitInfrastructurePropertyNexus(evidenceArticle) &&
    !hasKeyword(text, [
      "residential project", "commercial project", "housing project", "township",
      "land parcel", "plots allotted", "office space",
      "property market", "real estate market", "property prices", "housing demand", "tod",
      "transit-oriented development", "mixed-use development"
    ])
  );
}

function hasMeaningfulPropertyNexus(article) {
  const text = getArticleSearchText(article);
  const primaryAndUrl = `${getArticlePrimaryText(article)} ${getArticleUrlText(article)}`;
  const propertyTerms = [
    "real estate", "realty", "property", "properties", "housing", "residential", "commercial",
    "plot", "plots", "land parcel", "land acquisition", "land allotment", "township", "apartment",
    "builder", "developer", "project", "sector development", "housing scheme", "property market",
    "site", "sites", "auction", "allotment", "demarcation", "development benefits", "development zone", "new sectors",
    "warehouse", "warehousing", "logistics park", "industrial park",
    "रियल एस्टेट", "प्रॉपर्टी", "आवास", "जमीन", "भूमि", "प्लॉट", "परियोजना", "प्रोजेक्ट", "निर्माण"
  ];
  const infrastructureTerms = [
    "infrastructure", "power supply", "electricity", "transformer", "substation", "sub-station",
    "water supply", "water pipeline", "sewer", "sewage", "drainage", "street light", "streetlight",
    "road repair", "road maintenance", "traffic", "broadband", "telecom", "bus service", "railway service",
    "metro", "expressway", "airport", "connectivity", "industrial corridor"
  ];
  const hasPropertyTerm = hasKeyword(text, propertyTerms);
  const hasInfrastructureTerm = hasKeyword(text, infrastructureTerms);

  if (!hasInfrastructureTerm || !hasPropertyTerm) {
    return false;
  }

  if (hasKeyword(primaryAndUrl, [
    "logistics park", "industrial park", "warehouse", "warehousing", "residential project",
    "commercial project", "housing project", "plotted development", "township development"
  ])) {
    return true;
  }

  // A property word somewhere in a long article is not enough. Require the
  // clean article context to connect the infrastructure event to a property,
  // land, project, sector, or development consequence.
  const contextualNexus = [
    /\b(?:infrastructure|connectivity|expressway|metro|airport|road|power|water)\b[^.!?]{0,140}\b(?:real estate|realty|property|housing|residential|commercial|plots?|land|township|project|sectors?|development benefits|development zones?|new sectors)\b/i,
    /\b(?:real estate|realty|property|housing|residential|commercial|plots?|land|township|project|sectors?|development benefits|development zones?|new sectors)\b[^.!?]{0,140}\b(?:infrastructure|connectivity|expressway|metro|airport|road|power|water)\b/i,
    /\b(?:unlocks?|supports?|enables?|opens?|connects?|serves?|cataly[sz]es?|drives?)\b[^.!?]{0,100}\b(?:new\s+)?(?:sectors?|townships?|housing|residential|commercial|industrial\s+plots?|land\s+parcels?|real\s+estate|property)\b/i,
    /\b(?:authority|development authority|hsvp|huda|dda|gnida|noida|yeida|gmda)\b[^.!?]{0,120}\b(?:land|plot|plots|housing|property|scheme|auction|allotment|sector|township|project)\b/i
  ];

  return contextualNexus.some((pattern) => pattern.test(text)) ||
    contextualNexus.some((pattern) => pattern.test(primaryAndUrl));
}

function hasPositivePropertyRightsEvent(article) {
  const text = getArticleSearchText(article);
  const readable = article.fullArticleRead === true || article.officialDocumentRead === true;
  const rightsEvent = /\b(?:ownership rights?|property rights?|house[- ]site(?:s)?|regulari[sz]ation pattas?|title deeds?|land titles?)\b/i.test(text)
    && /\b(?:famil(?:y|ies)|resident(?:s)?|beneficiar(?:y|ies)|pattas?|title|regulari[sz]ed|distributed|allotted|granted|received)\b/i.test(text);
  const adverse = /\b(?:evict(?:ed|ion)|demolish(?:ed|ion)|fraud|illegal possession|forcible|dispute|litigation|distress|default|penalty|raid|enforcement)\b/i.test(text);
  return readable && rightsEvent && !adverse;
}

function hasExplicitInfrastructurePropertyNexus(article) {
  const text = getArticleSearchText(article);
  const primaryAndUrl = `${getArticlePrimaryText(article)} ${getArticleUrlText(article)}`;
  const explicitNexusPatterns = [
    /\b(?:residential|commercial|office|retail|housing|mixed[- ]use)\s+(?:project|development|complex|township|corridor)\b/i,
    /\b(?:township|plotted development|plot scheme|land parcel|tod|transit-oriented development|development zone|sector development|new sector)\b/i,
    /\b(?:land acquisition|land allotment|plots? allotted)\s+(?:for|to)\s+(?:the\s+)?(?:development|housing|project|township|sector|commercial|residential)\b/i,
    /\b(?:unlocks?|enables?|supports?|serves?|connects?|cataly[sz]es?|drives?)\b.{0,120}\b(?:housing|residential|commercial|office|retail|township|plots?|land parcels?|real estate|property market|development zone|mixed[- ]use)\b/i,
    /\b(?:housing demand|property prices?|real estate market|commercial demand|office demand)\b.{0,80}\b(?:rise|rises|boost|boosts|increase|increases|impact|impacting|benefit|benefits)\b/i
  ];

  return explicitNexusPatterns.some((pattern) => pattern.test(text)) ||
    explicitNexusPatterns.some((pattern) => pattern.test(primaryAndUrl));
}

function hasConcretePropertyNexus(article) {
  return hasMeaningfulPropertyNexus(article) && hasKeyword(getArticleSearchText(article), [
    "property", "real estate", "realty", "housing", "residential", "commercial",
    "office", "retail", "township", "land parcel", "plots", "mixed-use", "tod",
    "development zone", "development sector", "project"
  ]);
}

function isPositiveInfrastructureWithoutPropertyNexus(article) {
  if (
    isTargetDominantInfrastructureCorridor(article) ||
    isConnectivityCatalystArticle(article) ||
    isFaridabadJewarGrowthArticle(article) ||
    isFaridabadNcrGrowthComparisonArticle(article) ||
    isNcrCommercialOfficeMarketArticle(article) ||
    isAuthorityPipelineArticle(article)
  ) {
    return false;
  }

  const text = getArticleSearchText(article);
  const primaryAndUrl = `${getArticlePrimaryText(article)} ${getArticleUrlText(article)}`;
  const infrastructureOnly = hasKeyword(primaryAndUrl, [
    "infrastructure", "power supply", "electricity", "transformer", "substation", "sub-station",
    "water supply", "water pipeline", "sewer", "sewage", "drainage", "street light", "streetlight",
    "road repair", "road maintenance", "traffic management", "broadband", "telecom", "bus service",
    "railway service", "generic infrastructure", "utility upgrade", "industrial utility"
  ]);

  return infrastructureOnly && !hasMeaningfulPropertyNexus(article) && !isOperationalInfrastructureOnlyArticle(article);
}

function isStrongPositiveMarketOrInfrastructureArticle(article) {
  const primaryAndUrl = `${getArticlePrimaryText(article)} ${getArticleUrlText(article)}`;
  const disqualifyingOutsideCities = getDisqualifyingOutsideCityKeywords(article).filter(
    (keyword) => !["faridabad", "gurugram", "gurgaon", "noida"].includes(keyword)
  );

  return (
    hasCleanPrimaryAndUrlText(article) &&
    (hasTargetRegionInTitleOrUrl(article) || hasNcrMatch(article)) &&
    hasKeyword(primaryAndUrl, [
      "appreciation",
      "built-up area",
      "built up area",
      "capital financial center",
      "financial center",
      "expressway",
  "एक्सप्रेसवे",
      "interchange",
      "invest",
      "investment",
  "निवेश",
      "leasing",
      "metro",
  "मेट्रो",
      "office",
      "rental yield",
      "rental yields",
      "road approved"
    ]) &&
    hasKeyword(primaryAndUrl, [
      "approval",
  "मंजूरी",
      "approved",
  "मंजूर",
      "capital appreciation",
  "3 crore budget",
  "home buyer",
  "home-buyer",
      "development",
      "expands",
      "growth",
  "विकास",
      "infrastructure",
  "इंफ्रास्ट्रक्चर",
  "बुनियादी ढांचा",
      "market",
      "open",
      "opens",
      "project",
  "परियोजना",
  "प्रोजेक्ट",
      "takes shape",
      "real estate",
  "रियल एस्टेट",
  "रियल्टी",
      "realty",
      "rental yield",
      "rental yields",
      "to open",
      "to invest"
    ]) &&
    !hasWholeWordKeyword(primaryAndUrl, disqualifyingOutsideCities)
  );
}

function isNoidaDeveloperBlogArticle(article) {
  const host = getArticleHost(article);
  const urlText = getArticleUrlText(article);

  return ["atsgreens.com", "prateekgroup.com"].includes(host) && urlText.includes("/blog");
}

function hasNoidaDeveloperBlogQualitySignal(article) {
  const primaryAndUrl = `${getArticlePrimaryText(article)} ${getArticleUrlText(article)}`;

  return (
    article.cityCode === "noida" &&
    hasCleanPrimaryAndUrlText(article) &&
    hasTargetRegionInTitleOrUrl(article) &&
    hasKeyword(primaryAndUrl, [
      "airport",
      "builder",
      "capital values",
      "connectivity",
      "expressway",
  "एक्सप्रेसवे",
      "greater noida",
      "jewar",
      "launch",
  "लॉन्च",
  "शुरू",
      "market data",
      "metro",
  "मेट्रो",
      "noida airport",
      "noida expressway",
      "price",
      "prices",
      "project",
  "परियोजना",
  "प्रोजेक्ट",
      "projects",
      "rera",
      "sector",
      "sector 150"
    ]) &&
    hasKeyword(primaryAndUrl, ["apartment", "builder", "housing", "investment", "property", "real estate", "residential"])
  );
}

function isPositiveCivicInfrastructureArticle(article) {
  const primaryAndUrl = `${getArticlePrimaryText(article)} ${getArticleUrlText(article)}`;

  return (
    hasCleanPrimaryAndUrlText(article) &&
    hasTargetRegionInTitleOrUrl(article) &&
    hasKeyword(primaryAndUrl, [
      "authority hq",
  "allottees",
      "charging stations",
      "industrial projects",
      "kiosks",
      "metro station",
  "outbids competitors",
      "sports complex"
    ]) &&
    hasKeyword(primaryAndUrl, ["add", "allot", "building", "emerges", "inaugurate", "launch", "project", "spend"]) &&
    !hasKeyword(primaryAndUrl, negativePhraseKeywords) &&
    !hasWholeWordKeyword(primaryAndUrl, ["accident", "arrest", "chargesheet", "crime", "fraud", "illegal", "murder", "police", "suicide"])
  );
}

function isPositiveTargetBusinessOrDevelopmentArticle(article) {
  return (
    isTargetRealEstateCorporateUpdate(article) ||
    isLeadershipBusinessConfidenceArticle(article) ||
    isLuxuryTransactionArticle(article) ||
    isAuthorityPipelineArticle(article) ||
    isConnectivityCatalystArticle(article) ||
    isPositiveCivicInfrastructureArticle(article) ||
    isTargetCommercialRetailProjectArticle(article) ||
    isStrongPositiveMarketOrInfrastructureArticle(article) ||
    isPositiveCityMarketArticle(article)
  );
}

function classifyArticle(article) {
  if (isCommodityOrMarketPriceReportWithoutPropertyEvent(article)) {
    return "reject_relevance";
  }

  if (isNegativeNews(article)) {
    return "reject_negative";
  }

  if (isClearlyOffTopicNonDevelopmentArticle(article)) {
    return "reject_relevance";
  }

  if (isEducationOnlyAnnouncement(article)) {
    return "reject_relevance";
  }

  if (isNcrCommercialOfficeMarketArticle(article)) {
    return "ncr_office_market";
  }

  if (isFaridabadJewarGrowthArticle(article)) {
    return "faridabad_jewar_catalyst";
  }

  if (isTargetDominantInfrastructureCorridor(article)) {
    return "target_corridor";
  }

  if (isConnectivityCatalystArticle(article)) {
    return "connectivity_catalyst";
  }

  if (isFaridabadNcrGrowthComparisonArticle(article)) {
    return "positive_city_market";
  }

  if (isAuthorityPipelineArticle(article)) {
    return "authority_pipeline";
  }

  if (isLuxuryTransactionArticle(article)) {
    return "luxury_transaction";
  }

  if (isTargetRealEstateCorporateUpdate(article)) {
    return "developer_corporate_positive";
  }

  if (isLeadershipBusinessConfidenceArticle(article)) {
    return "leadership_confidence";
  }

  if (isTargetProjectAwardArticle(article)) {
    return "project_development";
  }

  if (isTargetCommercialRetailProjectArticle(article)) {
    return "commercial_retail_project";
  }

  if (isPositiveCityMarketArticle(article)) {
    return "positive_city_market";
  }

  if (isStrongPositiveMarketOrInfrastructureArticle(article)) {
    return "positive_market_infrastructure";
  }

  if (isPositiveTargetProjectUpdate(article) || (hasRealEstateEvidence(article) && hasSpecificProjectOrDevelopmentSignal(article))) {
    return "project_development";
  }

  return "unclassified";
}

function isEducationOnlyAnnouncement(article) {
  const primaryText = getArticlePrimaryText(article);
  const urlText = getArticleUrlText(article);
  const text = `${primaryText} ${urlText}`;
  const educationSignal = hasWholeWordKeyword(text, [
    "admission",
    "admissions",
    "academic programme",
    "academic program",
    "analytics",
    "bachelor",
    "campus placement",
    "course",
    "degree",
    "entrance exam",
    "faculty",
    "institute",
    "mba",
    "phd",
    "programme",
    "program",
    "snap",
    "students",
    "university"
  ]);
  const realEstateSignal = hasWholeWordKeyword(text, [
    "apartment",
    "builder",
    "commercial",
    "developer",
    "housing",
    "land",
    "plot",
    "property",
    "real estate",
    "realty",
    "township"
  ]);

  return educationSignal && !realEstateSignal;
}

function hasConcretePropertyEvent(article) {
  const primary = getArticlePrimaryText(article);
  // Full-page extraction can include related-story rails, newsletter copy,
  // and recommendation modules. They must not manufacture a property event
  // for a corporate article whose actual lead is about another transaction.
  const body = getArticleBodyText(article).split(
    /\b(?:top rated projects|property options|explore all projects|read more news on|prime exclusives|investment ideas)\b/i
  )[0].slice(0, 3500);
  const eventText = `${primary} ${body}`;
  // Decimal land/site measurements (for example 5.4-acre) are not sentence
  // boundaries and must not break the bounded action-to-property matcher.
  const normalizedEventText = eventText.replace(/(\d)\.(\d)/g, "$1$2");
  const propertyObject = "(?:real estate|realty|property|properties|housing|residential|commercial|apartment|apartments|homes?|plots?|land parcel|land acquisition|township|warehouse|warehousing|logistics park|industrial park|office space|retail space|redevelopment|project|scheme|allotment|registration)";
  const eventAction = "(?:launch(?:ed|es)?|approv(?:e|es|ed|al)|acquir(?:e|ed|es)|purchas(?:e|ed|es)|sell|sold|sale|registr(?:ation|ered)|leas(?:e|ed|es)|rent(?:ed|s)?|allot(?:ment|ted)?|auction(?:ed|s)?|construct(?:ion|ed|s)|complet(?:ion|ed)|develop(?:ed|ing|ment|s)?|plan(?:s|ned)?|invest(?:ed|ment|s)?|redevelop(?:ed|ment|s)?|sign(?:ed|s)?|conver(?:sion|ted)|transact(?:ion|ions)?)";

  // Require the action and the concrete property object to occur in the same
  // local phrase. The primary story must also contain a property or event
  // clue; generic related-story text in a long page cannot manufacture an
  // otherwise absent real-estate event.
  const concreteEvent = new RegExp(`\\b${eventAction}\\b[^.!?]{0,100}\\b${propertyObject}\\b|\\b${propertyObject}\\b[^.!?]{0,100}\\b${eventAction}\\b`, "i");
  const primaryEventClue = new RegExp(`\\b${propertyObject}\\b|\\b${eventAction}\\b`, "i").test(primary);
  if (primaryEventClue && concreteEvent.test(normalizedEventText) && !hasExplicitlyNegatedPropertyEvent(article)) return true;

  const primaryAndUrl = `${primary} ${getArticleUrlText(article)}`;
  if (new RegExp(`\\b(?:named|specific|identified|new|upcoming|proposed|approved|launched|acquired|leased|allotted|registered)\\b[^.!?]{0,100}\\b${propertyObject}\\b`, "i").test(primaryAndUrl)) return true;

  // Native-language city sources must meet the same event standard as English
  // sources: a concrete property object plus a constructive event action in
  // the article's own primary text. A city desk alone is never enough.
  const regionalPropertyObject = /(?:गृहनिर्माण|आवासीय|मालमत्ता|जमीन|भूखंड|ફ્લેટ|રહેણાંક|આવાસ|મિલકત|જમીન|ଆବାସନ|ଘର|ଜମି|ସମ୍ପତ୍ତି|ఇల్లు|భూమి|ఆస్తి|வீடு|நிலம்|சொத்து|മನೆ|ಭೂಮಿ|ಸ್ವತ್ತು)/u;
  const regionalEventAction = /(?:मंजुरी|मंजूर|विकास|बांधकाम|મંજૂરી|મંજૂર|વિકાસ|બાંધકામ|ଅନୁମୋଦନ|ବିକାଶ|ନିର୍ମାଣ|అనుమతి|అభివృద్ధి|నిర్మాణం|அனுமதி|வளர்ச்சி|கட்டுமானம்|അനുമതി|വികസനം|നിർമ്മാണം|ಅನುಮತಿ|ಅಭಿವೃದ್ಧಿ|ನಿರ್ಮಾಣ)/u;
  return regionalPropertyObject.test(primary) && regionalEventAction.test(primary);
}

function hasExplicitlyNegatedPropertyEvent(article) {
  const text = `${getArticlePrimaryText(article)} ${getArticleBodyText(article)}`;
  return /\b(?:no|not|without|lacks?|lacking|absence of|none of|does not|did not|has not|no concrete|no named|no specific)\b[^.!?]{0,80}\b(?:named |specific |concrete )?(?:real estate|property|housing|residential|commercial|land|plot|township|project)?\s*(?:project\s+)?(?:launch|approval|development|construction|allotment|acquisition|lease|sale|registration)\b/i.test(text);
}

function isCorporateTransactionWithoutPropertyEvent(article) {
  const primary = getArticlePrimaryText(article);
  const searchable = getArticleSearchText(article);
  const corporateTransaction = hasKeyword(primary, [
    "cci", "competition commission", "corporate restructuring", "internal restructuring",
    "merger", "merger approval", "stake acquisition", "shareholding", "corporate deal",
    "corporate transaction", "approves deals", "approved deals"
  ]) || hasKeyword(searchable, [
    "competition commission of india", "internal restructuring", "corporate restructuring"
  ]);

  if (!corporateTransaction) {
    return false;
  }

  const equityOnlyTransaction = /\b(?:acquir(?:e|ed|es)|buy|bought|purchase(?:d|s)?|takeover|take a stake|shareholding)\b[^.!?]{0,100}\b(?:stake|shareholding|shares?|company|control)\b/i.test(searchable);
  const explicitPropertyAsset = /\b(?:land parcel|land acquisition|residential project|commercial project|housing project|office space|retail space|warehouse|logistics park|industrial park|township|property asset|real estate asset)\b/i.test(searchable);

  if (equityOnlyTransaction && !explicitPropertyAsset) {
    return true;
  }

  // Company, securities, highway, hospitality, and other CCI transactions
  // cannot become property coverage from generic words such as project,
  // development, investment, or deal. A material property object and action
  // must occur in the same bounded phrase before this guard yields.
  return !hasConcretePropertyEvent(article);
}

function hasSpecificPropertyEventInLead(article) {
  const lead = `${getArticlePrimaryText(article)} ${String(article.articleText || "").slice(0, 1200)} ${getArticleUrlText(article)}`;
  const object = "(?:residential|commercial|housing)\\s+project|named\\s+(?:project|property)|specific\\s+(?:project|property|land)|land parcel|plots?|township|logistics park|industrial park|warehouse|warehousing|office space|retail space|apartments?|housing scheme";
  const action = "(?:launch(?:ed|es)?|approv(?:e|es|ed|al)|acquir(?:e|ed|es)|purchas(?:e|ed|es)|sold|sale|registr(?:ation|ered)|leas(?:e|ed|es)|allot(?:ment|ted)?|auction(?:ed|s)?|construct(?:ion|ed|s)|complet(?:ion|ed)|develop(?:ed|ing|ment|s)?|invest(?:ed|ment|s)?|redevelop(?:ed|ment|s)?|transact(?:ion|ions)?)";
  return new RegExp(`\\b${action}\\b[^.!?]{0,100}\\b${object}\\b|\\b${object}\\b[^.!?]{0,100}\\b${action}\\b`, "i").test(lead);
}

function isGenericCommentaryWithoutConcreteEvent(article) {
  const primary = getArticlePrimaryText(article);
  const searchable = getArticleSearchText(article);
  const formatSignal = /\b(?:interview|opinion|panel|discussion|commentary|thought leadership|trend|trends|perspective|industry leaders?|conference|summit|micro-?markets?|growth map|moving towards|assess(?:es|ing)?)\b/i.test(primary);
  const bodyFormatSignal = /\b(?:speaking at|in an interview|panel discussion|industry leaders?|shares his perspective|research report|thought leadership|broad market|tier[- ]2 cities|rural[- ]urban transition)\b/i.test(searchable);
  if (!(formatSignal || bodyFormatSignal)) return false;

  const leadArticle = { ...article, articleText: String(article.articleText || "").slice(0, 1200) };
  const primaryEvent = { ...article, articleText: "" };
  return !hasSpecificPropertyEventInLead(leadArticle) || !hasSpecificPropertyEventInLead(primaryEvent);
}

function isGenericPolicyCommentaryWithoutConcreteEvent(article) {
  const primary = getArticlePrimaryText(article);
  const searchable = getArticleSearchText(article);
  if (/\bbuilding plan approvals?\b/i.test(primary) &&
      !/\b(?:named|specific)\s+(?:property|project|plot|land)|\b(?:residential|commercial|housing)\s+project\b|\bplot(?:s)?\b|\bland parcel\b/i.test(primary)) {
    return true;
  }
  const policySignal = /\b(?:rera|regulation|regulatory|policy|building plan approval|building plan approvals|self-certif(?:y|ication)|online approval system)\b/i.test(`${primary} ${searchable}`);
  if (!policySignal) return false;

  const genericSignal = /\b(?:build trust|should|must|will play a key role|discussion|conference|panel|commentary|system|dashboard|sms|email alerts|self-certif(?:y|ication))\b/i.test(`${primary} ${searchable}`);
  const leadArticle = { ...article, articleText: String(article.articleText || "").slice(0, 1200) };
  const primaryEvent = { ...article, articleText: "" };
  return genericSignal && (!hasSpecificPropertyEventInLead(leadArticle) || !hasSpecificPropertyEventInLead(primaryEvent));
}

function isNonRealEstateBusinessExpansion(article) {
  const primary = getArticlePrimaryText(article);
  const searchable = getArticleSearchText(article);
  const operationalSignal = /\b(?:manufactur(?:e|ing)|electronics|production capacity|plant operations?|factory operations?|component placement|server and ai boards?|business capacity|production line|output)\b/i.test(`${primary} ${searchable}`);
  if (!operationalSignal) return false;

  const propertyEvent = /\b(?:acquir(?:e|ed|es)|purchas(?:e|d|es)|land parcel|industrial plot|major property lease|warehouse lease|logistics park|industrial park|specific industrial property|developer-led)\b/i.test(`${primary} ${searchable}`);
  return !propertyEvent;
}

function isAdverseConstructionRestrictionArticle(article) {
  const text = `${getArticlePrimaryText(article)} ${getArticleBodyText(article)}`;
  const legalDecision = /\b(?:high court|supreme court|court|\bhc\b|ngt|tribunal|bench|petition)\b/i.test(text);
  const restriction = /\b(?:bars?|ban(?:s|ned)?|prohibit(?:s|ed|ing)?|freez(?:e|es|ing)|restrain(?:s|ed|ing)|halt(?:s|ed|ing)|stopp?(?:s|ed|ing))\b/i.test(text);
  const propertyActivity = /\b(?:construction|development|third[- ]party rights?|planning freeze|land|project|property|housing|residential|commercial)\b/i.test(text);
  return legalDecision && restriction && propertyActivity;
}

function isMunicipalWasteEnforcementArticle(article) {
  const text = `${getArticlePrimaryText(article)} ${getArticleBodyText(article)}`;
  const wasteAdministration = /\b(?:construction and demolition waste|c&d waste|debris management|waste management plan|waste portal)\b/i.test(text)
    || /(?:मलबा प्रबंधन|निर्माण और तोड़फोड़ मलबे|सीएंडडी वेस्ट|वेस्ट मैनेजमेंट प्लान)/u.test(text);
  const enforcement = /\b(?:mandatory|violation|penalt(?:y|ies)|fine(?:s|d)?|stop work|registration required|enforcement)\b/i.test(text)
    || /(?:अनिवार्य|उल्लंघन|जुर्माना|कार्रवाई|रोक|पंजीकरण)/u.test(text);
  return wasteAdministration && enforcement;
}

function isCulturalPublishingArticle(article) {
  const text = `${getArticlePrimaryText(article)} ${getArticleBodyText(article)}`;
  const publishing = /\b(?:book|edition|literature|publisher|published|publication|printing press|scripture)\b/i.test(text)
    || /(?:श्रीरामचरितमानस|गीताप्रेस|पुस्तक|संस्करण|साहित्य|प्रकाशित|प्रकाशन)/u.test(text);
  const materialPropertyObject = /\b(?:real estate|realty|property|housing|residential|commercial|land parcel|plot|township|apartment|office space|warehouse)\b/i.test(text)
    || /(?:रियल एस्टेट|प्रॉपर्टी|आवासीय|व्यावसायिक|भूखंड|फ्लैट|गृहनिर्माण|मालमत्ता|રહેણાંક|મિલકત|આવાસ|ଆବାସନ)/u.test(text);
  return publishing && !materialPropertyObject;
}

function isGenericCivicWorksWithoutPropertyNexus(article) {
  const text = `${getArticlePrimaryText(article)} ${getArticleBodyText(article)}`;
  const civicWorks = /\b(?:road repair|road maintenance|street lights?|drainage|drains?|footpath|village road|rural road|right of way)\b/i.test(text)
    || /(?:सड़क|ड्रेनेज|नाली|स्ट्रीट लाइट|मरम्मत|गांव)/u.test(text);
  const materialPropertyObject = /\b(?:real estate|realty|property|housing|residential|commercial|land parcel|plots?|township|apartments?|office space|warehouse|industrial park|logistics park)\b/i.test(text)
    || /(?:रियल एस्टेट|प्रॉपर्टी|आवासीय|व्यावसायिक|भूखंड|फ्लैट|गृहनिर्माण|मालमत्ता)/u.test(text);
  return civicWorks && !materialPropertyObject;
}

function isPoliticalOrAdministrativeProcessArticle(article) {
  const text = `${getArticlePrimaryText(article)} ${getArticleBodyText(article)}`;
  const administrativeProcess = /\b(?:panchayat|polls?|elections?|ordinance|administrators?|cabinet amendment)\b/i.test(text)
    || /(?:पंचायत|चुनाव|अध्यादेश|प्रशासक|मंत्रिमंडल)/u.test(text);
  const materialPropertyObject = /\b(?:real estate|realty|property|housing|residential|commercial|land parcel|plots?|township|apartments?|office space|warehouse)\b/i.test(text)
    || /(?:रियल एस्टेट|प्रॉपर्टी|आवासीय|व्यावसायिक|भूखंड|फ्लैट|गृहनिर्माण|मालमत्ता)/u.test(text);
  return administrativeProcess && !materialPropertyObject;
}

function isClearlyOffTopicNonDevelopmentArticle(article) {
  const title = getArticlePrimaryText(article);
  const text = getArticleSearchText(article);
  const articleUrl = getArticleUrlText(article);
  if (
    isMunicipalWasteEnforcementArticle(article) ||
    isCulturalPublishingArticle(article) ||
    isGenericCivicWorksWithoutPropertyNexus(article) ||
    isPoliticalOrAdministrativeProcessArticle(article)
  ) {
    return true;
  }
  if (isCorporateTransactionWithoutPropertyEvent(article)) {
    return true;
  }
  const agriculturalContext = hasKeyword(`${title} ${text}`, [
    "farm", "farming", "farmer", "farmers", "agriculture", "agricultural",
    "crop", "crops", "soil", "fertilizer", "fertiliser", "irrigation",
    "खेती", "किसान", "फसल", "मिट्टी", "उर्वरता", "खाद", "सिंचाई"
  ]);
  const materialPropertyEvent = hasKeyword(`${title} ${text}`, [
    "real estate", "realty", "property", "housing project", "residential project",
    "commercial project", "land parcel", "plot", "township", "developer", "builder",
    "रियल एस्टेट", "प्रॉपर्टी", "आवासीय परियोजना", "हाउसिंग प्रोजेक्ट", "भूखंड"
  ]);
  if (agriculturalContext && !materialPropertyEvent) {
    return true;
  }
  if (/^property development$/i.test(title.trim()) ||
      /^haryana\s*\(gurugram\)\s+rera$/i.test(title.trim())) {
    return true;
  }
  if (/(?:cm|chief minister|minister)\s+to\s+visit\b|\bto\s+visit\s+(?:singapore|australia|dubai|foreign)/i.test(title) &&
      !hasKeyword(title, ["project", "land", "plot", "housing", "township", "property", "real estate"])) {
    return true;
  }
  // City/topic feeds can leak diplomatic, trade, excise, and consumer-price
  // administration stories. Their location is real, but the event is not
  // property coverage unless the headline itself names a property event.
  if (/(?:prime minister|president|diplomatic|state visit|trade|excise|liquor|whisky|whiskey|wine|beer|alcohol)\b/i.test(title) &&
      !hasKeyword(title, ["project", "land", "plot", "housing", "township", "property", "real estate", "realty", "residential", "commercial", "developer", "builder"])) {
    return true;
  }
  // Transport-led headlines require their own property/development object.
  // A speculative real-estate sentence later in the body must not promote a
  // generic rail/road announcement into publishable property news.
  const transportPropertyEvidence = /\b(?:development benefits focused|supports?\s+(?:[a-z -]+\s+)?property\s+and\s+development|property market impact|housing demand (?:will|is expected to|expected to))\b/i.test(getArticleBodyText(article));
  if (/\b(?:namo bharat|rrts|rapid rail|metro|rail corridor|flyover|underpass|road corridor|road project)\b/i.test(title) &&
      !hasKeyword(title, ["property", "real estate", "realty", "housing", "residential", "commercial", "township", "land", "plot", "development zone", "mixed-use"]) &&
      !transportPropertyEvidence) {
    return true;
  }
  if (/\b(?:amit\s+shah|narendra\s+modi|prime\s+minister|bjp|congress|aap)\b.{0,80}\b(?:visit|rally|campaign|address(?:es|ed|ing)?|speech)\b/i.test(title) &&
      !hasKeyword(`${title} ${text}`, ["land acquisition", "land parcel", "housing project", "residential project", "commercial project", "township", "property development", "real estate project"])) {
    return true;
  }
  if (hasKeyword(title, ["grap", "ग्रेप", "air quality", "वायु गुणवत्ता", "air pollution", "pollution curbs", "pollution control"]) &&
      !hasKeyword(`${title} ${text}`, ["property development", "real estate project", "housing project", "land parcel", "township"])) {
    return true;
  }
  if (hasKeyword(title, ["diabetes", "insulin", "डायबिटीज", "इंसुलिन", "medical research", "health research", "scientists discover", "scientists uncover"]) &&
      !hasKeyword(`${title} ${text}`, ["property development", "real estate project", "housing project", "land parcel", "township"])) {
    return true;
  }
  if (hasKeyword(title, ["infrastructure boost", "development works"]) &&
      !hasKeyword(`${title} ${text}`, ["property development", "real estate project", "housing project", "land parcel", "township", "residential development", "commercial development"])) {
    return true;
  }
  if (/(?:elevated road|road corridor|road project|skywalk|interchange|landmark entry gate|multi-storey secretariat|mini secretariat|reserved forest|high-risk parks?|park safety audit|metro.*expansion|metro.*interview)/i.test(title) &&
      !hasKeyword(`${title} ${text}`, ["property", "real estate", "housing", "residential", "commercial", "township", "land parcel", "plot", "industrial park", "logistics park", "mixed-use", "tod zone", "transit-oriented development"])) {
    return true;
  }
  if (/(?:plans .*landmark entry gate|sector\s*\d+[- ]\d+ skywalk|first jewar airport.*f1|assures quality.*elevated|invits,? reits combined|wind assets)/i.test(title)) {
    return true;
  }
  if (/(?:digital map.*master plan|master plan.*2047|new dtc headquarter|planned urban development.*draft master plan|real estate shift|average home prices.*delhi[- ]ncr|housing sales rise .*units.*q[1-4]|luxury housing must move beyond)/i.test(title) &&
      !hasKeyword(title, ["project", "land parcel", "township", "housing plots", "residential launch", "commercial project"])) {
    return true;
  }
  if (isGenericCommentaryWithoutConcreteEvent(article) || isGenericPolicyCommentaryWithoutConcreteEvent(article)) {
    return true;
  }
  if (isNonRealEstateBusinessExpansion(article)) {
    return true;
  }
  if (/(?:dubai|ras al khaimah|sydney|australia|london|singapore)\s+(?:property|real estate|rental|investor)/i.test(`${title} ${text}`) &&
      !hasKeyword(`${title} ${text}`, ["india", "indian city", "gurugram", "mumbai", "delhi", "noida", "pune", "hyderabad"])) {
    return true;
  }
  if (hasKeyword(title, ["namo bharat: a journey so far", "metro expansion", "metro’s expansion", "metro's expansion"]) &&
      !hasKeyword(`${title} ${text}`, ["property development", "real estate project", "housing project", "land parcel", "township", "residential project"])) {
    return true;
  }
  // Topic pages can leak unrelated national stories into a city-specific
  // realty feed. A source city is routing evidence, not article relevance.
  // Keep these exclusions deliberately narrow and require the absence of a
  // material property/development nexus before rejecting.
  const materialPropertyContext = hasKeyword(`${title} ${text}`, [
    "real estate", "realty", "property development", "property market", "housing project",
    "residential project", "commercial project", "office development", "retail development",
    "township", "plotted development", "land parcel", "land acquisition", "land allotment",
    "builder", "developer", "warehouse", "warehousing", "logistics park", "industrial park",
    "mixed-use", "transit-oriented development", "tod zone", "development zone", "new sectors"
  ]);
  const automotiveProductStory = hasKeyword(title, [
    "car", "cars", "suv", "facelift", "powertrain", "pre-bookings", "pre bookings",
    "led drl", "ex-showroom", "automobile", "motorcycle", "bike launch"
  ]) && hasKeyword(`${title} ${text}`, ["launch", "launches", "teaser", "features", "design", "price"]);
  if (automotiveProductStory && !materialPropertyContext) return true;

  const nonPropertyInvestmentOutreach = hasKeyword(title, [
    "cm sai reaches", "cm arrives", "chief minister reaches", "chief minister arrives",
    "pitch state's investment", "pitch state investment", "seek investment opportunities",
    "global investors", "investment potential", "investment prospects"
  ]) && hasKeyword(`${title} ${text}`, ["singapore", "investors", "investment", "forum", "delegation"]);
  if (nonPropertyInvestmentOutreach && !materialPropertyContext) return true;

  const civicUtilityOrEnvironmentalProject = hasKeyword(title, [
    "waste processing", "landfill", "ev charging", "ev charging infrastructure",
    "charging infrastructure", "charging stations", "biogas plant", "waste management",
    "sewage treatment", "water treatment", "street lights", "luggage lockers"
  ]);
  if (civicUtilityOrEnvironmentalProject && !materialPropertyContext) return true;

  if (/\b(?:haryana|gurugram|gurgaon)\b.{0,20}\brera\b/i.test(title) &&
      !hasKeyword(`${title} ${text}`, ["approves", "approved", "launches", "project registered", "project registration", "completion certificate"])) {
    return true;
  }
  if (hasKeyword(`${title} ${text}`, ["beneficiaries", "families benefited", "लाभार्थी", "लाभ मिला"]) &&
      !hasKeyword(`${title} ${text}`, ["property", "real estate", "housing", "residential", "commercial", "plot", "township", "project"])) {
    return true;
  }
  const sportsContext = hasKeyword(`${title} ${articleUrl}`, [
    "sports", "sport", "nfl", "football", "tennis", "cricket", "athlete", "athletes",
    "six flags", "super bowl", "premier league", "nba", "fifa"
  ]);
  const concretePropertyEvent = hasKeyword(`${title} ${text}`, [
    "real estate project", "property development", "residential project", "commercial project",
    "housing project", "land parcel", "land acquisition", "township", "builder", "developer",
    "realty", "real estate", "housing development", "property launch", "stadium development",
    "sports complex", "sports city"
  ]);

  if (sportsContext && !concretePropertyEvent) return true;

  const hasConcreteDevelopment = hasKeyword(title, [
    "land acquisition", "land parcel", "land purchase", "plot", "housing project", "residential project",
    "commercial project", "township", "real estate development", "property development", "construction project",
    "project approval", "project approved", "project launch", "developer", "builder", "office space", "warehouse",
    "textile park", "industrial park", "logistics park"
  ]);

  if (hasConcreteDevelopment) return false;

  // Transport and civic works need an explicit property/development event.
  // A city name, construction budget, station, corridor, or generic growth
  // language is not enough to turn an infrastructure article into property
  // coverage. Keep genuine TOD and property-linked corridor stories eligible.
  const genericInfrastructure = hasWholeWordKeyword(title, [
    "metro", "railway", "rail line", "tbm", "tunnel", "road", "flyover", "bridge",
    "port", "shipping", "transport", "airport", "bus stand", "bus service", "corridor"
  ]);
  const explicitInfrastructurePropertyNexus = hasKeyword(`${title} ${text}`, [
    "property", "real estate", "housing", "residential development", "commercial development", "office development",
    "retail real estate", "township", "plotted development", "land parcel for development",
    "development sector", "development zone", "named real estate project", "property project",
    "mixed-use development", "transit-oriented development", "tod zone", "tod district",
    "authority plots", "authority allotment", "logistics park", "industrial park", "warehouse development",
    "real estate growth", "property market impact", "regional real estate", "development benefits"
  ]);
  if (genericInfrastructure && !explicitInfrastructurePropertyNexus) return true;

  const politicalAdministrativeOnly = hasKeyword(title, [
    "cm to visit", "chief minister to visit", "minister to visit", "delegation to",
    "political visit", "rally", "speech", "summit", "round-table", "roundtable",
    "meeting with investors", "broad policy"
  ]) && !hasConcreteDevelopment;
  if (politicalAdministrativeOnly && !explicitInfrastructurePropertyNexus) return true;

  const nonRealEstateCommercialExpansion = hasKeyword(title, [
    "jewellery showroom", "jewelry showroom", "showroom launch", "showroom launches",
    "restaurant opening", "brand store", "new outlet", "new branch", "dealership",
    "clinic opening", "school opening", "hotel opening", "multiplex opening",
    "multiplex launches", "launches multiplex", "new multiplex", "second multiplex",
    "cinema opening", "cinema launches"
  ]) && !hasKeyword(`${title} ${text}`, [
    "commercial lease", "lease transaction", "retail development", "mall development",
    "commercial project", "property acquisition", "land acquisition", "development agreement",
    "office space", "retail space lease", "mixed-use"
  ]);
  if (nonRealEstateCommercialExpansion) return true;

  if (hasKeyword(title, ["toll contract", "toll contracts", "toll collection contract"])) return true;
  if (hasKeyword(title, ["street lights", "streetlight", "luggage locker", "luggage lockers"]) && hasKeyword(title, ["repair", "maintain", "maintenance", "install"])) return true;
  if (hasKeyword(title, ["private college", "private colleges", "college affiliation", "education affiliation", "university affiliation"])) return true;
  if (hasKeyword(title, ["ipo", "drhp", "share-swap", "share swap", "equity stake", "stake sale"]) && !hasKeyword(title, ["land", "plot", "housing", "project", "township"])) return true;
  const propertyNexus = hasKeyword(text, [
    "real estate", "realty", "property", "housing", "residential", "commercial", "plot", "land parcel",
    "township", "apartment", "builder", "developer", "warehouse", "textile park", "industrial park",
    "logistics park", "office space", "redevelopment", "allotment", "auction", "rera", "retail",
    "tenant mix", "shopping center", "shopping centre", "mall", "mixed-use"
  ]);
  const genericCivicOrAdministration = hasKeyword(text, [
    "roads", "road work", "drinking water", "power", "healthcare", "education", "revenue records",
    "land records", "record correction", "digital records", "tehsil", "tehsils", "correction module",
    "government service", "e-governance"
  ]);
  if (genericCivicOrAdministration && !propertyNexus && !hasKeyword(title, ["land acquisition", "plot", "housing", "residential", "commercial", "property", "real estate"])) return true;
  const broadNonPropertyInvestment = hasKeyword(title, ["investment", "invest", "projects underway"]) &&
    hasKeyword(text, ["energy", "aviation", "data centres", "data centers", "coal gasification", "urban regeneration"]) &&
    !propertyNexus;
  if (broadNonPropertyInvestment) return true;
  const promotionalExpo = /(?:property|real estate|housing|പ്രോപ്പർട്ടി|റിയൽ എസ്റ്റേറ്റ്|ആവാസ).{0,50}(?:expo|exhibition|എക്സ്പോ|പ്രദർശനം)/iu.test(`${title} ${text}`);
  if (promotionalExpo && !hasKeyword(title, ["project launch", "project approved", "land acquisition", "construction project", "township"])) return true;
  return false;
}

function hasStrongMaterialPropertyEvidence(article) {
  const text = `${getArticlePrimaryText(article)} ${getArticleBodyText(article)}`;
  const concretePropertyObject = /\b(?:real estate|realty|property market|property development|housing|residential|commercial|apartments?|flats?|homes?|plots?|land parcels?|land acquisition|land allotment|township|mixed[- ]use|office (?:space|development)|retail development|shopping (?:mall|centre|center)|mall|warehouse|logistics park|industrial park|housing scheme|redevelopment|rera (?:project|registration)|developer project)\b/i.test(text);
  const nativePropertyObject = /(?:रियल एस्टेट|प्रॉपर्टी|संपत्ति|आवास|आवासीय|कमर्शियल|व्यावसायिक परियोजना|फ्लैट|मकान|भूखंड|प्लॉट|जमीन|भूमि (?:अधिग्रहण|आवंटन)|टाउनशिप|मॉल|हाउसिंग|पुनर्विकास|रेरा परियोजना)/u.test(text);
  return concretePropertyObject || nativePropertyObject;
}

function isGenericTransportServiceWithoutPropertyNexus(article) {
  const text = `${getArticlePrimaryText(article)} ${getArticleBodyText(article)}`;
  const transportService = /\b(?:direct flights?|new flights?|flight routes?|air services?|airline routes?|airport[- ]to[- ][a-z]+ routes?|bus services?|bus routes?|train services?|rail services?|passenger routes?|metro frequency|transport connectivity|travel connectivity)\b/i.test(text)
    || /(?:सीधी उड़ान|नई उड़ान|हवाई सेवा|विमान सेवा|बस सेवा|रेल सेवा|यात्री सेवा|यात्रा कनेक्टिविटी|बेहतर कनेक्टिविटी)/u.test(text);
  return transportService && !hasStrongMaterialPropertyEvidence(article) && !hasExplicitTransportPropertyNexus(article);
}

function isGenericStartupOrTechnologyFundraisingWithoutPropertyNexus(article) {
  const text = `${getArticlePrimaryText(article)} ${getArticleBodyText(article)}`;
  const technologyOrStartup = /\b(?:startups?|deep[- ]tech|artificial intelligence|\bAI\b|quantum (?:research|technology|computing)|software|fintech|edtech|healthtech|incubators?|accelerators?|research commerciali[sz]ation)\b/i.test(text)
    || /(?:स्टार्टअप|डीप[- ]?टेक|एआई|क्वांटम (?:रिसर्च|अनुसंधान|तकनीक)|प्रौद्योगिकी|तकनीक|उद्यमी|अनुसंधान)/u.test(text);
  const fundraising = /\b(?:fundrais(?:e|es|ing)|raises? (?:funds?|capital)|capital raise|seed round|series [a-f]|venture funding|million dollars?|billion dollars?)\b/i.test(text)
    || /(?:फंडिंग|धन[- ]?संग्रह|पूंजी जुटा|करोड़ (?:रुपये|डॉलर) जुटा|अरब डॉलर जुटा)/u.test(text);
  return technologyOrStartup && fundraising && !hasStrongMaterialPropertyEvidence(article);
}

function isPublicServiceRegistrationWithoutPropertyEvent(article) {
  const primary = getArticlePrimaryText(article);
  const publicService = /\b(?:abha|digital health|health mission|health ids?|health registration|medical registration|vaccination|immuni[sz]ation|patient (?:id|registration)|healthcare scheme)\b/i.test(primary);
  if (!publicService) return false;

  // Full-page extraction can contain navigation or related-property links.
  // A public-service story needs its own primary evidence of a property event.
  return !hasConcretePropertyEvent({ ...article, articleText: "" });
}

function isCommodityOrMarketPriceReportWithoutPropertyEvent(article) {
  const eventCore = getArticleEventCoreText(article);
  const commodityPriceEvent = /\b(?:gold|silver|bullion|grain|pulses?|vegetables?|petrol|diesel|commodity)\b[^.!?]{0,100}\b(?:price|prices|rate|rates)\b|\b(?:price|prices|rate|rates)\b[^.!?]{0,100}\b(?:gold|silver|bullion|grain|pulses?|vegetables?|petrol|diesel|commodity)\b/i.test(eventCore)
    || /(?:मंडी भाव|बाजार भाव|सोने? का भाव|चांदी का भाव|सर्राफा भाव|गेहूं का भाव|दालों? के भाव|अनाज मंडी|आज का रेट|कीमतों की सूची)/u.test(eventCore);
  const realEstatePriceEvent = /\b(?:property|housing|home|apartment|land|plot|office|warehouse|commercial)\b[^.!?]{0,100}\b(?:price|prices|rate|rates|rent|rental|lease)\b|\b(?:circle rate|collector rate|guidance value|property registration)\b/i.test(eventCore)
    || /(?:संपत्ति|प्रॉपर्टी|आवास|फ्लैट|जमीन|भूमि|भूखंड)[^।.!?]{0,100}(?:कीमत|भाव|दर|किराया)/u.test(eventCore);
  return commodityPriceEvent && !realEstatePriceEvent && !hasStrongMaterialPropertyEvidence({ ...article, articleText: eventCore });
}

function isRealEstateRelated(article) {
  // A concrete Gaurs Alaris/YEIDA project can be described in native
  // language, so establish the specific project signal before generic
  // transport or off-topic guards inspect English-only vocabulary.
  if (hasSpecificYeidaProjectEvidence(article)) {
    return true;
  }

  if (isEventCenteredWithoutConcretePropertyEvent(article) || isTechnologyPartnershipWithoutConcretePropertyEvent(article)) {
    return false;
  }

  if (isGenericTransportServiceWithoutPropertyNexus(article)) {
    return false;
  }

  if (isGenericStartupOrTechnologyFundraisingWithoutPropertyNexus(article)) {
    return false;
  }

  if (isPublicServiceRegistrationWithoutPropertyEvent(article)) {
    return false;
  }

  if (isCommodityOrMarketPriceReportWithoutPropertyEvent(article)) {
    return false;
  }

  if (isBlockedArticle(article)) {
    return false;
  }

  if (isCorporateTransactionWithoutPropertyEvent(article)) {
    return false;
  }

  if (isClearlyOffTopicNonDevelopmentArticle(article)) {
    return false;
  }

  // A city/category feed is only a discovery surface. It cannot turn a
  // clearly unrelated technology or product headline into real-estate news.
  if (isStronglyOffTopicHeadline(article)) {
    return false;
  }

  if (isOperationalInfrastructureOnlyArticle(article)) {
    return false;
  }

  if (isUnqualifiedTransportOrCivicDevelopmentArticle(article)) {
    return false;
  }

  if (isUnqualifiedConnectivityCatalystArticle(article)) {
    return false;
  }

  if (isGenericTransportConstructionWithoutPropertyNexus(article)) {
    return false;
  }

  if (isPositiveInfrastructureWithoutPropertyNexus(article)) {
    return false;
  }

  if (hasConcretePropertyEvent(article)) {
    return true;
  }

  if (hasPositivePropertyRightsEvent(article)) {
    return true;
  }

  return (
    hasRealEstateEvidence(article) ||
    hasConcretePropertyNexus(article) ||
    hasSpecificYeidaProjectEvidence(article) ||
    isNationalRealEstateBusinessUpdate(article) ||
    isNcrCommercialOfficeMarketArticle(article) ||
    isFaridabadNcrGrowthComparisonArticle(article) ||
    isTargetProjectAwardArticle(article) ||
    isPositiveTargetBusinessOrDevelopmentArticle(article)
  );
}

function isMultiRegionRealEstateFinanceUpdate(article) {
  const primary = getArticlePrimaryText(article);
  const text = getArticleBodyText(article);
  const financeSignal = /\b(?:aif|alternative investment fund|real estate debt|structured financing|investment platform|fund corpus|greenshoe|secured debt)\b/i.test(`${primary} ${text}`);
  const multiRegion = /\b(?:across|covering|between)\b[^.!?]{0,100}\b(?:delhi[- ]ncr|west bengal|mumbai|bengaluru|hyderabad|pune|kolkata)\b/i.test(`${primary} ${text}`) &&
    /\b(?:delhi[- ]ncr|west bengal)\b/i.test(`${primary} ${text}`);
  const concreteCityEvent = /\b(?:project|land parcel|plot|housing launch|residential development|commercial development|township|mall|office building)\b/i.test(primary);
  return financeSignal && multiRegion && !concreteCityEvent;
}

function isOrdinaryCommercialTenantLaunch(article) {
  const primary = getArticlePrimaryText(article);
  const tenantLaunch = hasKeyword(primary, [
    "multiplex", "cinema opening", "cinema launch", "restaurant opening", "brand store",
    "new outlet", "new branch", "showroom launch"
  ]);
  const propertyEvent = hasKeyword(primary, [
    "mall development", "commercial project", "commercial lease", "lease transaction",
    "retail development", "property development", "land acquisition", "mixed-use"
  ]);
  return tenantLaunch && !propertyEvent;
}

function hasSpecificProjectOrDevelopmentSignal(article) {
  if (hasConcretePropertyEvent(article)) {
    return true;
  }

  if (hasPositivePropertyRightsEvent(article)) {
    return true;
  }

  if (
    isTargetDominantInfrastructureCorridor(article) ||
    isNcrCommercialOfficeMarketArticle(article) ||
    isFaridabadJewarGrowthArticle(article) ||
    isFngConnectivityCatalystArticle(article) ||
    isFaridabadNcrGrowthComparisonArticle(article) ||
    isTargetProjectAwardArticle(article) ||
    isPositiveCityMarketArticle(article) ||
    isStrongPositiveMarketOrInfrastructureArticle(article) ||
    isPositiveTargetBusinessOrDevelopmentArticle(article)
  ) {
    return true;
  }

  const primaryAndUrl = `${getArticlePrimaryText(article)} ${getArticleUrlText(article)}`;
  return hasKeyword(primaryAndUrl, [
    ...specificProjectKeywords,
    "approval",
    "approved",
    "authority",
    "connectivity",
    "corridor",
    "development",
    "housing",
    "infrastructure",
    "investment",
    "invests",
    "land parcel",
    "launch",
    "launched",
    "metro",
    "new township",
    "project",
    "residential",
    "rera",
    "road project",
    "township",
    "urban development",
    ...regionalRealEstateKeywords
  ]);
}

function isBroadNonProjectUpdate(article) {
  if (
    isTargetDominantInfrastructureCorridor(article) ||
    isNcrCommercialOfficeMarketArticle(article) ||
    isFaridabadJewarGrowthArticle(article) ||
    isFaridabadNcrGrowthComparisonArticle(article) ||
    isPositiveCityMarketArticle(article) ||
    isPositiveTargetProjectUpdate(article) ||
    isPositiveTargetBusinessOrDevelopmentArticle(article)
  ) {
    return false;
  }

  const primaryAndUrl = `${getArticlePrimaryText(article)} ${getArticleUrlText(article)}`;

  return (
    hasKeyword(primaryAndUrl, broadNonProjectKeywords) &&
    !hasSpecificProjectOrDevelopmentSignal(article)
  );
}

function shouldSendToBothCities(article) {
  return detectMatchedCityCodes(article).length === ncrCityCodes.length;
}

function hasSpecificYeidaProjectEvidence(article) {
  // Project and corridor evidence may be present only in the readable body.
  // Use the same bounded search surface as the other content gates so a
  // title-only "Delhi NCR" label cannot hide a concrete Greater Noida event.
  const text = getArticleSearchText(article);
  const hasCorridor = /yamuna\s+expressway|yeida|sector\s*22\s*d|greater\s+noida|जेवर|यमुना\s+एक्सप्रेसवे/u.test(text);
  const hasProject = /gaur(?:s|\s+group)?|residential\s+project|housing\s+project|flats?|आवासीय\s+परियोजना|फ्लैट/u.test(text);
  return hasCorridor && hasProject && /sector\s*22\s*d|gaur(?:s|\s+group)?|yeida|greater\s+noida/u.test(text);
}

function getConcreteLocalityRouteCodes(article) {
  const eventLocationText = `${getArticlePrimaryText(article)} ${getArticleBodyText(article)}`;
  const localityRouteCodes = Object.entries(CONCRETE_LOCALITY_CITY_ROUTES)
    .filter(([locality]) => hasWholeWordKeyword(eventLocationText, [locality]))
    .map(([, cityCode]) => cityCode)
    .filter((cityCode) => enabledCityCodeSet.has(cityCode));

  if (localityRouteCodes.length !== 1) {
    return [];
  }

  const explicitLocalPropertyEvent = /\b(?:develop(?:s|ed|ing)?|construct(?:s|ed|ion)?|launch(?:es|ed)?|acquir(?:es|ed)|sign(?:s|ed))\b[^.!?]{0,100}\b(?:mixed[- ]use|residential|commercial)\s+(?:township|project|development)\b/i.test(eventLocationText);
  return hasConcretePropertyEvent(article) || explicitLocalPropertyEvent ? localityRouteCodes : [];
}

function detectCityCodes(article) {
  // Geography is evidence, not a publication decision. Map every article for
  // audit, duplicate checks, and false-positive analysis, except clearly
  // non-property content that must not acquire a city route at all.
  if (isClearlyOffTopicNonDevelopmentArticle(article) || isEducationOnlyAnnouncement(article)) {
    return [];
  }

  const concreteLocalityRouteCodes = getConcreteLocalityRouteCodes(article);
  if (concreteLocalityRouteCodes.length === 1) {
    return concreteLocalityRouteCodes;
  }

  // A verified authority property record remains geographically useful for
  // audit even when it is negative. This does not grant it relevance or a
  // publication bypass.
  if (!isRealEstateRelated(article) && !isVerifiedAuthorityPropertyEvent(article)) {
    return [];
  }

  if (hasForeignPropertyEvent(article)) {
    return [];
  }

  if (getUnsupportedEventLocationEvidence(article)) {
    return [];
  }

  // Transport/tunnel/rail pages can contain navigation menus for many
  // cities. Do not convert those menu names into real-estate geo routes
  // unless the article has an actual property/development nexus.
  const primaryAndUrl = `${getArticlePrimaryText(article)} ${getArticleUrlText(article)}`;
  if (hasKeyword(primaryAndUrl, ["tunnel", "metro", "railway", "rail line"]) && !hasMeaningfulPropertyNexus(article)) {
    return [];
  }

  const primaryText = getArticlePrimaryText(article);

  const actionScopedEventCityCodes = detectActionScopedEventCityCodes(article)
    .filter((code) => code !== "delhi_ncr" && !isGenericDelhiNcrCityAlias(code, article));
  if (actionScopedEventCityCodes.length === 1 &&
      !isFngConnectivityCatalystArticle(article) &&
      !isFaridabadJewarGrowthArticle(article) &&
      !isFaridabadNcrGrowthComparisonArticle(article)) {
    return actionScopedEventCityCodes;
  }

  // Use the same title-only resolver as the rest of event-geography. Keeping
  // a parallel inline matcher here had drifted from the canonical aliases
  // and could discard an explicit, supported city such as Coimbatore.
  const titleEventCityCodes = detectExplicitTargetCityCodes({
    ...article,
    description: "",
    articleText: "",
    sourceUrl: "",
    feedUrl: ""
  })
    .map((code) => code === "delhi" && enabledCityCodeSet.has("new_delhi") ? "new_delhi" : code)
    .filter((code) => code !== "delhi_ncr" && !isGenericDelhiNcrCityAlias(code, article));
  if (titleEventCityCodes.length === 1 && !article.authoritativeContent) {
    // An explicit single-city title identifies the event location. It must
    // outrank a secondary city mentioned in the body, source category, or an
    // older comparison project.
    return titleEventCityCodes;
  }
  if (hasSpecificYeidaProjectEvidence(article)) {
    return ["noida"];
  }

  // Generic "NCR" in a headline must not suppress a single concrete city
  // stated in the article lead. This is still article evidence, and requires
  // a concrete property event; generic NCR market commentary remains unmapped.
  const primaryEventCityCodes = cityRules
    .filter((rule) => hasWholeWordKeyword(primaryText, rule.keywords))
    .map((rule) => rule.code)
    .filter((code) => code !== "delhi_ncr" && !isGenericDelhiNcrCityAlias(code, article));
  if (primaryEventCityCodes.length === 1 && hasConcretePropertyEvent(article)) {
    return primaryEventCityCodes;
  }

  const explicitEventCityCodes = detectExplicitTargetCityCodes(article)
    .filter((code) => code !== "delhi_ncr" && !isGenericDelhiNcrCityAlias(code, article));
  if (explicitEventCityCodes.length === 1 && !hasNcrMatch(article)) {
    return explicitEventCityCodes;
  }
  const authorityJurisdiction = String(article.authorityJurisdiction || "").trim().toLowerCase();
  if (article.authoritativeContent === true && authorityJurisdiction) {
    const authorityRule = cityRules.find((rule) => rule.code === authorityJurisdiction);
    const dedicatedAuthorityEvidence = Boolean(article.authorityEventType) &&
      (article.fullArticleRead === true || article.officialDocumentRead === true) &&
      hasMeaningfulPropertyNexus(article);
    const authorityPropertyText = /flat|housing|residential|plot|scheme|lottery|tenement|आवास|फ्लैट|प्लॉट|सदनिका/iu.test(getArticleSearchText(article));
    if (authorityRule && (hasWholeWordKeyword(primaryText, authorityRule.keywords) || dedicatedAuthorityEvidence ||
      (Boolean(article.authorityEventType) && (article.fullArticleRead === true || article.officialDocumentRead === true) && authorityPropertyText))) {
      return [authorityJurisdiction];
    }
  }
  const authorityEventCity = getVerifiedAuthorityEventCityCode(article);
  if (authorityEventCity && enabledCityCodeSet.has(authorityEventCity)) {
    return [authorityEventCity];
  }
  const concreteNcrCityCodes = hasNcrMatch(article) ? detectConcreteNcrCityCodesFromFullArticle(article) : [];
  const matchedCodes = concreteNcrCityCodes.length > 0 ? concreteNcrCityCodes : detectMatchedCityCodes(article);
  const hasPreviousNcrRoute = matchedCodes.some((code) => ncrCityCodes.includes(code));
  const hasConcreteDelhiEvidence = /\b(?:new\s+delhi|central\s+delhi|south\s+delhi|north\s+delhi|east\s+delhi|west\s+delhi|dda|delhi\s+development\s+authority)\b/i.test(
    `${getArticlePrimaryText(article)} ${getArticleUrlText(article)}`
  );
  const ncrDelhiRoute = hasNcrMatch(article) && hasPreviousNcrRoute && hasConcreteDelhiEvidence
    ? ncrDelhiCityCodes
    : [];
  const routedCodes = collapseOverlappingCityCodes([...matchedCodes, ...ncrDelhiRoute], primaryText);
  const sourceCityCodes = getArticleSourceCityCodes(article);
  return [...new Set(routedCodes)].filter((code) =>
    code !== "delhi_ncr" && (code !== "new_delhi" || ncrDelhiRoute.includes("new_delhi") || sourceCityCodes.includes("new_delhi") || /\bnew delhi\b|\bcentral delhi\b|\bsouth delhi\b|\bnorth delhi\b|\beast delhi\b|\bwest delhi\b/i.test(primaryText))
  );
}

function countWholeWordOccurrences(value, keyword) {
  const normalizedKeyword = String(keyword || "").trim();
  if (!normalizedKeyword) return 0;

  if (/[^\u0000-\u007f]/u.test(normalizedKeyword)) {
    return String(value || "").toLowerCase().split(normalizedKeyword.toLowerCase()).length - 1;
  }

  const expression = new RegExp(getWholeWordRegex(normalizedKeyword).source, "gi");
  return [...String(value || "").matchAll(expression)].length;
}

function collapseOverlappingCityCodes(codes, evidenceText) {
  const uniqueCodes = [...new Set(codes)];
  const normalizedText = String(evidenceText || "").toLowerCase();

  return uniqueCodes.filter((code) => {
    const broadRule = cityRules.find((rule) => rule.code === code);
    if (!broadRule) return true;

    return !uniqueCodes.some((specificCode) => {
      if (specificCode === code) return false;
      const specificRule = cityRules.find((rule) => rule.code === specificCode);
      if (!specificRule) return false;

      return (broadRule.keywords || []).some((broadAlias) =>
        (specificRule.keywords || []).some((specificAlias) => {
          const broad = String(broadAlias || "").trim().toLowerCase();
          const specific = String(specificAlias || "").trim().toLowerCase();
          if (!broad || !specific || specific.length <= broad.length) return false;
          if (!getWholeWordRegex(broad).test(specific) || !hasWholeWordKeyword(normalizedText, [specific])) return false;

          // Do not erase a real two-city story. Suppress the broad route only
          // when every occurrence of its alias is explained by the specific one.
          return countWholeWordOccurrences(normalizedText, broad) <= countWholeWordOccurrences(normalizedText, specific);
        })
      );
    });
  });
}

function getArticleSourceCityCodes(article) {
  return [...new Set((Array.isArray(article.sourceCityCodes) ? article.sourceCityCodes : [])
    .map((code) => String(code || "").trim().toLowerCase())
    .filter((code) => enabledCityCodeSet.has(code) && code !== "delhi_ncr"))];
}

function detectMatchedCityCodes(article) {
  if (isFngConnectivityCatalystArticle(article)) {
    return isNoidaCityEnabled() ? ["faridabad", "noida"] : ["faridabad"];
  }

  if (isFaridabadJewarGrowthArticle(article)) {
    return ["faridabad"];
  }

  if (isFaridabadNcrGrowthComparisonArticle(article)) {
    return ["faridabad"];
  }

  // Explicit event geography outranks publisher, feed, and corporate
  // metadata. This prevents Panchkula/Ghaziabad stories from inheriting an
  // unrelated source city.
  const explicitEventCityCodes = detectExplicitTargetCityCodes(article)
    .filter((code) => code !== "delhi_ncr" && !isGenericDelhiNcrCityAlias(code, article));
  if (explicitEventCityCodes.length === 1 && !hasNcrMatch(article)) {
    return explicitEventCityCodes;
  }

  if (hasForeignPropertyEvent(article)) {
    return [];
  }

  const corporateCompany = getTargetRealEstateCorporateCompany(article);

  if (corporateCompany && isTargetProjectAwardArticle(article)) {
    return getCorporateCompanyCityCodes(article, corporateCompany);
  }

  if (corporateCompany && isPositiveTargetBusinessOrDevelopmentArticle(article)) {
    return getCorporateCompanyCityCodes(article, corporateCompany);
  }

  if (isNcrCommercialOfficeMarketArticle(article)) {
    return detectTargetCityCodesFromFullArticle(article);
  }

  if (isTargetCommercialRetailProjectArticle(article)) {
    return detectExplicitTargetCityCodes(article);
  }

  const matchedCityCodes = explicitEventCityCodes;

  if (matchedCityCodes.length > 0) {
    return matchedCityCodes;
  }

  const dominantFullArticleCityCodes = detectDominantFullArticleCityCodes(article);

  if (dominantFullArticleCityCodes.length > 0) {
    return dominantFullArticleCityCodes;
  }

  if (hasDisabledDominantFullArticleCity(article)) {
    return [];
  }

  if (hasNcrMatch(article)) {
    return detectConcreteNcrCityCodesFromFullArticle(article);
  }

  const sourceCityCodes = getArticleSourceCityCodes(article);
  const primarySourceCityEvidence = sourceCityCodes.some((cityCode) => {
    const rule = cityRules.find((cityRule) => cityRule.code === cityCode);
    return Boolean(rule && hasWholeWordKeyword(getArticlePrimaryText(article), rule.keywords));
  });
  // A city desk can prioritize discovery, but it cannot invent a city for a
  // state-wide law or policy. Retain source routing only when the article's
  // primary evidence itself names that supported city.
  if (sourceCityCodes.length > 0 && primarySourceCityEvidence) {
    return sourceCityCodes;
  }

  return [];
}

function hasForeignPropertyEvent(article) {
  // Event geography belongs to the headline, description, and canonical URL.
  // Full articles can mention Indian people or companies such as Anuj Puri;
  // those incidental body terms must not turn a Dubai market story into Puri.
  const eventText = `${getArticlePrimaryText(article)} ${getArticleUrlText(article)}`;
  const foreignLocation = /\b(?:dubai|ras al khaimah|united arab emirates|uae|sydney|australia|london|singapore)\b/i.test(eventText);
  const propertyEvent = /\b(?:property|real estate|realty|residential|commercial|developer|housing|apartment|land parcel|township)\b/i.test(eventText);
  // A headline set in the UAE or priced in dirhams is foreign on its own.
  if (/\b(?:ras al khaimah|abu dhabi|sharjah|aed\s?[\d.,]+)\b/i.test(article.title || "")) return true;
  return foreignLocation && propertyEvent;
}

function getUnsupportedEventLocationEvidence(article) {
  const title = getArticlePrimaryText(article);
  const body = getArticleBodyText(article);
  const eventObject = "(?:home|homes|house|houses|residence|residences|housing|flat|flats|township|project|construction|reconstruction|development|land|plot|plots|amenit(?:y|ies))";
  const unsupportedLocation = "(?:wayanad|kalpetta|mundakkai|chooralmala)";
  const eventLocationPattern = new RegExp(
    `(?:\\b${eventObject}\\b[^.!?]{0,160}\\b${unsupportedLocation}\\b|\\b${unsupportedLocation}\\b[^.!?]{0,160}\\b${eventObject}\\b)`,
    "i"
  );

  if (eventLocationPattern.test(body)) {
    return "unsupported event locality: Wayanad/Kalpetta";
  }

  if (hasWholeWordKeyword(title, ["wayanad", "kalpetta", "mundakkai", "chooralmala"]) &&
      hasKeyword(`${title} ${body}`, ["housing", "home", "house", "flat", "township", "project", "construction", "development"])) {
    return "unsupported event locality: Wayanad/Kalpetta";
  }

  return "";
}

function hasTargetRegionInPrimaryText(article) {
  const primaryText = getArticlePrimaryText(article);
  return hasWholeWordKeyword(primaryText, targetCityKeywords);
}

function hasTargetRegionInTitleOrUrl(article) {
  const titleAndUrl = `${article.title || ""} ${getArticleUrlText(article)}`;
  return hasWholeWordKeyword(titleAndUrl, targetCityKeywords);
}

function hasDominantEnabledCityEvidence(article) {
  return detectDominantFullArticleCityCodes(article).length > 0;
}

function isAllCityRealEstateDevelopmentArticle(article) {
  const primaryAndUrl = `${getArticlePrimaryText(article)} ${getArticleUrlText(article)}`;
  const explicitCityCodes = detectExplicitTargetCityCodes(article);
  const dominantCityCodes = detectDominantFullArticleCityCodes(article);

  return (
    hasCleanPrimaryAndUrlText(article) &&
    (explicitCityCodes.length > 0 || dominantCityCodes.length > 0) &&
    hasKeyword(primaryAndUrl, [
      "approval",
      "approved",
      "commercial real estate",
      "connectivity",
      "developer",
      "development",
      "expressway",
      "housing",
      "infrastructure",
      "investment",
      "launch",
      "launched",
      "launches",
      "metro",
      "office space",
      "project",
      "real estate",
      "realty",
      "residential",
      "township"
    ]) &&
    hasKeyword(primaryAndUrl, [
      "adds",
      "approval",
      "approved",
      "boosts",
      "develop",
      "developing",
      "development",
      "expands",
      "growth",
      "inaugurate",
      "invest",
      "investment",
      "launch",
      "launched",
      "launches",
      "opens",
      "project",
      "projects",
      "worth"
    ])
  );
}

function hasTargetRegionEvidence(article) {
  return (
    hasNcrMatch(article) ||
    hasTargetRegionInTitleOrUrl(article) ||
    hasTargetRegionInPrimaryText(article) ||
    hasDominantEnabledCityEvidence(article) ||
    getArticleSourceCityCodes(article).length > 0
  );
}

function hasNcrTitleOrUrlMatch(article) {
  const haystack = `${article.title || ""} ${getArticleUrlText(article)}`.toLowerCase();
  return /\bncr\b/i.test(haystack) || /\bdelhi ncr\b/i.test(haystack);
}

function isNcrCommercialOfficeMarketArticle(article) {
  const primaryAndUrl = `${getArticlePrimaryText(article)} ${getArticleUrlText(article)}`;

  return (
    hasNcrTitleOrUrlMatch(article) &&
    hasKeyword(primaryAndUrl, ncrCommercialOfficeKeywords) &&
    !hasKeyword(primaryAndUrl, ["housing sales", "housing demand", "residential sales", "home sales"])
  );
}

function isFaridabadNcrGrowthComparisonArticle(article) {
  const primaryAndUrl = `${getArticlePrimaryText(article)} ${getArticleUrlText(article)}`;

  return (
    hasCleanPrimaryAndUrlText(article) &&
    hasWholeWordKeyword(primaryAndUrl, ["faridabad", "faridabads"]) &&
    hasWholeWordKeyword(primaryAndUrl, ["gurugram", "gurgaon", "noida"]) &&
    hasKeyword(primaryAndUrl, ["real estate", "realty", "property", "housing"]) &&
    (hasKeyword(primaryAndUrl, positiveCityMarketKeywords) || hasKeyword(primaryAndUrl, positiveGrowthCatalystKeywords))
  );
}

function hasCleanPrimaryText(article) {
  const primaryText = getArticlePrimaryText(article);
  const urlText = getArticleUrlText(article);
  const bodyText = getArticleBodyText(article);

  return (
    !hasWholeWordKeyword(primaryText, negativeNewsKeywords) &&
    !hasKeyword(primaryText, negativePhraseKeywords) &&
    !hasWholeWordKeyword(urlText, negativeNewsKeywords) &&
    !hasKeyword(urlText, negativePhraseKeywords) &&
    !hasWholeWordKeyword(bodyText, severeBodyNegativeKeywords) &&
    !hasKeyword(bodyText, severeBodyNegativePhrases)
  );
}

function hasCleanPrimaryAndUrlText(article) {
  const primaryText = getArticlePrimaryText(article);
  const urlText = getArticleUrlText(article);

  return (
    !hasWholeWordKeyword(primaryText, negativeNewsKeywords) &&
    !hasKeyword(primaryText, negativePhraseKeywords) &&
    !hasWholeWordKeyword(urlText, negativeNewsKeywords) &&
    !hasKeyword(urlText, negativePhraseKeywords)
  );
}

function isPositiveTargetProjectUpdate(article) {
  const primaryAndUrl = `${getArticlePrimaryText(article)} ${getArticleUrlText(article)}`;

  return (
    hasCleanPrimaryText(article) &&
    hasTargetRegionEvidence(article) &&
    hasPromotionalRealEstateSignal(article) &&
    hasSpecificProjectOrDevelopmentSignal(article) &&
    hasKeyword(primaryAndUrl, [
      "approved",
  "मंजूर",
      "approves",
      "approval",
  "मंजूरी",
      "allotment",
      "allotments",
      "bookings worth",
      "first faridabad project",
      "first gurugram project",
      "faridabad project",
      "gdv",
      "gurugram project",
      "noida project",
      "invest",
      "investment",
  "निवेश",
      "joint development",
      "launches",
      "property hotspot",
      "records",
      "records sales",
      "reports bookings",
      "residential project",
  "senior living",
      "sold out",
      "traffic booths",
      "worth rs",
      "worth ₹"
    ])
  );
}

function isFaridabadJewarGrowthArticle(article) {
  const primaryAndUrl = `${getArticlePrimaryText(article)} ${getArticleUrlText(article)}`;

  return (
    hasWholeWordKeyword(primaryAndUrl, ["faridabad"]) &&
    hasKeyword(primaryAndUrl, faridabadJewarGrowthKeywords) &&
    hasKeyword(primaryAndUrl, positiveGrowthCatalystKeywords)
  );
}

function isFngConnectivityCatalystArticle(article) {
  const primaryAndUrl = `${getArticlePrimaryText(article)} ${getArticleUrlText(article)}`;

  return (
    hasCleanPrimaryAndUrlText(article) &&
    hasWholeWordKeyword(primaryAndUrl, ["faridabad"]) &&
    hasWholeWordKeyword(primaryAndUrl, ["noida"]) &&
    hasWholeWordKeyword(primaryAndUrl, ["ghaziabad"]) &&
    hasKeyword(primaryAndUrl, connectivityCatalystKeywords) &&
    hasKeyword(primaryAndUrl, ["connectivity", "corridor", "development", "growth", "infrastructure", "real estate"])
  );
}

function hasTargetInfrastructureCorridorSignal(article) {
  const primaryAndUrl = `${getArticlePrimaryText(article)} ${getArticleUrlText(article)}`;
  return hasKeyword(primaryAndUrl, targetInfrastructureCorridorKeywords);
}

function isTargetDominantInfrastructureCorridor(article) {
  const primaryAndUrl = `${getArticlePrimaryText(article)} ${getArticleUrlText(article)}`;
  const fullText = getArticleSearchText(article);
  const gurugramRule = allCityRules.find((rule) => rule.code === "gurugram");
  const faridabadRule = allCityRules.find((rule) => rule.code === "faridabad");
  const hasGurugram = hasWholeWordKeyword(primaryAndUrl, gurugramRule?.keywords || ["gurugram", "gurgaon"]);
  const hasFaridabad = hasWholeWordKeyword(primaryAndUrl, faridabadRule?.keywords || ["faridabad"]);
  const hasNoida = hasWholeWordKeyword(primaryAndUrl, ["noida"]);
  const targetMentions = countKeywordMentions(fullText, targetCityKeywords);
  const outsideMentions = countKeywordMentions(fullText, outsideCityKeywords);
  const hasNamedTargetNoidaCorridor = hasGurugram && hasFaridabad && hasNoida;

  return (
    hasTargetInfrastructureCorridorSignal(article) &&
    hasGurugram &&
    hasFaridabad &&
    (
      hasNamedTargetNoidaCorridor ||
      (
        targetMentions >= 2 &&
        outsideMentions > 0 &&
        targetMentions / (targetMentions + outsideMentions) >= 0.67
      )
    )
  );
}

function hasOutsideRegionInPrimaryText(article) {
  const primaryText = getArticlePrimaryText(article);

  if (
    isTargetDominantInfrastructureCorridor(article) ||
    isNcrCommercialOfficeMarketArticle(article) ||
    isFaridabadJewarGrowthArticle(article) ||
    isFaridabadNcrGrowthComparisonArticle(article) ||
    isConnectivityCatalystArticle(article) ||
    isPositiveTargetBusinessOrDevelopmentArticle(article) ||
    isPositiveTargetProjectUpdate(article)
  ) {
    return false;
  }

  if (/\b(new delhi|south delhi|central delhi|east delhi|west delhi|north delhi|delhi,|delhi:)\b/i.test(primaryText)) {
    return true;
  }

  return hasWholeWordKeyword(primaryText, getDisqualifyingOutsideCityKeywords(article));
}

function hasOutsideRegionEvidence(article) {
  return hasWholeWordKeyword(getArticleSearchText(article), getDisqualifyingOutsideCityKeywords(article));
}

const cityDetectionCache = new Map();

function getCityDetectionCacheKey(article) {
  const sourceCityCodes = Array.isArray(article.sourceCityCodes)
    ? article.sourceCityCodes.map((code) => String(code || "").trim().toLowerCase()).sort().join(",")
    : "";
  // Geo is recomputed after article enrichment. The cache identity must carry
  // the lead/body evidence used by the resolver; URL and title alone can
  // otherwise retain a listing-stage route after the full article reveals a
  // different event city.
  const evidence = normalizeTitle([
    article.title || "",
    article.description || "",
    String(article.articleText || "").slice(0, 1600)
  ].join(" "));
  return [article.newsLink || article.url || "", evidence, article.publishedAt || article.createdAt || "", sourceCityCodes].join("|");
}

function getCachedDetectedCityCodes(article) {
  const key = getCityDetectionCacheKey(article);
  if (!cityDetectionCache.has(key)) {
    cityDetectionCache.set(key, detectCityCodes(article));
  }
  return cityDetectionCache.get(key);
}

function applyCityCode(article) {
  const detectedCityCodes = getCachedDetectedCityCodes(article);
  const primaryCityCodes = cityRules
    .filter((rule) => hasWholeWordKeyword(getArticlePrimaryText(article), rule.keywords))
    .map((rule) => rule.code);
  const articlePrimaryCityCode = primaryCityCodes.length === 1 && detectedCityCodes.includes(primaryCityCodes[0])
    ? primaryCityCodes[0]
    : "";
  const detectedCityCode = articlePrimaryCityCode || (detectedCityCodes.includes(article.cityCode) ? article.cityCode : detectedCityCodes[0]);

  return {
    ...article,
    cityCode: detectedCityCode || ""
  };
}

function validateMultiCityCodes(article, cityCodes) {
  if (cityCodes.length <= 1) {
    return {
      cityCodes,
      suppressedCityCodes: [],
      validation: "SINGLE_CITY"
    };
  }

  const hasArticleEvidence = article.fullArticleRead === true || hasAuthoritativeContentEvidence(article);
  const bodyText = getArticleBodyText(article);
  const validatedCityCodes = hasArticleEvidence
    ? cityCodes.filter((cityCode) => {
      const rule = allCityRules.find((cityRule) => cityRule.code === cityCode);
      return Boolean(rule && countKeywordMentions(bodyText, rule.keywords) > 0);
    })
    : [];
  const effectiveCityCodes = validatedCityCodes.length > 0 ? validatedCityCodes : cityCodes.slice(0, 1);
  const suppressedCityCodes = cityCodes.filter((cityCode) => !effectiveCityCodes.includes(cityCode));

  return {
    cityCodes: effectiveCityCodes,
    suppressedCityCodes,
    validation: suppressedCityCodes.length === 0 ? "MULTI_CITY_VALIDATED" : "EXTRA_CITY_REMOVED"
  };
}

function expandCityArticles(article) {
  if (hasForeignPropertyEvent(article)) {
    return [{ ...article, cityCode: "", sourceCityCodes: [] }];
  }
  const cityCodes = getCachedDetectedCityCodes(article);

  if (cityCodes.length === 0) {
    return [article];
  }

  const cityValidation = validateMultiCityCodes(article, cityCodes);

  return cityValidation.cityCodes.map((cityCode) => {
    const cityArticle = {
      ...article,
      cityCode,
      sharedCityArticle: cityValidation.cityCodes.length > 1,
      multiCityValidation: cityValidation.validation,
      suppressedCityCodes: cityValidation.suppressedCityCodes
    };

    return {
      ...cityArticle,
      id: stableId(cityArticle)
    };
  });
}

function toApiPayload(article) {
  const fallbackLogo = safeFallbackLogo(article.newsLink || article.url);
  const thumbnailImage = isHttpUrl(article.thumbnailImage) ? article.thumbnailImage : fallbackLogo;
  const postedByLogo = isHttpUrl(article.postedByLogo) ? article.postedByLogo : fallbackLogo;

  return {
    title: cleanTitle(article.title),
    description: cleanText(article.description, 180) || cleanTitle(article.title),
    cityCode: toAppCityCode(article),
    isActive: article.isActive,
    newsLink: article.newsLink,
    thumbnailImage,
    postedBy: cleanPublisherName(article.postedBy, article.newsLink || article.url),
    createdAt: getCreatedAt(article),
    postedByLogo
  };
}

function articlePriority(article) {
  return article.sharedCityArticle ? 1 : 0;
}

function missingRequiredPayloadFields(article) {
  const payload = toApiPayload(article);

  return requiredPayloadFields.filter((field) => {
    const value = payload[field];
    return typeof value !== "string" || !value.trim();
  });
}

function invalidPayloadUrlFields(article) {
  const payload = toApiPayload(article);

  return ["newsLink", "thumbnailImage", "postedByLogo"].filter((field) => !isHttpUrl(payload[field]));
}

function hasKeyword(value, keywords) {
  const normalized = value.toLowerCase();
  return keywords.some((keyword) => normalized.includes(keyword));
}

const wholeWordRegexCache = new Map();
const keywordTextCacheLimit = 64;
const keywordMentionCache = new WeakMap();
const keywordPresenceCache = new WeakMap();

function getWholeWordRegex(keyword, flags = "i") {
  const normalizedKeyword = String(keyword || "");
  const cacheKey = `${flags}:${normalizedKeyword}`;
  if (!wholeWordRegexCache.has(cacheKey)) {
    const escaped = normalizedKeyword.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    wholeWordRegexCache.set(cacheKey, new RegExp(`\\b${escaped}\\b`, flags));
  }
  return wholeWordRegexCache.get(cacheKey);
}

// Names that contain a city alias but say nothing about where an event is:
// people (Anuj Puri of Anarock) and institutions (Bank of Baroda).
const nonLocationNames = /\b(?:bank of baroda|baroda bnp paribas|anuj puri|hardeep (?:singh )?puri|aishwarya rai|vivek anand oberoi|anand mahindra|anand piramal|anand vihar)\b/g;
let lastMaskedName = { input: "", output: "" };

function maskNonLocationNames(normalized) {
  if (lastMaskedName.input !== normalized) {
    lastMaskedName = { input: normalized, output: normalized.replace(nonLocationNames, " ") };
  }
  return lastMaskedName.output;
}

function countKeywordMentions(value, keywords) {
  const normalized = value.toLowerCase();
  let byText = keywordMentionCache.get(keywords);
  if (!byText) {
    byText = new Map();
    keywordMentionCache.set(keywords, byText);
  }
  if (byText.has(normalized)) return byText.get(normalized);

  const result = keywords.reduce((count, keyword) => {
    if (/[^\u0000-\u007f]/u.test(keyword)) {
      const nativeKeyword = keyword.toLowerCase();
      return count + (normalized.split(nativeKeyword).length - 1);
    }
    const matches = maskNonLocationNames(normalized).match(getWholeWordRegex(keyword, "gi"));

    return count + (matches?.length || 0);
  }, 0);
  if (byText.size >= keywordTextCacheLimit) byText.clear();
  byText.set(normalized, result);
  return result;
}

function hasWholeWordKeyword(value, keywords) {
  const normalized = value.toLowerCase();
  let byText = keywordPresenceCache.get(keywords);
  if (!byText) {
    byText = new Map();
    keywordPresenceCache.set(keywords, byText);
  }
  if (byText.has(normalized)) return byText.get(normalized);

  const result = keywords.some((keyword) => {
    if (/[^\u0000-\u007f]/u.test(keyword)) {
      return normalized.includes(keyword.toLowerCase());
    }
    return getWholeWordRegex(keyword).test(maskNonLocationNames(normalized));
  });
  if (byText.size >= keywordTextCacheLimit) byText.clear();
  byText.set(normalized, result);
  return result;
}

function hasNcrMatch(article) {
  const haystack = `${getArticlePrimaryText(article)} ${getArticleUrlText(article)}`.toLowerCase();
  return /\bdelhi[\s-]?ncr\b/i.test(haystack);
}

function hasStrongArticleCityMatch(article, rule) {
  const fullText = getArticleSearchText(article);
  const targetMentions = countKeywordMentions(fullText, rule.keywords);
  const allLocationMentions = countKeywordMentions(fullText, allLocationKeywords);

  if (targetMentions < 1 || allLocationMentions === 0) {
    return false;
  }

  return targetMentions === allLocationMentions;
}

function hasRealEstateEvidence(article) {
  const primaryText = getArticlePrimaryText(article);
  const primaryAndUrl = `${primaryText} ${getArticleUrlText(article)}`;

  return (
    hasTargetRegionEvidence(article) &&
    hasPromotionalRealEstateSignal(article) &&
    (
      hasKeyword(primaryAndUrl, [...realEstateKeywords, ...regionalRealEstateKeywords]) ||
      hasKeyword(primaryAndUrl, realEstateCompanyKeywords)
    )
  );
}

function hasPromotionalRealEstateSignal(article) {
  const primaryText = getArticlePrimaryText(article);
  const primaryAndUrl = `${primaryText} ${getArticleUrlText(article)}`;

  return hasKeyword(primaryAndUrl, [...promotionalRealEstateKeywords, ...regionalRealEstateKeywords]);
}

function hasDisallowedLanguage(article) {
  const text = [
    article.title,
    article.description,
    article.articleText,
    article.postedBy,
    article.newsLink
  ]
    .filter(Boolean)
    .join(" ");

  const hasDevanagariScript = /[\u0900-\u097F]/u.test(text);
  const hasClearlyUnsupportedScript = /[\u0600-\u08FF\u1000-\u10FF\u3040-\u30FF\u4E00-\u9FFF]/u.test(text);
  return hasClearlyUnsupportedScript && !hasDevanagariScript && !supportedIndianScriptPattern.test(text);
}

function isTargetProjectAwardArticle(article) {
  const primaryAndUrl = `${getArticlePrimaryText(article)} ${getArticleUrlText(article)}`;
  const companyCityCodes = getCorporateCompanyCityCodes(article);

  return (
    hasCleanPrimaryAndUrlText(article) &&
    (hasWholeWordKeyword(primaryAndUrl, targetCityKeywords) || companyCityCodes.length > 0) &&
    hasKeyword(primaryAndUrl, realEstateCompanyKeywords) &&
    hasKeyword(primaryAndUrl, ["award", "awards", "wins", "won"]) &&
    hasKeyword(primaryAndUrl, ["development", "housing", "project", "real estate", "realty", "residential"])
  );
}

function isGurugramCorridorArticle(article) {
  return hasWholeWordKeyword(getArticleSearchText(article), gurugramCorridorKeywords);
}

function getDisqualifyingOutsideCityKeywords(article) {
  const authorityCity = String(article.authorityJurisdiction || getVerifiedAuthorityEventCityCode(article) || "").trim().toLowerCase();
  if (isVerifiedAuthorityPropertyEvent(article) && authorityCity) {
    const jurisdiction = allCityRules.find((rule) => rule.code === authorityCity);
    const localTerms = jurisdiction?.keywords || [authorityCity];
    return outsideCityKeywords.filter((keyword) => !localTerms.includes(keyword));
  }

  // A mapped event city must never be treated as its own conflicting outside
  // location. This keeps the comparison protective for genuinely different
  // cities while allowing articles such as a Delhi land auction to publish
  // to the already evidenced New Delhi route.
  const mappedCityRule = allCityRules.find((rule) => rule.code === article.cityCode);
  if (mappedCityRule) {
    return outsideCityKeywords.filter((keyword) => !mappedCityRule.keywords.includes(keyword));
  }

  // Observed Hyderabad project articles can name Musi/Medchal localities
  // and Telangana, while a generic city token such as "Sagar" can appear
  // inside "Osman Sagar". Apply this narrow exception only when the article
  // contains deterministic locality evidence and a real-estate signal.
  const hyderabadLocalityEvidence = article.cityCode === "hyderabad" &&
    hasWholeWordKeyword(getArticleSearchText(article), [
      "musi", "musi riverfront", "uppal", "medipally", "ghatkesar", "medchal-malkajgiri",
      "osman sagar", "himayat sagar", "gandhi sarovar", "bapughat", "nanakramguda"
    ]) &&
    hasKeyword(getArticleSearchText(article), [
      "land pooling", "housing", "property", "real estate", "developed plots", "residential", "project", "development"
    ]);

  if (hyderabadLocalityEvidence) {
    return outsideCityKeywords.filter((keyword) => !["hyderabad", "telangana"].includes(keyword));
  }

  if (isFngConnectivityCatalystArticle(article)) {
    return outsideCityKeywords.filter((keyword) => !["delhi", "new delhi", "ghaziabad", "noida", "uttar pradesh"].includes(keyword));
  }

  if (article.cityCode === "noida") {
    return outsideCityKeywords.filter((keyword) => !["delhi", "new delhi"].includes(keyword));
  }

  if (isFaridabadJewarGrowthArticle(article)) {
    return outsideCityKeywords.filter((keyword) => !["delhi", "new delhi", "noida", "uttar pradesh"].includes(keyword));
  }

  if (isFaridabadNcrGrowthComparisonArticle(article)) {
    return outsideCityKeywords.filter((keyword) => !["delhi", "new delhi", "gurugram", "gurgaon", "noida"].includes(keyword));
  }

  if (isNcrCommercialOfficeMarketArticle(article)) {
    return outsideCityKeywords.filter((keyword) => !["delhi", "new delhi", "noida"].includes(keyword));
  }

  if (isTargetDominantInfrastructureCorridor(article)) {
    return outsideCityKeywords.filter((keyword) => keyword !== "noida");
  }

  if (isConnectivityCatalystArticle(article)) {
    return outsideCityKeywords.filter((keyword) => keyword !== "noida");
  }

  if (hasNcrMatch(article)) {
    return outsideCityKeywords.filter((keyword) => !["delhi", "new delhi"].includes(keyword));
  }

  if (!isGurugramCorridorArticle(article)) {
    return outsideCityKeywords;
  }

  return outsideCityKeywords.filter((keyword) => !["delhi", "new delhi"].includes(keyword));
}

function isGenericCultureReligionLocalNews(article) {
  const primaryAndUrl = getArticlePrimaryText(article) + " " + getArticleUrlText(article);

  if (!hasKeyword(primaryAndUrl, [
    "auspicious activities",
    "auspicious activity",
    "festival",
    "festivals",
    "muhurat",
    "muhurta",
    "pitru paksha",
    "pitrapaksha",
    "puja",
    "religious ritual",
    "shrad",
    "shradh",
    "shraddh",
    "shraddha",
    "श्राद्ध",
    "पितृ पक्ष",
    "पूजा",
    "मुहूर्त",
    "शुभ कार्य",
    "शुभ"
  ])) {
    return false;
  }

  return !hasKeyword(primaryAndUrl, [
    "commercial real estate",
    "development authority",
    "housing project",
    "infrastructure project",
    "land parcel",
    "metro project",
    "project launch",
    "property market",
    "real estate",
    "realty",
    "residential project",
    "township"
  ]);
}
function isGenericLocalNonRealEstateNews(article) {
  if (isReraDocumentSource(article)) {
    return false;
  }

  const primaryText = getArticlePrimaryText(article);
  const titleAndUrl = `${article.title || ""} ${getArticleUrlText(article)}`.toLowerCase();

  if (!hasKeyword(`${primaryText} ${titleAndUrl}`, [
    "advocate",
    "advocates",
    "birders",
    "birds return",
    "clean-up",
    "clean up",
    "custody",
    "father custody",
    "highway blockade",
    "animal rescue",
    "python rescued",
    "snake rescue",
    "wildlife rescue",
    "rescued from car",
    "judicial work",
    "manas national park",
    "mass leave",
    "rhino",
    "sarobar",
    "shelter home",
    "welfare shelter",
    "wildlife",
    "women’s shelter",
    "womens shelter",
    "bus stand",
    "bus station",
    "luggage locker",
    "luggage lockers"
  ])) {
    return false;
  }

  return !hasKeyword(titleAndUrl, [
    "affordable housing",
    "commercial real estate",
    "development authority",
    "housing project",
    "infrastructure project",
    "land parcel",
    "project launch",
    "property market",
    "real estate project",
    "realty project",
    "residential project",
    "township"
  ]);
}

function isPoliticalCampaignArticle(article) {
  const primaryText = getArticlePrimaryText(article);
  const text = `${primaryText} ${getArticleUrlText(article)}`;
  const campaignSignals = [
    "bypoll",
    "by-election",
    "campaign rally",
    "campaigning",
    "candidate",
    "election campaign",
    "election rally",
    "political rally",
    "rally",
    "rallies",
    "poll campaign",
    "parliamentary constituency",
    "चुनाव",
    "उपचुनाव",
    "चुनावी",
    "रैली",
    "प्रचार",
    "मतदाता",
    "सांसदीय क्षेत्र",
    "विधानसभा चुनाव"
  ];
  const partyOrPoliticalActor = hasWholeWordKeyword(text, [
    "bjp", "congress", "aap", "nda", "jdu", "rjd", "samajwadi party", "tmc", "dmk", "aiadmk", "brs", "ysrcp", "cpi", "cpim", "india alliance", "political party", "political leaders",
    "भाजपा", "कांग्रेस", "आम आदमी पार्टी", "आप पार्टी", "एनडीए", "जदयू", "राजद", "समाजवादी पार्टी", "तृणमूल", "डीएमके", "एआईएडीएमके", "बीआरएस", "वाईएसआरसीपी", "सीपीआई", "इंडिया गठबंधन", "राजनीतिक दल", "राजनीतिक नेता",
    "अरविंद केजरीवाल", "अमित शाह", "राहुल गांधी", "prime minister", "chief minister", "minister", "प्रधानमंत्री", "मुख्यमंत्री", "मंत्री", "विधायक", "सांसद"
  ]);
  const politicalDiscourse = hasWholeWordKeyword(text, [
    "attack", "attacks", "speech", "addresses party workers", "party workers", "political statement",
    "workers conference", "election promise", "criticises", "criticizes", "alleges",
    "हमला", "अटैक", "बयान", "कार्यकर्ता", "कार्यकर्ता सम्मेलन", "प्रदेश कार्यकर्ता सम्मेलन", "सम्मेलन", "भाषण", "निशाना", "आरोप", "सरकार पर"
  ]);

  // Government actors often announce genuine housing or land events. Only
  // reject political discourse where the primary story lacks a concrete
  // property object and a corresponding property-development action.
  const propertyObject = /(?:real estate|realty|property|housing|residential|commercial|land parcel|plots?|township|apartments?|flats?|homes?|office space|warehouse|रियल एस्टेट|प्रॉपर्टी|आवासीय|व्यावसायिक|आवास|फ्लैट|भूखंड|प्लॉट|जमीन|भूमि|परियोजना)/iu.test(primaryText);
  const propertyAction = /(?:approv(?:e|ed|al|es)|launch(?:ed|es)?|allot(?:ted|ment)?|acquir(?:e|ed|es|ition)|construct(?:ion|ed|s)?|develop(?:ment|ed|ing|s)?|register(?:ed|s|ation)|lease(?:d|s)?|auction(?:ed|s)?|मंजूरी|मंजूर|अनुमोदन|आवंटन|अधिग्रहण|निर्माण|विकास|पंजीकरण|नीलामी|लॉन्च)/iu.test(primaryText);
  const concretePropertyEvent = propertyObject && propertyAction;

  return (hasWholeWordKeyword(text, campaignSignals) || partyOrPoliticalActor || politicalDiscourse) && !concretePropertyEvent;
}

function isGenericBroadMarketHeadline(article) {
  const title = cleanText(article.title || "", 240).toLowerCase();
  const titleHasCity = cityRules.some((rule) => hasWholeWordKeyword(title, rule.keywords));

  if (titleHasCity) {
    return false;
  }

  return hasKeyword(title, [
    "airports, expressways, and gccs redefine",
    "category ii aif",
    "commercial real estate is entering a new growth cycle",
    "demand to stay healthy",
    "festive housing demand",
    "growth likely to moderate",
    "housing demand to stay",
    "ageing population driving senior living",
    "senior living arrangement demand",
    "india's commercial real estate",
    "india’s commercial real estate",
    "new growth cycle",
    "what will drive demand"
  ]);
}

function hasConcreteMaterialPropertyEvent(article) {
  const text = `${getArticlePrimaryText(article)} ${getArticleBodyText(article)}`;
  const propertyObject = /\b(?:named project|project|property|housing|residential|commercial|land parcel|plots?|township|mall|hotel|office space|flats?|apartments?|units?|acres?|ownership rights|house sites?)\b/i.test(text)
    || /\bairport-led growth\b/i.test(text);
  const concreteEvent = /\b(?:project (?:launch|launched|development|approved|approval)|redevelopment (?:approved|approval|launched|project|will create)|(?:approves?|approved|sanctions?|sanctioned|registers?|registered)\b[^.!?]{0,120}\b(?:housing|residential|commercial|real estate|property|development)\s+projects?|new .*?(?:housing|residential|commercial) launches?|scouting land|residential development|commercial development|housing project|housing projects|residential township|mixed-use development|development zone|land parcel|plot (?:offering|allotment|pricing)|plots?\b.*?\b(?:off|near|airport|scheme|authority)|allot(?:ted|ment)|acqui(?:red|sition) of (?:land|property)|property (?:sale|acquisition|lease|purchase)|(?:buy|buys|bought|purchase|purchased)\b.*?\b(?:apartment|flat|home|property)s?\b|lease(?:d|s)? \d[\d,]*\s*(?:sq\.?\s*ft|square feet)|rent(?:s|ed)? \d[\d,]*\s*(?:sq\.?\s*ft|square feet)|lease(?:s|d)? .*?(?:office|retail|warehouse|space)|office stock|office space expansion|office leasing|commercial property demand|real estate growth|property development|projects? .*?(?:lined up|GDV)|pre-sales .*? projects?|infrastructure .*? real estate|real estate .*? infrastructure|boom .*? real estate|real estate .*? boom|airport-led growth|airport .*? development|mall|hotel(?: project)?|branded residences|apartments? sold|homes? sold|sell(?:s|out)? .*homes?|launch(?:es|ed)? .*?(?:housing|residential|commercial) project|invest(?:ed|ment) in .*?(?:project|housing|residential|commercial)|commit(?:s|ted|ment)? .*?(?:housing|residential|commercial) project|develop(?:ed|ing) .*project|ownership rights|house sites?|construction (?:complete|completion|milestone))\b/i.test(text);
  return propertyObject && concreteEvent && !hasExplicitlyNegatedPropertyEvent(article);
}

function isGenericPropertyCommentaryWithoutConcreteEvent(article) {
  const text = `${getArticlePrimaryText(article)} ${getArticleBodyText(article)}`;
  const title = getArticlePrimaryText(article);
  const genericMarketHeadline = /\b(?:drop|rise|increase|decline|lift)\b.*\b(?:home|housing) prices?|\b(?:drop|decline)\b.*\b(?:home|housing) launches?\b/i.test(title);
  // Explanatory "how/why ... drives the property market" pieces can contain
  // property-development vocabulary without reporting a discrete event.
  const explanatoryMarketAnalysisHeadline = /\b(?:how|why)\b[^.!?]{0,140}\b(?:driv(?:e|es|ing)|shap(?:e|es|ing)|boost(?:s|ing)|transform(?:s|ing)|affect(?:s|ing))\b[^.!?]{0,140}\b(?:property|real estate|housing|market)\b/i.test(title);
  if (explanatoryMarketAnalysisHeadline) return true;

  // City-level market reports remain allowed coverage when they are not
  // explanatory analysis disguised as a current material event.
  if (isPositiveCityMarketArticle(article)) return false;

  const commentary = /\b(?:market outlook|market trend|market trends|price commentary|prices? rise|prices? fell|demand|investment outlook|industry analysis|city attractiveness|tier[- ]?[23]|forecast|outlook|trend|trends|growth likely|what will drive|credibility metric|market statistics|sales growth|drop in .*?(?:home|housing) launches?|home prices?|housing prices?|land costs?)\b/i.test(text);
  return genericMarketHeadline || explanatoryMarketAnalysisHeadline || (commentary && !hasConcreteMaterialPropertyEvent(article));
}

function isGenericPropertyGuideOrRecommendation(article) {
  const title = getArticlePrimaryText(article).normalize("NFKC");
  // Brokket publishes time-bound property events, not evergreen buying guides.
  // Keep this title-only so article-body navigation or related-story text cannot
  // turn a real event into a guide rejection.
  return /\b(?:how to|guide to|tips? (?:for|to)|what to know|best|ideal|suitable)\b[^.!?]{0,90}\b(?:buy|buying|invest|investment|property|home|house|flat|apartment|plot|land|area|location|locality|neighbou?rhood)\b|\b(?:areas?|locations?|localities|neighbou?rhoods?)\b[^.!?]{0,60}\b(?:to|for)\s+(?:buy|invest)|ಮನೆ\s*ಖರೀದಿಸಲು\s*ಸೂಕ್ತವಾದ\s*ಬಡಾವಣೆಗಳು|ಆಸ್ತಿ\s*ಹೂಡಿಕೆಗೆ\s*ಪರಿಗಣಿಸಬಹುದಾದ\s*ಪ್ರದೇಶಗಳು/iu.test(title);
}

function isEvergreenPropertyMarketingWithoutNewsEvent(article) {
  const primary = getArticlePrimaryText(article);
  const body = getArticleBodyText(article);
  const title = String(article.title || "");
  const eventLead = `${title} ${String(article.description || "")} ${body.slice(0, 1200)}`;

  // These are current, material property events. Do not reject a genuine
  // project launch just because its publisher also includes a booking CTA.
  const timeBoundPropertyEvent = /\b(?:launch(?:es|ed)?|unveil(?:s|ed)?|sell(?:s|ing)?\s+out|sold\s+out|acquir(?:es?|ed)|buys?|purchases?|leases?|leased|signs?\s+(?:a\s+)?lease|approv(?:es?|ed|al)|register(?:s|ed|ation)|complete(?:s|d|ion)|hand(?:s|ed)?\s+over|bookings?\s+(?:worth|reach)|invest(?:s|ed|ment))\b[^.!?]{0,120}\b(?:project|tower|phase|residential|commercial|housing|homes?|apartments?|plot|plots|land|office space|development|real estate|realty)\b|\b(?:project|tower|phase|residential|commercial|housing|homes?|apartments?|plot|plots|land|office space|development)\b[^.!?]{0,120}\b(?:launch(?:es|ed)?|sell(?:s|ing)?\s+out|sold\s+out|acquir(?:es?|ed)|buys?|purchases?|leases?|leased|approv(?:es?|ed|al)|complete(?:s|d|ion)|bookings?\s+(?:worth|reach)|invest(?:s|ed|ment))\b/i.test(eventLead);
  if (timeBoundPropertyEvent) return false;

  const evergreenFormat = /\b(?:under[- ]construction apartments?|luxury apartments?)\b[^.!?]{0,90}\b(?:202\d|amenit(?:y|ies)|yoga|fitness|pool|lifestyle)\b|\b(?:which phase|phases?\s*,?\s*plot sizes?|plot sizes?\s*(?:&|and)\s*location|price(?:s)?\s*(?:&|and)\s*location)\b|\b(?:commercial property investment|property investment opportunities)\b/i.test(primary);
  const marketingCta = /\b(?:book (?:your )?(?:site )?visit|schedule (?:a )?(?:site )?visit|enquir(?:e|y) now|contact us(?: today)?|explore (?:our|the) (?:project|apartments?|plots?)|compare\b[^.!?]{0,70}\b(?:phase|plot|apartment)|starting (?:at|from)|ideal (?:for|choice)|who buys? here)\b/i.test(`${primary} ${body.slice(0, 1800)}`);
  const retailPromotion = /\b(?:black friday|lucky draw|shop(?:ping)? campaign|festive (?:offer|campaign)|win(?:ner)? announcement)\b/i.test(`${primary} ${body.slice(0, 1200)}`);

  return retailPromotion || (evergreenFormat && marketingCta) || (marketingCta && /\b(?:amenit(?:y|ies)|phase|plot sizes?|location|luxury apartments?|investment opportunities)\b/i.test(primary));
}

function isGenericCivicOrPlanningWithoutPropertyEvent(article) {
  const text = getArticlePrimaryText(article);
  const centralParkOnly = /\b(?:plans?|will develop|to develop)\s+(?:a\s+)?\d[\d,.-]*[- ]?(?:acre|hectare)[^\.]{0,80}\bcentral park\b/i.test(text)
    && !/\b(?:housing|residential|commercial)\s+project|\bproperty development\b|\bplots?\b/i.test(text);
  const civic = /\b(?:road|metro|rail|flyover|fogging|parking|traffic|water|sewerage|drainage|electricity|utility|municipal maintenance|civic beautification|floor area ratio|\bFAR\b|master plan|urban planning|development control|building rules|land use|urban policy)\b/i.test(text) || centralParkOnly;
  return centralParkOnly || (civic && !hasConcreteMaterialPropertyEvent(article));
}

function isCivicAmenityOrConnectivityWithoutPropertyNexus(article) {
  const primary = getArticlePrimaryText(article);
  const eventLead = `${primary} ${getArticleBodyText(article).slice(0, 700)}`;
  // A city amenity or connectivity announcement is not itself a Brokket
  // property event. A named property project, development corridor, township,
  // or concrete housing/commercial build stays eligible through the ordinary gate.
  const civicAmenityOrConnectivity = /\b(?:science city|science centre|science center|chopper connectivity|helicopter service|helicopter connectivity|lake (?:revival|expansion|deepening)|(?:deepen|deepening|desilt|desilting|expand(?:ing|s)?)\s+(?:the\s+)?(?:[\w-]+\s+)?lake|rainwater harvesting|waterbody restoration)\b/i.test(eventLead);
  const eventLeadPropertyNexus = /\b(?:real estate|property|housing|residential|commercial|apartments?|flats?|plots?|land parcel|township|mixed-use|office space|development corridor|tod|transit-oriented development)\b/i.test(eventLead) &&
    /\b(?:approv(?:e|es|ed|al)|launch(?:es|ed)?|construct(?:s|ed|ion)|develop(?:s|ed|ment)|acquir(?:e|es|ed|ing)|lease(?:s|d|ing)|allot(?:s|ed|ment)|sell(?:s|ing|out)|bookings?)\b/i.test(eventLead);
  return civicAmenityOrConnectivity && !eventLeadPropertyNexus;
}

function isProceduralLandAcquisitionObjectionArticle(article) {
  const text = `${getArticlePrimaryText(article)} ${getArticleBodyText(article)}`;
  // An unresolved hearing for affected landowners is not a positive release.
  return /\b(?:public\s+)?hearing\b/i.test(text) &&
    /\blandowners?|affected owners?|affected landowners?\b/i.test(text) &&
    /\b(?:objections?|representations?)\b/i.test(text) &&
    /\b(?:land )?acquisition\b/i.test(text);
}

function isNegativeCityRealEstateRanking(article) {
  const primary = getArticlePrimaryText(article);
  return /\b(?:ranks?\s+last|least\s+preferred|bottom(?:[- ]?ranked)?|lowest[- ]?ranked)\b/i.test(primary) &&
    /\b(?:real estate|realty|property|housing)\b/i.test(primary) &&
    /\b(?:investment|destination|market|ranking)\b/i.test(primary);
}

function isFinancialOrTaxOnlyWithoutPropertyEvent(article) {
  const text = `${getArticlePrimaryText(article)} ${getArticleBodyText(article)}`;
  const financeOrTax = /\b(?:investor exits?|fund exits?|stake sale|share transaction|corporate finance|valuation|fundraise|debt exits?|investment exits?|tax|GST|enforcement|recovery|penalty|investigation|raid)\b/i.test(text);
  const title = getArticlePrimaryText(article);
  const exitOnly = /\b(?:fund|investor|debt|investment)\s+exit(?:s|ed)?\b/i.test(title)
    && !/\b(?:launch|develop|acquire|sale|construction|project approval)\b/i.test(title);
  const concretePropertyTransaction = /\b(?:acqui(?:re|red|sition)|land parcel|property purchase|project funding|project finance|development funding|lease|sale of homes|launch(?:es|ed)?|housing project)\b/i.test(text);
  return financeOrTax && (exitOnly || (!concretePropertyTransaction && !hasConcreteMaterialPropertyEvent(article)));
}
function isNavigationOrListingShell(article) {
  const title = cleanText(article.title || "", 240).toLowerCase();
  const url = getArticleUrlText(article);
  const hasDatedEvidence = Boolean(article.publishedAt || article.officialDocumentRead === true || article.authorityEventType);
  const exactNavigationTitle = /^(?:click to subscribe|completed projects?|screen reader access|online public services|right to information|e-auction archives|allottee online services|ongoing projects?|delivered projects?|residential projects?|new projects in noida|02residential projects?)$/i.test(title);
  const navigationUrl = /(?:#(?:footer-part|res-|$)|\/project-category\/|\/projects?\/residential(?:\/|$)|\/new-projects-in-noida(?:\/|$)|\/screen-reader(?:access)?(?:\.aspx)?(?:\/|$)|\/online-public-services(?:\/|$)|\/right-to-information(?:\/|$)|\/e-auction-archives(?:\/|$)|\/citizen-portal|\/rti\/)/i.test(url);

  // Listing shells are not publishable events. Dated official documents and
  // explicit authority events continue through the normal evidence gates.
  if (hasDatedEvidence) return false;
  return exactNavigationTitle || navigationUrl;
}

function isGenericAuthorityCategoryPage(article) {
  const title = cleanText(article.title || "", 180).toLowerCase();
  const url = getArticleUrlText(article);
  const genericAuthorityTitle = /^(?:(?:[a-z.\s]+::\s*)?(?:[a-z\s]+development authority|[a-z\s]+housing board|[a-z\s]+rera|bda))$/i.test(title);
  const categoryPath = /\/(?:tenders?|notices?|announcements?|news)(?:[/?#]|$)/i.test(url);
  const concreteEvent = hasKeyword(getArticlePrimaryText(article), [
    "land auction", "land parcel", "plot auction", "housing scheme", "residential project",
    "commercial project", "allotment", "township", "project approval", "project launch"
  ]);

  return genericAuthorityTitle && categoryPath && !concreteEvent && !article.authorityEventType;
}

function hasExplicitTransportPropertyNexus(article) {
  // Do not let a publisher hostname such as `realty.example.com` satisfy
  // the nexus. The evidence must appear in the title, description or body.
  const text = `${getArticlePrimaryText(article)} ${getArticleBodyText(article)}`;
  return hasKeyword(text, [
    "real estate", "property market", "property development", "real-estate development",
    "housing development", "residential development", "commercial development", "residential project",
    "commercial project", "housing project", "township", "plotted development", "land parcel",
    "development zone", "new development sector", "new residential sectors", "office space",
    "tod", "transit-oriented development", "mixed-use", "मेट्रो के आसपास आवास", "आवासीय परियोजना"
  ]);
}

function isGenericTransportConstructionWithoutPropertyNexus(article) {
  const primaryAndUrl = `${getArticlePrimaryText(article)} ${getArticleUrlText(article)}`;
  const transportConstruction = hasKeyword(primaryAndUrl, [
    "metro construction", "metro line", "metro phase", "metro station", "metro corridor",
    "railway construction", "rail line", "airport construction", "airport expansion",
    "flyover construction", "road construction", "highway construction", "transport infrastructure",
    "water metro", "station development", "land acquisition"
  ]);
  return transportConstruction && !hasExplicitTransportPropertyNexus(article);
}

function isHeritageConservationConcernWithoutPropertyNexus(article) {
  const primaryAndUrl = `${getArticlePrimaryText(article)} ${getArticleUrlText(article)}`;
  const heritageConcern = /(?:balancing rock|natural heritage|heritage conservation|tourism heritage|प्राकृतिक धरोहर|धरोहर|संरक्षण)/iu.test(primaryAndUrl) &&
    /(?:threat|threatened|neglect|encroachment|danger|खतरा|उपेक्षा|अतिक्रमण|बदहाली)/iu.test(primaryAndUrl);
  const concretePropertyObject = /(?:real estate|property project|housing project|residential project|commercial project|apartment|flats?|plots?|land parcel|township|रियल एस्टेट|आवासीय परियोजना|व्यावसायिक परियोजना|फ्लैट|भूखंड|संपत्ति)/iu.test(primaryAndUrl);
  return heritageConcern && !concretePropertyObject;
}

function isBlockedArticle(article) {
  const title = article.title || "";
  const description = article.description || "";
  const newsLink = article.newsLink || "";
  const normalizedTitle = title.trim().toLowerCase();
  const primaryText = `${title} ${description}`;
  const allowProjectAwardArticle = isTargetProjectAwardArticle(article);
  const allowNativePropertyDevelopmentArticle = hasNativePropertyDevelopmentNexus(article);
  const articleHost = getArticleHost(article);
  const isWeakFoodRetailSource = articleHost === "businessoffood.in" && !hasKeyword(`${title} ${description} ${newsLink}`.toLowerCase(), ["real estate", "realty", "developer", "residential", "commercial project", "retail destination", "tenant mix", "open-air retail", "sector 70", "office space", "leased", "rents", "sq ft"]);

  return (
    isNavigationOrListingShell(article) ||
    isHeritageConservationConcernWithoutPropertyNexus(article) ||
    isGenericAuthorityCategoryPage(article) ||
    blockedExactTitles.includes(normalizedTitle) ||
    isAddressLikeHeadline(title) ||
    isMalformedCategoryHeadline(title, article) ||
    isGenericBroadMarketHeadline(article) ||
    (isGenericCultureReligionLocalNews(article) && !allowNativePropertyDevelopmentArticle) ||
    (isGenericLocalNonRealEstateNews(article) && !allowNativePropertyDevelopmentArticle) ||
    isPoliticalCampaignArticle(article) ||
    isNonProjectCorporateUpdate(article) ||
    isNonProjectEducationOrCultureArticle(article) ||
    isEvergreenPropertyMarketingWithoutNewsEvent(article) ||
    isWeakFoodRetailSource ||
    (!allowProjectAwardArticle && !allowNativePropertyDevelopmentArticle && hasKeyword(primaryText, blockedTitleKeywords)) ||
    (!allowProjectAwardArticle && !allowNativePropertyDevelopmentArticle && hasKeyword(newsLink, blockedUrlParts))
  );
}

function isObviousNonArticleDiscoveryCandidate(article) {
  const title = String(article?.title || "").trim();
  const newsLink = String(article?.newsLink || article?.url || "").trim();
  if (title.length < 18 || !isHttpUrl(newsLink)) return true;

  // Discovery must not apply the full relevance classifier before the detail
  // page is read. Keep only structural shells and unmistakable off-topic
  // headlines out of the detail queue; the normal gates decide everything
  // else after bounded full-article extraction.
  return isNavigationOrListingShell(article) ||
    isNonArticlePortalPage(article) ||
    isStronglyOffTopicHeadline(article);
}

// Native-language authority and housing stories often use short headlines
// whose property meaning is carried by the body. Permit those pages through
// the generic-local guard only when both a native property object and a
// concrete development/transaction event are present. This does not bypass
// negative, language, date, geo, or full-article gates.
function hasNativePropertyDevelopmentNexus(article) {
  const text = `${getArticlePrimaryText(article)} ${getArticleBodyText(article)}`;
  const nativeProperty = /(?:गृहनिर्माण|मालमत्ता|जमीन|भूखंड|फ्लैट|आवास|संपत्ति|घर|રહેણાંક|આવાસ|મિલકત|જમીન|ફ્લેટ|ઘર|ଆବାସନ|ଘର|ଜମି|ସମ୍ପତ୍ତି|ಇಲ್ಲಂ|வீடு|வீட்டுவசதி|குடியிருப்பு|மனை|நிலம்|கட்டடம்|ரியல் எஸ்டேட்|ఇల్లు|ఇండిరమ్మ|గృహ|ప్లాట్|స్థలం|భవన|టవర్స్|హౌసింగ్|నిర్మాణ|లేఅవుట్|భూమి|భూములు|ఎకర|ఆస్తి|ಆಸ್ತಿ|ಭೂ|ಖಾತಾ|ಕಟ್ಟಡ|ಮನೆ|ನಿವೇಶನ|ವಸತಿ)/u.test(text);
  const nativeEvent = /(?:मंजूरी|मंजूर|विकास|बांधकाम|परियोजना|लॉन्च|बिक्री|नीलामी|नियम|निर्माण|योजना|પ્રોજેક્ટ|મંજૂરી|મંજૂર|વિકાસ|બાંધકામ|ପ୍ରକଳ୍ପ|ଅନୁମୋଦନ|ବିକାଶ|ନିର୍ମାଣ|திட்டம்|கட்டுமான|விற்பனை|பத்திரப்பதிவு|ஒப்புதல்|அனுமதி|ஒதுக்கீடு|அறிமுக|தொடக்கம்|నిర్మాణం|శంకుస్థాపన|ప్రారంభ|విక్రయ|వేలం|వెంచర్|ప్లాట్ల|నిబంధన|చట్టం|టవర్|ಟವರ್|ಪ್ರಾರಂಭ|ಮಾರಾಟ|ಹರಾಜು|ನಿಯಮ)/u.test(text);
  return nativeProperty && nativeEvent;
}

function isNonProjectCorporateUpdate(article) {
  const primaryText = getArticlePrimaryText(article);
  const hasCorporateSignal = hasKeyword(primaryText, nonProjectCorporateKeywords);
  const hasFinanceOnlySignal = hasKeyword(primaryText, [
    "financial services", "home finance", "housing finance", "nbfc", "stake acquisition"
  ]);
  const hasProjectSignal = hasKeyword(primaryText, [
    "real estate", "realty", "property", "housing", "residential", "commercial project",
    "land parcel", "township", "office space", "warehouse", "builder", "developer",
    "infrastructure project", "industrial park", "investment project"
  ]);
  const hasConcreteProjectSignal = hasKeyword(primaryText, [
    "project launch", "project launched", "project approved", "project approval",
    "residential development", "commercial development", "property development",
    "housing development", "new housing", "land development", "township development"
  ]);

  return hasCorporateSignal && (!hasProjectSignal || (hasFinanceOnlySignal && !hasConcreteProjectSignal));
}

function isNonProjectEducationOrCultureArticle(article) {
  const primaryText = getArticlePrimaryText(article);
  const hasLocalTopicSignal = hasKeyword(primaryText, nonProjectLocalNewsKeywords);
  const hasEducationOrAdmissionsSignal = hasKeyword(primaryText, [
    "admission",
    "admissions",
    "academic programme",
    "academic program",
    "mba",
    "programme",
    "program",
    "snap 2026",
    "student",
    "students",
    "university",
    "institute"
  ]);
  const hasProjectSignal = hasKeyword(primaryText, [
    "real estate", "realty", "property", "housing", "residential", "commercial project",
    "land parcel", "township", "office space", "warehouse", "builder", "developer",
    "infrastructure project", "industrial park", "campus construction", "campus expansion"
  ]);

  const hasConcretePropertySignal = hasKeyword(primaryText, [
    "apartment", "builder", "commercial project", "developer", "housing project",
    "land parcel", "property", "real estate", "realty", "residential project",
    "township", "office space", "project launch", "project launched"
  ]);

  return (hasLocalTopicSignal || hasEducationOrAdmissionsSignal) && !hasConcretePropertySignal;
}

function isAddressLikeHeadline(title = "") {
  const normalized = cleanText(title, 240).toLowerCase();

  return (
    /\b\d+(st|nd|rd|th)\s+floor\b/.test(normalized) &&
    /\bsector\s+\d+\b/.test(normalized) &&
    /\b(noida|gurugram|gurgaon|faridabad|uttar pradesh|haryana|delhi)\b/.test(normalized)
  );
}

function isMalformedCategoryHeadline(title = "", article = {}) {
  const normalized = cleanText(title, 240).toLowerCase().replace(/\s+/g, " ");
  // Count letters and numbers from every supported script only when the
  // native headline also carries a concrete property/development event. This
  // recovers short Telugu/Kannada/etc. project headlines without admitting
  // broad investment commentary or generic market explainers.
  const nativeStructuredHeadline = hasNativePropertyDevelopmentNexus(article);
  const alphanumericLength = nativeStructuredHeadline
    ? normalized.replace(/[^\p{L}\p{N}]/gu, "").length
    : normalized.replace(/[^a-z0-9\u0900-\u097F]/gi, "").length;

  return (
    alphanumericLength < 8 ||
    /\bproperty\s*\/\s*c['’]?struction\b/i.test(normalized) ||
    /\bauto\s*homeno\s*auto\b/i.test(normalized) ||
    /^realtynmore,\s*\d/.test(normalized)
  );
}

function isNegativeNews(article) {
  const primaryText = getArticlePrimaryText(article);
  const urlText = getArticleUrlText(article);
  const bodyText = getArticleBodyText(article);
  const primaryAndUrl = `${primaryText} ${urlText}`;

  if (/\b(?:buyer disconnect|weakening buyer appetite|unsold inventory|swelling inventory|rising inventory|demand slows?|slowing demand)\b/i.test(`${primaryText} ${bodyText}`)) {
    return true;
  }

  // Raids, searches and financial-crime probes are never promotional news.
  if (/\b(?:ed|enforcement directorate|cbi|income tax department)\b.{0,40}\b(?:search(?:es|ed)?|raid(?:s|ed)?|attach(?:es|ed)|probes?|summons?)\b|\bfema\b.{0,30}\b(?:probe|investigation|violations?)\b|\bmoney laundering\b/i.test(primaryText)) {
    return true;
  }

  // Rental-market oversupply is an adverse market update even when it does
  // not use the broader residential-inventory vocabulary above.
  if (/\b(?:to-let boards? (?:rise|surge|increase)|rental supply grows? faster than (?:tenant )?demand|rental (?:market )?(?:oversupply|downturn|slump)|vacanc(?:y|ies) (?:rise|rising|increase|increasing)|(?:falling|declining) rents?)\b/i.test(`${primaryText} ${bodyText}`)) {
    return true;
  }

  // A legal order that freezes, bars, or bans property activity is adverse
  // even if it contains words such as construction or development.
  if (isAdverseConstructionRestrictionArticle(article)) {
    return true;
  }

  if (/\b(dumping|dumped|industrial waste|vacant land|residents flag|pollution|sewage|garbage|waste dumped)\b/i.test(primaryAndUrl)) {
    return true;
  }

  if (
    hasWholeWordKeyword(primaryAndUrl, courtKeywords) &&
    (hasKeyword(primaryAndUrl, negativePhraseKeywords) || hasWholeWordKeyword(primaryAndUrl, ["restraining", "restrained", "interim", "litigation"]))
  ) {
    return true;
  }

  if (
    isFaridabadJewarGrowthArticle(article) ||
    isPositiveTargetProjectUpdate(article) ||
    isOfficialAuthorityPipelineNotice(article)
  ) {
    return false;
  }

  if (hasContextualAdverseEvent(article)) {
    return true;
  }

  const resolvedApprovalDelay = /\b(?:reduces?|removes?|resolves?|address(?:es|ed)?|avoids?)\s+(?:approval\s+)?(?:delay|delays|delayed)\b/i.test(primaryText);
  return (
    ((hasWholeWordKeyword(primaryText, negativeNewsKeywords) || hasKeyword(primaryText, negativePhraseKeywords)) && !resolvedApprovalDelay) ||
    (hasWholeWordKeyword(urlText, negativeNewsKeywords) && !resolvedApprovalDelay) ||
    hasKeyword(urlText, negativePhraseKeywords) ||
    hasWholeWordKeyword(bodyText, severeBodyNegativeKeywords) ||
    hasKeyword(bodyText, severeBodyNegativePhrases) ||
    isAdverseReraArticle(article) ||
    isAdverseCourtRealEstateArticle(article) ||
    isAdverseAuthorityLegalArticle(article)
  );
}

function hasContextualAdverseEvent(article) {
  const primary = getArticlePrimaryText(article);
  const text = getArticleSearchText(article);
  const adverseAction = /\b(?:razed|demolished|demolition|sealed|evicted|attached|arrested|investigated|protested|protest|pushing back|pushback|failed to refund|refund ordered|stalled|cancelled|canceled|delayed|recovery|refund|penalt(?:y|ies)|freezes? bank accounts?|default|non-compliance|unauthori[sz]ed|safety clearance|safety problem|pending cases?)\b/i;
  const propertyObject = /\b(?:property|properties|residential|residences|housing|homebuyers?|homes?|units?|project|promoters?|developer|builder|metro|stake sale|sale timeline|neighbou?rhood|neighbourhood)\b/i;
  const nativeAdverse = /(?:रखड|विलंब|उशीर|स्थगित|न्यायालय|कोर्ट|तक्रार|विरोध|थांब|പൂട്ടി|താമസം|വൈകി|പരാതി|തടഞ്ഞ|నిలిచిపో|ఆలస్యం|ఫిర్యాదు|ವಿಳಂಬ|ವಿರುದ್ಧ|ದೂರು|পতন|কমছে|বিতর্ক)/u;
  const nativeProperty = /(?:गृहनिर्माण|घर|फ्लॅट|प्रकल्प|मालमत्ता|सोसायटी|ആവാസ|വീട്|ഫ്ലാറ്റ്|പദ്ധതി|റിയൽ എസ്റ്റേറ്റ്|ఇల్లు|ఫ్లాట్|ప్రాజెక్టు|రియల్ ఎస్టేట్|ಮನೆ|ವಸತಿ|ರಿಯಲ್ ಎಸ್ಟೇಟ್|আবাসন|বাড়ি|ফ্ল্যাট|রিয়েল এস্টেট)/u;

  if (/\b(?:razed|demolished|demolition|sealed)\b/i.test(primary) && propertyObject.test(`${primary} ${text}`)) return true;
  // Public-land transfers or project decisions facing a concrete controversy,
  // cancellation demand, or public-access objection are adverse civic/property
  // disputes, not constructive development news.
  if (/\b(?:controvers(?:y|ial)|(?:raised|raising) concerns|question(?:ed|ing) (?:the )?(?:necessity|legality)|(?:urged|demanded|called for) (?:the )?cancell?ation|public access issues?)\b/i.test(`${primary} ${text}`) && propertyObject.test(`${primary} ${text}`)) return true;
  if (/\b(?:pushing back|pushback|protest(?:ed|ing)?|residents? complain(?:ed|ts?)?|residents? oppose)\b/i.test(`${primary} ${text}`) && /\b(?:property|residential|residences|housing|home|neighbou?rhood|stay|rental)\b/i.test(`${primary} ${text}`)) return true;
  if (/\b(?:stake sale|sale timeline)\b/i.test(`${primary} ${text}`) && /\b(?:extend(?:s|ed)?|delay(?:ed|s)?|timeline|financial|regulatory challenge)\b/i.test(`${primary} ${text}`)) return true;
  if (adverseAction.test(primary) && propertyObject.test(`${primary} ${text}`) && !/\b(?:reduces?|removes?|resolves?|address(?:es|ed)?|avoids?)\s+(?:approval\s+)?(?:delay|delays|delayed)\b/i.test(primary)) return true;
  if (nativeAdverse.test(`${primary} ${text}`) && nativeProperty.test(`${primary} ${text}`)) return true;
  if (adverseAction.test(primary) && /\b(?:rera|promoters?|builders?|homebuyers?|project|occupancy|completion certificate|bank accounts?|recovery cases?)\b/i.test(`${primary} ${text}`)) return true;
  return false;
}

function isAdverseFullArticleEvent(article) {
  if (article.fullArticleRead !== true) return false;

  // A current, clean approval of a concrete property project can recount the
  // project's prior delays or litigation. That background must not turn a
  // constructive recovery milestone into an adverse event.
  if (isPositiveTargetProjectUpdate(article)) return false;

  const body = getArticleBodyText(article);
  if (body.length < 200) return false;

  const propertyContext = /\b(?:property|properties|leasehold|freehold|conversion|conveyance deed|housing|homebuyers?|residents?|flats?|plots?|land|project|developer|builder|dda|rera)\b/i.test(body);
  if (!propertyContext) return false;

  const adverseCategories = [
    /\b(?:pending|backlog|standstill|stalled|blocked|held up|not processed)\b/i,
    /\b(?:delay|delayed|inaction|no progress|unavailable|non-functional|nonfunctioning|failed to)\b/i,
    /\b(?:court|high court|petition|litigation|lawsuit|legal proceedings|order)\b/i,
    /\b(?:residents?|property owners?|homebuyers?)\b.{0,100}\b(?:difficult|distress|困|complaint|problem|unable|waiting)\b/i,
    /\b(?:refund|recovery|penalty|demolition|eviction|sealed|violation|non-compliance|unauthori[sz]ed)\b/i
  ];
  const matchedCategories = adverseCategories.filter((pattern) => pattern.test(body)).length;

  return matchedCategories >= 2 &&
    /\b(?:pending|delay|delayed|inaction|unavailable|court|petition|litigation|residents?|property owners?|homebuyers?|difficult|unable|waiting|refund|recovery|violation)\b/i.test(body);
}

function hasOutsideCityConflict(article) {
  if (
    isPositiveTargetProjectUpdate(article) ||
    (isPositiveTargetBusinessOrDevelopmentArticle(article) && (hasTargetRegionInTitleOrUrl(article) || hasNcrMatch(article)))
  ) {
    return false;
  }

  const disqualifyingOutsideCities = getDisqualifyingOutsideCityKeywords(article);
  const primaryAndUrl = `${getArticlePrimaryText(article)} ${getArticleUrlText(article)}`;

  if (hasWholeWordKeyword(primaryAndUrl, disqualifyingOutsideCities)) {
    return true;
  }

  return hasOutsideLocationDominance(article);
}

function hasAmbiguousMultiCityGeoEvidence(article) {
  if (article.fullArticleRead !== true && getArticleBodyText(article).length < 200) {
    return false;
  }

  const titleOrUrl = `${article.title || ""} ${getArticleUrlText(article)}`;
  const titleOrUrlCity = cityRules.some((rule) => hasWholeWordKeyword(titleOrUrl, rule.keywords));
  if (titleOrUrlCity) {
    return false;
  }

  const bodyCityCodes = detectTargetCityCodesFromFullArticle(article)
    .filter((code) => !["delhi_ncr", "new_delhi"].includes(code));
  return new Set(bodyCityCodes).size > 1;
}

function hasOutsideLocationDominance(article) {
  const bodyText = getArticleBodyText(article);

  if (!bodyText) {
    return false;
  }

  const targetMentions = countKeywordMentions(bodyText, targetCityKeywords);
  const outsideMentions = countKeywordMentions(bodyText, getDisqualifyingOutsideCityKeywords(article));

  return outsideMentions > 0 && outsideMentions > targetMentions * 2;
}


const localJudgePositiveKeywords = [
  "affordable housing", "airport", "approval", "approved", "authority", "builder", "commercial", "commercial project", "connectivity", "construction", "corridor", "developer", "development", "expressway", "flat", "flats", "flyover", "gdv", "highway", "housing", "housing project", "industrial plot", "infra", "infrastructure", "invest", "investment", "land acquisition", "land auction", "land parcel", "launch", "launched", "launches", "leasing", "luxury homes", "metro", "office space", "plot", "plots", "possession", "project", "projects", "property", "rera", "real estate", "realty", "redevelopment", "residential", "residential project", "road", "township", "warehouse", "warehousing",
  "रियल एस्टेट", "रियल्टी", "प्रॉपर्टी", "संपत्ति", "आवास", "घर", "फ्लैट", "प्लॉट", "जमीन", "भूमि", "परियोजना", "प्रोजेक्ट", "निर्माण", "विकास", "निवेश", "मेट्रो", "एक्सप्रेसवे", "हाईवे", "रिंग रोड", "एयरपोर्ट", "मंजूरी", "लॉन्च", "மனை", "வீடு", "கட்டிடம்", "திட்டம்", "மெட்ரோ", "சாலை", "முதலீடு", "அனுமதி", "ఇల్లు", "భూమి", "ప్రాజెక్ట్", "మెట్రో", "రోడ్", "రియల్ ఎస్టేట్", "పెట్టుబడి", "అనుమతి", "ಮನೆ", "ಭೂಮಿ", "ಯೋಜನೆ", "ಮೆಟ್ರೋ", "ರಿಯಲ್ ಎಸ್ಟೇಟ್", "ಹೂಡಿಕೆ", "ಅನುಮತಿ", "বাড়ি", "জমি", "প্রকল্প", "মেট্রো", "রিয়েল এস্টেট", "বিনিয়োগ", "অনুমোদন", "મકાન", "જમીન", "પ્રોજેક્ટ", "મેટ્રો", "રિયલ એસ્ટેટ", "રોકાણ", "મંજૂરી", "घर", "जमीन", "प्रकल्प", "मेट्रो", "रिअल इस्टेट", "गुंतवणूक", "मंजुरी"
];

const localJudgeNegativeKeywords = [
  "accident", "admission", "admissions", "actor", "actress", "auspicious", "bird", "birders", "calendar", "college", "court dispute", "crime", "custody", "death", "dies", "election", "entertainment", "festival", "food delivery", "funeral", "gold rate", "holiday", "hospital", "imd", "killed", "lawsuit", "murder", "ott", "police", "politics", "pollution", "protest", "puja", "rape", "religious", "school", "shraddh", "suicide", "traffic jam", "weather", "wedding", "wildlife", "श्राद्ध", "पितृ पक्ष", "शुभ कार्य", "शुभ", "पूजा", "त्योहार", "पर्व", "मौसम", "बारिश", "हत्या", "आत्महत्या", "पुलिस", "अपराध", "चुनाव", "स्कूल", "कॉलेज", "अस्पताल", "जाम", "प्रदूषण", "விழா", "கொலை", "காவல்", "மழை", "பள்ளி", "மருத்துவமனை", "పండుగ", "హత్య", "పోలీస్", "వర్షం", "స్కూల్", "ఆసుపత్రి", "ಹಬ್ಬ", "ಕೊಲೆ", "ಪೊಲೀಸ್", "ಮಳೆ", "ಶಾಲೆ", "ಆಸ್ಪತ್ರೆ", "উৎসব", "খুন", "পুলিশ", "বৃষ্টি", "স্কুল", "হাসপাতাল", "તહેવાર", "હત્યા", "પોલીસ", "વરસાદ", "શાળા", "હોસ્પિટલ", "सण", "हत्या", "पोलीस", "पाऊस", "शाळा", "रुग्णालय"
];

const localJudgeStrongNegativeKeywords = ["shraddh", "श्राद्ध", "पितृ पक्ष", "शुभ कार्य", "food delivery", "tea e-auction", "volunteers meet", "traffic jam", "weather alert", "murder", "suicide", "rape", "custody", "wildlife"];

function localQualityJudge(article) {
  const primaryAndUrl = getArticlePrimaryText(article) + " " + getArticleUrlText(article);
  const fullText = getArticleSearchText(article);
  const positiveScore = countKeywordMentions(fullText, [...localJudgePositiveKeywords, ...regionalRealEstateKeywords]);
  const negativeScore = countKeywordMentions(fullText, localJudgeNegativeKeywords);
  const strongNegativeScore = countKeywordMentions(fullText, localJudgeStrongNegativeKeywords);
  const cityKeywords = article.cityCode ? (allCityRules.find((rule) => rule.code === article.cityCode)?.keywords || []) : [];
  const concreteLocalityRoute = Boolean(article.cityCode) && getConcreteLocalityRouteCodes(article).includes(article.cityCode);
  const cityScore = article.cityCode
    ? Math.max(countKeywordMentions(fullText, cityKeywords), getArticleSourceCityCodes(article).includes(article.cityCode) ? 2 : 0, concreteLocalityRoute ? 2 : 0)
    : 0;
  const authorityEvent = hasPositivePropertyRightsEvent(article);
  const hasCoreTopic = authorityEvent || hasKeyword(primaryAndUrl, ["real estate", "realty", "property", "housing", "infrastructure", "project", "metro", "expressway", "airport", "rera", "township", "land parcel", "construction", "builder", "developer", "residential", "commercial", "रियल एस्टेट", "रियल्टी", "प्रॉपर्टी", "परियोजना", "प्रोजेक्ट", "जमीन", "भूमि", "मेट्रो", "आवास", "निर्माण", "विकास", ...regionalRealEstateKeywords]);
  const hasStrongProjectSignal = authorityEvent || hasSpecificProjectOrDevelopmentSignal(article) || isPositiveTargetBusinessOrDevelopmentArticle(article) || isPositiveTargetProjectUpdate(article);
  const hasCityEvidence = cityScore > 0 || concreteLocalityRoute || Boolean(getVerifiedAuthorityEventCityCode(article)) || hasNcrMatch(article) || hasMappedCorporateCityEvidence(article);
  const score = positiveScore * 2 + (hasCoreTopic ? 4 : 0) + (hasStrongProjectSignal ? 4 : 0) + Math.min(cityScore, 3) - negativeScore * 3 - strongNegativeScore * 8;
  const base = { score, positiveScore, negativeScore, strongNegativeScore, cityScore };

  if (strongNegativeScore > 0 && !hasCoreTopic) {
    return { ...base, approved: false, needsReview: false, status: "rejected", reason: "strong non-real-estate local topic" };
  }

  if (negativeScore > 0 && positiveScore < 2) {
    return { ...base, approved: false, needsReview: false, status: "rejected", reason: "negative/local topic outweighs project signal" };
  }

  if (!hasCoreTopic && !hasStrongProjectSignal) {
    return { ...base, approved: false, needsReview: false, status: "rejected", reason: "no core real-estate/infrastructure topic" };
  }

  if (!hasCityEvidence) {
    return { ...base, approved: false, needsReview: false, status: "rejected", reason: "weak city evidence" };
  }

  if (score >= 4) {
    return { ...base, approved: true, needsReview: false, status: "approved", reason: "approved by local quality judge" };
  }

  if (hasCoreTopic && hasCityEvidence && strongNegativeScore === 0 && negativeScore <= positiveScore) {
    return { ...base, approved: false, needsReview: true, status: "review", reason: "borderline positive real-estate item needs review" };
  }

  return { ...base, approved: false, needsReview: false, status: "rejected", reason: "low local quality score" };
}

function isRejectedByLocalQualityJudge(article) {
  return !localQualityJudge(article).approved;
}

function needsLocalQualityReview(article) {
  const decision = localQualityJudge(article);

  if (decision.needsReview === true) {
    return true;
  }

  return (
    decision.approved === true &&
    Boolean(article.cityCode) &&
    isRealEstateRelated(article) &&
    !isBlockedArticle(article) &&
    !isNegativeNews(article) &&
    hasTargetRegionEvidence(article) &&
    !hasSpecificProjectOrDevelopmentSignal(article)
  );
}

function hasMappedCorporateCityEvidence(article) {
  return Boolean(article.cityCode) && (
    isTargetRealEstateCorporateUpdate(article) ||
    isLeadershipBusinessConfidenceArticle(article) ||
    isTargetProjectAwardArticle(article)
  );
}
function isFullArticleReviewRequired(article) {
  const potentiallyUseful = isTargetLookingArticle(article);

  return Boolean(
    getArticleEvidenceReviewReason(article) &&
    potentiallyUseful &&
    !isOperationalInfrastructureOnlyArticle(article) &&
    !isBlockedArticle(article) &&
    !isNegativeNews(article)
  );
}

const editor = createEditor(readDecisions(new URL("../config/editor-decisions.json", import.meta.url)));

function getRejectionReasons(article, sentIds) {
  return editor.apply(article, computeRejectionReasons(article, sentIds));
}

// Detection may miss the city an editor chose, so add that copy explicitly.
function expandWithEditorDecisions(article, activeEditor = editor) {
  const expanded = expandCityArticles(article);
  const url = decisionUrlKey(article.newsLink);
  for (const { url: approvedUrl, city } of activeEditor.approved) {
    if (decisionUrlKey(approvedUrl) !== url || expanded.some((item) => item.cityCode === city)) continue;
    const cityArticle = { ...article, cityCode: city };
    expanded.push({ ...cityArticle, id: stableId(cityArticle) });
  }
  return expanded;
}

// PropNewsTime already publishes automatically from its main page; its city
// pages carry the same English trade news, so they need no extra approval.
const trustedRegionalHosts = new Set(["propnewstime.com"]);

function computeRejectionReasons(article, sentIds) {
  const reasons = [];

  if (!article.title || !article.newsLink) {
    reasons.push("filter 0: missing title/link");
    return reasons;
  }

  if (!hasNewsArticlePageLink(article) && !isReraDocumentSource(article) && !hasAuthoritativeContentEvidence(article)) {
    reasons.push("filter 15: direct media/PDF link, not article page");
  }

  if (isNonArticlePortalPage(article)) {
    reasons.push("filter 15: portal/status/landing page, not a discrete article or document event");
  }

  if (hasDisallowedLanguage(article)) {
    reasons.push("filter 2: unsupported language/script");
  }

  // Decision order is deliberate: relevance first, safety second, routing third.
  // Generic words such as "approval" or "development" must never skip the
  // real-estate relevance gate.
  const realEstateRelated = isRealEstateRelated(article);
  const negativeNews = isNegativeNews(article);
  const officialReraEvent = classifyOfficialReraEvent(article);

  if (article.sourceMode === "OFF") {
    reasons.push("filter 18: source mode OFF");
  }

  // Review-mode regional sources require an explicit editorial decision,
  // except a story in the language of its own city's region (Hindi for a
  // Hindi-belt city, Marathi for Maharashtra, Tamil for Tamil Nadu...), which
  // the owner has approved for automatic publishing.
  if (article.sourceMode === "ACTIVE_FOR_REVIEW" && !trustedRegionalHosts.has(articleHost(article.newsLink)) &&
      !isNativeLanguageForCity(article)) {
    reasons.push("review: source requires editorial approval");
  }

  if (officialReraEvent !== "NOT_RERA" && officialReraEvent !== "MEANINGFUL_PROPERTY_EVENT") {
    reasons.push(`filter 19: official RERA event is not normal-feed eligible (${officialReraEvent})`);
  }

  if (isOfficialReraPressRelease(article) && article.officialDocumentRead === true && article.documentUrl && article.directDocumentVerified !== true) {
    reasons.push("review: verified reusable direct official document URL unavailable");
  }

  if (/^property development$/i.test(String(article.title || "").trim()) ||
      /^haryana\s*\(gurugram\)\s+rera$/i.test(String(article.title || "").trim())) {
    reasons.push("filter 4: generic authority landing page, not a concrete property event");
  }

  if (hasForeignPropertyEvent(article)) {
    reasons.push("filter 5: foreign property event has no supported Indian city");
  }

  const unsupportedEventLocation = getUnsupportedEventLocationEvidence(article);
  if (unsupportedEventLocation) {
    reasons.push("review: NO_SUPPORTED_EVENT_CITY");
  }

  if (!realEstateRelated) {
    reasons.push(
      isCommodityOrMarketPriceReportWithoutPropertyEvent(article)
        ? "COMMODITY_MARKET_PRICES_WITHOUT_PROPERTY_EVENT"
        : isGenericTransportServiceWithoutPropertyNexus(article)
        ? "GENERIC_TRANSPORT_CONNECTIVITY_WITHOUT_PROPERTY_NEXUS"
        : isGenericStartupOrTechnologyFundraisingWithoutPropertyNexus(article)
          ? "NON_REAL_ESTATE_STARTUP_TECH_FUNDRAISING"
      : isPositiveInfrastructureWithoutPropertyNexus(article)
        ? "POSITIVE_INFRASTRUCTURE_WITHOUT_SUFFICIENT_REAL_ESTATE_NEXUS"
        : "filter 4: not positive target real-estate/project news"
    );
  }

  if (hasKeyword(`${getArticlePrimaryText(article)} ${getArticleSearchText(article)}`, ["beneficiaries", "families benefited", "लाभार्थी", "लाभ मिला"]) &&
      !hasKeyword(getArticleSearchText(article), ["property", "real estate", "housing", "residential", "commercial", "plot", "township", "project"]) &&
      !/\b(?:property|real estate|housing|residential|commercial|plot|township|project)\b/i.test(getArticleSearchText(article))) {
    reasons.push("filter 4: not positive target real-estate/project news");
  }

  if (isBlockedArticle(article)) {
    reasons.push("filter 1: spam/menu page");
  }

  if (negativeNews) {
    reasons.push("filter 3: negative/crime/utility concern news");
  }

  if (isProceduralLandAcquisitionObjectionArticle(article)) {
    reasons.push("filter 3: unresolved land-acquisition hearing or objection process");
  }

  if (isNegativeCityRealEstateRanking(article)) {
    reasons.push("filter 3: negative city real-estate market ranking");
  }

  if (isAdverseFullArticleEvent(article)) {
    reasons.push("filter 3: adverse property/court event in readable full article");
  }

  const adversePropertyTitle = /(?:recovery cases?|pending recovery|refund|refunds|dues|safety audit|fire audit|structural audit|unauthori[sz]ed construction|freeze(?:s|d)? bank accounts?|enforcement action|penalt(?:y|ies)|non-compliance|occupancy .*compliance|violation)/i.test(
    // Headline and description only: long positive stories often mention dues or
    // penalties in passing. Adverse bodies are judged by the full-article rule.
    getArticlePrimaryText(article)
  );
  if (adversePropertyTitle) {
    reasons.push("filter 3: adverse property/RERA enforcement or recovery news");
  }

  if (isFullArticleReviewRequired(article)) {
    reasons.push(`review: ${getArticleEvidenceReviewReason(article)}`);
  }

  if (isMultiRegionRealEstateFinanceUpdate(article)) {
    reasons.push("review: multi-region real-estate finance update needs editorial city assignment");
  }

  if (isOrdinaryCommercialTenantLaunch(article)) {
    reasons.push("filter 4: ordinary commercial tenant launch, not a property/development event");
  }

  // Every source needs readable article or document evidence. Source type,
  // category context, snippets, and city routing are never substitutes.
  if (article.fullArticleRead !== true &&
      !hasAuthoritativeContentEvidence(article)) {
    reasons.push("review: FULL_ARTICLE_EXTRACTION_FAILED");
  }

  if (!article.cityCode || article.cityCode === "delhi_ncr") {
    reasons.push("filter 5: no allowed city match");
  }

  if (article.cityCode && !hasTargetRegionEvidence(article) && !hasMappedCorporateCityEvidence(article)) {
    reasons.push("filter 6: target region missing or weak");
  }

  const hasConcreteLocalityRoute = Boolean(article.cityCode) && getConcreteLocalityRouteCodes(article).includes(article.cityCode);
  if (hasOutsideRegionInPrimaryText(article) && !isStrongPositiveMarketOrInfrastructureArticle(article) && !hasConcreteLocalityRoute) {
    reasons.push("filter 7: outside region in title/description");
  }

  if (hasOutsideCityConflict(article) && !hasConcreteLocalityRoute) {
    reasons.push("filter 8: outside-city conflict");
  }

  const explicitEventCities = detectMatchedCityCodes(article).filter((code) => code && code !== "delhi_ncr");
  if (!hasConcreteLocalityRoute && article.cityCode && explicitEventCities.length === 1 && explicitEventCities[0] !== article.cityCode &&
      !ncrCityCodes.includes(article.cityCode) && !ncrCityCodes.includes(explicitEventCities[0])) {
    reasons.push("filter 8: explicit event city conflicts with assigned city");
  }

  // A named city/locality outranks generic Delhi-NCR market wording. Shared
  // NCR routing is valid only when no single concrete event city is named.
  const directEventCities = detectExplicitTargetCityCodes(article)
    .filter((code) => code && code !== "delhi_ncr" && !isGenericDelhiNcrCityAlias(code, article));
  if (!hasConcreteLocalityRoute && article.cityCode && directEventCities.length === 1 && directEventCities[0] !== article.cityCode) {
    reasons.push("filter 8: explicit event city conflicts with assigned city");
  }

  const explicitTitle = getArticlePrimaryText(article);
  if (/^panchkula\b/i.test(explicitTitle) && article.cityCode && article.cityCode !== "panchkula") {
    reasons.push("filter 8: explicit event city conflicts with assigned city");
  }
  if (/^ghaziabad\b/i.test(explicitTitle) && article.cityCode && article.cityCode !== "ghaziabad") {
    reasons.push("filter 8: explicit event city conflicts with assigned city");
  }
  const routingText = `${explicitTitle} ${getArticleUrlText(article)}`;
  if ((/\b(?:gurugram|gurgaon)\b/i.test(explicitTitle) || /(?:cities\/|\/)(?:gurugram|gurgaon)-news(?:\/|-|\b)/i.test(getArticleUrlText(article))) &&
      article.cityCode && !["gurugram", "faridabad", "noida"].includes(article.cityCode) &&
      !/delhi[- ]ncr|\bncr\b/i.test(explicitTitle)) {
    reasons.push("filter 8: explicit event city conflicts with assigned city");
  }

  if (hasAmbiguousMultiCityGeoEvidence(article)) {
    reasons.push("review: ambiguous multi-city geo evidence");
  }

  if (article.cityConfidence === "uncertain") {
    reasons.push("review: uncertain event geography");
  }

  if (hasSourceCityUrlMismatch(article)) {
    reasons.push("filter 16: source URL city mismatch");
  }

  if (realEstateRelated && !hasSpecificProjectOrDevelopmentSignal(article)) {
    reasons.push("filter 9: no specific project/development signal");
  }

  if (isBroadNonProjectUpdate(article)) {
    reasons.push("filter 10: broad market/company update, not city project news");
  }

  if (isGenericPropertyCommentaryWithoutConcreteEvent(article)) {
    reasons.push("filter 10: commentary without a concrete material property event");
  }

  if (isGenericPropertyGuideOrRecommendation(article)) {
    reasons.push("filter 10: evergreen property guide or recommendation, not a current news event");
  }

  if (isGenericCivicOrPlanningWithoutPropertyEvent(article)) {
    reasons.push("filter 10: civic/planning item without a material property nexus");
  }

  if (isCivicAmenityOrConnectivityWithoutPropertyNexus(article)) {
    reasons.push("filter 10: civic amenity/connectivity item without a material property nexus");
  }

  if (isFinancialOrTaxOnlyWithoutPropertyEvent(article)) {
    reasons.push("filter 10: financial or enforcement event without a concrete property event");
  }

  if (isNoidaDeveloperBlogArticle(article) && !hasNoidaDeveloperBlogQualitySignal(article)) {
    reasons.push("filter 14: weak Noida developer blog signal");
  }

  if (isRejectedByLocalQualityJudge(article)) {
    const decision = localQualityJudge(article);
    reasons.push(`filter 17: local quality judge rejected article (${decision.reason}, score ${decision.score})`);
  }

  const missingFields = article.cityCode ? missingRequiredPayloadFields(article) : [];

  if (missingFields.length > 0) {
    reasons.push(`filter 11: missing required fields (${missingFields.join(", ")})`);
  }

  const invalidUrlFields = article.cityCode ? invalidPayloadUrlFields(article) : [];

  if (invalidUrlFields.length > 0) {
    reasons.push(`filter 12: invalid URL fields (${invalidUrlFields.join(", ")})`);
  }

  if (articleDedupeIds(article).some((id) => sentIds.has(id)) ||
      (sharedPublicationLedger && ledgerHasMatch(sharedPublicationLedger, article, articleDedupeIds(article)))) {
    reasons.push("filter 13: already sent");
  }

  return reasons;
}

function getFastRejectionReasons(article, sentIds, skipTitleSet) {
  if (shouldSkipTitle(article, skipTitleSet)) {
    return ["manual skip: title already reposted"];
  }

  if (!article.title || !article.newsLink) {
    return ["filter 0: missing title/link"];
  }

  if (!article.cityCode) {
    return ["filter 5: no allowed city match"];
  }

  if (articleDedupeIds(article).some((id) => sentIds.has(id)) ||
      (sharedPublicationLedger && ledgerHasMatch(sharedPublicationLedger, article, articleDedupeIds(article)))) {
    return ["filter 13: already sent"];
  }

  return getRejectionReasons(article, sentIds);
}

function isPublishableArticle(article, sentIds) {
  return getRejectionReasons(article, sentIds).length === 0;
}

async function readSentIds() {
  const sentIds = new Set();

  try {
    const content = await fs.readFile(sentNewsSeedPath, "utf8");
    const parsed = JSON.parse(content);
    for (const id of Array.isArray(parsed.sentIds) ? parsed.sentIds : []) {
      sentIds.add(id);
    }
  } catch (error) {
    if (error.code !== "ENOENT") {
      throw error;
    }
  }

  try {
    const content = await fs.readFile(sentNewsPath, "utf8");
    const parsed = JSON.parse(content);
    for (const id of Array.isArray(parsed.sentIds) ? parsed.sentIds : []) {
      sentIds.add(id);
    }
  } catch (error) {
    if (error.code !== "ENOENT") {
      throw error;
    }
  }

  return sentIds;
}

async function writeSentIds(sentIds) {
  await fs.mkdir(stateDir, { recursive: true });
  const latestIds = [...sentIds].slice(-10000);
  const temporaryPath = `${sentNewsPath}.tmp`;
  const payload = JSON.stringify(
    {
      updatedAt: new Date().toISOString(),
      sentIds: latestIds
    },
    null,
    2
  );

  await fs.writeFile(temporaryPath, payload);
  await fs.rename(temporaryPath, sentNewsPath);
}

async function reconcileRemoteSentIds() {
  const listUrl = getNewsListApiUrl();
  if (!listUrl) return { enabled: false, fetched: 0, pages: 0 };

  const apiKey = env("APP_LIST_API_KEY") || env("APP_API_KEY");
  const pageSize = Math.min(1000, Math.max(20, Number(env("API_RECONCILE_PAGE_SIZE") || 1000)));
  const maxPages = Math.min(100, Math.max(1, Number(env("API_RECONCILE_PAGES") || 25)));
  const ids = new Set();
  let pages = 0;

  for (let page = 0; page < maxPages; page += 1) {
    const headers = { "Content-Type": "application/json" };
    if (apiKey) {
      headers.Authorization = `Bearer ${apiKey}`;
      headers.ACCESS_TOKEN = apiKey;
    }
    let response;
    let body;
    try {
      response = await fetchWithTimeout(listUrl, {
        method: "POST",
        headers,
        body: JSON.stringify({ page, size: pageSize })
      }, Math.min(30000, getFetchTimeoutMs()));
      body = await readResponseBodyWithTimeout(response);
    } catch (error) {
      return { enabled: true, unavailable: true, fetched: 0, pages, ids, error: String(error?.message || error) };
    }
    if (!response.ok) {
      return { enabled: true, unavailable: true, fetched: 0, pages, ids, error: `API reconciliation failed with ${response.status}: ${body.slice(0, 240)}` };
    }

    let payload;
    try { payload = JSON.parse(body); } catch {
      return { enabled: true, unavailable: true, fetched: 0, pages, ids, error: "API reconciliation returned invalid JSON." };
    }
    const pageData = payload?.data?.page || payload?.data || payload;
    const items = Array.isArray(pageData?.content) ? pageData.content : Array.isArray(pageData) ? pageData : [];
    for (const item of items) {
      for (const id of articleDedupeIds({
        cityCode: fromAppCityCode(item.cityCode || item.city || ""),
        newsLink: item.newsLink || item.url || "",
        title: item.title || ""
      })) ids.add(id);
    }
    pages += 1;
    const totalPages = Number(pageData?.totalPages || 0);
    if (items.length === 0 || (totalPages && page + 1 >= totalPages) || items.length < pageSize) break;
  }
  return { enabled: true, fetched: ids.size, pages, ids };
}

// News-search feeds (Bing News RSS) list stories from any publisher for a
// city query; their item links go through a click-tracking redirect.
function isNewsSearchFeedUrl(sourceUrl = "") {
  try {
    const url = new URL(sourceUrl);
    return /(^|\.)bing\.com$/i.test(url.hostname) && url.pathname.startsWith("/news/search");
  } catch {
    return false;
  }
}

function unwrapNewsSearchLink(link = "") {
  try {
    const url = new URL(link);
    if (/(^|\.)bing\.com$/i.test(url.hostname) && url.searchParams.get("url")) {
      const target = new URL(url.searchParams.get("url"));
      if (["http:", "https:"].includes(target.protocol)) return target.toString();
    }
  } catch {
    // Not a URL we can unwrap; keep it as it is.
  }
  return link;
}

async function fetchFeed(sourceUrl, options = {}) {
  const response = await fetchWithTimeout(sourceUrl, {
    headers: {
      "User-Agent": "news-api-pusher/1.0"
    },
    signal: options.signal
  });
  if (!response.ok) {
    throw new Error(`feed request failed with HTTP ${response.status}`);
  }
  const feed = await parser.parseString(await readResponseBodyWithTimeout(response, "text", options));
  const source = feed.title || new URL(sourceUrl).hostname;
  const publisherLogo = pickFirst(getPublisherLogo(feed), getFallbackLogo(sourceUrl));
  const feedItems = feed.items.slice(0, getMaxItemsPerSource());

  const newsSearchFeed = isNewsSearchFeedUrl(sourceUrl);
  return mapWithConcurrency(feedItems, getArticleMetadataConcurrency(), async (item) => {
    const newsLink = unwrapNewsSearchLink(item.link || item.guid);
    const metadata = newsLink ? await fetchArticleMetadataWithTimeout(newsLink, {}, options) : {};
    const publishedAt = metadata.publishedAt || item.isoDate || item.pubDate || null;
    const rawArticle = {
      title: stripHtml(item.title),
      description: stripHtml(
        metadata.description || item.contentSnippet || item.content || item.summary || item.description || ""
      ),
      articleText: stripHtml(metadata.articleText || ""),
      newsLink,
      thumbnailImage: absoluteUrl(metadata.thumbnailImage || getThumbnail(item), newsLink || sourceUrl),
      // A news-search feed is not the publisher: credit the article's own site.
      postedBy: newsSearchFeed ? "" : source,
      postedByLogo: newsSearchFeed && isHttpUrl(newsLink) ? getFallbackLogo(newsLink) : publisherLogo,
      publishedAt,
      fetchedAt: new Date().toISOString()
    };

    const article = {
      title: rawArticle.title,
      description: rawArticle.description || rawArticle.title,
      articleText: rawArticle.articleText,
      articleReadAttempted: metadata.articleReadAttempted === true,
      fullArticleRead: metadata.fullArticleRead === true,
      articleReadError: metadata.articleReadError || "",
      isActive: true,
      newsLink: rawArticle.newsLink,
      thumbnailImage: rawArticle.thumbnailImage,
      postedBy: rawArticle.postedBy,
      postedByLogo: rawArticle.postedByLogo,
      sourceUrl,
      createdAt: rawArticle.publishedAt || "",
      publishedAt: rawArticle.publishedAt,
      publicationDateExtractionMethod: metadata.publicationDateExtractionMethod || (item.isoDate || item.pubDate ? "feed-item-date" : "unknown"),
      fetchedAt: rawArticle.fetchedAt
    };

    const cityArticle = applyCityCode(cleanArticleFields(article));

    return {
      ...cityArticle,
      id: stableId(cityArticle)
    };
  });
}

async function fetchHtml(sourceUrl, options = {}) {
  let lastError;

  const attempts = isGovernmentPortalUrl(sourceUrl) ? 3 : 2;

  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      throwIfSourceBudgetExhausted(options);
      const response = await fetchWithTimeout(sourceUrl, {
        signal: options.signal,
        headers: {
          "User-Agent": userAgent,
          Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8",
          "Accept-Language": "en-IN,en;q=0.9,hi;q=0.8",
          "Cache-Control": "no-cache",
          Pragma: "no-cache",
          "Sec-Fetch-Dest": "document",
          "Sec-Fetch-Mode": "navigate",
          "Sec-Fetch-Site": "none",
          "Upgrade-Insecure-Requests": "1"
        }
      }, getFetchTimeoutForUrl(sourceUrl));

      if (!response.ok) {
        throw new Error(`HTTP ${response.status}`);
      }

      return readResponseBodyWithTimeout(response, "text", options);
    } catch (error) {
      lastError = error;

      if (options.signal?.aborted || isMissingPaginatedPageError(error) || /^HTTP (?:401|403|404|410|429)$/.test(error.message)) {
        throw error;
      }

      if (attempt === attempts && !isSourceExecutionTimeout(error) && isGovernmentPortalUrl(sourceUrl) && isRetryableSourceError(error)) {
        try {
          return await fetchHtmlWithCurl(sourceUrl, options);
        } catch (curlError) {
          curlError.cause = error;
          throw curlError;
        }
      }

      if (attempt === attempts) {
        throw error;
      }

      await waitForSourceRetry(Math.min(attempt * 1200, 3500), options.signal);
    }
  }

  throw lastError;
}

async function fetchHtmlWithCurl(sourceUrl, options = {}) {
  throwIfSourceBudgetExhausted(options);
  const timeoutMs = Math.min(
    getFetchTimeoutForUrl(sourceUrl),
    options.deadlineAt ? options.deadlineAt - Date.now() : getFetchTimeoutForUrl(sourceUrl)
  );
  if (timeoutMs <= getSourceMinimumSafeStartWindowMs()) {
    if (options.executionStarted === true) {
      throw createSourceExecutionTimeoutError("source execution deadline reached before curl request");
    }
    throw createBudgetExhaustedError("source budget exhausted before curl request");
  }
  const command = process.platform === "win32" ? "curl.exe" : "curl";
  const seconds = options.deadlineAt
    ? Math.max(1, Math.ceil(timeoutMs / 1000))
    : Math.max(5, Math.ceil(timeoutMs / 1000));
  const args = [
    "-L",
    "--compressed",
    "--max-time",
    String(seconds),
    "-A",
    userAgent,
    "-H",
    "Accept: text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
    "-H",
    "Accept-Language: en-IN,en;q=0.9,hi;q=0.8",
    "-w",
    "\n__NEWS_API_STATUS__:%{http_code}",
    sourceUrl
  ];
  const workerStartedAt = Date.now();
  const memoryBefore = process.memoryUsage().rss;
  await options.telemetry?.emit("EXTERNAL_WORKER_START", {
    sourceId: sourceTelemetryId(sourceUrl),
    sourceUrl,
    sourceHost: sourceTelemetryHost(sourceUrl),
    adapter: "curl",
    operation: "fetch-html",
    workerStartedAt,
    parentRssBeforeBytes: memoryBefore,
    timeoutMs,
    maxBufferBytes: 12 * 1024 * 1024
  });
  let result;
  try {
    result = await execFileWithHardTimeout(command, args, {
      timeout: timeoutMs + (options.deadlineAt ? 500 : 5000),
      maxBuffer: 12 * 1024 * 1024,
      windowsHide: true,
      signal: options.signal
    });
  } catch (error) {
    await options.telemetry?.emit("EXTERNAL_WORKER_END", {
      sourceId: sourceTelemetryId(sourceUrl),
      sourceUrl,
      sourceHost: sourceTelemetryHost(sourceUrl),
      adapter: "curl",
      operation: "fetch-html",
      status: "failed",
      elapsedMs: Date.now() - workerStartedAt,
      exitCode: error.code || null,
      signal: error.signal || null,
      stdoutBytes: Buffer.byteLength(error.stdout || ""),
      stderrBytes: Buffer.byteLength(error.stderr || ""),
      parentRssBeforeBytes: memoryBefore,
      parentRssAfterBytes: process.memoryUsage().rss,
      timeoutOrKill: error.code === "ETIMEDOUT" || error.sourceStatus === "BUDGET_EXHAUSTED"
    });
    throw error;
  }
  await options.telemetry?.emit("EXTERNAL_WORKER_END", {
    sourceId: sourceTelemetryId(sourceUrl),
    sourceUrl,
    sourceHost: sourceTelemetryHost(sourceUrl),
    adapter: "curl",
    operation: "fetch-html",
    status: "success",
    elapsedMs: Date.now() - workerStartedAt,
    stdoutBytes: Buffer.byteLength(result.stdout || ""),
    stderrBytes: Buffer.byteLength(result.stderr || ""),
    parentRssBeforeBytes: memoryBefore,
    parentRssAfterBytes: process.memoryUsage().rss
  });
  const marker = result.stdout.lastIndexOf("\n__NEWS_API_STATUS__:");
  const status = marker >= 0 ? Number.parseInt(result.stdout.slice(marker).split(":")[1], 10) : 0;
  const body = marker >= 0 ? result.stdout.slice(0, marker) : result.stdout;

  if (!status || status < 200 || status >= 300) {
    throw new Error(`HTTP ${status || "unknown"}`);
  }

  return body;
}

function isMissingPaginatedPageError(error) {
  return /^HTTP (404|410)\b/.test(error.message || "");
}

function execFileWithHardTimeout(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let timer;
    const finish = (error, stdout = "", stderr = "") => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", abortHandler);
      if (error) reject(Object.assign(error, { stdout, stderr }));
      else resolve({ stdout, stderr });
    };
    const abortHandler = () => {
      child?.kill("SIGKILL");
      finish(createBudgetExhaustedError("global source budget exhausted during curl request"));
    };
    const child = execFileCallback(command, args, {
      ...options,
      signal: undefined
    }, (error, stdout, stderr) => finish(error, stdout, stderr));
    child.on("error", (error) => finish(error));
    if (options.signal) {
      if (options.signal.aborted) abortHandler();
      else options.signal.addEventListener("abort", abortHandler, { once: true });
    }
    if (options.timeout) {
      timer = setTimeout(() => {
        child.kill("SIGKILL");
        finish(Object.assign(new Error(`curl request timed out after ${options.timeout}ms`), { code: "ETIMEDOUT" }));
      }, options.timeout);
      timer.unref?.();
    }
  });
}

function extractArticleText($) {
  $(
    [
      "script",
      "style",
      "noscript",
      "nav",
      "header",
      "footer",
      "aside",
      "form",
      "button",
      "iframe",
      "[role='navigation']",
      "[class*='related']",
      "[class*='recommend']",
      "[class*='trending']",
      "[class*='popular']",
      "[class*='sidebar']",
      "[class*='share']",
      "[class*='social']",
      "[class*='comment']",
      "[id*='related']",
      "[id*='recommend']",
      "[id*='trending']",
      "[id*='popular']",
      "[id*='sidebar']"
    ].join(",")
  ).remove();

  const selectors = [
    "article [class*='story']",
    "article [class*='article']",
    "article [class*='content']",
    "article",
    "main article",
    "main [class*='story']",
    "main [class*='article']",
    "main [class*='content']"
  ];

  const candidates = selectors
    .map((selector) => stripHtml($(selector).text()))
    .filter((text) => text.length >= 120);

  if (candidates.length > 0) {
    return candidates.sort((a, b) => b.length - a.length)[0].slice(0, 5000);
  }

  return stripHtml(
    $("p")
      .map((_, element) => $(element).text())
      .get()
      .join(" ")
  ).slice(0, 5000);
}

function findStructuredDate(value) {
  if (!value) {
    return "";
  }

  if (Array.isArray(value)) {
    for (const item of value) {
      const date = findStructuredDate(item);

      if (date) {
        return date;
      }
    }

    return "";
  }

  if (typeof value !== "object") {
    return "";
  }

  for (const key of ["datePublished", "dateCreated", "uploadDate", "dateModified"]) {
    const date = toIsoDate(value[key]);

    if (date) {
      return date;
    }
  }

  for (const child of Object.values(value)) {
    const date = findStructuredDate(child);

    if (date) {
      return date;
    }
  }

  return "";
}

function findStructuredImage(value) {
  if (!value) {
    return "";
  }

  if (typeof value === "string") {
    return value;
  }

  if (Array.isArray(value)) {
    for (const item of value) {
      const image = findStructuredImage(item);

      if (image) {
        return image;
      }
    }

    return "";
  }

  if (typeof value !== "object") {
    return "";
  }

  for (const key of ["url", "contentUrl"]) {
    if (typeof value[key] === "string" && value[key].trim()) {
      return value[key].trim();
    }
  }

  for (const key of ["image", "thumbnail", "thumbnailUrl", "primaryImageOfPage"]) {
    const image = findStructuredImage(value[key]);

    if (image) {
      return image;
    }
  }

  return "";
}

function extractStructuredPublishedAt($) {
  const scripts = $("script[type='application/ld+json'], script[type='application/json']")
    .map((_, element) => $(element).contents().text())
    .filter((_, script) => /"date(?:Published|Created|Modified)"/i.test(script))
    .get();

  for (const script of scripts) {
    try {
      const date = findStructuredDate(JSON.parse(script));

      if (date) {
        return date;
      }
    } catch {
      // Ignore malformed publisher JSON-LD.
    }
  }

  return "";
}

function extractStructuredImage($) {
  const scripts = $("script[type='application/ld+json']")
    .map((_, element) => $(element).contents().text())
    .get();

  for (const script of scripts) {
    try {
      const image = findStructuredImage(JSON.parse(script));

      if (image) {
        return image;
      }
    } catch {
      // Ignore malformed publisher JSON-LD.
    }
  }

  return "";
}

function extractPageTitle($) {
  return stripHtml(
    pickFirst(
      $('meta[property="og:title"]').attr("content"),
      $('meta[name="twitter:title"]').attr("content"),
      $('meta[name="headline"]').attr("content"),
      $('meta[name="title"]').attr("content"),
      $("h1").first().text(),
      $("title").text()
    )
  ).replace(/\s+[|-]\s+.*$/, "");
}

function extractPagePublishedAt($, fallback = {}) {
  const articleText = $("article, main").first().text();
  const pageText = $("body").text();

  return pickFirst(
    toIsoDate($('meta[property="article:published_time"]').attr("content")),
    toIsoDate($('meta[name="publish-date"]').attr("content")),
    toIsoDate($('meta[name="pubdate"]').attr("content")),
    toIsoDate($('meta[name="date"]').attr("content")),
    toIsoDate($('[itemprop="datePublished"]').attr("content")),
    toIsoDate($("time[datetime]").first().attr("datetime")),
    extractStructuredPublishedAt($),
    extractPublishedAtFromText(articleText.slice(0, 1500)),
    extractPublishedAtFromText(pageText.slice(0, 3000)),
    toIsoDate(fallback.publishedAt)
  );
}

function parseHsvpNoticeDate(value = "") {
  const match = String(value).match(/NEWS_(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})/i);

  if (!match) {
    return "";
  }

  return buildNewsDateIso({
    year: match[1],
    monthName: Object.entries(monthNumbers).find(([, index]) => index === Number(match[2]) - 1)?.[0] || "jan",
    day: match[3],
    hour: match[4],
    minute: match[5]
  });
}

function getImageCandidate($, element) {
  const image = $(element);
  return pickFirst(
    image.attr("data-src"),
    image.attr("data-original"),
    image.attr("data-lazy-src"),
    image.attr("data-lazy"),
    image.attr("data-url"),
    image.attr("content"),
    parseSrcset(image.attr("srcset")),
    parseSrcset(image.attr("data-srcset")),
    image.attr("src")
  );
}

function getImageContextText($, element) {
  const image = $(element);
  const parts = [
    image.attr("alt"),
    image.attr("title"),
    image.attr("class"),
    image.attr("id"),
    image.attr("role"),
    image.attr("itemprop")
  ];

  for (const ancestor of image.parents().slice(0, 4).toArray()) {
    const node = $(ancestor);
    parts.push(node.attr("class"), node.attr("id"), node.attr("role"), node.attr("itemprop"));
  }

  return parts.filter(Boolean).join(" ").toLowerCase();
}

function parseImageDimension(value = "") {
  const match = String(value).match(/(?:^|[?&,/_-])(?:w|width|h|height)?[=/-]?(\d{2,4})(?:px)?(?:$|[?&,/_x.-])/i);
  return match ? Number.parseInt(match[1], 10) : 0;
}

function getImageDimensions($, element, candidate = "") {
  const image = $(element);
  const width = Number.parseInt(image.attr("width") || image.attr("data-width") || "0", 10) || parseImageDimension(candidate.match(/(?:width|w)[=/-]\d{2,4}/i)?.[0] || "");
  const height = Number.parseInt(image.attr("height") || image.attr("data-height") || "0", 10) || parseImageDimension(candidate.match(/(?:height|h)[=/-]\d{2,4}/i)?.[0] || "");
  const pathSize = candidate.match(/(?:^|[/_-])(\d{2,4})x(\d{2,4})(?:[/_.-]|$)/i);

  return {
    width: width || (pathSize ? Number.parseInt(pathSize[1], 10) : 0),
    height: height || (pathSize ? Number.parseInt(pathSize[2], 10) : 0)
  };
}

function isRejectedImageCandidate(value = "", context = "") {
  if (!value || /^data:/i.test(value)) {
    return true;
  }

  const haystack = `${value} ${context}`.toLowerCase();

  if (/1x1|artshare|blank|placeholder|spacer|logo|icon|avatar|favicon|advertise|banner|copylink|flipcoin|google-preferred-source|youtube|ytimg|playstore|app store|social|facebook|instagram|whatsapp|linkedin|loader|buffering/i.test(haystack)) {
    return true;
  }

  return /\b(author|profile|byline|publisher|journalist|reporter|columnist|user|headshot|photographer|team-member|staff|employee)\b/i.test(haystack);
}

function imageCandidateScore($, element, candidate, selectorRank) {
  const context = getImageContextText($, element);
  const { width, height } = getImageDimensions($, element, candidate);
  let score = 100 - selectorRank * 4;

  if (width >= 300) score += 18;
  if (height >= 180) score += 12;
  if (width > 0 && width < 160) score -= 45;
  if (height > 0 && height < 90) score -= 35;
  if (/article|story|content|figure|lead|hero|main|zoom|primary|featured/.test(context)) score += 20;
  if (/author|profile|byline|publisher|logo|avatar|headshot|reporter|journalist|staff/.test(context)) score -= 90;

  return score;
}

function extractPageImage($) {
  const selectors = [
    "#zoom_class",
    "img[alt*='Story Image' i]",
    "img[class*='zoom' i]",
    "article figure img",
    "article picture img",
    "article img",
    "main figure img",
    "main picture img",
    "main img",
    "[class*='article'] figure img",
    "[class*='story'] figure img",
    "[class*='content'] figure img",
    "[class*='article'] img",
    "[class*='story'] img",
    "[class*='content'] img",
    "figure img",
    "img"
  ];
  const candidates = [];

  selectors.forEach((selector, selectorRank) => {
    const images = $(selector).toArray();

    for (const image of images) {
      const candidate = getImageCandidate($, image);
      const context = getImageContextText($, image);

      if (candidate && !isRejectedImageCandidate(candidate, context)) {
        candidates.push({
          url: candidate,
          score: imageCandidateScore($, image, candidate, selectorRank)
        });
      }
    }
  });

  return candidates.sort((a, b) => b.score - a.score)[0]?.url || "";
}
function extractMetadataImage($, fallback = {}) {
  return pickFirst(
    extractPageImage($),
    ...[
      extractStructuredImage($),
      $('meta[property="og:image:secure_url"]').attr("content"),
      $('meta[property="og:image"]').attr("content"),
      $('meta[name="twitter:image"]').attr("content"),
      $('meta[name="twitter:image:src"]').attr("content"),
      $('meta[itemprop="image"]').attr("content"),
      fallback.thumbnailImage
    ].filter((image) => image && !isRejectedImageCandidate(image))
  );
}

const articleCache = createArticleCache({ file: env("ARTICLE_CACHE_PATH") });
const articleHostRefusals = new Map();
const MAX_ARTICLE_HOST_REFUSALS = 5;

function articleHost(articleUrl) {
  try { return new URL(articleUrl).hostname.replace(/^www\./, ""); } catch { return ""; }
}

async function fetchArticleMetadata(articleUrl, fallback = {}, options = {}) {
  const cacheKey = `${normalizeArticleUrlForDedupe(articleUrl)}|${fallback.title || ""}`;
  const cached = articleCache.get(cacheKey);
  if (cached) return cached;
  const metadata = await readArticleMetadata(articleUrl, fallback, options);
  if (metadata.fullArticleRead === true) articleCache.set(cacheKey, metadata);
  return metadata;
}

async function readArticleMetadata(articleUrl, fallback = {}, options = {}) {
  const host = articleHost(articleUrl);
  try {
    // A site that keeps refusing us is left alone for the rest of the run.
    if ((articleHostRefusals.get(host) || 0) >= MAX_ARTICLE_HOST_REFUSALS) {
      throw new Error("site is refusing article pages; skipped for this run");
    }
    const html = await fetchArticleHtml(articleUrl, options);
    articleHostRefusals.delete(host);
    const $ = cheerio.load(html);
    // extractArticleText deliberately removes scripts/navigation from its
    // Cheerio document. Preserve structured metadata before that destructive
    // cleanup so JSON-LD-only publication dates and images are not lost.
    const pagePublishedAt = extractPagePublishedAt($, fallback);
    const pageTitle = extractPageTitle($);
    const metadataImage = extractMetadataImage($, fallback);
    const resolvedMetadataImage = metadataImage && normalizeArticleUrlForDedupe(metadataImage) !== normalizeArticleUrlForDedupe(articleUrl)
      ? metadataImage
      : "";
    const metadataDescription = pickDescription(
      $('meta[property="og:description"]').attr("content"),
      $('meta[name="description"]').attr("content"),
      fallback.description
    );
    const documentUrl = extractLinkedDocumentUrl($, articleUrl);
    const articleText = extractArticleText($);
    return {
      title: pickFirst(pageTitle, fallback.title),
      description: pickFirst(
        metadataDescription,
        fallback.title
      ),
      thumbnailImage: pickFirst(
        resolvedMetadataImage,
        fallback.thumbnailImage
      ),
      publishedAt: pickFirst(pagePublishedAt, fallback.publishedAt),
      publicationDateExtractionMethod: pagePublishedAt ? "article-page-metadata" : fallback.publishedAt ? "listing-date-fallback" : "unknown",
      documentUrl,
      articleText,
      articleReadAttempted: true,
      fullArticleRead: articleText.trim().length >= 200,
      articleReadError: articleText.trim().length >= 200 ? "" : "article page returned insufficient readable text"
    };
  } catch (error) {
    if (/^HTTP (?:403|429)$/.test(error?.message)) articleHostRefusals.set(host, (articleHostRefusals.get(host) || 0) + 1);
    return {
      ...fallback,
      publicationDateExtractionMethod: fallback.publishedAt ? "listing-date-fallback" : "unknown",
      articleReadAttempted: true,
      fullArticleRead: false,
      articleReadError: String(error?.message || error || "article page could not be read").slice(0, 240)
    };
  }
}

async function fetchArticleMetadataWithTimeout(articleUrl, fallback = {}, options = {}) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), getArticleMetadataTimeoutMs());
  let signal = controller.signal;

  if (options.signal) {
    signal = typeof AbortSignal !== "undefined" && AbortSignal.any
      ? AbortSignal.any([controller.signal, options.signal])
      : controller.signal;
    if (!AbortSignal.any) {
      if (options.signal.aborted) controller.abort();
      else options.signal.addEventListener("abort", () => controller.abort(), { once: true });
    }
  }

  try {
    return await fetchArticleMetadata(articleUrl, fallback, { ...options, signal });
  } finally {
    clearTimeout(timeout);
  }
}

async function fetchDirectArticle(articleUrl) {
  const html = await fetchArticleHtml(articleUrl);
  const $ = cheerio.load(html);
  const title = extractPageTitle($);
  const publisher = getPublisherName(articleUrl, $("title").text());
  const publisherLogo = pickFirst(
    absoluteUrl($('link[rel="icon"]').attr("href"), articleUrl),
    absoluteUrl($('link[rel="shortcut icon"]').attr("href"), articleUrl),
    getFallbackLogo(articleUrl)
  );
  const articleText = extractArticleText($);
  const article = {
    title,
    description: pickFirst(
      pickDescription(
        $('meta[property="og:description"]').attr("content"),
        $('meta[name="description"]').attr("content")
      ),
      title
    ),
    articleText,
    articleReadAttempted: true,
    fullArticleRead: articleText.trim().length >= 200,
    articleReadError: articleText.trim().length >= 200 ? "" : "article page returned insufficient readable text",
    cityCode: "",
    isActive: true,
    newsLink: articleUrl,
    thumbnailImage: absoluteUrl(extractMetadataImage($), articleUrl),
    postedBy: publisher,
    postedByLogo: publisherLogo,
    publishedAt: extractPagePublishedAt($),
    createdAt: extractPagePublishedAt($),
    fetchedAt: new Date().toISOString()
  };
  const cityArticle = applyCityCode(cleanArticleFields(article));

  return {
    ...cityArticle,
    id: stableId(cityArticle)
  };
}

function getArticleUrlVariants(articleUrl) {
  const variants = [articleUrl];

  try {
    const url = new URL(articleUrl);
    const host = url.hostname.replace(/^www\./, "");
    const pathName = url.pathname;

    if (host === "economictimes.indiatimes.com") {
      variants.push(`https://m.economictimes.com${pathName}${url.search}`);

      if (/\/articleshow\//i.test(pathName)) {
        variants.push(`https://m.economictimes.com${pathName.replace(/\/articleshow\//i, "/amp_articleshow/")}${url.search}`);
      }
    }

    if (host === "m.economictimes.com" && /\/amp_articleshow\//i.test(pathName)) {
      variants.push(`https://economictimes.indiatimes.com${pathName.replace(/\/amp_articleshow\//i, "/articleshow/")}${url.search}`);
    }
  } catch {
    // Ignore malformed URLs; the original fetch will report the real failure.
  }

  return [...new Set(variants)];
}

async function fetchArticleHtml(articleUrl, options = {}) {
  let lastError;

  for (const variant of getArticleUrlVariants(articleUrl)) {
    try {
      return await fetchHtml(variant, options);
    } catch (error) {
      lastError = error;
      if (options.signal?.aborted) {
        throw error;
      }
    }
  }

  throw lastError;
}

function extractPdfLinksFromLatinText(value = "") {
  return [...String(value).matchAll(/https?:\/\/[^\s)<>]+/g)]
    .map((match) => match[0])
    .filter((url) => isHttpUrl(url));
}

function normalizeSectorLabel(value = "") {
  const match = String(value).match(/sector\s*-?\s*(\d{1,3})/i);
  return match ? `Sector ${match[1]}` : "";
}

function extractHsvpFaridabadDetails(pdfLatinText = "") {
  const faridabadLinks = extractPdfLinksFromLatinText(pdfLatinText)
    .filter((link) => /faridabad/i.test(link));
  const sectors = [...new Set(
    faridabadLinks
      .flatMap((link) => [...link.matchAll(/sector\s*-?\s*(\d{1,3})/gi)].map((match) => normalizeSectorLabel(match[0])))
      .filter(Boolean)
  )].sort((a, b) => Number(a.match(/\d+/)?.[0] || 0) - Number(b.match(/\d+/)?.[0] || 0));
  const linkLabels = faridabadLinks
    .map((link) => {
      try {
        return new URL(link).pathname.split("/").pop() || "";
      } catch {
        return link;
      }
    })
    .join(" ");
  const locations = [...new Set(
    faridabadLinks.flatMap((link) =>
      ["Budena", "Tikawali", "Kheri Kalan", "Bhupani"]
        .filter((location) => new RegExp(location.replace(/\s+/g, ""), "i").test(link.replace(/\s+/g, "")))
    )
  )];
  const siteTypes = [];

  if (/(^|\d)PS|Primary/i.test(linkLabels)) {
    siteTypes.push("primary school");
  }

  if (/(^|\d)NS|nursery/i.test(linkLabels)) {
    siteTypes.push("nursery school");
  }

  if (/(^|\d)HS|High/i.test(linkLabels)) {
    siteTypes.push("high school");
  }

  if (/Dispensary|HF|Health/i.test(linkLabels)) {
    siteTypes.push("health facility");
  }

  if (/Creche/i.test(linkLabels)) {
    siteTypes.push("creche");
  }

  return {
    faridabadLinks,
    sectors,
    locations,
    siteTypes: [...new Set(siteTypes)]
  };
}

function getHsvpCardTitle($, element) {
  let current = $(element);

  for (let depth = 0; depth < 5; depth += 1) {
    const container = current.parent();

    if (!container.length) {
      break;
    }

    const title = stripHtml(
      container
        .find(".announcement-title, .notice-title, .card-title")
        .first()
        .text()
    );

    if (title && !/^view\b/i.test(title)) {
      return title;
    }

    current = container;
  }

  return stripHtml($(element).text());
}

function buildHsvpFaridabadArticle({ sourceUrl, noticeUrl, cardTitle, pdfLatinText, documentEvidence }) {
  const details = extractHsvpFaridabadDetails(pdfLatinText);

  if (details.faridabadLinks.length === 0) {
    return null;
  }

  const sectorText = details.sectors.length > 0 ? details.sectors.join(", ") : "Faridabad sectors";
  const locationText = details.locations.length > 0 ? ` across ${details.locations.join(", ")}` : "";
  const siteTypeText = details.siteTypes.length > 0 ? "institutional and social infrastructure" : "social infrastructure";
  const publishedAt = parseHsvpNoticeDate(noticeUrl);
  const title = /commercial|community/i.test(cardTitle)
    ? `HSVP e-auction pipeline includes Faridabad commercial and community sites`
    : `HSVP July e-auction demarcation plan lists Faridabad sites in ${sectorText}`;
  const description =
    `HSVP's July 2026 e-auction material lists Faridabad ${siteTypeText} sites in ${sectorText}${locationText}, adding a positive authority-backed development pipeline signal.`;
  const article = {
    title,
    description,
    articleText: `${description} Source notice: ${cardTitle}. Faridabad-linked plan references: ${details.faridabadLinks.length}. ${documentEvidence?.text || ""}`.slice(0, 12000),
    authoritativeContent: true,
    officialDocumentRead: documentEvidence?.officialDocumentRead === true,
    articleReadAttempted: true,
    fullArticleRead: documentEvidence?.fullArticleRead === true,
    extractionMethod: documentEvidence?.extractionMethod || "",
    ocr: documentEvidence?.ocr || null,
    articleReadError: documentEvidence?.articleReadError || "",
    isActive: true,
    newsLink: documentEvidence?.directDocumentVerified ? documentEvidence.documentUrl : noticeUrl,
    thumbnailImage: documentEvidence?.thumbnail?.thumbnailUrl || getFallbackLogo(sourceUrl),
    thumbnailExtractionMethod: documentEvidence?.thumbnail?.thumbnailUrl ? "PDF_PAGE_RENDER" : "publisher-logo-fallback",
    postedBy: "Haryana Shehri Vikas Pradhikaran (HSVP)",
    postedByLogo: getFallbackLogo(sourceUrl),
    sourceUrl: documentEvidence?.directDocumentVerified ? documentEvidence.documentUrl : sourceUrl,
    listingUrl: sourceUrl,
    detailUrl: "",
    documentUrl: documentEvidence?.documentUrl || noticeUrl,
    directDocumentVerified: documentEvidence?.directDocumentVerified === true,
    createdAt: publishedAt,
    publishedAt,
    fetchedAt: new Date().toISOString()
  };
  const cityArticle = applyCityCode(cleanArticleFields(article));

  return {
    ...cityArticle,
    id: stableId(cityArticle)
  };
}

async function fetchHsvpNotices(sourceUrl, options = {}) {
  const html = await fetchHtml(sourceUrl, options);
  const $ = cheerio.load(html);
  const seenLinks = new Set();
  const noticeCandidates = [];
  const candidateLimit = getMaxItemsPerSource();

  $("a[href]").each((_, element) => {
    if (noticeCandidates.length >= candidateLimit) return;
    const noticeUrl = absoluteUrl($(element).attr("href"), sourceUrl);

    if (!/\/documents\/notices\/NEWS_\d+.*\.pdf/i.test(noticeUrl) || seenLinks.has(noticeUrl)) {
      return;
    }

    seenLinks.add(noticeUrl);
    noticeCandidates.push({
      noticeUrl,
      cardTitle: getHsvpCardTitle($, element)
    });
  });

  const limitedCandidates = noticeCandidates.slice(0, getMaxItemsPerSource());
  const articles = await mapWithConcurrency(limitedCandidates, 4, async (candidate) => {
    try {
      const documentEvidence = await ingestDocumentEvidence({
        documentUrl: candidate.noticeUrl,
        sourceUrl,
        timeoutMs: getFetchTimeoutForUrl(candidate.noticeUrl),
        signal: options.signal
      });
      const pdfLatinText = documentEvidence.body.toString("latin1");
      return buildHsvpFaridabadArticle({
        sourceUrl,
        ...candidate,
        pdfLatinText,
        documentEvidence
      });
    } catch (error) {
      if (options.signal?.aborted) {
        throw error;
      }
      console.log(`Skipped HSVP notice ${candidate.noticeUrl}: ${error.message}`);
      return null;
    }
  });

  return articles.filter(Boolean);
}

function getNestedImageUrl(value) {
  if (!value) {
    return "";
  }

  if (typeof value === "string") {
    return value;
  }

  if (Array.isArray(value)) {
    for (const item of value) {
      const image = getNestedImageUrl(item);

      if (image) {
        return image;
      }
    }

    return "";
  }

  if (typeof value !== "object") {
    return "";
  }

  return pickFirst(
    value.source_url,
    value.url,
    value.guid?.rendered,
    value.sizes?.large,
    value.sizes?.medium_large,
    value.sizes?.medium,
    getNestedImageUrl(value.image),
    getNestedImageUrl(value.banner),
    getNestedImageUrl(value.featured_image),
    getNestedImageUrl(value._embedded?.["wp:featuredmedia"])
  );
}

function getBptpExternalLink(item) {
  const value = item?.acf?.external_link;

  if (typeof value === "string") {
    return value;
  }

  if (value && typeof value === "object") {
    return pickFirst(value.url, value.href, value.link);
  }

  return "";
}

function buildBptpMediaArticle(item, sourceUrl, typeLabel) {
  const acf = item.acf || {};
  const title = stripHtml(pickFirst(acf.title, item.title?.rendered, item.title));
  const description = stripHtml(
    pickFirst(acf.desc, acf.meta_description, item.excerpt?.rendered, item.content?.rendered, title)
  );
  const publishedAt = toIsoDate(item.date_gmt || item.date);
  const newsLink = pickFirst(getBptpExternalLink(item), item.link);
  const thumbnailImage = absoluteUrl(
    pickFirst(
      getNestedImageUrl(acf.image),
      getNestedImageUrl(acf.banner),
      getNestedImageUrl(item.featured_image),
      getNestedImageUrl(item._embedded?.["wp:featuredmedia"])
    ),
    sourceUrl
  );
  const article = {
    title,
    description,
    articleText: stripHtml(`${description} BPTP ${typeLabel} real estate update.`),
    isActive: true,
    newsLink,
    thumbnailImage: thumbnailImage || getFallbackLogo(sourceUrl),
    postedBy: "BPTP Media",
    postedByLogo: "https://cms.bptp.com/wp-content/uploads/2025/01/logo.svg",
    createdAt: publishedAt,
    publishedAt,
    fetchedAt: new Date().toISOString()
  };
  const cityArticle = applyCityCode(cleanArticleFields(article));

  return {
    ...cityArticle,
    id: stableId(cityArticle)
  };
}

function collectBptpMediaItems(pageProps = {}) {
  return [
    ...(Array.isArray(pageProps.newsData) ? pageProps.newsData.map((item) => ({ item, typeLabel: "media" })) : []),
    ...(Array.isArray(pageProps.pressReleasesData)
      ? pageProps.pressReleasesData.map((item) => ({ item, typeLabel: "press release" }))
      : [])
  ];
}

async function fetchBptpMedia(sourceUrl, options = {}) {
  const html = await fetchHtml(sourceUrl, options);
  const $ = cheerio.load(html);
  const rawJson = $("#__NEXT_DATA__").first().text();

  if (!rawJson) {
    return [];
  }

  const pageData = JSON.parse(rawJson);
  const pageProps = pageData?.props?.pageProps || {};
  const seenKeys = new Set();
  const items = collectBptpMediaItems(pageProps)
    .filter(({ item }) => item?.title || item?.title?.rendered || item?.acf?.title)
    .filter(({ item }) => {
      const key = normalizeTitle(stripHtml(pickFirst(item?.acf?.title, item?.title?.rendered, item?.title)));

      if (!key || seenKeys.has(key)) {
        return false;
      }

      seenKeys.add(key);
      return true;
    })
    .slice(0, getMaxItemsPerSource());

  return items.map(({ item, typeLabel }) => buildBptpMediaArticle(item, sourceUrl, typeLabel));
}

function getOfficialDeveloperPublisher(sourceUrl) {
  const host = new URL(sourceUrl).hostname.replace(/^www\./, "");

  return {
    "dlf.in": "DLF Media",
    "m3mindia.com": "M3M Media",
    "smartworlddevelopers.com": "Smartworld Media",
    "signatureglobal.in": "Signature Global Media",
    "centralpark.in": "Central Park Media"
  }[host] || new URL(sourceUrl).hostname;
}

function buildOfficialDeveloperMediaArticle({
  sourceUrl,
  title,
  description = "",
  articleText = "",
  newsLink = "",
  thumbnailImage = "",
  publishedAt = "",
  postedBy = ""
}) {
  const publisher = postedBy || getOfficialDeveloperPublisher(sourceUrl);
  const cleanedTitle = stripHtml(title);
  const cleanedDescription = stripHtml(description || cleanedTitle);
  const article = {
    title: cleanedTitle,
    description: cleanedDescription,
    articleText: stripHtml(`${articleText || cleanedDescription} ${publisher} official real estate media update.`),
    authoritativeContent: true,
    isActive: true,
    newsLink: absoluteUrl(newsLink || sourceUrl, sourceUrl),
    thumbnailImage: absoluteUrl(thumbnailImage, sourceUrl) || getFallbackLogo(sourceUrl),
    postedBy: publisher,
    postedByLogo: getFallbackLogo(sourceUrl),
    createdAt: toIsoDate(publishedAt),
    publishedAt: toIsoDate(publishedAt),
    fetchedAt: new Date().toISOString()
  };
  const cityArticle = applyCityCode(cleanArticleFields(article));

  return {
    ...cityArticle,
    id: stableId(cityArticle)
  };
}

function uniqueOfficialMediaArticles(articles) {
  return uniqueByDedupeIds(articles.filter((article) => article.title && article.newsLink)).slice(0, getMaxItemsPerSource());
}

async function fetchDlfMedia(sourceUrl, options = {}) {
  const html = await fetchHtml(sourceUrl, options);
  const $ = cheerio.load(html);
  const articles = $(".news_box.media_news").map((_, element) => {
    const card = $(element);

    return buildOfficialDeveloperMediaArticle({
      sourceUrl,
      title: card.find("h4").first().text(),
      description: card.find("p").first().text(),
      articleText: card.text(),
      newsLink: card.find("a[href]").first().attr("href"),
      thumbnailImage: card.find("a[href]").first().attr("href"),
      publishedAt: card.find("span").first().text(),
      postedBy: "DLF Media"
    });
  }).get();

  return uniqueOfficialMediaArticles(articles);
}

async function fetchSmartworldMedia(sourceUrl, options = {}) {
  const html = await fetchHtml(sourceUrl, options);
  const $ = cheerio.load(html);
  const articles = $(".mediabox").map((_, element) => {
    const card = $(element);

    return buildOfficialDeveloperMediaArticle({
      sourceUrl,
      title: card.find("h4").first().text(),
      description: card.find("p").first().text(),
      articleText: card.text(),
      newsLink: card.find("a[href]").first().attr("href") || card.find("img[src]").first().attr("src"),
      thumbnailImage: card.find("img[src]").first().attr("src"),
      publishedAt: card.find("h5").first().text(),
      postedBy: "Smartworld Media"
    });
  }).get();

  return uniqueOfficialMediaArticles(articles);
}

async function fetchM3mMedia(sourceUrl, options = {}) {
  const tabNames = ["news", "press_release", "event"];
  const articles = [];

  for (const tabName of tabNames) {
    for (let page = 1; page <= getMaxPagesPerSource(); page += 1) {
      const apiUrl = `https://m3mindia.com/media-section-tab-data/${tabName}?page=${page}`;
      const response = await fetchWithTimeout(apiUrl, {
        signal: options.signal,
        headers: {
          "User-Agent": userAgent,
          Accept: "application/json"
        }
      });

      if (!response.ok) {
        break;
      }

      const result = JSON.parse(await readResponseBodyWithTimeout(response, "text", options));
      const rows = Array.isArray(result.data) ? result.data : [];

      if (rows.length === 0) {
        break;
      }

      for (const item of rows) {
        articles.push(buildOfficialDeveloperMediaArticle({
          sourceUrl,
          title: item.title,
          description: item.description || item.title,
          articleText: item.description || item.title,
          newsLink: item.link || item.image || sourceUrl,
          thumbnailImage: item.image,
          publishedAt: item.date_time,
          postedBy: "M3M Media"
        }));
      }

      if (!result.last_page || page >= result.last_page || articles.length >= getMaxItemsPerSource()) {
        break;
      }
    }
  }

  return uniqueOfficialMediaArticles(articles);
}

async function fetchSignatureGlobalMedia(sourceUrl, options = {}) {
  let html = "";
  let lastError;
  let pageData;

  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      throwIfSourceBudgetExhausted(options);
      const response = await fetchWithTimeout(sourceUrl, {
        signal: options.signal,
        headers: {
          "User-Agent": userAgent,
          Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
          "Accept-Language": "en-US,en;q=0.9",
          "Cache-Control": "no-cache",
          Pragma: "no-cache"
        }
      }, 30000);

      if (!response.ok) {
        throw new Error(`HTTP ${response.status}`);
      }

      html = await readResponseBodyWithTimeout(response, "text", options);
      break;
    } catch (error) {
      lastError = error;

      if (attempt === 3) {
        throw error;
      }

      await waitForSourceRetry(attempt * 1500, options.signal);
    }
  }

  if (!html && lastError) {
    console.warn(`Signature Global page fetch failed; trying JSON data fallback. ${lastError.message}`);
  }

  if (html) {
    const $ = cheerio.load(html);
    const rawJson = $("#__NEXT_DATA__").first().text();

    if (rawJson) {
      pageData = JSON.parse(rawJson);
    }
  }

  if (!pageData) {
    const fallbackUrls = [
      "https://www.signatureglobal.in/_next/data/1MPKgSgQ9QFViTWLX484R/index.json"
    ];

    for (const fallbackUrl of fallbackUrls) {
      try {
        throwIfSourceBudgetExhausted(options);
        const response = await fetchWithTimeout(fallbackUrl, {
          signal: options.signal,
          headers: {
            "User-Agent": userAgent,
            Accept: "application/json,*/*"
          }
        }, 30000);

        if (!response.ok) {
          throw new Error(`HTTP ${response.status}`);
        }

        pageData = JSON.parse(await readResponseBodyWithTimeout(response, "text", options));
        break;
      } catch (error) {
        lastError = error;
      }
    }
  }

  if (!pageData) {
    if (lastError) {
      throw lastError;
    }

    return [];
  }

  const pageProps = pageData?.props?.pageProps || pageData?.pageProps;
  const mediaBlogs = pageProps?.newsData?.[0]?.media_blog;
  const articles = (Array.isArray(mediaBlogs) ? mediaBlogs : []).map((item) =>
    buildOfficialDeveloperMediaArticle({
      sourceUrl,
      title: item.title,
      description: stripHtml(item.title),
      articleText: stripHtml(item.title),
      newsLink: item.source_link,
      thumbnailImage: item.desktop_image?.url || item.mobile_image?.url,
      publishedAt: item.date,
      postedBy: "Signature Global Media"
    })
  );

  return uniqueOfficialMediaArticles(articles);
}

async function fetchCentralParkMedia(sourceUrl, options = {}) {
  const response = await fetchWithTimeout("https://www.centralpark.in/pressreleases.php", {
    signal: options.signal,
    method: "POST",
    headers: {
      "User-Agent": userAgent,
      "Content-Type": "application/x-www-form-urlencoded",
      Accept: "text/html,*/*"
    },
    body: new URLSearchParams({ pag: "1", page: "1" }).toString()
  });

  if (!response.ok) {
    throw new Error(`HTTP ${response.status}`);
  }

  const html = await readResponseBodyWithTimeout(response, "text", options);
  const $ = cheerio.load(html);
  const articles = $(".board-thumb").map((_, element) => {
    const card = $(element);
    const lines = card.find("p").first().text().split(/\r?\n/)
      .map((line) => stripHtml(line))
      .filter(Boolean);
    const [firstLine = "", ...descriptionLines] = lines;
    const description = descriptionLines.join(" ") || firstLine;
    const awardSummary = description.split(/,\s+including\b/i)[0];
    const title = firstLine && descriptionLines.length > 0 && /awards?/i.test(firstLine)
      ? `${awardSummary} at ${firstLine}`
      : firstLine;

    return buildOfficialDeveloperMediaArticle({
      sourceUrl,
      title,
      description,
      articleText: lines.join(" "),
      newsLink: card.find("a[href]").first().attr("href"),
      thumbnailImage: card.find("img[src]").first().attr("src"),
      publishedAt: card.find("h5").first().text(),
      postedBy: "Central Park Media"
    });
  }).get();

  return uniqueOfficialMediaArticles(articles);
}

async function fetchOfficialDeveloperMedia(sourceUrl, options = {}) {
  const host = new URL(sourceUrl).hostname.replace(/^www\./, "");

  if (host === "dlf.in") {
    return fetchDlfMedia(sourceUrl, options);
  }

  if (host === "m3mindia.com") {
    return fetchM3mMedia(sourceUrl, options);
  }

  if (host === "smartworlddevelopers.com") {
    return fetchSmartworldMedia(sourceUrl, options);
  }

  if (host === "signatureglobal.in") {
    return fetchSignatureGlobalMedia(sourceUrl, options);
  }

  if (host === "centralpark.in") {
    return fetchCentralParkMedia(sourceUrl, options);
  }

  return [];
}

async function fetchPressReleaseListings(sourceUrl, options = {}) {
  const html = await fetchHtml(sourceUrl, options);
  const $ = cheerio.load(html);
  const publisher = getPublisherName(sourceUrl, $("title").text());
  const publisherLogo = pickFirst(
    absoluteUrl($("link[rel='shortcut icon']").attr("href"), sourceUrl),
    absoluteUrl($("link[rel='icon']").attr("href"), sourceUrl),
    absoluteUrl($("img[src*='logo' i]").first().attr("src"), sourceUrl),
    getFallbackLogo(sourceUrl)
  );
  const candidates = [];
  const seen = new Set();
  const candidateLimit = getMaxItemsPerSource();

  $("table tr, article, li").each((_, element) => {
    if (candidates.length >= candidateLimit) return;
    const row = $(element);
    const rowText = stripHtml(row.text());
    const links = row.find("a[href]");
    const title = stripHtml(pickFirst(
      row.find("h1, h2, h3, h4, .title, [class*='title' i]").first().text(),
      links.first().text(),
      row.find("td").eq(1).text()
    ));
    const publishedAt = extractPublishedAtFromText(rowText);
    const linkElement = links.filter((__, link) => stripHtml($(link).text()).length >= 12).first();
    const rawHref = linkElement.attr("href") || "";

    if (!title || title.length < 18 || !publishedAt || isBlockedArticle({ title })) {
      return;
    }

    const link = absoluteUrl(rawHref, sourceUrl);
    let newsLink = link;
    if (!newsLink || /^javascript:/i.test(rawHref)) {
      newsLink = `${sourceUrl}#release-${encodeURIComponent(normalizeTitle(title)).slice(0, 160)}`;
    }

    if (seen.has(newsLink)) {
      return;
    }
    seen.add(newsLink);
    candidates.push({
      title,
      description: title,
      articleText: link && !isDirectMediaUrl(link) ? "" : `${title}. This item is listed on the publisher's press-release register and requires document review before publication.`,
      articleReadAttempted: Boolean(link),
      fullArticleRead: false,
      articleReadError: link ? "Press-release page requires article review" : "Press-release document requires portal review",
      cityCode: "",
      isActive: true,
      newsLink,
      sourceUrl,
      thumbnailImage: publisherLogo,
      postedBy: publisher,
      postedByLogo: publisherLogo,
      publishedAt,
      createdAt: publishedAt,
      fetchedAt: new Date().toISOString()
    });
  });

  if (!candidates.length) {
    return fetchPage(sourceUrl, options);
  }

  return mapWithConcurrency(candidates.slice(0, getMaxItemsPerSource()), 8, async (candidate) => {
    if (!/^https?:/i.test(candidate.newsLink) || isDirectMediaUrl(candidate.newsLink)) {
      return { ...candidate, id: stableId(candidate) };
    }

    const metadata = await fetchArticleMetadataWithTimeout(candidate.newsLink, candidate, options);
    const article = cleanArticleFields({
      ...candidate,
      ...metadata,
      sourceUrl,
      description: stripHtml(metadata.description || candidate.description),
      articleText: stripHtml(metadata.articleText || candidate.articleText || ""),
      thumbnailImage: absoluteUrl(metadata.thumbnailImage || candidate.thumbnailImage, candidate.newsLink),
      createdAt: metadata.publishedAt || candidate.publishedAt || ""
    });
    return { ...applyCityCode(article), id: stableId(article) };
  });
}

function authorityListingProfile(sourceUrl) {
  const value = String(sourceUrl || "").toLowerCase();
  if (/rera\.bihar\.gov\.in\/(?:newsarticles|reralatestnews)\.aspx/i.test(value)) {
    return { publisher: "Bihar RERA", evidence: "Bihar Real Estate Regulatory Authority", cityCode: "patna", contentType: "RERA_OFFICIAL_NEWS" };
  }
  if (/rera\.wb\.gov\.in\/notice\.php/i.test(value)) {
    return { publisher: "West Bengal RERA", evidence: "West Bengal Real Estate Regulatory Authority Kolkata", cityCode: "kolkata", contentType: "RERA_OFFICIAL_NOTICE" };
  }
  if (/dda\.gov\.in\/housing\/(housing-circulars|housing-notices|housing-scheme)/i.test(value)) {
    return { publisher: "Delhi Development Authority", evidence: "Delhi Development Authority Delhi", cityCode: "new_delhi", contentType: "AUTHORITY_HOUSING" };
  }
  if (/idaindore\.org\/frmschemes/i.test(value)) {
    return { publisher: "Indore Development Authority", evidence: "Indore Development Authority Indore", cityCode: "indore", contentType: "AUTHORITY_SCHEME_SALE" };
  }
  if (/mhada\.gov\.in\/en\/(nashik|project-boards\/nashik|latest-news|lottery)|mhada\.mahaonline\.gov\.in/i.test(value)) {
    const board = /nashik/i.test(value) ? " Nashik" : "";
    return { publisher: `MHADA${board}`, evidence: `Maharashtra Housing and Area Development Authority${board}`, cityCode: board ? "nashik" : "", contentType: "HOUSING_BOARD" };
  }
  if (/cidco\.maharashtra\.gov\.in/i.test(value)) {
    return { publisher: "CIDCO", evidence: "CIDCO Navi Mumbai Maharashtra", cityCode: "navi_mumbai", contentType: "AUTHORITY_DEVELOPMENT" };
  }
  if (/lsg\.urban\.rajasthan\.gov\.in\/content\/raj\/udh\/.*uitkota/i.test(value) || /kda\.rajasthan\.gov\.in/i.test(value)) {
    return { publisher: "Kota Development Authority", evidence: "Kota Development Authority Kota Rajasthan", cityCode: "kota", contentType: "AUTHORITY_AUCTION" };
  }
  if (/hareraggm\.gov\.in\/en\/search-project|haryanarera\.gov\.in/i.test(value)) {
    return { publisher: "Haryana Real Estate Regulatory Authority", evidence: "Haryana Real Estate Regulatory Authority", contentType: "RERA_PROJECT_EVENT" };
  }
  if (/gujrera\.gujarat\.gov\.in/i.test(value)) {
    return { publisher: "GujRERA", evidence: "Gujarat Real Estate Regulatory Authority Gujarat", contentType: "RERA_PROJECT_EVENT" };
  }
  return null;
}

function authorityListingTarget(sourceUrl) {
  const value = String(sourceUrl || "").toLowerCase();
  if (/dda\.gov\.in/i.test(value) && !/\/housing\/(housing-circulars|housing-notices|housing-scheme)/i.test(value)) {
    return "https://dda.gov.in/housing/housing-circulars";
  }
  if (/idaindore\.org/i.test(value) && !/frmschemes/i.test(value)) {
    return "https://www.idaindore.org/frmSchemes.aspx";
  }
  if (/(?:www\.)?mhada\.gov\.in$/i.test(value) || /mhada\.gov\.in\/en\/latest-news/i.test(value)) {
    return "https://mhada.gov.in/en/latest-news";
  }
  if (/mhada\.gov\.in\/en\/nashik(?:$|[/?#])/i.test(value)) {
    return "https://mhada.gov.in/en/project-boards/nashik-housing-and-area-development-board-nhadb";
  }
  if (/lsg\.urban\.rajasthan\.gov\.in\/content\/raj\/udh\/.*uitkota\/e-services\/udh-online-services/i.test(value)) {
    return "https://lsg.urban.rajasthan.gov.in/content/raj/udh/en/UDH/uits/uitkota/notice-board/auctions.html";
  }
  return sourceUrl;
}

function isAuthorityListingSource(sourceUrl) {
  const profile = authorityListingProfile(sourceUrl);
  if (!profile) return false;
  const value = String(sourceUrl || "").toLowerCase();
  return authorityListingTarget(sourceUrl) !== sourceUrl || /housing-circulars|housing-notices|housing-scheme|frmschemes|\/en\/nashik|\/en\/latest-news|\/en\/lottery|cidco|uitkota|kda\.rajasthan|search-project|gujrera|rera\.bihar\.gov\.in\/(?:newsarticles|reralatestnews)\.aspx|rera\.wb\.gov\.in\/notice\.php/i.test(value);
}

function authorityRowTitle($, row) {
  const cells = row.find("th, td");
  const cellTitle = cells
    .map((_, element) => stripHtml($(element).text()))
    .get()
    .find((value) => value.length >= 18 && !/^(download|view|read more|details?)$/i.test(value));
  return stripHtml(pickFirst(
    row.find("h1, h2, h3, h4, .title, [class*='title' i]").first().text(),
    cellTitle,
    row.find("a[href]").map((_, element) => stripHtml($(element).text())).get().find((value) => value.length >= 18)
  ));
}

const authorityMonthNumbers = new Map([
  ["january", 1], ["february", 2], ["march", 3], ["april", 4], ["may", 5], ["june", 6],
  ["july", 7], ["august", 8], ["september", 9], ["october", 10], ["november", 11], ["december", 12]
]);

function authorityRowDate($, row) {
  const rowText = stripHtml(row.text());
  const explicit = row.find("time[datetime], [data-date], [class*='date' i]").map((_, element) => $(element).attr("datetime") || $(element).attr("data-date") || $(element).text()).get();
  for (const value of [...explicit, rowText]) {
    const shortYear = String(value || "").match(/\b(\d{1,2})[-\s]([A-Za-z]+)[-\s](\d{2}|\d{4})\b/);
    if (shortYear) {
      const month = authorityMonthNumbers.get(shortYear[2].toLowerCase());
      if (month) {
        const year = shortYear[3].length === 2 ? 2000 + Number(shortYear[3]) : Number(shortYear[3]);
        const parsed = new Date(Date.UTC(year, month - 1, Number(shortYear[1]), 12));
        if (!Number.isNaN(parsed.getTime())) return parsed.toISOString();
      }
    }
    const dmy = String(value || "").match(/(\d{1,2})[\/.\-](\d{1,2})[\/.\-](\d{2,4})/);
    if (dmy) {
      const year = dmy[3].length === 2 ? 2000 + Number(dmy[3]) : Number(dmy[3]);
      const parsed = new Date(Date.UTC(year, Number(dmy[2]) - 1, Number(dmy[1]), 12));
      if (!Number.isNaN(parsed.getTime()) && parsed.getUTCDate() === Number(dmy[1]) && parsed.getUTCMonth() === Number(dmy[2]) - 1) return parsed.toISOString();
    }
    const parsed = parseNewsDateValue(value);
    if (parsed) return parsed;
  }
  return "";
}

function authorityRowLink($, row, sourceUrl) {
  const links = row.find("a[href], [data-href], [data-url]").map((_, element) => ({
    href: $(element).attr("href") || $(element).attr("data-href") || $(element).attr("data-url") || "",
    text: stripHtml($(element).text())
  })).get();
  const ranked = links
    .map((link) => ({ ...link, url: absoluteUrl(link.href, sourceUrl) }))
    .filter((link) => link.url && !/^javascript:/i.test(link.href))
    .sort((left, right) => {
      const score = (value) => (isDirectMediaUrl(value.url) ? 30 : 0) + (/view|detail|document|download|notice|release|scheme|lottery/i.test(`${value.text} ${value.url}`) ? 15 : 0);
      return score(right) - score(left);
    });
  return ranked[0]?.url || "";
}

function authorityListingRows($, sourceUrl) {
  const value = String(sourceUrl || "").toLowerCase();
  // These official registries have a dedicated dated-event table. Restricting
  // traversal to it prevents site-wide navigation, manuals and regulations
  // from consuming the bounded document frontier ahead of current notices.
  if (/rera\.bihar\.gov\.in\/(?:newsarticles|reralatestnews)\.aspx/i.test(value)) {
    return $("#myTable tr");
  }
  if (/rera\.wb\.gov\.in\/notice\.php/i.test(value)) {
    return $("#agentDataTable tr");
  }
  return $("table tr, article, li, .card, [class*='notice' i], [class*='scheme' i], [class*='listing' i]");
}

function cleanAuthorityDocumentText(value = "") {
  const text = String(value || "").replace(/[^\x20-\x7E\u0900-\u097F\u0A80-\u0AFF\u0B80-\u0BFF\u0C00-\u0C7F\u0C80-\u0CFF\u0D00-\u0D7F\s]/g, " ").replace(/\s+/g, " ").trim();
  const alphaCount = (text.match(/[A-Za-z\u0900-\u097F\u0A80-\u0AFF\u0B80-\u0BFF\u0C00-\u0C7F\u0C80-\u0CFF\u0D00-\u0D7F]/g) || []).length;
  if (/%PDF|JFIF|endobj|xref/i.test(text.slice(0, 1200)) || alphaCount < Math.max(40, text.length * 0.12)) return "";
  return text;
}

async function fetchAuthorityListings(sourceUrl, options = {}) {
  const listingUrl = authorityListingTarget(sourceUrl);
  const profile = authorityListingProfile(listingUrl) || authorityListingProfile(sourceUrl);
  const html = await fetchHtml(listingUrl, options);
  const $ = cheerio.load(html);
  const publisherLogo = pickFirst(
    absoluteUrl($("link[rel='shortcut icon']").attr("href"), sourceUrl),
    absoluteUrl($("link[rel='icon']").attr("href"), sourceUrl),
    absoluteUrl($("img[src*='logo' i]").first().attr("src"), sourceUrl),
    getFallbackLogo(sourceUrl)
  );
  const candidateLimit = getMaxItemsPerSource();
  const rows = authorityListingRows($, listingUrl);
  const processCandidate = async (candidate) => {
    let articleText = `${profile.evidence}. ${candidate.title}. ${candidate.rowText}`.slice(0, 5000);
    let fullArticleRead = false;
    let officialDocumentRead = false;
    let detail = {};
    let detailUrl = "";
    let verifiedDocumentUrl = "";
    let documentThumbnail = "";
    try {
      if (isLikelyDocumentEndpoint(candidate.link)) {
        const document = await ingestDocumentEvidence({
          documentUrl: candidate.link,
          sourceUrl,
          timeoutMs: getFetchTimeoutForUrl(candidate.link),
          signal: options.signal
        });
        verifiedDocumentUrl = document.directDocumentVerified ? document.documentUrl : "";
        documentThumbnail = document.thumbnail?.thumbnailUrl || "";
        if (document.readable) {
          articleText = `${articleText} ${document.text}`.slice(0, 12000);
          officialDocumentRead = document.officialDocumentRead;
          fullArticleRead = document.fullArticleRead;
          detail = {
            extractionMethod: document.extractionMethod,
            ocr: document.ocr
          };
        } else if (document.articleReadError) {
          detail = { articleReadError: document.articleReadError };
        }
      } else {
        detailUrl = candidate.link;
        detail = await fetchArticleMetadataWithTimeout(candidate.link, {}, options);
        const extracted = stripHtml(detail.articleText || detail.description || "");
        if (extracted.length >= 200) {
          articleText = `${articleText} ${extracted}`.slice(0, 12000);
          fullArticleRead = detail.fullArticleRead === true;
        }
        if (detail.documentUrl) {
          const document = await ingestDocumentEvidence({
            documentUrl: detail.documentUrl,
            sourceUrl,
            timeoutMs: getFetchTimeoutForUrl(detail.documentUrl),
            signal: options.signal
          });
          verifiedDocumentUrl = document.directDocumentVerified ? document.documentUrl : "";
          documentThumbnail = document.thumbnail?.thumbnailUrl || "";
          if (document.readable) {
            articleText = `${articleText} ${document.text}`.slice(0, 12000);
            officialDocumentRead = document.officialDocumentRead;
            fullArticleRead = document.fullArticleRead;
            detail.extractionMethod = document.extractionMethod;
            detail.ocr = document.ocr;
            detail.articleReadError = "";
          } else if (!fullArticleRead) {
            detail.articleReadError = document.articleReadError;
          }
        }
      }
    } catch (error) {
      if (options.signal?.aborted) throw error;
      detail = { articleReadError: error.message };
    }

    const article = cleanArticleFields({
      title: candidate.title,
      description: `${profile.evidence}. ${candidate.title}. ${candidate.rowText}`.slice(0, 1200),
      articleText,
      authoritativeContent: true,
      officialDocumentRead,
      articleReadAttempted: true,
      fullArticleRead,
      extractionMethod: detail.extractionMethod || (officialDocumentRead ? "PDF_TEXT" : ""),
      ocr: detail.ocr || null,
      articleReadError: detail.articleReadError || "",
      isActive: true,
      newsLink: verifiedDocumentUrl || detailUrl || candidate.link,
      thumbnailImage: documentThumbnail || absoluteUrl(detail.thumbnailImage || publisherLogo, candidate.link),
      thumbnailExtractionMethod: documentThumbnail ? "PDF_PAGE_RENDER" : "metadata-or-fallback",
      postedBy: profile.publisher,
      postedByLogo: publisherLogo,
      sourceUrl: verifiedDocumentUrl || detailUrl || sourceUrl,
      listingUrl,
      detailUrl,
      documentUrl: verifiedDocumentUrl || detail.documentUrl || (isLikelyDocumentEndpoint(candidate.link) ? candidate.link : ""),
      directDocumentVerified: Boolean(verifiedDocumentUrl),
      publishedAt: detail.publishedAt || candidate.publishedAt,
      createdAt: detail.publishedAt || candidate.publishedAt,
      publicationDateExtractionMethod: detail.publishedAt ? "authority-detail" : "authority-listing",
      fetchedAt: new Date().toISOString(),
      authorityEventType: profile.contentType,
      authorityJurisdiction: profile.cityCode || "",
      articleLinkDiscoveryMethod: "AUTHORITY_TABLE_OR_LIST",
      listingExtraction: "ROW_TITLE_DATE_DOCUMENT_LINK"
    });
    const routed = applyCityCode(article);
    return { ...routed, id: stableId(routed) };
  };

  const frontier = createBackfillDetailFrontier(sourceUrl, options);
  if (frontier) {
    const articles = [];
    const detailBatchLimit = getBackfillDetailBatchLimit();
    const processBatch = async (batch) => {
      if (!batch.length) return;
      const results = await mapWithConcurrency(batch, Math.min(4, detailBatchLimit), processCandidate);
      articles.push(...results);
      frontier.completeBatch(batch, results, {
        listingUrl,
        listingCursor: 0,
        maxDetailBatchObserved: detailBatchLimit
      });
      await options.telemetry?.emit("DETAIL_BATCH", {
        sourceId: sourceTelemetryId(sourceUrl),
        sourceUrl,
        batchNumber: frontier.checkpoint.batchNumber,
        detailsDiscovered: frontier.checkpoint.detailsDiscovered,
        detailsCompleted: frontier.checkpoint.detailsCompleted,
        maxDetailBatchObserved: detailBatchLimit,
        persistedFrontier: frontier.pendingCount(),
        frontierPath: frontier.paths.root
      });
    };
    const batch = [];
    for (const element of rows.toArray()) {
      const row = $(element);
      const title = authorityRowTitle($, row);
      const publishedAt = authorityRowDate($, row);
      const link = authorityRowLink($, row, listingUrl);
      const rowText = stripHtml(row.text());
      if (!title || title.length < 18 || !publishedAt || isBlockedArticle({ title }) || !link) continue;
      const candidate = { title, publishedAt, link, rowText };
      if (!frontier.enqueue(candidate)) continue;
      batch.push(candidate);
      if (batch.length >= detailBatchLimit) {
        await processBatch(batch.splice(0, batch.length));
      }
    }
    await processBatch(batch.splice(0, batch.length));
    return articles;
  }

  const candidates = [];
  const seen = new Set();
  rows.each((_, element) => {
    if (candidates.length >= candidateLimit) return;
    const row = $(element);
    const title = authorityRowTitle($, row);
    const publishedAt = authorityRowDate($, row);
    const link = authorityRowLink($, row, listingUrl);
    const rowText = stripHtml(row.text());
    if (!title || title.length < 18 || !publishedAt || isBlockedArticle({ title }) || !link) return;
    const dedupeKey = normalizeArticleUrlForDedupe(link);
    if (seen.has(dedupeKey)) return;
    seen.add(dedupeKey);
    candidates.push({ title, publishedAt, link, rowText });
  });

  const eventSignals = /flat|flats|housing|residential|plot|plots|lottery|tenement|auction|redevelopment|scheme|project|development|रहने|आवास|सदनिका|फ्लॅट|भूखंड/iu;
  candidates.sort((left, right) => {
    const leftScore = eventSignals.test(`${left.title} ${left.rowText}`) ? 1 : 0;
    const rightScore = eventSignals.test(`${right.title} ${right.rowText}`) ? 1 : 0;
    return rightScore - leftScore || new Date(right.publishedAt) - new Date(left.publishedAt);
  });
  return mapWithConcurrency(candidates.slice(0, getMaxItemsPerSource()), 4, processCandidate);
}

function responseCookieHeader(headers) {
  const setCookies = typeof headers?.getSetCookie === "function"
    ? headers.getSetCookie()
    : [headers?.get?.("set-cookie") || ""];
  return [...new Set(setCookies
    .map((value) => String(value || "").split(";", 1)[0].trim())
    .filter(Boolean))].join("; ");
}

function isUpReraPostbackListingPage($) {
  // The press-release register contains one postback control per row. If a
  // postback returns that grid, global navigation PDFs are not release files.
  return $("a[id$='lnkdocname']").length > 1;
}

async function fetchUpReraPressReleases(sourceUrl, options = {}) {
  const pageResponse = await fetchWithTimeout(sourceUrl, {
    signal: options.signal,
    headers: {
      "User-Agent": userAgent,
      Accept: "text/html,application/xhtml+xml"
    }
  }, getFetchTimeoutForUrl(sourceUrl));
  if (!pageResponse.ok) throw new Error(`UP RERA press-release request failed with HTTP ${pageResponse.status}`);
  const html = await readResponseBodyWithTimeout(pageResponse, "text", options);
  const sessionCookie = responseCookieHeader(pageResponse.headers);
  const $ = cheerio.load(html);
  const publisherLogo = pickFirst(
    absoluteUrl($("link[rel='shortcut icon']").attr("href"), sourceUrl),
    absoluteUrl($("link[rel='icon']").attr("href"), sourceUrl),
    absoluteUrl($("img[src*='logo' i]").first().attr("src"), sourceUrl),
    getFallbackLogo(sourceUrl)
  );
  const rows = $("table tr").map((_, element) => {
    const row = $(element);
    const cells = row.find("td");
    const title = stripHtml(pickFirst(
      row.find("span[id$='lblDescription']").first().text(),
      cells.eq(1).text()
    ));
    const dateText = stripHtml(pickFirst(
      row.find("span[id$='lbldate']").first().text(),
      cells.eq(2).text()
    ));
    const publishedAt = parseNewsDateValue(dateText);
    const viewLinkElement = row.find("a[id$='lnkdocname'], a").last();
    const viewLink = viewLinkElement.attr("href") || "";
    const postbackMatch = viewLink.match(/__doPostBack\(['"]([^'"]+)['"]/i);

    if (!title || !publishedAt || title.length < 18) {
      return null;
    }

    const releaseAnchor = `${sourceUrl}#release-${encodeURIComponent(normalizeTitle(title)).slice(0, 160)}`;
    const documentLink = /^https?:/i.test(viewLink) ? absoluteUrl(viewLink, sourceUrl) : releaseAnchor;

    return {
      title,
      description: `${title} (UP RERA press release dated ${dateText})`,
      articleText: `${title}. This item is listed in the UP RERA Press Releases register. The individual release is delivered through the portal's View File postback and requires document review before publication.`,
      articleReadAttempted: true,
      fullArticleRead: false,
      articleReadError: "UP RERA release document requires portal postback review",
      cityCode: "",
      isActive: true,
      newsLink: documentLink,
      sourceUrl,
      thumbnailImage: publisherLogo,
      postedBy: "UP RERA",
      postedByLogo: publisherLogo,
      publishedAt,
      createdAt: publishedAt,
      publicationDateExtractionMethod: "up-rera-listing",
      fetchedAt: new Date().toISOString(),
      postbackEventTarget: postbackMatch?.[1] || ""
    };
  }).get();

  return mapWithConcurrency(rows.slice(0, getMaxItemsPerSource()), 3, async (candidate) => {
    if (!candidate.postbackEventTarget) return { ...candidate, id: stableId(candidate) };

    try {
      const form = $("form").first();
      const action = absoluteUrl(form.attr("action") || sourceUrl, sourceUrl);
      const fields = new URLSearchParams();
      form.find("input[type='hidden'][name]").each((_, input) => {
        fields.set($(input).attr("name"), $(input).attr("value") || "");
      });
      fields.set("__EVENTTARGET", candidate.postbackEventTarget);
      fields.set("__EVENTARGUMENT", "");
      const response = await fetchWithTimeout(action, {
        method: "POST",
        signal: options.signal,
        headers: {
          "User-Agent": userAgent,
          Accept: "application/pdf,text/html,application/xhtml+xml",
          "Content-Type": "application/x-www-form-urlencoded",
          ...(sessionCookie ? { Cookie: sessionCookie } : {})
        },
        body: fields.toString()
      }, getFetchTimeoutForUrl(sourceUrl));
      if (!response.ok) throw new Error(`UP RERA View File returned HTTP ${response.status}`);
      const contentType = response.headers.get("content-type") || "";
      const responseBody = await readResponseBodyWithTimeout(response, "arrayBuffer", options);
      const responseText = Buffer.from(responseBody).toString("utf8");
      if (/servermaintenance\.aspx|maintenance page|service unavailable|application error|access denied|captcha|\blogin\b/i.test(`${response.url} ${responseText.slice(0, 12000)}`)) {
        throw new Error("DOCUMENT_UNAVAILABLE: UP RERA View File returned a portal maintenance/error page");
      }
      const body = Buffer.from(responseBody);
      const isPdf = /pdf/i.test(contentType) || body.subarray(0, 4).toString() === "%PDF";
      let articleText = candidate.articleText;
      let officialDocumentRead = false;
      let fullArticleRead = false;
      let articleReadError = "";
      if (isPdf) {
        const document = await ingestDocumentEvidence({
          documentUrl: response.url || candidate.newsLink,
          sourceUrl,
          body,
          contentType,
          status: response.status
        });
        candidate.documentEvidenceUrl = document.documentUrl;
        candidate.directDocumentVerified = document.directDocumentVerified;
        candidate.documentUrl = document.directDocumentVerified ? document.documentUrl : "";
        candidate.thumbnailImage = document.thumbnail?.thumbnailUrl || candidate.thumbnailImage;
        candidate.thumbnailExtractionMethod = document.thumbnail?.thumbnailUrl ? "PDF_PAGE_RENDER" : candidate.thumbnailExtractionMethod;
        if (document.readable) {
          articleText = `${candidate.title}. ${document.text}`.slice(0, 12000);
          officialDocumentRead = document.officialDocumentRead;
          fullArticleRead = document.fullArticleRead;
          candidate.extractionMethod = document.extractionMethod;
          candidate.ocr = document.ocr;
        } else {
          articleReadError = document.articleReadError;
        }
      } else {
        const detail$ = cheerio.load(responseText);
        const returnedListingPage = isUpReraPostbackListingPage(detail$);
        const linkedDocumentUrl = returnedListingPage ? "" : extractLinkedDocumentUrl(detail$, response.url || action);
        if (linkedDocumentUrl) {
          const document = await ingestDocumentEvidence({
            documentUrl: linkedDocumentUrl,
            sourceUrl,
            runMode: getRunMode()
          });
          candidate.documentEvidenceUrl = document.documentUrl;
          candidate.directDocumentVerified = document.directDocumentVerified;
          candidate.documentUrl = document.directDocumentVerified ? document.documentUrl : "";
          candidate.thumbnailImage = document.thumbnail?.thumbnailUrl || candidate.thumbnailImage;
          candidate.thumbnailExtractionMethod = document.thumbnail?.thumbnailUrl ? "PDF_PAGE_RENDER" : candidate.thumbnailExtractionMethod;
          if (document.readable) {
            articleText = `${candidate.title}. ${document.text}`.slice(0, 12000);
            officialDocumentRead = document.officialDocumentRead;
            fullArticleRead = document.fullArticleRead;
            candidate.extractionMethod = document.extractionMethod;
            candidate.ocr = document.ocr;
          } else {
            articleReadError = document.articleReadError;
          }
        }
        const extracted = stripHtml(detail$("article, main, .content, body").first().text()).replace(/\s+/g, " ").trim();
        if (!fullArticleRead && linkedDocumentUrl) {
          articleReadError ||= "UP RERA postback document was not readable";
        } else if (!linkedDocumentUrl && returnedListingPage) {
          articleReadError = "SESSION_BOUND_OFFICIAL_DOCUMENT: postback returned listing HTML without a reusable document URL";
          candidate.documentAccessMode = "SESSION_BOUND_OFFICIAL_DOCUMENT";
        } else if (extracted.length >= 200) {
          articleText = `${candidate.title}. ${extracted}`.slice(0, 12000);
          fullArticleRead = true;
        } else {
          articleReadError = "UP RERA View File returned insufficient readable HTML";
        }
      }
      const article = cleanArticleFields({
        ...candidate,
        articleText,
        authoritativeContent: true,
        officialDocumentRead,
        fullArticleRead,
        articleReadError: fullArticleRead ? "" : articleReadError || "UP RERA View File returned unreadable document content",
        newsLink: candidate.documentUrl || candidate.newsLink,
        sourceUrl: candidate.documentUrl || sourceUrl,
        listingUrl: sourceUrl,
        detailUrl: "",
        documentUrl: candidate.documentUrl || candidate.documentEvidenceUrl || "",
        directDocumentVerified: candidate.directDocumentVerified === true,
        postbackEventTarget: undefined
      });
      return { ...applyCityCode(article), id: stableId(article) };
    } catch (error) {
      if (options.signal?.aborted) throw error;
      return { ...candidate, articleReadError: error.message, postbackEventTarget: undefined, id: stableId(candidate) };
    }
  });
}

async function fetchPage(sourceUrl, options = {}) {
  const pageUrls = getSourcePageUrls(sourceUrl);
  const seenLinks = new Set();
  const candidates = [];
  const candidateLimit = getMaxItemsPerSource();
  let publisher = "";
  let publisherLogo = "";

  const exhaustivePagination = getMaxPagesPerSource() === 0;
  const pageCount = exhaustivePagination ? Number.MAX_SAFE_INTEGER : pageUrls.length;

  for (let pageIndex = 0; pageIndex < pageCount; pageIndex += 1) {
    const pageUrl = exhaustivePagination
      ? getPaginatedSourcePageUrl(sourceUrl, pageIndex)
      : pageUrls[pageIndex];
    if (!pageUrl) break;

    const candidatesBeforePage = candidates.length;
    let html = "";

    try {
      html = await fetchHtml(pageUrl, options);
    } catch (error) {
      if (options.signal?.aborted) {
        throw error;
      }

      if (pageIndex > 0) {
        if (isMissingPaginatedPageError(error)) {
          console.log(`Reached end of paginated source ${sourceUrl} at ${pageUrl}.`);
          break;
        }

        if (exhaustivePagination) {
          throw error;
        }

        console.log(`Skipped paginated source page ${pageUrl}: ${error.message}`);
        continue;
      }

      throw error;
    }

    const $ = cheerio.load(html);

    publisher ||= getPublisherName(sourceUrl, $("title").text());
    publisherLogo ||= pickFirst(
      absoluteUrl($('link[rel="icon"]').attr("href"), sourceUrl),
      absoluteUrl($('link[rel="shortcut icon"]').attr("href"), sourceUrl),
      getFallbackLogo(sourceUrl)
    );

    $("a[href]").each((_, element) => {
      if (candidates.length >= candidateLimit) return;
      const link = absoluteUrl($(element).attr("href"), sourceUrl);
      const title = stripHtml($(element).text());
      const listingText = stripHtml(
        $(element)
          .closest("article, li, div")
          .text()
      );
      const listingPublishedAt = extractPublishedAtFromText(`${title} ${listingText}`);

      if (!link || seenLinks.has(link) || isObviousNonArticleDiscoveryCandidate({ title, newsLink: link })) {
        return;
      }

      const linkHost = new URL(link).hostname.replace(/^www\./, "");
      const sourceHost = new URL(sourceUrl).hostname.replace(/^www\./, "");

      if (linkHost !== sourceHost) {
        return;
      }

      seenLinks.add(link);
      const candidateThumbnail = getImageCandidate($, $(element).find("img").first());
      candidates.push({
        title,
        description: title,
        articleText: "",
        cityCode: "",
        isActive: true,
        newsLink: link,
        thumbnailImage: isRejectedImageCandidate(candidateThumbnail) ? "" : absoluteUrl(candidateThumbnail, sourceUrl),
        postedBy: publisher,
        postedByLogo: publisherLogo,
        publishedAt: listingPublishedAt || null,
        fetchedAt: new Date().toISOString()
      });
    });

    if (candidates.length >= candidateLimit) break;

    if (exhaustivePagination && pageIndex > 0 && candidates.length === candidatesBeforePage) {
      console.log(`Reached end of paginated source ${sourceUrl} after ${pageIndex} page(s) with no new article links.`);
      break;
    }
  }

  const limitedCandidates = candidates.slice(0, getMaxItemsPerSource());
  const articleConcurrency = options.streamResults === true ? 2 : 8;
  const articles = await mapWithConcurrency(limitedCandidates, articleConcurrency, async (candidate) => {
    let metadata;
    if (isLikelyDocumentEndpoint(candidate.newsLink)) {
      try {
        const document = await ingestDocumentEvidence({
          documentUrl: candidate.newsLink,
          sourceUrl,
          timeoutMs: getFetchTimeoutForUrl(candidate.newsLink),
          signal: options.signal
        });
        metadata = {
          articleText: document.text,
          articleReadAttempted: document.articleReadAttempted,
          fullArticleRead: document.fullArticleRead,
          officialDocumentRead: document.officialDocumentRead,
          articleReadError: document.articleReadError,
          extractionMethod: document.extractionMethod,
          ocr: document.ocr,
          thumbnailImage: document.thumbnail?.thumbnailUrl || "",
          thumbnailExtractionMethod: document.thumbnail?.thumbnailUrl ? "PDF_PAGE_RENDER" : "",
          documentUrl: document.documentUrl,
          directDocumentVerified: document.directDocumentVerified
        };
      } catch (error) {
        metadata = {
          articleReadAttempted: true,
          fullArticleRead: false,
          articleReadError: String(error?.message || error || "document could not be read").slice(0, 240)
        };
      }
    } else {
      metadata = await fetchArticleMetadataWithTimeout(candidate.newsLink, candidate, options);
    }
    const article = {
      ...candidate,
      ...metadata,
      description: stripHtml(metadata.description || candidate.description),
      articleText: stripHtml(metadata.articleText || candidate.articleText || ""),
      thumbnailImage: absoluteUrl(metadata.thumbnailImage || candidate.thumbnailImage, candidate.newsLink),
      createdAt: metadata.publishedAt || candidate.publishedAt || ""
    };

    const cityArticle = applyCityCode(cleanArticleFields(article));

    return {
      ...cityArticle,
      id: stableId(cityArticle)
    };
  });

  return articles;
}

async function fetchSourceWithTimeout(sourceUrl, timeoutMsOverride = getSourceTimeoutMs(), options = {}) {
  const controller = new AbortController();
  const timeoutMs = Math.max(1, timeoutMsOverride);
  let timeout;
  let externalAbortHandler;
  let budgetAbortHandler;

  throwIfSourceBudgetExhausted(options);

  const externalSignal = options.signal;
  let signal = controller.signal;
  const budgetPromise = externalSignal
    ? new Promise((_, reject) => {
      budgetAbortHandler = () => reject(createBudgetExhaustedError("global source budget exhausted during source operation"));
      if (externalSignal.aborted) budgetAbortHandler();
      else externalSignal.addEventListener("abort", budgetAbortHandler, { once: true });
    })
    : null;

  if (externalSignal) {
    signal = typeof AbortSignal !== "undefined" && AbortSignal.any
      ? AbortSignal.any([controller.signal, externalSignal])
      : controller.signal;

    if (!AbortSignal.any) {
      externalAbortHandler = () => controller.abort();
      if (externalSignal.aborted) externalAbortHandler();
      else externalSignal.addEventListener("abort", externalAbortHandler, { once: true });
    }
  }

  // Start the deadline before entering any specialized adapter. Every adapter
  // receives the same signal, and late failures are consumed so one abandoned
  // branch cannot turn into an unhandled rejection after the shard advances.
  const timeoutPromise = new Promise((_, reject) => {
    timeout = setTimeout(() => {
      controller.abort();
      reject(new Error(`source timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    timeout.unref?.();
  });
  const sourcePromise = Promise.resolve().then(() => fetchSource(sourceUrl, { ...options, signal }));
  sourcePromise.catch(() => {});
  const waitForSourceStop = () => Promise.race([
    sourcePromise.then(() => undefined, () => undefined),
    new Promise((resolve) => {
      const graceTimer = setTimeout(resolve, 250);
      graceTimer.unref?.();
    })
  ]);

  try {
    return await Promise.race([sourcePromise, timeoutPromise, budgetPromise].filter(Boolean));
  } catch (error) {
    if (externalSignal?.aborted) {
      await waitForSourceStop();
      throw createBudgetExhaustedError("global source budget exhausted during source operation");
    }

    // A local timeout aborts the adapter too. Always give the abandoned
    // operation a short settlement window before releasing its source slot;
    // otherwise late recovery/detail work can continue after the source was
    // already accounted and accumulate external workers across the run.
    if (controller.signal.aborted) {
      await waitForSourceStop();
      if (/timed out/i.test(error.message || "")) throw error;
      throw new Error(`source timed out after ${timeoutMs}ms`);
    }

    throw error;
  } finally {
    clearTimeout(timeout);
    if (externalAbortHandler) externalSignal?.removeEventListener("abort", externalAbortHandler);
    if (budgetAbortHandler) externalSignal?.removeEventListener("abort", budgetAbortHandler);
  }
}

function isManoramaNestSource(sourceUrl = "") {
  return /manoramaonline\.com\/homestyle\/nest\.html/i.test(String(sourceUrl));
}

function regionalHtmlSourceConfig(sourceUrl = "") {
  const value = String(sourceUrl);
  if (/vijaykarnataka\.com\/real-estate\/articlelist\/133644218\.cms\/?$/i.test(value)) {
    return {
      language: "kn",
      script: "Kannada",
      linkPattern: /\/real-estate\/[^/?#]+\/articleshow\/\d+\.cms(?:$|\?)/i,
      titlePattern: null
    };
  }
  if (/telanganatribune\.com\/category\/realestate\/?$/i.test(value)) {
    return {
      language: "en",
      script: "Latin",
      // The WordPress category surface includes old live-TV and utility links
      // before its posts. Real story permalinks are root-level slugs.
      linkPattern: /\/(?!category\/|tag\/|author\/|page\/|wp-json\/|tv-5-live\/?$|tv9-telugu-live\/?$|v6-news-telugu-live\/?$|hyderabad-metro-train-timings-route-map\/?$)[a-z0-9][a-z0-9-]+\/?(?:$|\?)/i,
      titlePattern: /(?:real estate|property|housing|residential|commercial|apartments?|flats?|plots?|land|rera|registration|township|towers?|villas?)/i
    };
  }
  const patrikaCity = value.match(/patrika\.com\/([a-z][a-z-]*)-news\/?$/i)?.[1];
  if (patrikaCity) {
    return {
      language: "hi",
      script: "Devanagari",
      // Every configured Patrika city desk uses this dated article shape.
      // Matching the desk slug keeps national topic/navigation links out of
      // the regional candidate frontier without a per-city allowlist.
      linkPattern: new RegExp(`/${patrikaCity}-news/[^/?#]+-\\d+(?:$|\\?)`, "i"),
      titlePattern: null
    };
  }
  const divyaBhaskarCity = value.match(/divyabhaskar\.co\.in\/local\/gujarat\/([a-z][a-z-]*)\/?$/i)?.[1];
  if (divyaBhaskarCity) {
    return {
      language: "gu",
      script: "Gujarati",
      // Gujarati city desks prepend global promotion cards. City news URLs
      // are the only candidates allowed into the full-article frontier.
      linkPattern: new RegExp(`/local/gujarat/${divyaBhaskarCity}/news/[^/?#]+-\\d+\\.html(?:$|\\?)`, "i"),
      titlePattern: null
    };
  }
  if (/dinamani\.com\/tamilnadu\/?$/i.test(value)) {
    return {
      language: "ta",
      script: "Tamil",
      linkPattern: /\/tamilnadu\/20\d{2}\/[A-Za-z]{3}\/\d{1,2}\/[^/?#]+(?:$|\?)/i,
      titlePattern: null
    };
  }
  if (/dinamani\.com\/all-editions\/edition-chennai\/chennai\/?$/i.test(value)) {
    return {
      language: "ta",
      script: "Tamil",
      linkPattern: /\/all-editions\/edition-chennai\/chennai\/20\d{2}\/[A-Za-z]{3}\/\d{1,2}\/[^/?#]+(?:$|\?)/i,
      titlePattern: null
    };
  }
  const dinamalarDistrict = value.match(/dinamalar\.com\/news\/tamil-nadu-district-news-([a-z-]+)\/?$/i)?.[1];
  if (dinamalarDistrict) {
    return {
      language: "ta",
      script: "Tamil",
      // District surfaces contain global navigation and other district links.
      // Only same-district dated content URLs are eligible for article fetch.
      linkPattern: new RegExp(`/news/tamil-nadu-district-news-${dinamalarDistrict}/[^/?#]+/\\d+(?:$|\\?)`, "i"),
      titlePattern: null
    };
  }
  if (/dinamalar\.com\/news\/tamil-nadu-news\/?$/i.test(value)) {
    return {
      language: "ta",
      script: "Tamil",
      linkPattern: /\/news\/tamil-nadu-news\/[^/?#]+\/\d+(?:$|\?)/i,
      titlePattern: null
    };
  }
  const newIndianExpressCity = value.match(/newindianexpress\.com\/cities\/(hyderabad|chennai|bengaluru|kochi)\/?$/i)?.[1];
  if (newIndianExpressCity) {
    return {
      language: "en",
      script: "Latin",
      linkPattern: new RegExp(`/cities/${newIndianExpressCity}/20\\d{2}/[A-Za-z]{3}/\\d{1,2}/[^/?#]+(?:$|\\?)`, "i"),
      titlePattern: null
    };
  }
  if (/eisamay\.com\/topic\/kolkata-news/i.test(value)) {
    return {
      language: "bn",
      script: "Bengali",
      linkPattern: /\/west-bengal-news\/kolkata-news\/[^/]+\/\d+\.cms(?:$|\?)/i,
      // Ei Samay is a general native-language Kolkata surface. Keep the
      // discovery layer broad; the full-article relevance and positive gates
      // decide whether a story is suitable for Brokket.
      titlePattern: null
    };
  }
  if (/lokmat\.com\/real-estate\/?$/i.test(value)) {
    return {
      language: "mr",
      script: "Devanagari",
      linkPattern: /\/real-estate\/[^/]+-a-a\d+\/?(?:$|\?)/i,
      titlePattern: null
    };
  }
  const lokmatCity = value.match(/lokmat\.com\/(chhatrapati-sambhajinagar)\/?$/i)?.[1];
  if (lokmatCity) {
    return {
      language: "mr",
      script: "Devanagari",
      linkPattern: new RegExp(`/${lokmatCity}/[^/?#]+-a\\d+/?(?:$|\\?)`, "i"),
      titlePattern: null
    };
  }
  if (/gujaratsamachar\.com\/news\/business(?:-plus)?\/?$/i.test(value)) {
    return {
      language: "gu",
      script: "Gujarati",
      linkPattern: /\/news\/[^/]+\/[^/]+(?:-\d+)?(?:\.html)?(?:$|\?)/i,
      // Gujarat Samachar's business-plus page is not a property-only feed;
      // retain its native Gujarati articles and leave topic qualification to
      // the existing full-article gates.
      titlePattern: null
    };
  }
  if (/anandabazar\.com\/topic\/real-estate\/?$/i.test(value)) {
    return {
      language: "bn",
      script: "Bengali",
      // Anandabazar topic pages include category navigation before the story
      // list. A content id is the stable distinction between an article and
      // those navigation destinations.
      linkPattern: /\/cid\/\d+(?:$|\?)/i,
      titlePattern: null
    };
  }
  return null;
}

function isRegionalHtmlSource(sourceUrl = "") {
  return Boolean(regionalHtmlSourceConfig(sourceUrl));
}

async function fetchRegionalHtmlSource(sourceUrl, options = {}) {
  const config = regionalHtmlSourceConfig(sourceUrl);
  if (!config) return fetchPage(sourceUrl, options);

  const html = await fetchHtml(sourceUrl, options);
  const candidates = discoverRegionalHtmlCandidates(html, sourceUrl, config);
  const articles = await mapWithConcurrency(candidates.slice(0, getMaxItemsPerSource()), 6, async (candidate) => {
    const metadata = await fetchArticleMetadataWithTimeout(candidate.newsLink, candidate, options);
    const article = cleanArticleFields({
      ...candidate,
      ...metadata,
      nativeLanguageSource: true,
      language: config.language,
      languageScript: config.script,
      authoritativeContent: false,
      description: stripHtml(metadata.description || candidate.description),
      articleText: stripHtml(metadata.articleText || candidate.articleText || ""),
      thumbnailImage: absoluteUrl(metadata.thumbnailImage || candidate.thumbnailImage, candidate.newsLink),
      createdAt: metadata.publishedAt || candidate.publishedAt || ""
    });
    return { ...applyCityCode(article), id: stableId(article) };
  });

  return uniqueByDedupeIds(articles);
}

function discoverRegionalHtmlCandidates(html, sourceUrl, config = regionalHtmlSourceConfig(sourceUrl)) {
  if (!config) return [];
  const $ = cheerio.load(html);
  const seenLinks = new Set();
  const candidates = [];
  const candidateLimit = getMaxItemsPerSource();
  const publisher = getPublisherName(sourceUrl, $("title").text());
  const publisherLogo = pickFirst(
    absoluteUrl($("link[rel='icon']").attr("href"), sourceUrl),
    absoluteUrl($("link[rel='shortcut icon']").attr("href"), sourceUrl),
    getFallbackLogo(sourceUrl)
  );

  $("a[href]").each((_, element) => {
    if (candidates.length >= candidateLimit) return;
    const link = absoluteUrl($(element).attr("href"), sourceUrl);
    const title = stripHtml($(element).text())
      .replace(/\s*শেষ আপডেট:\s*[০-৯\d]{1,2}\s+[^\s]+\s+[০-৯\d]{4}\s+[০-৯\d:]+.*$/u, "")
      .replace(/\s+/g, " ")
      .trim();
    if (!link || seenLinks.has(link) || title.length < 18 || !config.linkPattern.test(link)) return;
    if (/\/live-blog(?:-|\/)/i.test(link)) return;
    if (config.titlePattern && !config.titlePattern.test(title)) return;
    try {
      if (new URL(link).hostname.replace(/^www\./, "") !== new URL(sourceUrl).hostname.replace(/^www\./, "")) return;
    } catch {
      return;
    }

    seenLinks.add(link);
    const listingText = stripHtml($(element).closest("article, li, div").text());
    const candidateThumbnail = getImageCandidate($, $(element).find("img").first());
    candidates.push({
      title,
      description: title,
      articleText: "",
      cityCode: "",
      isActive: true,
      newsLink: link,
      thumbnailImage: isRejectedImageCandidate(candidateThumbnail) ? "" : absoluteUrl(candidateThumbnail, sourceUrl),
      postedBy: publisher,
      postedByLogo: publisherLogo,
      publishedAt: extractPublishedAtFromText(`${title} ${listingText}`) || null,
      fetchedAt: new Date().toISOString()
    });
  });

  return candidates;
}

async function fetchManoramaNest(sourceUrl, options = {}) {
  const html = await fetchHtml(sourceUrl, options);
  const $ = cheerio.load(html);
  const seenLinks = new Set();
  const candidates = [];
  const candidateLimit = getMaxItemsPerSource();
  const publisher = getPublisherName(sourceUrl, $("title").text());
  const publisherLogo = pickFirst(
    absoluteUrl($("link[rel='icon']").attr("href"), sourceUrl),
    absoluteUrl($("link[rel='shortcut icon']").attr("href"), sourceUrl),
    getFallbackLogo(sourceUrl)
  );

  $("a[href*='/homestyle/nest/20']").each((_, element) => {
    if (candidates.length >= candidateLimit) return;
    const link = absoluteUrl($(element).attr("href"), sourceUrl);
    const title = stripHtml($(element).text());
    if (!link || seenLinks.has(link) || title.length < 18 || !/\/homestyle\/nest\/20\d{2}\/\d{2}\/[^/]+\.html(?:$|\?)/i.test(link)) {
      return;
    }

    seenLinks.add(link);
    const dateMatch = link.match(/\/homestyle\/nest\/(\d{4})\/(\d{2})\/(\d{2})\//i);
    const publishedAt = dateMatch
      ? new Date(Date.UTC(Number(dateMatch[1]), Number(dateMatch[2]) - 1, Number(dateMatch[3]), 12)).toISOString()
      : null;
    const fallback = {
      title,
      description: title,
      articleText: "",
      cityCode: "",
      isActive: true,
      newsLink: link,
      thumbnailImage: isRejectedImageCandidate(getImageCandidate($, $(element).find("img").first()))
        ? ""
        : absoluteUrl(getImageCandidate($, $(element).find("img").first()), sourceUrl),
      postedBy: publisher,
      postedByLogo: publisherLogo,
      publishedAt,
      fetchedAt: new Date().toISOString()
    };
    candidates.push(fallback);
  });

  if (candidates.length === 0) {
    const discoveredLinks = [...html.matchAll(/(?:href|data-href)=["']([^"']*\/homestyle\/nest\/20\d{2}\/\d{2}\/[^"']+\.html(?:\?[^"']*)?)["']/gi)]
      .map((match) => absoluteUrl(match[1], sourceUrl))
      .filter((link) => link && !seenLinks.has(link));
    for (const link of discoveredLinks) {
      if (candidates.length >= candidateLimit) break;
      const slug = new URL(link).pathname.split("/").pop()?.replace(/\.html$/i, "").replace(/[-_]+/g, " ") || "Malayalam real estate article";
      seenLinks.add(link);
      candidates.push({
        title: slug,
        description: slug,
        articleText: "",
        cityCode: "",
        isActive: true,
        newsLink: link,
        thumbnailImage: "",
        postedBy: publisher,
        postedByLogo: publisherLogo,
        publishedAt: (() => {
          const dateMatch = link.match(/\/homestyle\/nest\/(\d{4})\/(\d{2})\/(\d{2})\//i);
          return dateMatch
            ? new Date(Date.UTC(Number(dateMatch[1]), Number(dateMatch[2]) - 1, Number(dateMatch[3]), 12)).toISOString()
            : null;
        })(),
        fetchedAt: new Date().toISOString()
      });
    }
  }

  const articles = await Promise.all(candidates.slice(0, getMaxItemsPerSource()).map(async (candidate) => {
    const metadata = await fetchArticleMetadataWithTimeout(candidate.newsLink, candidate, options);
    const article = cleanArticleFields({
      ...candidate,
      ...metadata,
      authoritativeContent: true,
      nativeLanguageSource: true,
      language: "ml",
      languageScript: "Malayalam"
    });
    return { ...applyCityCode(article), id: stableId(article) };
  }));

  return uniqueByDedupeIds(articles);
}

async function fetchSource(sourceUrl, options = {}) {
  if (isManoramaNestSource(sourceUrl)) {
    return fetchManoramaNest(sourceUrl, options);
  }

  if (isRegionalHtmlSource(sourceUrl)) {
    return fetchRegionalHtmlSource(sourceUrl, options);
  }

  if (isUpReraPressReleaseSource(sourceUrl)) {
    return fetchUpReraPressReleases(sourceUrl, options);
  }

  if (isAuthorityListingSource(sourceUrl)) {
    return fetchAuthorityListings(sourceUrl, options);
  }

  if (isPressReleaseListingSource(sourceUrl)) {
    return fetchPressReleaseListings(sourceUrl, options);
  }

  if (isHsvpSource(sourceUrl)) {
    return fetchHsvpNotices(sourceUrl, options);
  }

  if (isBptpMediaSource(sourceUrl)) {
    return fetchBptpMedia(sourceUrl, options);
  }

  if (isOfficialDeveloperMediaSource(sourceUrl)) {
    return fetchOfficialDeveloperMedia(sourceUrl, options);
  }

  if (!isLikelyFeedUrl(sourceUrl)) {
    return fetchPage(sourceUrl, options);
  }

  try {
    return await fetchFeed(sourceUrl, options);
  } catch (error) {
    if (options.signal?.aborted) {
      throw error;
    }

    const fallbackPageUrl = getFeedFallbackPageUrl(sourceUrl);
    if (fallbackPageUrl) {
      console.log(`Feed parse failed for ${sourceUrl}; trying cleaned page ${fallbackPageUrl}. ${error.message}`);
      return fetchPage(fallbackPageUrl, options);
    }

    console.log(`Feed parse failed for ${sourceUrl}; trying page scrape. ${error.message}`);
    return fetchPage(sourceUrl, options);
  }
}

function uniqueByDedupeIds(articles) {
  const seenIds = new Set();

  return articles.filter((article) => {
    const dedupeIds = articleDedupeIds(article);

    if (dedupeIds.length === 0 || dedupeIds.some((id) => seenIds.has(id))) {
      return false;
    }

    for (const id of dedupeIds) {
      seenIds.add(id);
    }

    return true;
  });
}

function semanticEventTokens(article) {
  const text = `${getArticlePrimaryText(article)} ${getArticleBodyText(article)}`.toLowerCase();
  return new Set((text.match(/[a-z0-9]+/g) || []).filter((token) => token.length >= 4 && ![
    "real", "estate", "group", "project", "projects", "property", "properties", "develop", "development",
    "launch", "launched", "plans", "plan", "million", "crore", "lakh", "near", "india", "city", "new",
    "homes", "housing", "residential", "commercial", "luxury", "target", "targets"
  ].includes(token)));
}

function semanticEventNumbers(article) {
  const text = `${getArticlePrimaryText(article)} ${getArticleBodyText(article)}`.toLowerCase();
  return new Set((text.match(/\b\d+(?:\.\d+)?\b/g) || []).map((value) => Number(value)));
}

function isSameSemanticPropertyEvent(left, right) {
  if (!left?.cityCode || left.cityCode !== right?.cityCode) return false;
  const leftDate = new Date(left.publishedAt || 0).getTime();
  const rightDate = new Date(right.publishedAt || 0).getTime();
  if (!Number.isFinite(leftDate) || !Number.isFinite(rightDate) || Math.abs(leftDate - rightDate) > 14 * 24 * 60 * 60 * 1000) return false;
  const leftTokens = semanticEventTokens(left);
  const rightTokens = semanticEventTokens(right);
  const sharedTokens = [...leftTokens].filter((token) => rightTokens.has(token));
  const sharedNumbers = [...semanticEventNumbers(left)].filter((value) => semanticEventNumbers(right).has(value));
  return sharedNumbers.length > 0 && sharedTokens.some((token) => token.length >= 5);
}

function semanticWinnerRank(article) {
  const source = `${article.sourceName || ""} ${article.postedBy || ""}`.toLowerCase();
  const authoritativeSource = /(?:hindustan times|economic times|business standard|cnbc|moneycontrol|indian express|tribune)/i.test(source) ? 1 : 0;
  return [article.fullArticleRead === true ? 1 : 0, Number(article.decisionEvidence?.articleTextLength || article.articleText?.length || 0), authoritativeSource];
}

function uniqueBySemanticEvent(articles) {
  const winners = [];
  for (const article of articles) {
    const existingIndex = winners.findIndex((winner) => isSameSemanticPropertyEvent(winner, article));
    if (existingIndex < 0) {
      winners.push(article);
      continue;
    }
    const current = winners[existingIndex];
    const candidateRank = semanticWinnerRank(article);
    const currentRank = semanticWinnerRank(current);
    const better = candidateRank.some((value, index) => value !== currentRank[index]
      && value > currentRank[index]
      && candidateRank.slice(0, index).every((prior, priorIndex) => prior === currentRank[priorIndex]));
    if (better) winners[existingIndex] = article;
  }
  return winners;
}

function shouldDryRun() {
  return getBooleanEnv("DRY_RUN") || adminSettings.apiPushEnabled !== true;
}

function getReleaseMode() {
  const configured = String(env("RELEASE_MODE") || "").trim().toUpperCase();
  if (!configured) return getBooleanEnv("DRY_RUN") ? "DRY_RUN" : "PRODUCTION";
  if (!new Set(["DRY_RUN", "PRODUCTION"]).has(configured)) {
    throw new Error("RELEASE_MODE must be DRY_RUN or PRODUCTION.");
  }
  return configured;
}

function assertReleaseModeContract(releaseMode) {
  if (releaseMode === "DRY_RUN" && !getBooleanEnv("DRY_RUN")) {
    throw new Error("DRY_RUN_RELEASE_MODE_REQUIRES_DRY_RUN_TRUE");
  }
  if (releaseMode === "PRODUCTION" && getBooleanEnv("DRY_RUN")) {
    throw new Error("PRODUCTION_RELEASE_MODE_FORBIDS_DRY_RUN_TRUE");
  }
}

function assertProductionApiContract(releaseMode) {
  if (releaseMode !== "PRODUCTION") return;
  try {
    const publishUrl = new URL(getNewsApiUrl());
    const historyUrl = new URL(getNewsListApiUrl());
    if (publishUrl.protocol !== "https:" || historyUrl.protocol !== "https:") {
      throw new Error("Production API endpoints must use HTTPS.");
    }
  } catch {
    throw new Error("PRODUCTION_APP_API_URL_REQUIRED");
  }
}

function assertProductionHistoryAvailable(releaseMode, reconciliation) {
  if (releaseMode === "PRODUCTION" && reconciliation?.unavailable) {
    throw new Error(`PRODUCTION_HISTORY_RECONCILIATION_REQUIRED: ${reconciliation.error || "unknown history endpoint failure"}`);
  }
}

async function fetchSourceWithRetry(sourceUrl, timeoutMsOverride = getSourceTimeoutMs(), options = {}) {
  const maxAttempts = getSourceRetryAttempts();
  let lastError;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      throwIfSourceBudgetExhausted(options);
      const remainingMs = options.deadlineAt
        ? options.deadlineAt - Date.now()
        : timeoutMsOverride;
      if (remainingMs <= getSourceMinimumSafeStartWindowMs()) {
        throw createBudgetExhaustedError("source budget exhausted before attempt");
      }
      const attemptTimeoutMs = getSourceAttemptTimeoutMs(sourceUrl, remainingMs, timeoutMsOverride);
      return { articles: await fetchSourceWithTimeout(sourceUrl, attemptTimeoutMs, options), attempts: attempt };
    } catch (error) {
      lastError = error;
      if (error?.sourceStatus === "BUDGET_EXHAUSTED" || isSourceExecutionTimeout(error)) throw error;
      if (!isRetryableSourceError(error)) {
        throw Object.assign(error, { sourceAttempts: attempt });
      }
      if (attempt >= maxAttempts) {
        throw Object.assign(error, { sourceAttempts: attempt });
      }

      const delayMs = Math.min(attempt * 1500, 4000);
      console.warn(`Retrying source ${sourceUrl} after attempt ${attempt}/${maxAttempts}: ${error.message}`);
      await waitForSourceRetry(delayMs, options.signal);
    }
  }

  throw Object.assign(lastError || new Error("source fetch failed"), { sourceAttempts: maxAttempts });
}

async function fetchSourceWithRecovery(sourceUrl, options = {}) {
  const candidates = [sourceUrl, ...getSourceRecoveryAliases(sourceUrl)];
  let lastError;

  for (const candidate of candidates) {
    try {
      throwIfSourceBudgetExhausted(options);
      const remainingMs = options.deadlineAt
        ? options.deadlineAt - Date.now()
        : getSourceTimeoutMs();
      if (remainingMs <= getSourceMinimumSafeStartWindowMs()) {
        throw createBudgetExhaustedError("source budget exhausted before recovery attempt");
      }
      const result = await fetchSourceWithRetry(candidate, Math.min(getSourceTimeoutMs(), remainingMs), options);
      return {
        ...result,
        requestedSource: sourceUrl,
        fetchedSource: candidate,
        recovered: candidate !== sourceUrl
      };
    } catch (error) {
      lastError = error;
      if (error?.sourceStatus === "BUDGET_EXHAUSTED" || isSourceExecutionTimeout(error)) break;
      if (candidate !== candidates[candidates.length - 1]) {
        console.warn(`Source ${sourceUrl} failed at ${candidate}; trying official recovery URL.`);
      }
    }
  }

  throw Object.assign(lastError || new Error("source recovery failed"), {
    sourceAttempts: lastError?.sourceAttempts || getSourceRetryAttempts()
  });
}

async function pushArticle(article) {
  const apiUrl = getNewsApiUrl();
  const apiKey = env("APP_API_KEY");

  const headers = {
    "Content-Type": "application/json"
  };

  if (apiKey) {
    headers.Authorization = `Bearer ${apiKey}`;
  }

  const payload = toApiPayload(article);
  const response = await fetchWithTimeout(apiUrl, {
    method: "POST",
    headers,
    body: JSON.stringify(payload)
  }, 15000);

  const body = await readResponseBodyWithTimeout(response);

  if (!response.ok) {
    throw new Error(`API rejected "${article.title}" with ${response.status}: ${body}`);
  }

  return {
    status: response.status,
    body: body.slice(0, 500)
  };
}

async function fetchSourceBatch(sourceList, options = {}) {
  const settledResults = new Map();
  const sourceControllers = new Map();
  const workerRegistry = new Map();
  let workerSequence = 0;
  const lifecycleSnapshot = () => {
    let timedOutButNotSettled = 0;
    let abortedButNotCleaned = 0;
    for (const worker of workerRegistry.values()) {
      if (worker.state === "TIMED_OUT" || worker.state === "ABORT_REQUESTED" || worker.state === "ABORTING") timedOutButNotSettled += 1;
      if (worker.state === "ABORT_REQUESTED" || worker.state === "ABORTING") abortedButNotCleaned += 1;
    }
    return {
      activeSourceWorkers: [...workerRegistry.values()].filter((worker) => worker.state === "RUNNING").length,
      activeDetailWorkers: [...workerRegistry.values()].reduce((total, worker) => total + Number(worker.activeDetailTasks || 0), 0),
      timedOutButNotSettled,
      abortedButNotCleaned,
      registrySize: workerRegistry.size,
      currentSources: [...workerRegistry.values()].map((worker) => ({
        workerId: worker.workerId,
        sourceId: worker.sourceId,
        stage: worker.state,
        elapsedMs: Date.now() - new Date(worker.startedAt).getTime()
      }))
    };
  };
  const emitLifecycle = () => options.telemetry?.emit("WORKER_LIFECYCLE", { workerLifecycle: lifecycleSnapshot() });
  const boundedSettlement = async (promise, graceMs = 750) => {
    let timer;
    try {
      await Promise.race([
        promise.then(() => undefined, () => undefined),
        new Promise((resolve) => {
          timer = setTimeout(resolve, graceMs);
        })
      ]);
    } finally {
      clearTimeout(timer);
    }
  };
  const recordResult = async (source, result) => {
    if (options.streamResults === true && !result.error && Array.isArray(result.articles)) {
      const articles = result.articles;
      const streamed = {
        ...result,
        articleCount: articles.length,
        articleAttemptCount: articles.filter((article) => article.articleReadAttempted).length,
        readableArticleCount: articles.filter((article) => article.fullArticleRead === true).length,
        articles: []
      };
      await options.onSourceResult?.(articles, streamed);
      result = streamed;
    }
    settledResults.set(source, result);
    return result;
  };
  const batchPromise = mapWithConcurrency(sourceList, options.concurrency || getSourceConcurrency(), async (source) => {
    const telemetry = options.telemetry;
    const sourceId = sourceTelemetryId(source);
    const sourceHost = sourceTelemetryHost(source);
    const workerStartedAt = Date.now();
    const workerId = `source-${process.pid}-${++workerSequence}`;
    const sourceController = new AbortController();
    const worker = {
      workerId,
      sourceId,
      sourceUrl: source,
      state: "CREATED",
      startedAt: new Date(workerStartedAt).toISOString(),
      deadline: null,
      abortTime: null,
      settleTime: null,
      cleanupTime: null,
      activeDetailTasks: 0
    };
    workerRegistry.set(workerId, worker);
    sourceControllers.set(workerId, sourceController);
    await emitLifecycle();
    const cleanupWorker = async (terminalState = "SETTLED_FAILURE") => {
      worker.state = terminalState;
      worker.settleTime ||= new Date().toISOString();
      worker.cleanupTime = new Date().toISOString();
      workerRegistry.delete(workerId);
      sourceControllers.delete(workerId);
      await emitLifecycle();
    };
    let sourcePromise = Promise.resolve();
    const memoryAtWorkerStart = getMemorySnapshot();
    let operationStartedAt = null;
    let sourceDeadlineAt = null;
    await telemetry?.emit("SOURCE_START", { sourceId, sourceUrl: source, sourceHost, mode: options.mode || "normal", workerStartedAt });
    await telemetry?.emit("SOURCE_STAGE", { sourceId, sourceUrl: source, stage: "fetch", workerStartedAt });
    try {
      worker.state = "RUNNING";
      await emitLifecycle();
      throwIfSourceBudgetExhausted(options);
    } catch (error) {
      await cleanupWorker("SETTLED_TIMEOUT");
      await telemetry?.emit("SOURCE_TIMEOUT", {
        sourceId,
        sourceUrl: source,
        sourceHost,
        stage: "queue-boundary",
        timeoutType: "global-boundary-before-operation",
        elapsedMs: Date.now() - workerStartedAt,
        error: "source deferred at global boundary before operation",
        operationStarted: false,
        terminalStatus: "DEFERRED_BY_GLOBAL_BOUNDARY"
      });
      return recordResult(source, {
        source,
        status: "DEFERRED_BY_GLOBAL_BOUNDARY",
        error: "source deferred at global boundary before operation",
        attempts: 0,
        operationStarted: false,
        workerStartedAt,
        queueWaitMs: Date.now() - workerStartedAt
      });
    }

    const remainingMs = options.deadlineAt
      ? options.deadlineAt - Date.now()
      : getSourceTimeoutMs();
    if (remainingMs <= getSourceMinimumSafeStartWindowMs()) {
      await cleanupWorker("SETTLED_TIMEOUT");
      await telemetry?.emit("SOURCE_TIMEOUT", {
        sourceId,
        sourceUrl: source,
        sourceHost,
        stage: "queue-boundary",
        timeoutType: "global-boundary-before-operation",
        elapsedMs: Date.now() - workerStartedAt,
        error: "source deferred at global boundary before operation",
        operationStarted: false,
        terminalStatus: "DEFERRED_BY_GLOBAL_BOUNDARY"
      });
      return recordResult(source, {
        source,
        status: "DEFERRED_BY_GLOBAL_BOUNDARY",
        error: "source deferred at global boundary before operation",
        attempts: 0,
        operationStarted: false,
        workerStartedAt,
        queueWaitMs: Date.now() - workerStartedAt
      });
    }
    // Bound the entire recovery/retry chain, not just each individual
    // network attempt. A source with several aliases must not consume the
    // runtime budget through repeated 90-second attempts.
    operationStartedAt = Date.now();
    sourceDeadlineAt = Math.min(
      options.deadlineAt || Number.POSITIVE_INFINITY,
      operationStartedAt + getSourceTimeoutMs()
    );
    try {
      const sourceOptions = {
        ...options,
        sourceUrl: source,
        executionStarted: true,
        deadlineAt: sourceDeadlineAt,
        signal: typeof AbortSignal !== "undefined" && AbortSignal.any
          ? AbortSignal.any([options.signal, sourceController.signal].filter(Boolean))
          : sourceController.signal
      };
      worker.deadline = new Date(sourceDeadlineAt).toISOString();
      sourcePromise = fetchSourceWithRecovery(source, sourceOptions);
      sourcePromise.catch(() => {});
      let sourceDeadlineTimer;
      const sourceDeadlinePromise = new Promise((_, reject) => {
        sourceDeadlineTimer = setTimeout(() => {
          worker.state = "TIMED_OUT";
          worker.abortTime = new Date().toISOString();
          sourceController.abort();
          void emitLifecycle();
          reject(createSourceExecutionTimeoutError("source execution deadline reached before adapter settled"));
        }, Math.max(1, sourceDeadlineAt - Date.now()));
      });
      let result;
      try {
        result = await Promise.race([sourcePromise, sourceDeadlinePromise]);
      } finally {
        clearTimeout(sourceDeadlineTimer);
      }
      worker.state = "SETTLED_SUCCESS";
      worker.settleTime = new Date().toISOString();
      const memoryAfterDiscovery = getMemorySnapshot();
      const sourceCityCodes = getConfiguredSourceCityCodes(source);
      const articles = result.articles.map((article) => {
        const enrichedArticle = {
          ...article,
        sourceUrl: article.sourceUrl || source,
        sourceCityCodes,
        sourceMode: getRegionalSourceMode(source),
        regionalSource: isRegionalSource(source),
        ...(() => {
          const detected = detectArticleLanguage({ ...article, sourceUrl: article.sourceUrl || source });
          return {
            language: detected.language,
            languageScript: detected.script,
            languageConfidence: detected.confidence,
            languageDetectionMethod: detected.method
          };
        })(),
        sourceTrace: {
          configuredUrl: source,
          actualFetchedUrl: result.fetchedSource || source,
          fetchedSource: result.fetchedSource || source,
          attempts: result.attempts,
          recovered: result.recovered === true,
          fetchResult: "success",
          fetchDurationMs: Date.now() - operationStartedAt,
          workerWaitMs: operationStartedAt - workerStartedAt,
          operationStartedAt,
          sourceType: isLikelyFeedUrl(source) ? "RSS_OR_ATOM" : "HTML_OR_SPECIALIZED"
        }
        };
        // Adapters may calculate geo before the selected source's city scope
        // is attached. Re-evaluate after enrichment so a vetted city surface
        // can safely supply its configured fallback only when article-level
        // geography is absent.
        return applyCityCode(enrichedArticle);
      });
      const recoveryLabel = result.recovered ? ` via ${result.fetchedSource}` : "";
      const memoryAfterArticleExtraction = getMemorySnapshot();
      await telemetry?.emit("SOURCE_MEMORY", {
        sourceId,
        sourceUrl: source,
        sourceHost,
        stage: "article-extraction",
        adapter: isLikelyFeedUrl(source) ? "RSS_OR_ATOM" : "HTML_OR_SPECIALIZED",
        articleCount: articles.length,
        memoryAtWorkerStart,
        memoryAfterDiscovery,
        memoryAfterArticleExtraction
      });
      console.log(`Fetched ${result.articles.length} items from ${source}${recoveryLabel} in ${formatDuration(Date.now() - operationStartedAt)} (attempts: ${result.attempts})`);
      await telemetry?.emit("SOURCE_END", {
        sourceId,
        sourceUrl: source,
        sourceHost,
        status: articles.length ? "COMPLETED" : "COMPLETED_NO_CANDIDATE",
        stage: "article-extraction",
        elapsedMs: Date.now() - operationStartedAt,
        workerWaitMs: operationStartedAt - workerStartedAt,
        operationStarted: true,
        linksDiscovered: articles.length,
        articlesAttempted: articles.filter((article) => article.articleReadAttempted).length,
        articlesReadable: articles.filter((article) => article.fullArticleRead === true).length,
        fresh: articles.filter((article) => article.publishedAt).length,
        geoValid: articles.filter((article) => article.cityCode).length,
        candidates: articles.length
      });
      return recordResult(source, { source, status: articles.length ? "SUCCESS_PRODUCTIVE" : "SUCCESS_NO_CANDIDATE", articles, attempts: result.attempts, fetchedSource: result.fetchedSource, recovered: result.recovered, operationStarted: true, workerStartedAt, operationStartedAt, workerWaitMs: operationStartedAt - workerStartedAt });
    } catch (error) {
      if (worker.state === "RUNNING") {
        worker.state = "ABORT_REQUESTED";
        worker.abortTime = new Date().toISOString();
        sourceController.abort();
        await emitLifecycle();
      }
      worker.state = worker.state === "TIMED_OUT" ? "ABORTING" : worker.state;
      await boundedSettlement(sourcePromise, 750);
      worker.state = /timed?\s*out|timeout|deadline|aborted/i.test(error?.message || "")
        ? "SETTLED_TIMEOUT"
        : "SETTLED_FAILURE";
      worker.settleTime = new Date().toISOString();
      const elapsedMs = Date.now() - (operationStartedAt || workerStartedAt);
      const sourceDeadlineExpired = sourceDeadlineAt <= Date.now() &&
        (!options.deadlineAt || sourceDeadlineAt < options.deadlineAt);
      const timeout = error?.sourceStatus === "BUDGET_EXHAUSTED" || sourceDeadlineExpired || /timed?\s*out|timeout|deadline|aborted/i.test(error.message || "");
      const terminalStatus = timeout
        ? (operationStartedAt ? "SOURCE_TIMEOUT_AFTER_EXECUTION" : "DEFERRED_BY_GLOBAL_BOUNDARY")
        : (error.sourceStatus || "TRANSPORT_FAILURE");
      await telemetry?.emit(timeout ? "SOURCE_TIMEOUT" : "SOURCE_FAIL", {
        sourceId,
        sourceUrl: source,
        sourceHost,
        status: timeout ? "TIMEOUT_ACCOUNTED" : "FAILED_ACCOUNTED",
        stage: "fetch",
        elapsedMs,
        timeoutType: timeout ? (operationStartedAt ? "source-timeout-after-operation" : "global-boundary-before-operation") : undefined,
        error: error.message,
        failureClass: terminalStatus,
        operationStarted: Boolean(operationStartedAt),
        workerWaitMs: operationStartedAt ? operationStartedAt - workerStartedAt : Date.now() - workerStartedAt
      });
      console.error(`Failed to fetch ${source}: ${error.message}`);
      const terminalError = timeout
        ? `source operation timed out after execution: ${String(error.message || "timeout").replace(/source budget exhausted before operation/gi, "operation deadline reached")}`
        : error.message;
      return recordResult(source, {
        source,
        status: terminalStatus,
        error: terminalError,
        attempts: error.sourceAttempts || getSourceRetryAttempts(),
        operationStarted: Boolean(operationStartedAt),
        workerStartedAt,
        operationStartedAt,
        workerWaitMs: operationStartedAt ? operationStartedAt - workerStartedAt : Date.now() - workerStartedAt
      });
    } finally {
      await cleanupWorker("CLEANED");
    }
  });

  // A source adapter can fail to settle even after its network signal is
  // aborted (for example, a third-party parser or child process). Keep the
  // scheduler itself bounded as well as each individual source. Pending
  // adapter work is deliberately left without article/push side effects; the
  // caller records these sources as budget-exhausted and resumes from the
  // persisted shard checkpoint.
  if (!options.deadlineAt) return batchPromise;
  const remainingMs = options.deadlineAt - Date.now();
  if (remainingMs <= 0) {
    return sourceList.map((source) => settledResults.get(source) || { source, status: "DEFERRED_BY_GLOBAL_BOUNDARY", error: "source deferred at global boundary before operation", attempts: 0, operationStarted: false });
  }
  let deadlineTimer;
  const deadlinePromise = new Promise((resolve) => {
    deadlineTimer = setTimeout(async () => {
      for (const controller of sourceControllers.values()) controller.abort();
      await new Promise((settle) => setTimeout(settle, 750));
      resolve(sourceList.map((source) => settledResults.get(source) || {
        source,
        status: "DEFERRED_BY_GLOBAL_BOUNDARY",
        error: "source deferred at global boundary before operation",
        attempts: 0,
        operationStarted: false
      }));
    }, remainingMs);
  });
  batchPromise.catch(() => {});
  try {
    const results = await Promise.race([batchPromise, deadlinePromise]);
    if (results.some((result) => result.status === "DEFERRED_BY_GLOBAL_BOUNDARY")) {
      await Promise.all(results
        .filter((result) => result.status === "DEFERRED_BY_GLOBAL_BOUNDARY")
        .map((result) => options.telemetry?.emit("SOURCE_TIMEOUT", {
          sourceId: sourceTelemetryId(result.source),
          sourceUrl: result.source,
          sourceHost: sourceTelemetryHost(result.source),
          status: "DEFERRED_BY_GLOBAL_BOUNDARY",
          stage: "batch-deadline",
          elapsedMs: 0,
          timeoutType: "batch-deadline",
          error: result.error,
          operationStarted: false,
          terminalStatus: "DEFERRED_BY_GLOBAL_BOUNDARY"
        })));
    }
    return results;
  } finally {
    clearTimeout(deadlineTimer);
  }
}

export async function prepareResumableSourceCycle(sourceUrls) {
  const statePath = path.join(stateDir, "source-monitor-checkpoint.json");
  const snapshotPath = path.join(stateDir, "source-monitor-cycle.json");
  const cycleId = env("SOURCE_CYCLE_ID", `source-cycle-${new Date().toISOString().replace(/[:.]/g, "-")}`);
  const shardSize = getPositiveIntegerEnv("SOURCE_SHARD_SIZE", 50);
  const configuredSnapshot = buildCycleSnapshot(sourceUrls.map((url) => ({ url })), cycleId);
  const savedSnapshot = await readJson(snapshotPath, null);
  const savedState = await readJson(statePath, createSchedulerState());
  savedState.restingEnabled = getBooleanEnv("SOURCE_RESTING_ENABLED", false);
  const sameUniverse = savedSnapshot?.universeFingerprint === configuredSnapshot.universeFingerprint &&
    savedSnapshot?.sources?.length === configuredSnapshot.sources.length &&
    savedSnapshot.sources.every((source, index) => source.sourceId === configuredSnapshot.sources[index]?.sourceId);
  const previousCycleIncomplete = savedSnapshot &&
    savedState.activeCycle?.cycleId === savedSnapshot.cycleId &&
    // Sources waking from rest join the next full cycle. Without this check a
    // finished cycle would reopen and a whole run would visit only those.
    !savedState.activeCycle.finishedAt &&
    getPendingSources(savedState, savedSnapshot).length > 0;
  // A date boundary or source-list maintenance must never discard the tail
  // of an unfinished universe. Retain the cycle identity and let the
  // scheduler migrate completed source IDs into the updated snapshot.
  let snapshot = previousCycleIncomplete
    ? (sameUniverse ? savedSnapshot : { ...configuredSnapshot, cycleId: savedSnapshot.cycleId, createdAt: savedSnapshot.createdAt })
    : configuredSnapshot;
  const finishedCycle = !previousCycleIncomplete && savedState.activeCycle?.completedSourceIds?.length ? savedState.activeCycle : null;
  if (finishedCycle) {
    savedState.completedCycles = [...(savedState.completedCycles || []), {
      cycleId: finishedCycle.cycleId,
      completedAt: finishedCycle.lastCheckpointAt || new Date().toISOString(),
      sources: finishedCycle.completedSourceIds.length
    }].slice(-12);
    // A fixed SOURCE_CYCLE_ID must still yield a fresh cycle once finished.
    if (finishedCycle.cycleId === cycleId) snapshot = { ...configuredSnapshot, cycleId: `${cycleId}-${Date.now()}` };
  }
  const state = startOrResumeCycle(savedState, snapshot);
  state.shardSize = shardSize;
  await writeJsonAtomic(snapshotPath, snapshot);
  await writeJsonAtomic(statePath, state);
  return { statePath, snapshotPath, snapshot, state, shardSize };
}

// A source whose every article page is refused or empty cannot publish, even
// though its listing loads. Treat it as failing so it is retried less often.
function hasOnlyUnreadableArticles(articles = []) {
  return Array.isArray(articles) && articles.length >= 3 && articles.every((article) =>
    article.articleReadAttempted === true && article.fullArticleRead !== true &&
    article.officialDocumentRead !== true && article.authoritativeContent !== true);
}

async function checkpointResumableSourceShard(context, shard, sourceResults) {
  const outcomes = sourceResults.map((result) => ({
    source: { url: result.source },
    // Fetch adapters may normalize a trailing slash or URL casing. Resolve the
    // checkpoint identity by normalized URL so a completed source can never
    // create a state.sources.undefined record.
    sourceId: shard.sources.find((source) => normalizeSourceUrl(source.url) === normalizeSourceUrl(result.source))?.sourceId,
    status: hasOnlyUnreadableArticles(result.articles) ? "ARTICLES_UNREADABLE" : result.status || (result.error ? (/timed?\s*out|timeout/i.test(result.error) ? "TIMEOUT" : "TRANSPORT_FAILURE") : result.articles.length ? "SUCCESS_NO_CANDIDATE" : "NO_DISCOVERY"),
    failureReason: result.error || ""
  })).filter((outcome) => outcome.sourceId);
  completeShard(context.state, shard, outcomes);
  if (getPendingSources(context.state, context.snapshot).length === 0) {
    context.state.activeCycle.finishedAt = new Date().toISOString();
  }
  await writeJsonAtomic(context.statePath, context.state);
  return outcomes;
}

async function readCycleSourceResults(cycleId) {
  const saved = await readJson(sourceResultsPath, { version: 1, cycles: {} });
  const cycle = saved?.cycles?.[cycleId];
  if (!cycle?.sources || typeof cycle.sources !== "object") return new Map();
  return new Map(Object.entries(cycle.sources));
}

async function persistCycleSourceResults(cycleId, sourceResults, context) {
  const saved = await readJson(sourceResultsPath, { version: 1, cycles: {} });
  const cycles = { ...(saved?.cycles || {}) };
  cycles[cycleId] = {
    updatedAt: new Date().toISOString(),
    sources: Object.fromEntries(sourceResults.entries())
  };
  const retainedCycleIds = Object.keys(cycles).sort().slice(-3);
  await writeJsonAtomic(sourceResultsPath, {
    version: 1,
    cycles: Object.fromEntries(retainedCycleIds.map((id) => [id, cycles[id]]))
  });

  const progress = cycleProgress(context.state, context.snapshot);
  await writeJsonAtomic(path.join(runReportsDir, `news-cycle-${cycleId}-partial.json`), {
    version: 1,
    status: progress.remainingThisCycle === 0 ? "COMPLETE" : "PARTIAL_RESUMABLE",
    generatedAt: new Date().toISOString(),
    cycleId,
    universeFingerprint: context.snapshot.universeFingerprint,
    selectedSources: context.snapshot.sources.length,
    accountedSources: progress.attemptedThisCycle,
    pendingSources: progress.remainingThisCycle,
    sourceResults: Object.fromEntries(sourceResults.entries()),
    note: "Cycle-scoped source/article evidence; publication decisions are written by the normal run report after filtering."
  });
}

function failedRuleCount(reasons) {
  return reasons.filter((reason) => !reason.startsWith("review:")).length;
}

async function getAiVerdict(article) {
  const apiKey = env("ANTHROPIC_API_KEY");
  if (!apiKey) return { publish: true };
  const cacheKey = `ai|${normalizeArticleUrlForDedupe(article.newsLink)}|${article.cityCode}`;
  const saved = articleCache.get(cacheKey);
  if (saved) return saved;
  const verdict = await reviewWithAi(article, { apiKey });
  // Longer than the 20-day news window, so no article is paid for twice.
  if (verdict.checked) articleCache.set(cacheKey, verdict, 24 * 21);
  else console.warn(`AI check unavailable, normal rules used: ${verdict.error}`);
  return verdict;
}

async function main() {
  await loadDotEnv();

  const allSelectedSources = getSourceUrls().filter(isAllowedSource);
  const runMode = getRunMode();
  const releaseMode = getReleaseMode();
  assertReleaseModeContract(releaseMode);
  assertProductionApiContract(releaseMode);
  const backfillDateRange = getBackfillDateRange();
  assertRunModeContract(runMode, backfillDateRange);
  const backfillMode = runMode === RUN_MODE.BACKFILL;
  const currentFreshnessRange = backfillMode ? { from: null, to: null } : getCurrentNewsFreshnessRange();
  const activeDateRange = backfillMode ? backfillDateRange : currentFreshnessRange;
  const useResumableScheduler = getBooleanEnv("USE_RESUMABLE_SOURCE_SCHEDULER", false);
  let selectedSources = useResumableScheduler ? [] : applySourceBatch(allSelectedSources);
  let resumableContext = null;
  let schedulerLock = null;
  const extraArticleUrls = [...new Set(getExtraArticleUrls())].filter(isAllowedExtraArticleUrl);
  const maxItems = getMaxItemsPerRun();
  sharedPublicationLedger = await loadPublicationLedger({
    ledgerPath: publicationLedgerPath,
    seedPath: publicationLedgerSeedPath
  });
  console.log(`Shared publication ledger loaded: ${sharedPublicationLedger.entries.length} identities.`);
  const sentIds = await readSentIds();
  const reconciliation = await reconcileRemoteSentIds();
  if (reconciliation.ids) {
    for (const id of reconciliation.ids) sentIds.add(id);
    console.log(`Remote API reconciliation loaded ${reconciliation.fetched} existing article keys from ${reconciliation.pages} page(s).`);
  }
  if (reconciliation.unavailable) {
    assertProductionHistoryAvailable(releaseMode, reconciliation);
    console.warn(`Remote history reconciliation unavailable; continuing with shared publication ledger: ${reconciliation.error}`);
  }
  const resendBackfill = backfillMode && getBooleanEnv("RESEND_BACKFILL");
  const filterSentIds = resendBackfill ? new Set() : sentIds;
  const skipTitleSet = getSkipTitleSet();
  const targetCityCodeFilter = getTargetCityCodeFilter();
  const buildVersion = getBuildVersion();
  const commitSha = getCommitSha();
  const sourceStrategy = getSourceStrategyName();
  const allArticles = [];
  const fetchedSources = [];
  const failedSources = [];
  const postedArticles = [];
  const pushFailures = [];
  const dryRunCandidates = [];
  let apiPostAttempts = 0;
  const streamingBackfill = backfillMode && getBooleanEnv("BACKFILL_EXHAUSTIVE");
  const backfillTerminalStream = streamingBackfill ? createBackfillTerminalStream() : null;
  const streamedRejectionReasons = new Map();
  const streamedCandidateArticles = new Map();
  const streamArticleKey = backfillStreamArticleKey;
  const consumeBackfillArticles = async (articles) => {
    if (!streamingBackfill) {
      allArticles.push(...articles);
      return;
    }
    let processed = 0;
    for (const sourceArticle of articles) {
      const expanded = expandCityArticles(sourceArticle)
        .filter((article) => targetCityCodeFilter.size === 0 || targetCityCodeFilter.has(article.cityCode));
      for (const article of expanded) {
        if (!isWithinBackfillDateRange(article, backfillDateRange)) continue;
        const reasons = shouldSkipTitle(article, skipTitleSet)
          ? ["manual skip: title already reposted"]
          : getFastRejectionReasons(article, filterSentIds, skipTitleSet);
        const decision = reasons.length ? "TERMINAL_REJECT" : "WOULD_PUBLISH";
        const record = backfillTerminalStream.append(article, reasons, decision);
        const key = streamArticleKey(article);
        if (record) streamedRejectionReasons.set(key, reasons);
        if (!reasons.length && !streamedCandidateArticles.has(key)) streamedCandidateArticles.set(key, article);
        processed += 1;
        if (processed % getBackfillDetailBatchLimit() === 0) {
          await new Promise((resolve) => setImmediate(resolve));
        }
      }
    }
  };
  const runTelemetry = createRunTelemetry({
    mode: shouldDryRun() ? "dry-run" : "live",
    commitSha,
    allowedSources: allSelectedSources.length,
    selectedSources: useResumableScheduler ? allSelectedSources.length : selectedSources.length
  });
  await runTelemetry.emit("RUN_STAGE", { stage: "initialization", selectedSources: selectedSources.length || allSelectedSources.length });

  if (isNoidaCityEnabled() && !getBooleanEnv("DRY_RUN") && !getBooleanEnv("ALLOW_NOIDA_API")) {
    throw new Error("Noida city mode is local-only for now. Set DRY_RUN=true, or set ALLOW_NOIDA_API=true after the API supports cityCode=noida.");
  }

  if (isNoidaCityEnabled()) {
    console.log("Noida city mode enabled: using Uttar Pradesh - Noida filters and opt-in sources.");
  }

  console.log(`Build version: ${buildVersion}${commitSha ? ` (${commitSha.slice(0, 7)})` : ""}.`);
  console.log(
    `Source strategy: ${sourceStrategy}. Processing ${selectedSources.length}/${allSelectedSources.length} allowed sources.`
  );

  if (selectedSources.length !== allSelectedSources.length) {
    console.log(`Source batch: processing ${selectedSources.length} of ${allSelectedSources.length} allowed sources.`);
  }

  if (backfillMode && (backfillDateRange.from || backfillDateRange.to)) {
    console.log(
      `Backfill date window: ${backfillDateRange.from?.toISOString() || "beginning"} to ${
        backfillDateRange.to?.toISOString() || "now"
      }`
    );
  } else if (!backfillMode) {
    console.log(
      `Current-news freshness window: ${currentFreshnessRange.from.toISOString()} to ${currentFreshnessRange.to.toISOString()}`
    );
  }

  if (resendBackfill) {
    console.log("Backfill resend mode: ignoring sent-news dedupe while selecting articles.");
  }

  if (skipTitleSet.size > 0) {
    console.log(`Manual skip-title list: ${skipTitleSet.size} titles.`);
  }

  if (extraArticleUrls.length > 0) {
    console.log(`Extra direct article URLs: ${extraArticleUrls.length}.`);
  }

  if (targetCityCodeFilter.size > 0) {
    console.log(`Target city filter: ${[...targetCityCodeFilter].join(", ")}.`);
  }

  const fetchStartedAt = Date.now();
  let sourceResults = [];
  if (useResumableScheduler) {
    schedulerLock = await acquireSchedulerLock(path.join(stateDir, "source-monitor.lock"), `${process.pid}-${Date.now()}`, 15 * 60 * 1000);
    if (!schedulerLock.acquired) throw new Error("Resumable source scheduler is already owned by another ingestion worker.");
    resumableContext = await prepareResumableSourceCycle(allSelectedSources);
    const cycleId = resumableContext.state.activeCycle?.cycleId || resumableContext.snapshot.cycleId;
    const persistedSourceResults = await readCycleSourceResults(cycleId);
    const activeSourceIds = new Set(resumableContext.snapshot.sources.map((source) => source.sourceId));
    // Retained reports may include a source later removed from configuration.
    // Keep the progress map aligned with the migrated active universe.
    const sourceResultsById = new Map([...persistedSourceResults].filter(([sourceId]) => activeSourceIds.has(sourceId)));
    const runtimeBudgetMs = getPositiveIntegerEnv("SOURCE_RUNTIME_BUDGET_MS", 42 * 60 * 1000);
    const maxShards = getPositiveIntegerEnv("SOURCE_MAX_SHARDS_PER_RUN", 12);
    const cleanupReserveMs = getSourceCleanupReserveMs();
    const fetchDeadlineAt = fetchStartedAt + runtimeBudgetMs;
    const globalBudgetController = new AbortController();
    const globalBudgetTimer = setTimeout(() => {
      globalBudgetController.abort();
    }, Math.max(0, fetchDeadlineAt - Date.now()));
    globalBudgetTimer.unref?.();
    let budgetStopped = false;
    console.log(`Resumable source scheduler enabled: shard size ${resumableContext.shardSize}, runtime budget ${formatDuration(runtimeBudgetMs)}, cleanup reserve ${formatDuration(cleanupReserveMs)}.`);
    try {
      while (sourceResults.length < allSelectedSources.length && !globalBudgetController.signal.aborted) {
        const shard = selectShard(
          resumableContext.state,
          resumableContext.snapshot,
          resumableContext.shardSize,
          getResumableSourcePriorityUrls(allSelectedSources)
        );
        if (!shard || sourceResults.length >= maxShards * resumableContext.shardSize) break;
        if (fetchDeadlineAt - Date.now() <= getSourceMinimumSafeStartWindowMs()) {
          budgetStopped = true;
          break;
        }
        const batchSources = shard.sources.map((source) => source.url);
        const batchResults = await fetchSourceBatch(batchSources, {
          deadlineAt: fetchDeadlineAt,
          signal: globalBudgetController.signal,
          telemetry: runTelemetry,
          mode: backfillMode ? "backfill" : "normal-current-news",
          concurrency: backfillMode ? getBackfillSourceConcurrency() : getSourceConcurrency()
        });
        const startedResults = batchResults.filter((result) => result.status !== "DEFERRED_BY_GLOBAL_BOUNDARY");
        await checkpointResumableSourceShard(resumableContext, shard, startedResults);
        for (const result of startedResults) {
          const sourceId = shard.sources.find((source) => normalizeSourceUrl(source.url) === normalizeSourceUrl(result.source))?.sourceId;
          if (sourceId) sourceResultsById.set(sourceId, result);
        }
        await persistCycleSourceResults(cycleId, sourceResultsById, resumableContext);
        selectedSources = allSelectedSources;
        sourceResults = [...sourceResultsById.values()];
        if (startedResults.length < batchResults.length || Date.now() >= fetchDeadlineAt - cleanupReserveMs) {
          budgetStopped = true;
          break;
        }
      }
    } finally {
      if (resumableContext?.state) {
        await writeJsonAtomic(resumableContext.statePath, resumableContext.state);
      }
      clearTimeout(globalBudgetTimer);
      await releaseSchedulerLock(path.join(stateDir, "source-monitor.lock"), schedulerLock.lock.owner);
      schedulerLock = null;
    }
    if (budgetStopped) console.log("Source scheduler stopped at the hard deadline; checkpoint is resumable.");

    // Resumable backfill jobs persist source results between process runs. Rehydrate
    // those results into the terminal article stream before qualification so a job
    // boundary cannot account for sources while silently dropping their content.
    if (streamingBackfill) {
      for (const result of sourceResults) {
        if (result.error || !Array.isArray(result.articles) || result.articles.length === 0) continue;
        await consumeBackfillArticles(result.articles);
      }
    }
  } else {
    const sourceConcurrency = hasBackfillDateRange(backfillDateRange)
      ? getBackfillSourceConcurrency()
      : getSourceConcurrency();
    console.log(`Fetching ${selectedSources.length} sources with ${sourceConcurrency} parallel source workers and ${formatDuration(getSourceTimeoutMs())} max per source.`);
    sourceResults = await fetchSourceBatch(selectedSources, {
      telemetry: runTelemetry,
      mode: "normal-current-news",
      concurrency: sourceConcurrency,
      streamResults: hasBackfillDateRange(backfillDateRange),
      onSourceResult: hasBackfillDateRange(backfillDateRange)
        ? (articles) => consumeBackfillArticles(articles)
        : undefined
    });
  }
  articleCache.save();
  console.log(`Article cache: ${articleCache.stats.hits} reused, ${articleCache.stats.misses} downloaded.`);
  if (resumableContext) {
    console.log(`Source health: ${cycleProgress(resumableContext.state, resumableContext.snapshot).restingSources} failing or empty sources resting until their next check.`);
  }
  await runTelemetry.emit("RUN_STAGE", { stage: "source-fetch-complete", completedSources: sourceResults.length });

  const sourceHealth = sourceResults.map((result) => ({
    source: result.source,
    status: result.error ? "failed" : "ok",
    terminalStatus: result.status || (result.error ? "TRANSPORT_FAILURE" : "SUCCESS_NO_CANDIDATE"),
    count: result.error ? 0 : Number(result.articleCount ?? result.articles.length),
    attempts: result.attempts || 1,
    error: result.error || "",
    failureClass: result.error ? (result.status || "TRANSPORT_FAILURE") : "",
    fetchedSource: result.fetchedSource || result.source,
    recovered: result.recovered === true,
    operationStarted: result.operationStarted === true,
    workerWaitMs: result.workerWaitMs || 0,
    operationStartedAt: result.operationStartedAt || null
  }));

  for (const result of sourceResults) {
    if (result.error) {
      failedSources.push({ source: result.source, error: result.error, attempts: result.attempts || 1 });
      continue;
    }
    if (!hasBackfillDateRange(backfillDateRange)) allArticles.push(...result.articles);
    fetchedSources.push({ source: result.source, count: Number(result.articleCount ?? result.articles.length), attempts: result.attempts || 1 });
  }
  console.log(`Source fetch phase completed in ${formatDuration(Date.now() - fetchStartedAt)}.`);
  for (const articleUrl of extraArticleUrls) {
    try {
      const article = await fetchDirectArticle(articleUrl);
      await consumeBackfillArticles([article]);
      fetchedSources.push({ source: articleUrl, count: 1, direct: true });
      console.log(`Fetched direct article: ${article.title || articleUrl}`);
    } catch (error) {
      failedSources.push({ source: articleUrl, error: error.message, direct: true });
      console.error(`Failed to fetch direct article ${articleUrl}: ${error.message}`);
    }
  }

  // An approved story may have dropped off its source page since; fetch it directly.
  if (!hasBackfillDateRange(backfillDateRange)) {
    const known = new Set(allArticles.map((article) => decisionUrlKey(article.newsLink)));
    const recent = editor.approved.filter((item) => Date.now() - Date.parse(item.at) < 3 * 86_400_000);
    for (const { url } of recent) {
      if (known.has(decisionUrlKey(url)) || !isAllowedExtraArticleUrl(url)) continue;
      known.add(decisionUrlKey(url));
      try {
        allArticles.push(await fetchDirectArticle(url));
      } catch (error) {
        console.error(`Failed to fetch approved article ${url}: ${error.message}`);
      }
    }
  }

  const filterStartedAt = Date.now();
  await runTelemetry.emit("RUN_STAGE", { stage: "filtering" });
  const expandedAllArticles = streamingBackfill
    ? backfillTerminalStream.readRecords()
    : allArticles
      .flatMap((article) => expandWithEditorDecisions(article))
      .filter((article) => targetCityCodeFilter.size === 0 || targetCityCodeFilter.has(article.cityCode));
  console.log(`Expanded ${streamingBackfill ? expandedAllArticles.length : allArticles.length} fetched articles to ${expandedAllArticles.length} city articles in ${formatDuration(Date.now() - filterStartedAt)}.`);
  if (backfillMode) {
    logDateExcludedPublishableArticles(expandedAllArticles, backfillDateRange, filterSentIds, skipTitleSet);
  }

  const expandedArticles = expandedAllArticles.filter((article) =>
    isWithinBackfillDateRange(article, activeDateRange)
  );
  console.log(`Date window kept ${expandedArticles.length} articles in ${formatDuration(Date.now() - filterStartedAt)}.`);

  const rejectionReasonCache = new Map();
  const getCachedRejectionReasons = (article) => {
    const key = articleReportKey(article);
    if (!rejectionReasonCache.has(key)) {
      rejectionReasonCache.set(
        key,
        streamedRejectionReasons.get(streamArticleKey(article)) || (getBooleanEnv("DETAILED_REJECTION_REASONS", false)
          ? shouldSkipTitle(article, skipTitleSet)
            ? ["manual skip: title already reposted"]
            : getRejectionReasons(article, filterSentIds)
          : getFastRejectionReasons(article, filterSentIds, skipTitleSet)
        )
      );
    }
    return rejectionReasonCache.get(key);
  };

  const uniqueArticles = uniqueBySemanticEvent(uniqueByDedupeIds(
    expandedArticles
    .filter((article) => getCachedRejectionReasons(article).length === 0)
    .sort((a, b) => {
      const priorityDifference = articlePriority(a) - articlePriority(b);

      if (priorityDifference !== 0) {
        return priorityDifference;
      }

      return new Date(b.publishedAt || 0) - new Date(a.publishedAt || 0);
    })
  )).map((article) => streamedCandidateArticles.get(streamArticleKey(article)) || article).slice(0, maxItems);
  const articlesToPush = [...uniqueArticles].sort((a, b) => {
    const priorityDifference = articlePriority(b) - articlePriority(a);

    if (priorityDifference !== 0) {
      return priorityDifference;
    }

    return new Date(a.publishedAt || 0) - new Date(b.publishedAt || 0);
  });
  const rejectionCounts = new Map();

  for (const article of expandedArticles) {
    const reasons = getCachedRejectionReasons(article);

    for (const reason of reasons) {
      rejectionCounts.set(reason, (rejectionCounts.get(reason) || 0) + 1);
    }
  }

  const runAnalytics = buildRunAnalytics(expandedArticles, articlesToPush, postedArticles, skipTitleSet, filterSentIds, getCachedRejectionReasons);
  const regionalMetrics = buildRegionalMetrics(expandedArticles, getCachedRejectionReasons);
  regionalMetrics.configured = allSelectedSources
    .filter(isRegionalSource)
    .reduce((counts, source) => {
      const mode = getRegionalSourceMode(source);
      counts[mode] = (counts[mode] || 0) + 1;
      return counts;
    }, { AUTO_PUBLISH: 0, ACTIVE_FOR_REVIEW: 0, OFF: 0 });
  regionalMetrics.attempted = sourceResults.filter((result) => isRegionalSource(result.source)).length;
  regionalMetrics.linksDiscovered = sourceResults
    .filter((result) => isRegionalSource(result.source))
    .reduce((sum, result) => sum + Number(result.articleCount ?? result.articles?.length ?? 0), 0);
  regionalMetrics.published = postedArticles.filter((article) => article.trace?.regionalSource === true).length;
  console.log(`Filtering phase completed in ${formatDuration(Date.now() - filterStartedAt)}.`);
  console.log(`Found ${uniqueArticles.length} new articles.`);
  for (const [reason, count] of [...rejectionCounts.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    console.log(`Skipped ${count} articles by ${reason}.`);
  }
  const missedNewsCandidates = getBooleanEnv("MISSED_NEWS_AUDIT", false)
    ? collectMissedNewsAudit(expandedArticles, filterSentIds, skipTitleSet)
    : [];
  logMissedNewsAudit(missedNewsCandidates);

  if (getBooleanEnv("DETAILED_SKIP_LOG", false)) {
    for (const article of expandedArticles.slice(0, 100)) {
      const reasons = getCachedRejectionReasons(article);

      if (reasons.length > 0 && article.title) {
        console.log(`Skipped ${article.title}: ${reasons.join("; ")}`);
      }
    }
  }

  console.log(
    `Push order: ${articlesToPush.filter((article) => article.sharedCityArticle).length} shared-city articles first, then ${
      articlesToPush.filter((article) => !article.sharedCityArticle).length
    } city-specific articles.`
  );

  const publishedClaims = resendBackfill ? [] : (await readJson(path.join(stateDir, "publication-claims.json"), { claims: [] })).claims || [];
  const storyMatcher = createStoryMatcher(publishedClaims);

  for (const article of articlesToPush) {
    const guardReason = NOT_APP_CITIES.has(article.cityCode) ? `"${article.cityCode}" is not a city in the app` : publishGuardReason(article, {
      backfill: backfillMode,
      blockHindi: getBooleanEnv("BLOCK_HINDI_HEADLINES", false),
      maxAgeDays: Number(env("PUBLISH_MAX_AGE_DAYS") || 7)
    });
    if (guardReason) {
      missedNewsCandidates.push({ article, reasons: [`filter 22: final headline check (${guardReason})`] });
      console.log(`Final headline check held back (${article.cityCode}): ${article.title} | ${guardReason}`);
      continue;
    }
    const story = { title: article.title, city: article.cityCode, at: Date.now() };
    const approvedByEditor = editor.decisionFor(article) === "approve";
    const repeated = approvedByEditor ? null : storyMatcher.find(story);
    if (repeated) {
      missedNewsCandidates.push({ article, reasons: [`filter 20: same story already published ("${repeated.title}")`] });
      console.log(`Skipped repeat story (${article.cityCode}): ${article.title} | already published: ${repeated.title}`);
      continue;
    }

    const verdict = approvedByEditor ? { publish: true } : await getAiVerdict(article);
    if (!verdict.publish) {
      missedNewsCandidates.push({ article, reasons: [`filter 21: AI check rejected article (${verdict.reason})`] });
      console.log(`AI check rejected (${article.cityCode}): ${article.title} | ${verdict.reason}`);
      continue;
    }

    if (shouldDryRun()) {
      storyMatcher.add(story);
      console.log(
        `Dry run candidate (${article.cityCode}): ${article.title} | ${article.newsLink}`
      );
      dryRunCandidates.push(reportArticle(article, { candidate: true, finalState: "CANDIDATE", publishAttempt: "not-attempted", publishResult: "dry-run" }));
      continue;
    }

    const publicationLockOwner = `${process.pid}-${Date.now()}-${stableId(article.newsLink || article.title || "article")}`;
    const publicationLock = await acquireSchedulerLock(
      path.join(stateDir, "publication.lock"),
      publicationLockOwner,
      5 * 60 * 1000
    );
    if (!publicationLock.acquired) {
      const reasons = ["concurrent publication lock unavailable; defer candidate to next run"];
      missedNewsCandidates.push({ article, reasons });
      console.log(`Deferred concurrent publication (${article.cityCode}): ${article.title} | ${article.newsLink}`);
      continue;
    }

    try {
      const latestReconciliation = await reconcileRemoteSentIds();
      assertProductionHistoryAvailable(releaseMode, latestReconciliation);
      if (latestReconciliation.enabled) {
        for (const id of latestReconciliation.ids) sentIds.add(id);
        const alreadySent = getRejectionReasons(article, sentIds).some((reason) => reason === "filter 13: already sent");
        if (alreadySent) {
          const reasons = ["filter 13: already sent (live pre-POST check)"];
          missedNewsCandidates.push({ article, reasons });
          console.log(`Skipped live duplicate (${article.cityCode}): ${article.title} | ${article.newsLink}`);
          continue;
        }
      }
      const publication = await publishWithPublicationLedger({
        ledgerPath: publicationLedgerPath,
        seedPath: publicationLedgerSeedPath,
        article,
        dedupeIds: articleDedupeIds(article),
        mode: backfillMode ? "BACKFILL" : "NORMAL",
        publish: () => {
          apiPostAttempts += 1;
          return pushArticle(article);
        },
        claimStore: distributedPublicationClaimStore
      });
      if (publication.duplicate) {
        const reasons = ["filter 13: already sent (shared publication ledger)"];
        missedNewsCandidates.push({ article, reasons });
        console.log(`Skipped shared-ledger duplicate (${article.cityCode}): ${article.title} | ${article.newsLink}`);
        continue;
      }
      sharedPublicationLedger = await loadPublicationLedger({
        ledgerPath: publicationLedgerPath,
        seedPath: publicationLedgerSeedPath
      });
      for (const id of articleDedupeIds(article)) sentIds.add(id);
      await writeSentIds(sentIds);
      const result = publication.result;
      storyMatcher.add(story);
      postedArticles.push(reportArticle(article, { finalState: "PUBLISHED", publishAttempt: "attempted", publishResult: `HTTP_${result.status}` }));
      console.log(
        `Pushed (${result.status}, ${article.cityCode}): ${article.title} | API response: ${
          result.body || "<empty>"
        }`
      );
    } catch (error) {
      const failure = {
        article: reportArticle(article, { finalState: "PUBLISH_FAILED", publishAttempt: "attempted", publishResult: "failed", publishError: true }),
        error: String(error?.message || error)
      };
      pushFailures.push(failure);
      console.error(`Failed to push (${article.cityCode}): ${article.title} | ${failure.error}`);
    } finally {
      await releaseSchedulerLock(path.join(stateDir, "publication.lock"), publicationLockOwner);
    }
  }

  articleCache.save();
  if (!shouldDryRun()) {
    await writeSentIds(sentIds);
  }
  const funnelTelemetry = buildFunnelTelemetry({
    allSelectedSources,
    selectedSources,
    sourceResults,
    failedSources,
    expandedArticles,
    readyArticles: articlesToPush,
    postedArticles,
    apiFailures: pushFailures,
    getReasons: getCachedRejectionReasons
  });
  await writeRunReport({
    generatedAt: new Date().toISOString(),
    mode: shouldDryRun() ? "dry-run" : "live",
    releaseMode,
    runMode,
    backfillMode,
    dryRun: shouldDryRun(),
    noidaEnabled: isNoidaCityEnabled(),
    targetCityCodes: [...targetCityCodeFilter],
    window: {
      from: backfillDateRange.from?.toISOString() || "",
      to: backfillDateRange.to?.toISOString() || ""
    },
    freshnessWindow: {
      from: currentFreshnessRange.from?.toISOString() || "",
      to: currentFreshnessRange.to?.toISOString() || ""
    },
    historicalTraversal: backfillMode,
    backfillStateUsed: backfillMode,
    buildVersion,
    commitSha,
    sourceStrategy,
    runtimeTelemetry: {
      progressPath: runTelemetry.path,
      status: pushFailures.length > 0 ? "COMPLETE_WITH_API_FAILURES" : "COMPLETE",
      workerLifecycle: runTelemetry.snapshot().workerLifecycle
    },
    allSelectedSourceCount: allSelectedSources.length,
    selectedSourceCount: selectedSources.length,
    sourceHealth,
    sourceHealthSummary: {
      ok: sourceHealth.filter((source) => source.status === "ok").length,
      failed: sourceHealth.filter((source) => source.status === "failed").length,
      zeroItem: sourceHealth.filter((source) => source.status === "ok" && source.count === 0).length
    },
    reconciliation: {
      enabled: reconciliation.enabled,
      fetched: reconciliation.fetched,
      pages: reconciliation.pages
    },
    sourceCount: selectedSources.length,
    scheduler: resumableContext
      ? {
          cycleId: resumableContext.state.activeCycle?.cycleId || "",
          universeFingerprint: resumableContext.snapshot.universeFingerprint,
          startPosition: resumableContext.state.activeCycle?.cyclePositionStart || 0,
          endPosition: resumableContext.state.activeCycle?.cyclePositionEnd || resumableContext.state.activeCycle?.completedSourceIds?.length || 0,
          sourcesAccounted: resumableContext.state.activeCycle?.completedSourceIds?.length || 0,
          restingSources: cycleProgress(resumableContext.state, resumableContext.snapshot).restingSources,
          sourcesRemaining: cycleProgress(resumableContext.state, resumableContext.snapshot).remainingThisCycle,
          cycleCompleted: cycleProgress(resumableContext.state, resumableContext.snapshot).remainingThisCycle === 0,
          lastCheckpointAt: resumableContext.state.activeCycle?.lastCheckpointAt || null
        }
      : null,
    sources: fetchedSources,
    failures: failedSources,
    fetchedArticleCount: allArticles.length,
    expandedArticleCount: expandedArticles.length,
    skippedByReason: mapToObject(rejectionCounts),
    rejectedArticleCount: runAnalytics.rejectedArticleCount,
    needsReviewCount: runAnalytics.needsReviewCount,
    rejectedArticles: runAnalytics.rejectedArticles,
    needsReviewArticles: runAnalytics.needsReviewArticles,
    funnelTelemetry,
    regionalMetrics,
    cityBreakdown: runAnalytics.cityBreakdown,
    coverageAlerts: runAnalytics.coverageAlerts,
    candidates: articlesToPush.map((article) => reportArticle(article, { candidate: true, finalState: "CANDIDATE" })),
    posted: postedArticles,
    apiPostAttempts,
    apiMutations: postedArticles.length,
    pushFailures,
    dryRunCandidates,
    missedCandidates: missedNewsCandidates.slice(0, 50).map(({ article, reasons }) => ({
      article: reportArticle(article),
      reasons
    }))
  });

  await runTelemetry.emit("RUN_STAGE", {
    stage: "run-summary",
    links: allArticles.length,
    candidates: articlesToPush.length,
    published: postedArticles.length,
    apiFailures: pushFailures.length
  });
  await runTelemetry.finish(pushFailures.length > 0 ? "COMPLETE_WITH_API_FAILURES" : "COMPLETE");

  if (pushFailures.length > 0) {
    throw new Error(`${pushFailures.length} article push(es) failed; see pushFailures in the run report.`);
  }
}

export {
  applyCityCode,
  classifyArticle,
  cleanArticleFields,
  detectCityCodes,
  discoverRegionalHtmlCandidates,
  expandCityArticles,
  extractArticleText,
  extractPagePublishedAt,
  extractLinkedDocumentUrl,
  extractMetadataImage,
  fetchArticleMetadata,
  fetchSource,
  fetchSourceBatch,
  fetchSourceWithRecovery,
  fetchSourceWithRetry,
  fetchSourceWithTimeout,
  execFileWithHardTimeout,
  getSourcePageUrls,
  getSourceAttemptTimeoutMs,
  getSourceUrls,
  getGeographicAliasAudit,
  getArticleFinalState,
  getRejectionReasons,
  getArticleTrace,
  buildFunnelTelemetry,
  hasMeaningfulPropertyNexus,
  isGenericPropertyGuideOrRecommendation,
  isBlockedArticle,
  isVerifiedAuthorityPropertyEvent,
  getVerifiedAuthorityEventCityCode,
  localQualityJudge,
  needsLocalQualityReview,
  getExtraArticleUrls,
  hasDisallowedLanguage,
  hasBackfillDateRange,
  getRunMode,
  getReleaseMode,
  assertReleaseModeContract,
  assertProductionApiContract,
  assertProductionHistoryAvailable,
  getNewsApiUrl,
  getNewsListApiUrl,
  getBackfillDateRange,
  getCurrentNewsFreshnessRange,
  assertRunModeContract,
  isLikelyFeedUrl,
  getFeedFallbackPageUrl,
  isNewsSearchFeedUrl,
  unwrapNewsSearchLink,
  getResponseBodyMaxBytes,
  getSourceRecoveryAliases,
  rankCoveragePriorityUrls,
  getAutomaticSourceBatchIndex,
  readCycleSourceResults,
  persistCycleSourceResults,
  shouldSkipTitle,
  articleDedupeIds,
  normalizeArticleUrlForDedupe,
  detectArticleLanguage,
  isNativeLanguageForCity,
  isAllowedSource,
  isNegativeNews,
  classifyOfficialReraEvent,
  isPublishableArticle,
  toApiPayload,
  isWithinBackfillDateRange,
  parseNewsDateValue,
  getMemorySnapshot,
  createBackfillDetailFrontier,
  createBackfillTerminalStream,
  backfillStreamArticleKey,
  buildRegionalMetrics,
  responseCookieHeader,
  isUpReraPostbackListingPage,
  isRetryableSourceError,
  hasOnlyUnreadableArticles,
  checkpointResumableSourceShard,
  expandWithEditorDecisions
};

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  // Some native fetch/parser branches can leave only unref'ed timers while
  // their promise is still settling. Keep the ingestion process alive until
  // main() reaches a truthful terminal state instead of exiting as RUNNING.
  const mainKeepAlive = setInterval(() => {}, 1000);
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  }).finally(() => {
    clearInterval(mainKeepAlive);
  });
}



