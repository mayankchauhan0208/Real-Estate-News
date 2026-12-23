import fs from "node:fs";
import path from "node:path";

const HOUR = 60 * 60 * 1000;

// Remembers article pages between runs so an unchanged article is downloaded
// once, not every hour. Inactive when no file path is given.
export function createArticleCache({ file = "", maxEntries = 8000, now = Date.now } = {}) {
  let entries = {};
  let changed = false;
  if (file) {
    try { entries = JSON.parse(fs.readFileSync(file, "utf8")).entries || {}; } catch { entries = {}; }
  }
  const stats = { hits: 0, misses: 0 };
  return {
    stats,
    get(key) {
      const entry = file ? entries[key] : null;
      if (!entry || entry.expiresAt <= now()) {
        stats.misses += 1;
        return null;
      }
      stats.hits += 1;
      return structuredClone(entry.value);
    },
    set(key, value, ttlHours = 24) {
      if (!file) return;
      entries[key] = { expiresAt: now() + ttlHours * HOUR, value: structuredClone(value) };
      changed = true;
    },
    save() {
      if (!file || !changed) return;
      const kept = Object.entries(entries)
        .filter(([, entry]) => entry.expiresAt > now())
        .sort((a, b) => b[1].expiresAt - a[1].expiresAt)
        .slice(0, maxEntries);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(`${file}.tmp`, JSON.stringify({ version: 1, entries: Object.fromEntries(kept) }));
      fs.renameSync(`${file}.tmp`, file);
      changed = false;
    }
  };
}
