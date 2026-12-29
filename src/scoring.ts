import { buildQuickLinks } from "./enrich.ts";
import type {
  AppConfig,
  ListingRecord,
  LocalFilterOverrides,
  ScoredListing,
  StoredListing,
} from "./types.ts";

export function matchesLocalFilters(
  listing: ListingRecord,
  config: AppConfig,
  overrides?: LocalFilterOverrides
): boolean {
  const minBeds = overrides?.minBedrooms ?? config.search.min_bedrooms;
  const minBaths = overrides?.minBathrooms ?? config.search.min_bathrooms;
  const maxPrice = overrides?.maxPrice ?? config.search.max_price;
  const zips = overrides?.zipCodes ?? config.search.zip_codes;
  const types = overrides?.propertyTypes ?? config.search.property_types;

  if (listing.bedrooms != null && listing.bedrooms < minBeds) return false;
  if (listing.bathrooms != null && listing.bathrooms < minBaths) return false;
  if (maxPrice > 0 && listing.price > maxPrice) return false;

  if (types.length > 0) {
    const allowedTypes = new Set(types.map((t) => t.toLowerCase()));
    if (!allowedTypes.has(listing.propertyType.toLowerCase())) return false;
  }

  if (zips.length > 0) {
    const allowedZips = new Set(zips.map((z) => z.trim()).filter(Boolean));
    if (allowedZips.size > 0 && !allowedZips.has(listing.zipCode.trim())) return false;
  }

  return true;
}

export function scoreListing(listing: StoredListing, config: AppConfig): ScoredListing {
  const s = config.scoring;
  const e = listing.enrichment;
  let score = 0;
  const reasons: string[] = [];

  // Single-story priority
  if (e?.floorCount === 1) {
    score += s.single_story_bonus;
    reasons.push("1-story");
  } else if (e?.floorCount != null && e.floorCount >= 2) {
    score += s.multi_story_penalty;
    reasons.push(`${e.floorCount}-story (stairs)`);
  }

  // Garage
  if (e?.hasGarage === true) {
    score += s.garage_bonus;
    reasons.push(e.garageSpaces ? `${e.garageSpaces}-car garage` : "garage");
  }

  // Lot size proxy for private fenced yard
  if (listing.lotSize != null) {
    if (listing.lotSize >= 5500) {
      score += s.large_lot_bonus;
      reasons.push(`${listing.lotSize.toLocaleString()} sqft lot`);
    } else if (listing.lotSize >= 3500) {
      score += Math.round(s.large_lot_bonus * 0.6);
      reasons.push(`${listing.lotSize.toLocaleString()} sqft lot`);
    }
  }

  // Property type bonus (houses generally have fenced private yards)
  if (listing.propertyType.toLowerCase() === "single family") {
    score += 8;
  }

  // Layout fit (prefer 2/2, also reward 3/2 since 2/2 houses are scarce)
  if (
    listing.bedrooms === s.preferred_bedrooms &&
    listing.bathrooms != null &&
    listing.bathrooms >= s.preferred_bathrooms
  ) {
    score += s.layout_match_bonus;
    reasons.push(`${listing.bedrooms}bd/${listing.bathrooms}ba match`);
  } else if (
    listing.bedrooms === s.preferred_bedrooms + 1 &&
    listing.bathrooms != null &&
    listing.bathrooms >= s.preferred_bathrooms
  ) {
    score += Math.round(s.layout_match_bonus * 0.7);
  }

  // Commute to Work — linear decay from 5 min (full) to 30 min (0)
  if (e?.workDriveMinutes != null) {
    const mins = e.workDriveMinutes;
    const ratio = Math.max(0, Math.min(1, (30 - mins) / 25));
    score += Math.round(ratio * s.work_commute_max_points);
    reasons.push(`${mins}m to ${config.commute.work.label}`);
  }

  // Commute to Airport — linear decay from 5 min (full) to 30 min (0)
  if (e?.airportDriveMinutes != null) {
    const mins = e.airportDriveMinutes;
    const ratio = Math.max(0, Math.min(1, (30 - mins) / 25));
    score += Math.round(ratio * s.airport_commute_max_points);
    reasons.push(`${mins}m to ${config.commute.airport.label}`);
  }

  // Fiber vs. Starlink tie-breaker (small bump only, never excludes)
  if (e?.fiberStatus === "fiber_likely") {
    score += s.fiber_tiebreaker_bonus;
    reasons.push(
      e.fiberProviders.length > 0 ? `Fiber (${e.fiberProviders[0]})` : "Fiber likely"
    );
  }

  return {
    listing,
    score: Math.round(score),
    reasons,
    links: buildQuickLinks(listing),
  };
}

export function rankListings(
  listings: StoredListing[],
  config: AppConfig,
  overrides?: LocalFilterOverrides
): ScoredListing[] {
  return listings
    .filter((l) => matchesLocalFilters(l, config, overrides))
    .map((l) => scoreListing(l, config))
    .sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      const aWork = a.listing.enrichment?.workDriveMinutes ?? 999;
      const bWork = b.listing.enrichment?.workDriveMinutes ?? 999;
      if (aWork !== bWork) return aWork - bWork;
      return a.listing.price - b.listing.price;
    });
}

export interface ClusterMeta {
  clusterId: string;
  size: number;
  others: string[];
  memberIds: string[];
}

export interface DeepDiveSelection {
  selected: Array<{ item: ScoredListing; cluster: ClusterMeta }>;
  skippedDuplicates: Array<{ item: ScoredListing; representedBy: string }>;
  alreadyCoveredClusters: number;
}

function haversineMiles(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const R = 3958.8;
  const toRad = (d: number) => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}

function normalizeBaseAddress(l: ListingRecord): string {
  const base = l.addressLine1
    .replace(/\s+(?:apt|apartment|unit|ste|suite|bldg|building|lot|#)\b.*$/i, "")
    .replace(/[^a-z0-9\s]/gi, " ")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
  return base ? `${base}|${l.zipCode.trim()}` : "";
}

function normalizeStreetKey(l: ListingRecord): string {
  const street = l.addressLine1
    .replace(/^\d+[a-z]?(?:-\d+)?\s+/i, "")
    .replace(/\s+(?:apt|apartment|unit|ste|suite|bldg|building|lot|#)\b.*$/i, "")
    .replace(/[^a-z0-9\s]/gi, " ")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
  return street ? `${street}|${l.zipCode.trim()}` : "";
}

function areSameBuildingOrComplex(a: ListingRecord, b: ListingRecord): boolean {
  const baseA = normalizeBaseAddress(a);
  const baseB = normalizeBaseAddress(b);
  if (baseA && baseA === baseB) return true;

  const streetA = normalizeStreetKey(a);
  const streetB = normalizeStreetKey(b);
  if (!streetA || streetA !== streetB) return false;

  const dist = haversineMiles(a.latitude, a.longitude, b.latitude, b.longitude);
  if (dist <= 0.09) return true;
  if (dist > 0.3) return false;

  let signals = 0;
  if (a.bedrooms != null && a.bedrooms === b.bedrooms && a.bathrooms != null && a.bathrooms === b.bathrooms) {
    signals++;
  }
  if (
    a.squareFootage != null &&
    b.squareFootage != null &&
    Math.abs(a.squareFootage - b.squareFootage) <= 50
  ) {
    signals++;
  }
  if (
    a.agentName &&
    b.agentName &&
    a.agentName.trim().toLowerCase() === b.agentName.trim().toLowerCase()
  ) {
    signals++;
  }
  if (
    a.daysOnMarket != null &&
    b.daysOnMarket != null &&
    Math.abs(a.daysOnMarket - b.daysOnMarket) <= 5
  ) {
    signals++;
  }
  if (Math.abs(a.price - b.price) <= 100) {
    signals++;
  }

  return signals >= 2;
}

export function buildListingClusters(items: ScoredListing[]): Map<string, ClusterMeta> {
  const n = items.length;
  const parent = Array.from({ length: n }, (_, i) => i);
  const find = (x: number): number => {
    while (parent[x] !== x) {
      parent[x] = parent[parent[x]!]!;
      x = parent[x]!;
    }
    return x;
  };
  const union = (a: number, b: number) => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent[rb] = ra;
  };

  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      if (areSameBuildingOrComplex(items[i]!.listing, items[j]!.listing)) {
        union(i, j);
      }
    }
  }

  const groups = new Map<number, ScoredListing[]>();
  for (let i = 0; i < n; i++) {
    const root = find(i);
    const arr = groups.get(root) ?? [];
    arr.push(items[i]!);
    groups.set(root, arr);
  }

  const result = new Map<string, ClusterMeta>();
  for (const members of groups.values()) {
    const clusterId = members[0]!.listing.id;
    const memberIds = members.map((m) => m.listing.id);
    for (const m of members) {
      result.set(m.listing.id, {
        clusterId,
        size: members.length,
        others: members
          .filter((o) => o.listing.id !== m.listing.id)
          .map((o) => o.listing.formattedAddress),
        memberIds,
      });
    }
  }
  return result;
}

export function isFullyDeepDived(listing: StoredListing): boolean {
  return Boolean(listing.deepDive?.propertyFetchedAt && listing.deepDive?.avmFetchedAt);
}

export function selectDeepDiveCandidates(
  ranked: ScoredListing[],
  limit: number,
  opts: { savedOnly?: boolean; force?: boolean } = {}
): DeepDiveSelection {
  const clusters = buildListingClusters(ranked);
  const byId = new Map(ranked.map((r) => [r.listing.id, r]));

  // Track clusters where any unit has already been fully deep-dived
  const doneClusters = new Set<string>();
  if (!opts.force) {
    for (const item of ranked) {
      if (isFullyDeepDived(item.listing)) {
        const meta = clusters.get(item.listing.id);
        if (meta) doneClusters.add(meta.clusterId);
      }
    }
  }

  const selected: Array<{ item: ScoredListing; cluster: ClusterMeta }> = [];
  const skippedDuplicates: Array<{ item: ScoredListing; representedBy: string }> = [];
  const chosenClusterRep = new Map<string, string>();
  const skippedDoneClusters = new Set<string>();

  for (const item of ranked) {
    const status = item.listing.triage?.status ?? "new";
    if (status === "hidden") continue;
    if (opts.savedOnly && status !== "saved") continue;

    const cluster = clusters.get(item.listing.id)!;

    if (doneClusters.has(cluster.clusterId)) {
      skippedDoneClusters.add(cluster.clusterId);
      continue;
    }

    const existingRep = chosenClusterRep.get(cluster.clusterId);
    if (existingRep) {
      skippedDuplicates.push({ item, representedBy: existingRep });
      continue;
    }

    if (selected.length >= limit) continue;

    // Prefer a saved unit within the same cluster if one exists
    let rep = item;
    if (cluster.size > 1 && status !== "saved") {
      const savedMember = cluster.memberIds
        .map((id) => byId.get(id))
        .find((m) => m && m.listing.triage?.status === "saved");
      if (savedMember) {
        rep = savedMember;
      }
    }

    chosenClusterRep.set(cluster.clusterId, rep.listing.formattedAddress);
    selected.push({ item: rep, cluster });
    if (rep.listing.id !== item.listing.id) {
      skippedDuplicates.push({ item, representedBy: rep.listing.formattedAddress });
    }
  }

  return {
    selected,
    skippedDuplicates,
    alreadyCoveredClusters: skippedDoneClusters.size,
  };
}
