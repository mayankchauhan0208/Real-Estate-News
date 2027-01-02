// The app (Brokket) names some cities differently from this engine. The engine
// keeps its own codes everywhere (dedupe ids, ledgers, sources); only what is
// sent to the app, and what is read back from it, is translated here.
const ENGINE_TO_APP = Object.freeze({
  delhi: "delhi_city",
  bangalore: "bengaluru",
  chandigarh: "chandigarh_city",
  mysore: "mysuru",
  mangalore: "mangaluru",
  hubli: "hubballi_dharwad",
  trivandrum: "thiruvananthapuram",
  calicut: "kozhikode",
  pondicherry: "puducherry"
});
const APP_TO_ENGINE = Object.freeze(Object.fromEntries(Object.entries(ENGINE_TO_APP).map(([engine, app]) => [app, engine])));

// Engine codes that are not cities in the app, so a story with one is never sent.
export const NOT_APP_CITIES = new Set(["gujarat", "delhi_ncr"]);

const GREATER_NOIDA = /\bgreater[\s-]+noida\b|ग्रेटर\s*नोएडा/i;

export function toAppCityCode(article = {}) {
  const code = String(article.cityCode || "");
  if (code === "noida" && GREATER_NOIDA.test(`${article.title || ""} ${article.newsLink || ""}`) &&
      !/\bnoida\b(?![\s-]*(extension|authority|airport|international))/i.test(String(article.title || "").replace(GREATER_NOIDA, ""))) {
    return "greater_noida";
  }
  return ENGINE_TO_APP[code] || code;
}

export function fromAppCityCode(code = "") {
  const value = String(code || "");
  if (value === "greater_noida") return "noida";
  return APP_TO_ENGINE[value] || value;
}
