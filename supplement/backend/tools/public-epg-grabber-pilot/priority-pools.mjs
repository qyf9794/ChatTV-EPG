import { APPROVED_ADAPTERS } from "./preset.mjs";

export const PRIORITY_POOLS = Object.freeze(["english", "chinese", "sports", "movies"]);

const LANGUAGE_ALIASES = Object.freeze({
  en: "english",
  eng: "english",
  zh: "chinese",
  zho: "chinese",
  chi: "chinese"
});

export function identityKey(candidate) {
  const identity = candidate?.externalIdentity;
  if (identity?.provider !== "iptv-org"
    || typeof identity.channelID !== "string" || !identity.channelID
    || typeof identity.feedID !== "string" || !identity.feedID) {
    throw new Error("pilot_identity_invalid");
  }
  if (typeof candidate.xmltvChannelID !== "string" || !candidate.xmltvChannelID
    || candidate.xmltvChannelID !== identity.channelID + "@" + identity.feedID) {
    throw new Error("pilot_xmltv_identity_mismatch");
  }
  return JSON.stringify([identity.provider, identity.channelID, identity.feedID]);
}

export function canonicalLanguagePool(code) {
  if (typeof code !== "string") return null;
  return LANGUAGE_ALIASES[code.trim().toLowerCase()] ?? null;
}

export function candidatePools(candidate, validCategoryIDs) {
  identityKey(candidate);
  const adapter = APPROVED_ADAPTERS[candidate.site];
  if (!adapter || candidate.sourceID !== adapter.sourceID
    || candidate.sourcePriority !== adapter.sourcePriority
    || typeof candidate.channelPath !== "string" || !adapter.channelPaths.includes(candidate.channelPath)
    || typeof candidate.site !== "string" || !candidate.site
    || typeof candidate.siteID !== "string" || !candidate.siteID
    || /^(?:https?:)?\/\//iu.test(candidate.siteID)) {
    throw new Error("pilot_public_channel_preset_invalid");
  }
  const categoryIDs = candidate.categoryIDs ?? [];
  if (!Array.isArray(categoryIDs)
    || categoryIDs.some((id) => typeof id !== "string" || !validCategoryIDs.has(id))) {
    throw new Error("pilot_category_unverified");
  }
  const languageCodes = candidate.languageCodes ?? [];
  if (!Array.isArray(languageCodes) || languageCodes.some((code) => typeof code !== "string")) {
    throw new Error("pilot_language_unverified");
  }

  const pools = new Set();
  for (const code of languageCodes) {
    const pool = canonicalLanguagePool(code);
    if (pool) pools.add(pool);
  }
  if (categoryIDs.includes("sports")) pools.add("sports");
  if (categoryIDs.includes("movies")) pools.add("movies");
  return PRIORITY_POOLS.filter((pool) => pools.has(pool));
}

function stableCandidateOrder(left, right) {
  const a = left.externalIdentity;
  const b = right.externalIdentity;
  return a.channelID.localeCompare(b.channelID)
    || a.feedID.localeCompare(b.feedID)
    || left.site.localeCompare(right.site)
    || left.xmltvChannelID.localeCompare(right.xmltvChannelID);
}

/** Fairly selects the bounded public four-pool union, counting overlaps once. */
export function selectFairPriorityPoolCandidates(candidates, {
  seedRows = [],
  perPoolLimit = 2,
  totalLimit = 8,
  validCategoryIDs = new Set()
} = {}) {
  if (!Number.isSafeInteger(perPoolLimit) || perPoolLimit < 1
    || !Number.isSafeInteger(totalLimit) || totalLimit < 1) {
    throw new Error("pilot_priority_budget_invalid");
  }
  const validated = new Map();
  for (const row of candidates) {
    const pools = candidatePools(row, validCategoryIDs);
    if (pools.length === 0) continue;
    const key = identityKey(row);
    const prior = validated.get(key);
    if (!prior || stableCandidateOrder(row, prior) < 0) {
      validated.set(key, { ...row, poolIDs: pools });
    }
  }
  const ordered = [...validated.values()].sort(stableCandidateOrder);
  const queues = new Map(PRIORITY_POOLS.map((pool) => [
    pool,
    ordered.filter((row) => row.poolIDs.includes(pool))
  ]));
  const selected = new Map();
  const targetCoverageCounts = Object.fromEntries(PRIORITY_POOLS.map((pool) => [pool, 0]));
  const countPools = (row) => {
    for (const pool of row.poolIDs) {
      if (targetCoverageCounts[pool] < perPoolLimit) targetCoverageCounts[pool] += 1;
    }
  };

  for (const seed of seedRows) {
    const row = validated.get(identityKey(seed));
    if (!row
      || row.site !== seed.site
      || row.siteID !== seed.siteID
      || row.xmltvChannelID !== seed.xmltvChannelID
      || row.sourceID !== seed.sourceID) {
      throw new Error("pilot_seed_not_in_approved_candidates");
    }
    const key = identityKey(row);
    if (!selected.has(key) && selected.size < totalLimit) {
      selected.set(key, row);
      countPools(row);
    }
  }

  // Meet the small target for each pool first, carrying overlap to every
  // matching pool while deduplicating the full Channel/Feed identity.
  let advanced = true;
  while (selected.size < totalLimit && advanced
    && Object.values(targetCoverageCounts).some((count) => count < perPoolLimit)) {
    advanced = false;
    for (const pool of PRIORITY_POOLS) {
      if (targetCoverageCounts[pool] >= perPoolLimit) continue;
      const next = queues.get(pool)?.find((row) => !selected.has(identityKey(row)));
      if (!next) continue;
      selected.set(identityKey(next), next);
      countPools(next);
      advanced = true;
      if (selected.size >= totalLimit) break;
    }
  }

  // After target coverage is met, continue round-robin through the same
  // approved queues until the bounded four-pool union is exhausted.
  advanced = true;
  while (selected.size < totalLimit && advanced) {
    advanced = false;
    for (const pool of PRIORITY_POOLS) {
      const next = queues.get(pool)?.find((row) => !selected.has(identityKey(row)));
      if (!next) continue;
      selected.set(identityKey(next), next);
      countPools(next);
      advanced = true;
      if (selected.size >= totalLimit) break;
    }
  }

  const actualPoolMembershipCounts = Object.fromEntries(PRIORITY_POOLS.map((pool) => [pool, 0]));
  for (const row of selected.values()) {
    for (const pool of row.poolIDs) actualPoolMembershipCounts[pool] += 1;
  }

  return {
    candidates: [...selected.values()],
    targetCoverageCounts,
    actualPoolMembershipCounts,
    eligibleCounts: Object.fromEntries(PRIORITY_POOLS.map((pool) => [pool, queues.get(pool).length]))
  };
}
