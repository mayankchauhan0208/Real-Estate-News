// Last check before a story is sent to the app. The main filters judge the
// whole article; this looks only at what the reader sees (the headline), so a
// story whose body happens to mention property cannot slip through with an
// off-topic, advertising, negative, wrong-language or stale headline.
// Every rule here was written from a story that really reached the app.

const OFF_TOPIC = [
  /\bastrolog\w*|\bhoroscope|\bpandit\b|\bvastu tips?\b/i,
  /\bpersonal loans?\b|\bcredit cards?\b|\bgold loans?\b|\bmutual funds?\b|\bsensex\b|\bnifty\b|\bshare price\b|\bstocks? to (buy|watch)\b/i,
  /\b(sp|bjp|congress|aap|bsp|tmc|dmk|jdu|rjd|shiv sena|ncp|cpm|cpi\(?m?\)?|udf|ldf) (chief|leader|mla|mp|workers?)\b|\bassembly polls?\b|\belection (result|campaign)\b|\bstatewide stir\b|\bssr\b/i,
  /\bopens? (its )?(first|new|flagship|exclusive)( \w+)? (store|showroom|outlet|boutique|restaurant|cafe)\b/i,
  /\bspicejet\b|\bindigo (airlines?|flights?)\b|\bairfares?\b|\bflight (delays?|cancell\w*)\b/i,
  /\bai (startup|adoption|consulting|platform)\b|\bagentic ai\b|\bsaas\b/i,
  /\bcinema halls?\b|\bmultiplex screens?\b|\bbox office\b|\bmovie\b|\bfilm (shoot|release)\b/i,
  /\b(e-? ?)?bus(es)? fares?\b|\bsenior citizens?\b|\bnight shelters?\b|\bration\b|\bwedding venues?\b|\bmusical event\b|\bconcert\b/i,
  /\bcold wave\b|\bweather\b|\bheavy rain\b|\bfire breaks out\b|\bblaze\b/i,
  /\bdialysis\b|\bhospitals?\b|\bhealth (cover|insurance|scheme|card)s?\b|\bcashless\b|\brecruitment\b|\bapply online\b|\bcalendar released\b/i
];

const AD_OR_GUIDE = [
  /\b(space|office|shop|flat|flats|apartment|plot|villa)s? for (sale|lease|rent)\b/i,
  /\bhow to (choose|buy|select|find|pick|check|apply)\b/i,
  /\btop \d+ best\b|\bbest \d+\b|\b\d+ steps explained\b|\bsteps explained\b|\bthings to know\b|\bchecklist\b/i,
  /\b(a )?(family )?q ?(and|&) ?a guide\b|\bbuyer'?s guide\b/i,
  /\bpress release\b/i
];

// Headlines that tell readers something went wrong or got worse.
const NEGATIVE = /\b(fall|falls|fell|drops? (by |\d)|dropped \d|decline|declines|declined|dip|dips|slump|slumps|plunge|plunges|cools?|cooling|slowdown|slows|slowing|weakens?|under pressure|crisis|poor (living )?conditions|struggles?|stalled|scrapped|shelved|halted|bans?|banned|sealed|sealing|demolition|demolish\w*|razed|illegal|encroach\w*|collapse\w*|protest\w*|stir|fraud|scam|cheat\w*|arrest\w*|raids?|penalty|fined|remains a work in progress|still awaits|faces? (an? )?(\w+ )?(test|hurdle|roadblock|challenge)s?|challenges? (ahead|remain)|concerns? (over|about|raised)|questions? (over|raised)|setback|uncertain\w*|worr(y|ies|ied)|delays? hit|stuck|slow progress|(land|property) row|dispute|controvers\w*)\b/i;
// ...unless the headline itself says the problem is over.
const NEGATIVE_UNDONE = /\b(lift(s|ed)?|eas(es|ed)|revok\w*|resum\w*|reviv\w*|restart\w*|cleared|relief|regulari[sz]\w*|fall in (interest|home loan) rates?)\b/i;

// The same checks for Hindi and Marathi headlines (Devanagari), so regional
// stories published for their own area meet the same bar as English ones.
const REGIONAL_OFF_TOPIC = /(परीक्षा|आंसर की|उत्तरकुंजी|भर्ती|रिजल्ट|वीआईपी नंबर|चुनाव|मतदान|अस्पताल|मौसम|बारिश|शीतलहर|हादसा|दुर्घटना|हत्या|मर्डर|क्रिकेट|फिल्म|राशिफल|ज्योतिष|मगरमच्छ|पेंशनर|लाइफ सर्टिफिकेट)/;
const REGIONAL_NEGATIVE = /(धोखाधड़ी|ठगी|फर्जीवाड़ा|घोटाला|अवैध|अनधिकृत|फसवणूक|सील किया|सील|बुलडोजर|ध्वस्त|तोड़फोड़|अतिक्रमण|कब्जा|धरना|विरोध प्रदर्शन|गिरफ्तार|छापा|जुर्माना|फटकार|चुनौती|अटका|अटकी|लटका|लटकी|अधर में|देरी)/;

const MENU_PAGE = /\b(archives?|category|tag|latest news|all news)\s*$|^(leadership updates|media coverage|news ?room|blogs?)\b/i;

const DEVANAGARI = /[\u0900-\u097F]/;

export function publishGuardReason(article, { backfill = false, blockHindi = false, maxAgeDays = 7, now = Date.now() } = {}) {
  const title = String(article?.title || "").replace(/\s+/g, " ").trim();
  if (!title) return "";

  if (blockHindi && DEVANAGARI.test(title)) return "Hindi/Devanagari headline (admin setting blocks Hindi)";
  if (MENU_PAGE.test(title)) return "menu or archive page, not a story";
  for (const rule of AD_OR_GUIDE) if (rule.test(title)) return "advert, listing or buying guide";
  for (const rule of OFF_TOPIC) if (rule.test(title)) return "headline is not about real estate";
  if (NEGATIVE.test(title) && !NEGATIVE_UNDONE.test(title)) return "negative headline";
  if (REGIONAL_OFF_TOPIC.test(title)) return "headline is not about real estate";
  if (REGIONAL_NEGATIVE.test(title)) return "negative headline";

  if (!backfill && maxAgeDays > 0) {
    const published = Date.parse(article?.publishedAt || "");
    if (Number.isFinite(published) && now - published > maxAgeDays * 24 * 60 * 60 * 1000) {
      return `older than ${maxAgeDays} days`;
    }
  }
  return "";
}
