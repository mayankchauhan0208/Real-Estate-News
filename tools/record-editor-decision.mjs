import fs from "node:fs";
import { workbookCityRules } from "../src/city-config.js";
import { addDecision, readDecisions } from "../src/editor-decisions.js";

const file = new URL("../config/editor-decisions.json", import.meta.url);
try {
  const decisions = addDecision(readDecisions(file), {
    url: process.env.ARTICLE_LINK,
    city: process.env.CITY_CODE,
    decision: process.env.DECISION,
    cityCodes: new Set(workbookCityRules.map((rule) => rule.code))
  });
  fs.writeFileSync(file, `${JSON.stringify({ decisions }, null, 2)}\n`);
  console.log(`Saved: ${process.env.DECISION}. The next hourly run will apply it.`);
} catch (error) {
  console.error(`::error::${error.message.replace(/[\r\n]+/g, " ")}`);
  process.exit(1);
}
