import crypto from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { identityFor, semanticIdentityMatches } from "./publication-ledger.js";

const DEFAULT_TTL_MS = 15 * 60 * 1000;
const MAX_CAS_RETRIES = 4;
const TERMINAL_SUPPRESSION_STATUSES = new Set(["PUBLISHED", "REJECTED_TOMBSTONE"]);

function parseJson(text, fallback) {
  try { return JSON.parse(text); } catch { return fallback; }
}

function encode(value) {
  return Buffer.from(`${JSON.stringify(value, null, 2)}\n`, "utf8").toString("base64");
}

function decode(value) {
  return JSON.parse(Buffer.from(String(value || ""), "base64").toString("utf8"));
}

function emptyRemoteState() {
  return { version: 2, updatedAt: new Date(0).toISOString(), claims: [] };
}

export class GitHubPublicationClaimStore {
  constructor({ token, repository, branch, path = ".state/publication-claims.json", fetchImpl = fetch, ttlMs = DEFAULT_TTL_MS, baseUrl = "https://api.github.com", semanticSeedPath = "data/legacy-semantic-history.json" } = {}) {
    if (!token || !repository) throw new Error("GITHUB_PUBLICATION_CLAIM_CONFIGURATION_MISSING");
    this.token = token;
    this.repository = repository;
    this.branch = branch || "main";
    this.path = path;
    this.fetchImpl = fetchImpl;
    this.ttlMs = ttlMs;
    this.baseUrl = baseUrl.replace(/\/$/, "");
    this.semanticSeedPath = semanticSeedPath;
  }

  endpoint() {
    return `${this.baseUrl}/repos/${this.repository}/contents/${this.path}`;
  }

  headers() {
    return {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${this.token}`,
      "X-GitHub-Api-Version": "2022-11-28",
      "Content-Type": "application/json"
    };
  }

  mergeSemanticSeed(state) {
    if (!this.semanticSeedPath || !existsSync(this.semanticSeedPath)) return state;
    try {
      const seed = JSON.parse(readFileSync(this.semanticSeedPath, "utf8"));
      if (!Array.isArray(seed.claims) || !seed.claims.length) return state;
      const claims = [...state.claims];
      for (const candidate of seed.claims) {
        if (!candidate?.claimId || !TERMINAL_SUPPRESSION_STATUSES.has(candidate.status)) continue;
        const existing = claims.find((item) => item.claimId === candidate.claimId ||
          item.identityKeys?.some((key) => candidate.identityKeys?.includes(key)));
        if (existing) {
          Object.assign(existing, {
            semanticIdentity: existing.semanticIdentity || candidate.semanticIdentity,
            publishedCity: existing.publishedCity || candidate.publishedCity || candidate.city?.[0] || "",
            canonicalEventCity: existing.canonicalEventCity || candidate.canonicalEventCity || candidate.city?.[0] || "",
            canonicalEventFingerprint: existing.canonicalEventFingerprint || candidate.canonicalEventFingerprint || "",
            semanticClusterId: existing.semanticClusterId || candidate.semanticClusterId || ""
          });
        } else {
          claims.push(candidate);
        }
      }
      return { ...state, version: Math.max(2, Number(state.version || 1)), claims };
    } catch {
      return state;
    }
  }

  async read() {
    const response = await this.fetchImpl(`${this.endpoint()}?ref=${encodeURIComponent(this.branch)}`, {
      headers: this.headers()
    });
    if (response.status === 404) return { sha: null, state: this.mergeSemanticSeed(emptyRemoteState()) };
    const body = await response.text();
    if (!response.ok) throw new Error(`GITHUB_CLAIM_READ_HTTP_${response.status}`);
    const payload = parseJson(body, null);
    if (!payload?.sha) throw new Error("GITHUB_CLAIM_STATE_INVALID");
    let content = payload.content;
    if (!content && payload.encoding === "none" && /^[a-f0-9]{40}$/i.test(payload.sha)) {
      const blobResponse = await this.fetchImpl(`${this.baseUrl}/repos/${this.repository}/git/blobs/${payload.sha}`, {
        headers: this.headers()
      });
      if (!blobResponse.ok) throw new Error(`GITHUB_CLAIM_BLOB_READ_HTTP_${blobResponse.status}`);
      const blob = parseJson(await blobResponse.text(), null);
      if (blob?.sha !== payload.sha || blob.encoding !== "base64" || !blob.content) {
        throw new Error("GITHUB_CLAIM_STATE_INVALID");
      }
      content = blob.content;
    }
    if (!content) throw new Error("GITHUB_CLAIM_STATE_INVALID");
    let state;
    try { state = decode(content); } catch { throw new Error("GITHUB_CLAIM_STATE_CORRUPT"); }
    if (![1, 2].includes(state.version) || !Array.isArray(state.claims)) throw new Error("GITHUB_CLAIM_STATE_CORRUPT");
    return { sha: payload.sha || null, state: this.mergeSemanticSeed(state) };
  }

  async compareAndSwap(expectedSha, state, message) {
    const response = await this.fetchImpl(this.endpoint(), {
      method: "PUT",
      headers: this.headers(),
      body: JSON.stringify({
        message: `${message} [skip ci]`,
        content: encode(state),
        branch: this.branch,
        ...(expectedSha ? { sha: expectedSha } : {})
      })
    });
    return { ok: response.ok, conflict: response.status === 409, status: response.status };
  }

  async claim({ article, dedupeIds = [], mode = "NORMAL" }) {
    const identity = identityFor(article, dedupeIds);
    for (let attempt = 0; attempt < MAX_CAS_RETRIES; attempt += 1) {
      const current = await this.read();
      const now = Date.now();
      const active = current.state.claims.find((claim) =>
        (TERMINAL_SUPPRESSION_STATUSES.has(claim.status) || (claim.status === "CLAIMED" && Date.parse(claim.expiresAt || "") > now)) &&
        (claim.identityKeys.some((key) => identity.identityKeys.includes(key)) ||
          semanticIdentityMatches(claim, identity))
      );
      if (active) return { acquired: false, existing: active };
      const claim = {
        claimId: crypto.randomUUID(),
        status: "CLAIMED",
        identityKeys: identity.identityKeys,
        semanticIdentity: identity.semanticIdentity,
        publishedCity: identity.publishedCity || identity.city?.[0] || "",
        // The real headline, for the admin page; identity keys keep only a
        // lowercased, punctuation-free form used for matching.
        displayTitle: String(article?.title || "").replace(/\s+/g, " ").trim().slice(0, 200),
        canonicalEventCity: identity.canonicalEventCity || identity.semanticIdentity?.canonicalEventCity || identity.city?.[0] || "",
        canonicalEventFingerprint: identity.semanticIdentity?.canonicalEventFingerprint || "",
        semanticClusterId: identity.semanticIdentity?.semanticClusterId || "",
        city: identity.city,
        originMode: mode,
        claimedAt: new Date(now).toISOString(),
        expiresAt: new Date(now + this.ttlMs).toISOString()
      };
      const next = {
        version: current.state.version >= 2 ? 2 : 1,
        updatedAt: new Date(now).toISOString(),
        claims: [...current.state.claims.filter((item) => TERMINAL_SUPPRESSION_STATUSES.has(item.status) || Date.parse(item.expiresAt || "") > now), claim]
      };
      const result = await this.compareAndSwap(current.sha, next, `Claim publication ${claim.claimId}`);
      if (result.ok) return { acquired: true, ...claim };
      if (!result.conflict) throw new Error(`GITHUB_CLAIM_WRITE_HTTP_${result.status}`);
    }
    throw new Error("GITHUB_CLAIM_CAS_RETRIES_EXHAUSTED");
  }

  async finalize(claim, status) {
    for (let attempt = 0; attempt < MAX_CAS_RETRIES; attempt += 1) {
      const current = await this.read();
      const found = current.state.claims.find((item) => item.claimId === claim.claimId);
      if (!found) return;
      const nextClaims = current.state.claims.map((item) => item.claimId === claim.claimId
        ? { ...item, status, finalizedAt: new Date().toISOString() }
        : item);
      const result = await this.compareAndSwap(current.sha, { version: current.state.version >= 2 ? 2 : 1, updatedAt: new Date().toISOString(), claims: nextClaims }, `Finalize publication ${claim.claimId}`);
      if (result.ok) return;
      if (!result.conflict) throw new Error(`GITHUB_CLAIM_FINALIZE_HTTP_${result.status}`);
    }
    throw new Error("GITHUB_CLAIM_FINALIZE_CAS_RETRIES_EXHAUSTED");
  }

  async tombstone(claimId, metadata = {}) {
    for (let attempt = 0; attempt < MAX_CAS_RETRIES; attempt += 1) {
      const current = await this.read();
      const found = current.state.claims.find((item) => item.claimId === claimId);
      if (!found) throw new Error(`GITHUB_CLAIM_NOT_FOUND:${claimId}`);
      const deletedAt = metadata.deletedAt || new Date().toISOString();
      const nextClaims = current.state.claims.map((item) => item.claimId === claimId
        ? {
            ...item,
            status: "REJECTED_TOMBSTONE",
            rejectionReason: metadata.rejectionReason || "CONFIRMED_FALSE_POSITIVE",
            deletedProductionArticleId: metadata.deletedProductionArticleId || "",
            deletedAt,
            classificationVersion: metadata.classificationVersion || "",
            tombstoneTitle: metadata.title || "",
            tombstoneSourceUrl: metadata.sourceUrl || "",
            tombstoneCity: metadata.city || item.publishedCity || ""
          }
        : item);
      const next = { version: Math.max(2, Number(current.state.version || 1)), updatedAt: deletedAt, claims: nextClaims };
      const result = await this.compareAndSwap(current.sha, next, `Tombstone publication ${claimId}`);
      if (result.ok) return nextClaims.find((item) => item.claimId === claimId);
      if (!result.conflict) throw new Error(`GITHUB_CLAIM_TOMBSTONE_HTTP_${result.status}`);
    }
    throw new Error("GITHUB_CLAIM_TOMBSTONE_CAS_RETRIES_EXHAUSTED");
  }
}

export function createGitHubPublicationClaimStore(env = process.env, options = {}) {
  if (String(env.GITHUB_ACTIONS || "").toLowerCase() !== "true") return null;
  if (!env.GITHUB_TOKEN || !env.GITHUB_REPOSITORY) return null;
  return new GitHubPublicationClaimStore({
    token: env.GITHUB_TOKEN,
    repository: env.GITHUB_REPOSITORY,
    branch: env.GITHUB_REF_NAME || "main",
    path: env.PUBLICATION_CLAIM_PATH || ".state/publication-claims.json",
    ...options
  });
}
