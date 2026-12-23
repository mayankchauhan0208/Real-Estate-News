import fs from "node:fs";

const KEEP_DAYS = 30;

// The same article can be linked with tracking codes, www or a trailing slash.
export function decisionUrlKey(value = "") {
  try {
    const url = new URL(String(value).trim());
    const path = url.pathname.replace(/\/+$/, "").toLowerCase();
    const query = [...url.searchParams].filter(([key]) => !/^(?:utm_|fbclid$|gclid$|ref$|source$)/i.test(key)).sort().map((pair) => pair.join("=")).join("&");
    return `${url.hostname.toLowerCase().replace(/^(?:www|m)\./, "")}${path}${query ? `?${query.toLowerCase()}` : ""}`;
  } catch {
    return "";
  }
}

export function readDecisions(file) {
  try {
    const { decisions } = JSON.parse(fs.readFileSync(file, "utf8"));
    return Array.isArray(decisions) ? decisions : [];
  } catch {
    return [];
  }
}

export function addDecision(decisions, { url, city = "", decision, cityCodes, now = Date.now() }) {
  const link = String(url || "").trim();
  if (!/^https?:\/\//i.test(link) || !decisionUrlKey(link)) throw new Error("Paste the full article link, starting with https://");
  if (!["approve", "reject"].includes(decision)) throw new Error("Choose approve or reject.");
  const cityCode = String(city).trim().toLowerCase().replace(/[\s-]+/g, "_");
  if (decision === "approve" && !cityCodes.has(cityCode)) throw new Error(`"${city}" is not a known city code. Use the code shown in REVIEW_QUEUE.md, such as gurugram or new_delhi.`);
  if (decision === "reject" && cityCode && !cityCodes.has(cityCode)) throw new Error(`"${city}" is not a known city code. Leave it empty to reject the story everywhere.`);
  const key = decisionUrlKey(link);
  return [
    ...decisions.filter((item) => now - Date.parse(item.at) < KEEP_DAYS * 86_400_000 && !(decisionUrlKey(item.url) === key && item.city === cityCode)),
    { url: link, city: cityCode, decision, at: new Date(now).toISOString() }
  ];
}

export function createEditor(decisions = []) {
  const byKey = new Map();
  for (const item of decisions) byKey.set(`${decisionUrlKey(item.url)}|${item.city}`, item.decision);
  return {
    approved: decisions.filter((item) => item.decision === "approve"),
    decisionFor(article = {}) {
      const url = decisionUrlKey(article.newsLink);
      return byKey.get(`${url}|${article.cityCode || ""}`) || (byKey.get(`${url}|`) === "reject" ? "reject" : "");
    },
    // An approval overrides editorial rules, never duplicates or broken data.
    apply(article, reasons) {
      const decision = this.decisionFor(article);
      if (decision === "reject") return [...reasons, "editor: rejected"];
      if (decision === "approve") return reasons.filter((reason) => /^filter (?:0|11|12|13|18):/.test(reason));
      return reasons;
    }
  };
}
