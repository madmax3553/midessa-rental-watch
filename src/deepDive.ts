import type { RentalStore } from "./db.ts";
import { rankListings, selectDeepDiveCandidates } from "./scoring.ts";
import { fetchPropertyDetails, fetchRentEstimate } from "./sources/rentcast.ts";
import type { AppConfig, LocalFilterOverrides, StoredListing } from "./types.ts";

export interface SingleDeepDiveOptions {
  property?: boolean;
  avm?: boolean;
  force?: boolean;
}

export interface SingleDeepDiveResult {
  listingId: string;
  address: string;
  propertyCalls: number;
  avmCalls: number;
  totalCalls: number;
}

export async function runSingleDeepDive(
  listing: StoredListing,
  config: AppConfig,
  store: RentalStore,
  opts: SingleDeepDiveOptions = {}
): Promise<SingleDeepDiveResult> {
  const apiKey = config.secrets.rentcastApiKey;
  if (!apiKey) {
    throw new Error("RENTCAST_API_KEY is not set in .env or environment.");
  }

  const wantProp = opts.property !== false;
  const wantAvm = opts.avm !== false;
  const force = opts.force === true;
  const nowIso = new Date().toISOString();

  let propertyCalls = 0;
  let avmCalls = 0;

  if (wantProp && (force || !listing.deepDive?.propertyFetchedAt)) {
    const details = await fetchPropertyDetails(listing.formattedAddress, apiKey);
    store.savePropertyDeepDive(listing.id, details, nowIso);
    propertyCalls = 1;
  }

  if (wantAvm && (force || !listing.deepDive?.avmFetchedAt)) {
    const avm = await fetchRentEstimate(listing, apiKey, 5);
    store.saveAvmDeepDive(listing.id, avm, nowIso);
    avmCalls = 1;
  }

  return {
    listingId: listing.id,
    address: listing.formattedAddress,
    propertyCalls,
    avmCalls,
    totalCalls: propertyCalls + avmCalls,
  };
}

export interface BatchDeepDiveOptions {
  limit: number;
  dryRun: boolean;
  savedOnly: boolean;
  force: boolean;
  overrides?: LocalFilterOverrides;
}

function plannedCallsFor(listing: StoredListing, force: boolean): number {
  let calls = 0;
  if (force || !listing.deepDive?.propertyFetchedAt) calls++;
  if (force || !listing.deepDive?.avmFetchedAt) calls++;
  return calls;
}

function formatDealLabel(price: number, avmRent: number | null): string {
  if (avmRent == null || avmRent <= 0) return "no AVM";
  const diff = Math.round(price - avmRent);
  const pct = Math.round(((price - avmRent) / avmRent) * 100);
  if (diff <= -50 && pct <= -5) {
    return `GOOD DEAL ($${Math.abs(diff)}/mo under $${Math.round(avmRent)} est)`;
  }
  if (diff >= 100 && pct >= 7) {
    return `ABOVE MARKET (+$${diff}/mo over $${Math.round(avmRent)} est)`;
  }
  return `FAIR (${diff >= 0 ? "+" : "-"}$${Math.abs(diff)}/mo vs $${Math.round(avmRent)} est)`;
}

export async function runBatchDeepDive(
  config: AppConfig,
  store: RentalStore,
  opts: BatchDeepDiveOptions
): Promise<void> {
  const ranked = rankListings(store.getActiveListings(), config, opts.overrides);
  const selection = selectDeepDiveCandidates(ranked, opts.limit, {
    savedOnly: opts.savedOnly,
    force: opts.force,
  });

  if (selection.selected.length === 0) {
    console.log(
      opts.savedOnly
        ? "[deep-dive] No un-dived saved listings found (use --force to refresh cached ones)."
        : "[deep-dive] No un-dived listings match current filters (use --force to refresh cached ones)."
    );
    return;
  }

  const totalPlannedCalls = selection.selected.reduce(
    (sum, s) => sum + plannedCallsFor(s.item.listing, opts.force),
    0
  );

  console.log(
    `[deep-dive] Selected ${selection.selected.length} distinct home(s) (${totalPlannedCalls} RentCast API call${totalPlannedCalls === 1 ? "" : "s"} planned; ${selection.alreadyCoveredClusters} cluster(s) already cached):`
  );

  for (const [idx, { item, cluster }] of selection.selected.entries()) {
    const l = item.listing;
    const calls = plannedCallsFor(l, opts.force);
    const savedTag = l.triage?.status === "saved" ? " [SAVED]" : "";
    const clusterTag = cluster.size > 1 ? ` [represents ${cluster.size}-unit complex]` : "";
    console.log(
      `  ${idx + 1}. score=${item.score} $${Math.round(l.price)} ${l.bedrooms ?? "?"}bd/${l.bathrooms ?? "?"}ba | ${l.formattedAddress}${savedTag}${clusterTag} (${calls} call${calls === 1 ? "" : "s"})`
    );
  }

  if (selection.skippedDuplicates.length > 0) {
    console.log(`\n[deep-dive] Skipped ${selection.skippedDuplicates.length} same-building/complex duplicate(s):`);
    for (const dup of selection.skippedDuplicates.slice(0, 12)) {
      console.log(`  - ${dup.item.listing.formattedAddress} (covered by ${dup.representedBy})`);
    }
    if (selection.skippedDuplicates.length > 12) {
      console.log(`  ... and ${selection.skippedDuplicates.length - 12} more`);
    }
  }

  if (opts.dryRun) {
    console.log("\n[deep-dive] Dry run — 0 API calls made. Remove --dry-run to execute.");
    return;
  }

  let callsUsed = 0;
  for (const [idx, { item }] of selection.selected.entries()) {
    const l = item.listing;
    console.log(`\n[deep-dive] (${idx + 1}/${selection.selected.length}) ${l.formattedAddress}...`);
    const res = await runSingleDeepDive(l, config, store, { force: opts.force });
    callsUsed += res.totalCalls;
  }

  // Reload updated listings from SQLite to print final scores & deal summary
  const updatedMap = new Map(
    rankListings(store.getActiveListings(), config, opts.overrides).map((r) => [r.listing.id, r])
  );

  console.log(`\n[deep-dive] Done (${callsUsed} API call${callsUsed === 1 ? "" : "s"} used, cached in SQLite):`);
  for (const { item } of selection.selected) {
    const fresh = updatedMap.get(item.listing.id);
    if (!fresh) continue;
    const l = fresh.listing;
    const e = l.enrichment;
    const d = l.deepDive;
    const story = e?.floorCount != null ? `${e.floorCount}F` : "?F";
    const garage =
      e?.hasGarage === true
        ? e.garageSpaces
          ? `${e.garageSpaces}-car garage`
          : "garage"
        : e?.hasGarage === false
          ? "no garage"
          : "garage ?";
    const owner = d?.ownerName
      ? `${d.ownerName} (${d.ownerType ?? "unknown"}${d.ownerMailingState ? `, ${d.ownerMailingState}` : ""})`
      : "owner ?";
    const hoa = d?.hoaFee != null ? `HOA $${Math.round(d.hoaFee)}/mo` : "no HOA data";
    const deal = formatDealLabel(l.price, d?.avmRent ?? null);
    console.log(
      `  • Score ${fresh.score} | $${Math.round(l.price)} | ${story}, ${garage} | ${deal}\n` +
        `    ${l.formattedAddress} — ${owner} · ${hoa} · ${d?.avmComps.length ?? 0} comp(s)`
    );
  }
}
