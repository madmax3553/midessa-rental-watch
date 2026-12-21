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
