import crypto from "node:crypto";
import fs from "node:fs";
import readline from "node:readline/promises";
import { getAdminAuthProblem } from "../src/admin-server.js";

const prompt = readline.createInterface({ input: process.stdin, output: process.stdout });
const username = (await prompt.question("New admin username: ")).trim();
const password = await prompt.question("New admin password (12+ characters, visible as you type): ");
prompt.close();

if (!username || password.length < 12 || password !== password.trim() || /["'\r\n]/.test(username + password)) {
  console.error("Not saved. Use a username and a password of 12+ characters, without quotes or outer spaces.");
  process.exit(1);
}
const problem = getAdminAuthProblem({ enabled: true, username, password });
if (problem) {
  console.error(`Not saved. ${problem}`);
  process.exit(1);
}

const envPath = new URL("../.env", import.meta.url);
const kept = (fs.existsSync(envPath) ? fs.readFileSync(envPath, "utf8") : "")
  .split(/\r?\n/)
  .filter((line) => !/^\s*ADMIN_(?:USERNAME|PASSWORD)\s*=/.test(line))
  .join("\n")
  .trimEnd();
fs.writeFileSync(envPath, `${kept}${kept ? "\n" : ""}ADMIN_USERNAME="${username}"\nADMIN_PASSWORD="${password}"\n`, { mode: 0o600 });

const salt = crypto.randomBytes(16).toString("hex");
const iterations = 600_000;
const hash = crypto.pbkdf2Sync(password, salt, iterations, 32, "sha256").toString("hex");
fs.writeFileSync(new URL("../admin/login.json", import.meta.url), `${JSON.stringify({ username, salt, iterations, hash }, null, 2)}\n`);
console.log("Saved. Local admin is ready. Commit admin/login.json to update the hosted login.");
