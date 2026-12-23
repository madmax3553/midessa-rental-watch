import type { RentalStore } from "./db.ts";
import { renderNtfyAlert } from "./digest.ts";
import { enrichListing } from "./enrich.ts";
import { sendNtfyPush } from "./notify.ts";
import { matchesLocalFilters, rankListings } from "./scoring.ts";
import { fetchRentCastDump } from "./sources/rentcast.ts";
import type { AppConfig, ListingRecord, PriceDrop } from "./types.ts";

export interface PollSummary {
  skipped: boolean;
  today: string;
  rawCount: number;
  fetchedCount: number;
  hitLimit: boolean;
  matchingCount: number;
  newCount: number;
  alertCount: number;
  priceDropCount: number;
  deactivatedCount: number;
  propertyLookups: number;
}

export function formatDateLocal(d = new Date()): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function approxDistSq(listing: ListingRecord, config: AppConfig): number {
  const dWorkLat = listing.latitude - config.commute.work.latitude;
  const dWorkLon = listing.longitude - config.commute.work.longitude;
  const dAirLat = listing.latitude - config.commute.airport.latitude;
  const dAirLon = listing.longitude - config.commute.airport.longitude;
  return dWorkLat * dWorkLat + dWorkLon * dWorkLon + 0.5 * (dAirLat * dAirLat + dAirLon * dAirLon);
}

export async function runPoll(
  config: AppConfig,
  store: RentalStore,
  dryRun: boolean,
  force: boolean
): Promise<PollSummary> {
  const now = new Date();
  const today = formatDateLocal(now);
  const nowIso = now.toISOString();

  if (!force && store.hasPolledOnDate(today)) {
    console.log(
      `[poll] Already polled on ${today} — skipping RentCast API call (0 calls used; pass --force to override).`
    );
    return {
      skipped: true,
      today,
      rawCount: 0,
      fetchedCount: 0,
      hitLimit: false,
      matchingCount: 0,
      newCount: 0,
      alertCount: 0,
      priceDropCount: 0,
      deactivatedCount: 0,
      propertyLookups: 0,
    };
  }

  console.log("[poll] Fetching active rental dump from RentCast (1 API call)...");
  const { listings: fetched, rawCount, hitLimit } = await fetchRentCastDump(config);
  console.log(`[poll] Fetched ${rawCount}/500 raw listings (${fetched.length} valid)`);
  if (hitLimit) {
    console.warn(
      "[WARN] Hit RentCast 500-listing cap — results may be truncated! Reduce radius_miles in config.toml."
    );
  }

  store.recordPollRun(today, nowIso, rawCount, hitLimit);

  const seenIds = new Set<string>();
  const newIds = new Set<string>();
  const droppedMap = new Map<string, { oldPrice: number; newPrice: number }>();

  // Dump every returned listing into SQLite so local filtering/slicing costs 0 API calls
  for (const listing of fetched) {
    seenIds.add(listing.id);
    const outcome = store.upsertListing(listing, nowIso);
    if (outcome.isNew) newIds.add(listing.id);
    if (outcome.priceDropped && outcome.previousPrice != null) {
      droppedMap.set(listing.id, { oldPrice: outcome.previousPrice, newPrice: listing.price });
    }
  }

  const deactivated = store.markMissingInactive(seenIds);

  // Enrich only locally matching unenriched listings, sorted closest to work/airport first
  const toEnrich = fetched
    .filter((l) => matchesLocalFilters(l, config) && !store.getEnrichment(l.id))
    .sort((a, b) => approxDistSq(a, config) - approxDistSq(b, config));

  let propertyLookups = 0;
  for (const listing of toEnrich) {
    const allowPropLookup =
      config.enrichment.enrich_property_features &&
      propertyLookups < config.enrichment.max_property_lookups_per_run;
    const { enrichment, usedPropertyLookup } = await enrichListing(
      listing,
      config,
      allowPropLookup,
      nowIso
    );
    if (usedPropertyLookup) propertyLookups++;
    store.saveEnrichment(enrichment);
  }

  const ranked = rankListings(store.getActiveListings(), config);
  const newMatching = ranked.filter((item) => newIds.has(item.listing.id));
  const newAlerts = newMatching.filter((item) => item.score >= config.notifications.min_alert_score);
  const priceDrops: PriceDrop[] = [];
  for (const item of ranked) {
    const d = droppedMap.get(item.listing.id);
    if (d) {
      priceDrops.push({
        listing: item,
        oldPrice: d.oldPrice,
        newPrice: d.newPrice,
        delta: d.newPrice - d.oldPrice,
      });
    }
  }

  console.log(
    `[poll] Done: ${fetched.length} dumped, ${ranked.length} match local filters, ${newMatching.length} new (${newAlerts.length} alert-worthy), ${priceDrops.length} price drop(s), ${deactivated} deactivated, ${propertyLookups} property-feature lookup(s)`
  );

  if (newAlerts.length > 0 || priceDrops.length > 0) {
    const alert = renderNtfyAlert(newAlerts, priceDrops, config);
    if (dryRun) {
      console.log("\n[dry-run ntfy preview]");
      console.log(`Title: ${alert.title}`);
      console.log(alert.message);
    } else {
      await sendNtfyPush(config, alert);
    }
  }

  return {
    skipped: false,
    today,
    rawCount,
    fetchedCount: fetched.length,
    hitLimit,
    matchingCount: ranked.length,
    newCount: newMatching.length,
    alertCount: newAlerts.length,
    priceDropCount: priceDrops.length,
    deactivatedCount: deactivated,
    propertyLookups,
  };
}
