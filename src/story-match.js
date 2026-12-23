// Recognises the same story from different publishers by headline. The full
// text of published articles is not stored, so matching uses rare shared words.
const WINDOW_MS = 10 * 24 * 60 * 60 * 1000;
const MIN_SHARED_WORDS = 3;
const MIN_OVERLAP = 0.6;

const commonWords = new Set((
  "the and for with from by are its this that new how what why will can your you their has have into over after under more than near amid says set get gets " +
  "real estate property properties realty project projects housing residential commercial luxury development city homes home crore lakh inr billion million " +
  "india indian acre acres launch launches launched plans plan market key check here first gurgaon bengaluru delhi mysuru greater"
).split(" "));

function stem(word) {
  return word.length > 4 ? word.replace(/(?:ings|ing|ies|es|ed|s)$/, "") : word;
}

export function headlineWords(title = "", city = "") {
  const cityWords = new Set(String(city).split("_"));
  return new Set((String(title).toLowerCase().match(/[\p{L}\p{M}\p{N}]+/gu) || [])
    .filter((word) => /^[a-z0-9]+$/.test(word))
    .filter((word) => (word.length > 2 || /^\d\d$/.test(word)) && !commonWords.has(word) && !cityWords.has(word))
    .map(stem));
}

export function createStoryMatcher(claims = []) {
  const stories = [];
  const documentCounts = new Map();
  const add = ({ title, city, at, url = "" }) => {
    const words = headlineWords(title, city);
    for (const word of words) documentCounts.set(word, (documentCounts.get(word) || 0) + 1);
    stories.push({ title, city, at, url, words });
  };
  for (const claim of claims) {
    if (claim.status !== "PUBLISHED") continue;
    const key = (claim.identityKeys || []).find((item) => item.startsWith("title-city:"));
    if (!key) continue;
    const separator = key.lastIndexOf("|");
    add({ title: key.slice(11, separator), city: key.slice(separator + 1), at: Date.parse(claim.finalizedAt || claim.claimedAt || "") || 0 });
  }
  const weigh = (words) => words.reduce((total, word) => total + Math.log((stories.length + 2) / (documentCounts.get(word) || 1)), 0);

  return {
    add,
    find({ title, city, at = Date.now() }) {
      const words = [...headlineWords(title, city)];
      let best = null;
      for (const story of stories) {
        if (story.city !== city || Math.abs(at - story.at) > WINDOW_MS) continue;
        const shared = words.filter((word) => story.words.has(word));
        if (shared.length < MIN_SHARED_WORDS) continue;
        const overlap = weigh(shared) / Math.min(weigh(words), weigh([...story.words]));
        if (overlap >= MIN_OVERLAP && overlap > (best?.overlap || 0)) best = { title: story.title, overlap };
      }
      return best;
    }
  };
}
