import { mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { loadConfig, PROJECT_ROOT } from "./config.ts";
import { RentalStore } from "./db.ts";
import { renderHtmlDigest, renderMarkdownDigest, renderNtfyAlert } from "./digest.ts";
import { enrichListing } from "./enrich.ts";
import { sendNtfyPush, sendResendEmail } from "./notify.ts";
import { matchesLocalFilters, rankListings } from "./scoring.ts";
import { fetchRentCastDump } from "./sources/rentcast.ts";
import type { AppConfig, ListingRecord, LocalFilterOverrides, PriceDrop, ScoredListing } from "./types.ts";

function readFlag(argv: string[], name: string): string | undefined {
  const idx = argv.indexOf(name);
  return idx !== -1 ? argv[idx + 1] : undefined;
}

function parseArgs(argv: string[]) {
  const command = argv[0] ?? "help";
  const dryRun = argv.includes("--dry-run");
  const force = argv.includes("--force");
  const allZips = argv.includes("--all-zips");
  const limit = Number(readFlag(argv, "--limit") ?? 20);

  const overrides: LocalFilterOverrides = {};
  const minBeds = readFlag(argv, "--min-beds");
  const minBaths = readFlag(argv, "--min-baths");
  const maxPrice = readFlag(argv, "--max-price");
  const zipArg = readFlag(argv, "--zip");

  if (minBeds !== undefined) overrides.minBedrooms = Number(minBeds);
  if (minBaths !== undefined) overrides.minBathrooms = Number(minBaths);
  if (maxPrice !== undefined) overrides.maxPrice = Number(maxPrice);
  if (allZips) overrides.zipCodes = [];
  else if (zipArg !== undefined) {
    overrides.zipCodes = zipArg
      .split(",")
      .map((z) => z.trim())
      .filter(Boolean);
  }

  return { command, dryRun, force, limit, overrides };
}

function formatDateLocal(d = new Date()): string {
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

function printTable(items: ScoredListing[], config: AppConfig): void {
  if (items.length === 0) {
    console.log("No active listings match current filters.");
    return;
  }

  console.log(
    `Score | Rent     | Beds/Ba | Story | Garage | ${config.commute.work.label} | ${config.commute.airport.label} | Fiber     | Address`
  );
  console.log("-".repeat(115));

  for (const item of items) {
    const l = item.listing;
    const e = l.enrichment;
    const score = String(item.score).padStart(5);
    const rent = `$${Math.round(l.price)}`.padEnd(8);
    const beds = `${l.bedrooms ?? "?"}/${l.bathrooms ?? "?"}`.padEnd(7);
    const story = (e?.floorCount != null ? `${e.floorCount}F` : "?").padEnd(5);
    const garage = (
      e?.hasGarage === true ? (e.garageSpaces ? `${e.garageSpaces}c` : "yes") : e?.hasGarage === false ? "no" : "?"
    ).padEnd(6);
    const work = (e?.workDriveMinutes != null ? `${e.workDriveMinutes}m` : "?").padEnd(
      config.commute.work.label.length
    );
    const airport = (e?.airportDriveMinutes != null ? `${e.airportDriveMinutes}m` : "?").padEnd(
      config.commute.airport.label.length
    );
    const fiber = (
      e?.fiberStatus === "fiber_likely"
        ? "fiber"
        : e?.fiberStatus === "no_fiber_detected"
          ? "starlink"
          : "check"
    ).padEnd(9);

    console.log(`${score} | ${rent} | ${beds} | ${story} | ${garage} | ${work} | ${airport} | ${fiber} | ${l.formattedAddress}`);
  }
}

async function runPoll(
  config: AppConfig,
  store: RentalStore,
  dryRun: boolean,
  force: boolean
): Promise<void> {
  const now = new Date();
  const today = formatDateLocal(now);
  const nowIso = now.toISOString();

  if (!force && store.hasPolledOnDate(today)) {
    console.log(
      `[poll] Already polled on ${today} — skipping RentCast API call (0 calls used; pass --force to override).`
    );
    return;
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
}

async function runDigest(config: AppConfig, store: RentalStore, dryRun: boolean): Promise<void> {
  const now = new Date();
  const cutoffMs = now.getTime() - 24 * 60 * 60 * 1000;
  const dateLabel = formatDateLocal(now);

  const ranked = rankListings(store.getActiveListings(), config);
  const newToday = ranked.filter((i) => Date.parse(i.listing.firstSeenAt) >= cutoffMs);
  const priceDrops: PriceDrop[] = ranked
    .filter(
      (i) =>
        i.listing.previousPrice != null &&
        i.listing.price < i.listing.previousPrice &&
        i.listing.priceChangedAt != null &&
        Date.parse(i.listing.priceChangedAt) >= cutoffMs
    )
    .map((i) => ({
      listing: i,
      oldPrice: i.listing.previousPrice!,
      newPrice: i.listing.price,
      delta: i.listing.price - i.listing.previousPrice!,
    }));

  const lastPoll = store.getLastPollRun();
  const digestInput = {
    dateLabel,
    newToday,
    priceDrops,
    topActive: ranked.slice(0, config.notifications.digest_top_count),
    totalActive: ranked.length,
    truncationWarning: lastPoll?.hitLimit ?? false,
  };

  const md = renderMarkdownDigest(digestInput, config);
  const html = renderHtmlDigest(digestInput, config);

  const digestDir = resolve(PROJECT_ROOT, "data/digests");
  mkdirSync(digestDir, { recursive: true });
  const mdPath = resolve(digestDir, `${dateLabel}.md`);
  writeFileSync(mdPath, md, "utf8");
  console.log(`[digest] Wrote ${mdPath}`);

  if (dryRun) {
    const htmlPath = resolve(digestDir, `${dateLabel}.html`);
    writeFileSync(htmlPath, html, "utf8");
    console.log(`[digest] Dry run — wrote ${htmlPath} (skipped Resend email)`);
    return;
  }

  const subject = `Rental Watch (${dateLabel}): ${newToday.length} new, ${priceDrops.length} drop(s), ${ranked.length} active`;
  await sendResendEmail(config, { subject, html, text: md });
}

function printHelp(): void {
  console.log(`midessa-rental-watch — Rental monitor, alerts & daily digest

Commands:
  bun run poll [--dry-run] [--force]    1-call/day RentCast dump, enrich, push ntfy alerts
  bun run digest [--dry-run]            Build daily Markdown/HTML digest & email via Resend
  bun run run [--dry-run] [--force]     Run poll + digest (for daily systemd timer)
  bun run list [flags]                  Filter & rank local SQLite dump (0 API calls)

List flags:
  --min-beds N        Override min_bedrooms locally
  --min-baths N       Override min_bathrooms locally
  --max-price N       Override max_price locally (0 = unlimited)
  --zip Z1,Z2         Override zip_codes locally (comma-separated)
  --all-zips          Ignore zip_codes allowlist locally
  --limit N           Max rows to display (default: 20)
`);
}

async function main(): Promise<void> {
  const { command, dryRun, force, limit, overrides } = parseArgs(process.argv.slice(2));
  if (command === "help" || command === "--help" || command === "-h") {
    printHelp();
    return;
  }

  const config = loadConfig();
  const store = new RentalStore();

  try {
    if (command === "poll") {
      await runPoll(config, store, dryRun, force);
    } else if (command === "digest") {
      await runDigest(config, store, dryRun);
    } else if (command === "run") {
      await runPoll(config, store, dryRun, force);
      await runDigest(config, store, dryRun);
    } else if (command === "list") {
      const ranked = rankListings(store.getActiveListings(), config, overrides);
      printTable(ranked.slice(0, limit), config);
    } else {
      console.error(`Unknown command: ${command}\n`);
      printHelp();
      process.exit(1);
    }
  } finally {
    store.close();
  }
}

await main();
