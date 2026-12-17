import {
  PUBLIC_EPG_LIMITS,
  identityKey,
  normalizePublicName,
  type PublicGuideCandidate,
  type PublicGuideCandidatePosting
} from "@vocaltv/public-epg-contract";
import { sha256 } from "./encoding.js";
import type { ChannelSeed } from "./identity.js";

export type GuideCandidateRecord = { hash: string; value: PublicGuideCandidatePosting };

const SAFE_PUBLIC_ID = /^[A-Za-z0-9._-]{1,128}$/u;
const SITE = /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/u;
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/u;

type Accumulator = { candidates: Map<string, PublicGuideCandidate>; truncated: boolean };
const compareText = (left: string, right: string): number => left < right ? -1 : left > right ? 1 : 0;

function publicText(value: unknown, maximum: number): string | null {
  if (typeof value !== "string" || !value || value !== value.trim()
    || Buffer.byteLength(value, "utf8") > maximum || CONTROL.test(value) || value.includes("://")) return null;
  return value;
}

function rowCandidate(value: unknown, seedByIdentity: ReadonlyMap<string, ChannelSeed>): {
  candidate: PublicGuideCandidate;
  seed?: ChannelSeed;
} | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  const rawSite = publicText(row.site, PUBLIC_EPG_LIMITS.maxGuideCandidateSiteBytes)?.toLowerCase();
  const siteID = publicText(row.site_id, PUBLIC_EPG_LIMITS.maxGuideCandidateLabelBytes);
  const siteName = publicText(row.site_name, PUBLIC_EPG_LIMITS.maxGuideCandidateLabelBytes);
  const rawLanguage = publicText(row.lang, 3)?.toLowerCase();
  if (!rawSite || !SITE.test(rawSite) || !siteID || !siteName
    || !rawLanguage || !/^[a-z]{2,3}$/u.test(rawLanguage)) return null;

  const rawChannelID = row.channel === null || row.channel === undefined ? null
    : typeof row.channel === "string" && SAFE_PUBLIC_ID.test(row.channel) ? row.channel : null;
  const rawFeedID = row.feed === null || row.feed === undefined ? null
    : typeof row.feed === "string" && SAFE_PUBLIC_ID.test(row.feed) ? row.feed : null;
  // Feed IDs are only meaningful inside a confirmed Channel+Feed pair.
  const seed = rawChannelID === null || (row.feed != null && rawFeedID === null)
    ? undefined
    : seedByIdentity.get(identityKey({ channelID: rawChannelID, feedID: rawFeedID }));
  const candidate: PublicGuideCandidate = {
    site: rawSite,
    siteID,
    siteName,
    language: rawLanguage,
    // Never publish an upstream ID that is not an exact current channel/feed
    // in the fixed public catalogue. Name discovery may retain it unbound.
    channelID: seed?.identity.channelID ?? null,
    feedID: seed?.identity.feedID ?? null
  };
  return { candidate, ...(seed ? { seed } : {}) };
}

function candidateKey(candidate: PublicGuideCandidate): string {
  return JSON.stringify([
    candidate.site, candidate.siteID, candidate.siteName,
    candidate.language, candidate.channelID, candidate.feedID
  ]);
}

function compareCandidates(term: string, left: PublicGuideCandidate, right: PublicGuideCandidate): number {
  if (term.startsWith("name:")) {
    const rank = (candidate: PublicGuideCandidate): number => candidate.channelID === null
      ? 0 : candidate.feedID === null ? 1 : 2;
    const rankDifference = rank(right) - rank(left);
    if (rankDifference !== 0) return rankDifference;
  }
  return compareText(candidateKey(left), candidateKey(right));
}

/**
 * Build exact, channel-level and normalized-name guide candidate postings from
 * the fixed public `guides.json` input. The function deliberately ignores its
 * `sources` URLs and publishes no guide URL or collection authority.
 */
export function buildGuideCandidateRecords(
  value: unknown,
  seeds: readonly ChannelSeed[] = []
): GuideCandidateRecord[] {
  if (!Array.isArray(value) || value.length > PUBLIC_EPG_LIMITS.maxGuideSourceRows) {
    throw new Error("guide_candidate_dataset_invalid");
  }

  const seedByIdentity = new Map<string, ChannelSeed>();
  for (const seed of seeds) seedByIdentity.set(identityKey(seed.identity), seed);

  const postings = new Map<string, Accumulator>();
  const add = (term: string, candidate: PublicGuideCandidate): void => {
    if (Buffer.byteLength(term, "utf8") > PUBLIC_EPG_LIMITS.maxGuideCandidateTermBytes) return;
    let posting = postings.get(term);
    if (!posting) {
      if (postings.size >= PUBLIC_EPG_LIMITS.maxGuideCandidateTerms) {
        throw new Error("guide_candidate_term_budget_exceeded");
      }
      posting = { candidates: new Map(), truncated: false };
      postings.set(term, posting);
    }
    const key = candidateKey(candidate);
    if (posting.candidates.has(key)) return;
    if (posting.candidates.size >= PUBLIC_EPG_LIMITS.maxGuideCandidatesPerPosting) {
      posting.truncated = true;
      const worst = [...posting.candidates.values()].sort((left, right) => compareCandidates(term, left, right)).at(-1)!;
      if (compareCandidates(term, candidate, worst) >= 0) return;
      posting.candidates.delete(candidateKey(worst));
    }
    posting.candidates.set(key, candidate);
  };

  for (const raw of value) {
    const resolved = rowCandidate(raw, seedByIdentity);
    if (!resolved) continue;
    const { candidate, seed } = resolved;
    if (candidate.channelID) {
      add(`channel:${candidate.channelID}`, candidate);
      if (candidate.feedID) add(`id:${candidate.channelID}@${candidate.feedID}`, candidate);
    }

    const names = new Set<string>([candidate.siteName]);
    if (seed) {
      for (const name of [seed.name, seed.canonicalName, seed.feedName ?? "",
        ...seed.aliases, ...seed.metadataNameAliases]) {
        if (name) names.add(name);
      }
    }
    for (const name of names) {
      const normalized = normalizePublicName(name);
      if (normalized) add(`name:${normalized}`, candidate);
    }
  }

  return [...postings.entries()].sort(([left], [right]) => compareText(left, right)).map(([term, posting]) => ({
    hash: sha256(term),
    value: {
      term,
      ambiguous: posting.truncated,
      candidates: [...posting.candidates.values()].sort((left, right) => compareCandidates(term, left, right))
    }
  }));
}
