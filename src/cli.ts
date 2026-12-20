import { mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { loadConfig, PROJECT_ROOT } from "./config.ts";
import { RentalStore } from "./db.ts";
import { renderHtmlDigest, renderMarkdownDigest, renderNtfyAlert } from "./digest.ts";
import { enrichListing } from "./enrich.ts";
import { sendNtfyPush, sendResendEmail } from "./notify.ts";
import { rankListings } from "./scoring.ts";
import { fetchRentCastListings } from "./sources/rentcast.ts";
import type { AppConfig, PriceDrop, ScoredListing } from "./types.ts";

function parseArgs(argv: string[]) {
  const command = argv[0] ?? "help";
  const dryRun = argv.includes("--dry-run");
  const limitIdx = argv.indexOf("--limit");
  const limit = limitIdx !== -1 ? Number(argv[limitIdx + 1] ?? 20) : 20;
  return { command, dryRun, limit };
}

function formatDateLocal(d = new Date()): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function printTable(items: ScoredListing[], config: AppConfig): void {
  if (items.length === 0) {
    console.log("No active listings in database. Run `bun run poll` first.");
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

async function runPoll(config: AppConfig, store: RentalStore, dryRun: boolean): Promise<void> {
  const nowIso = new Date().toISOString();
  console.log("[poll] Fetching active long-term rentals from RentCast...");
  const fetched = await fetchRentCastListings(config);
  console.log(`[poll] Matched ${fetched.length} listings after area/type filters`);

  const seenIds = new Set<string>();
  const newIds = new Set<string>();
  const droppedMap = new Map<string, { oldPrice: number; newPrice: number }>();
  let propertyLookups = 0;

  for (const listing of fetched) {
    seenIds.add(listing.id);
    const outcome = store.upsertListing(listing, nowIso);
    if (outcome.isNew) newIds.add(listing.id);
    if (outcome.priceDropped && outcome.previousPrice != null) {
      droppedMap.set(listing.id, { oldPrice: outcome.previousPrice, newPrice: listing.price });
    }

    const existingEnrichment = store.getEnrichment(listing.id);
    if (!existingEnrichment) {
      const allowPropLookup = propertyLookups < config.enrichment.max_property_lookups_per_run;
      const { enrichment, usedPropertyLookup } = await enrichListing(
        listing,
        config,
        allowPropLookup,
        nowIso
      );
      if (usedPropertyLookup) propertyLookups++;
      store.saveEnrichment(enrichment);
    }
  }

  const deactivated = store.markMissingInactive(seenIds);
  const ranked = rankListings(store.getActiveListings(), config);

  const newAlerts = ranked.filter(
    (item) => newIds.has(item.listing.id) && item.score >= config.notifications.min_alert_score
  );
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
    `[poll] Done: ${newIds.size} new (${newAlerts.length} alert-worthy), ${priceDrops.length} price drop(s), ${deactivated} deactivated, ${propertyLookups} property-feature lookup(s)`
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

  const digestInput = {
    dateLabel,
    newToday,
    priceDrops,
    topActive: ranked.slice(0, config.notifications.digest_top_count),
    totalActive: ranked.length,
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
  bun run poll [--dry-run]      Fetch active listings, enrich, store, push ntfy alerts
  bun run digest [--dry-run]    Build daily Markdown/HTML digest & email via Resend
  bun run run [--dry-run]       Run poll + digest (for daily systemd timer)
  bun run list [--limit N]      Show ranked active listings from local SQLite DB
`);
}

async function main(): Promise<void> {
  const { command, dryRun, limit } = parseArgs(process.argv.slice(2));
  if (command === "help" || command === "--help" || command === "-h") {
    printHelp();
    return;
  }

  const config = loadConfig();
  const store = new RentalStore();

  try {
    if (command === "poll") {
      await runPoll(config, store, dryRun);
    } else if (command === "digest") {
      await runDigest(config, store, dryRun);
    } else if (command === "run") {
      await runPoll(config, store, dryRun);
      await runDigest(config, store, dryRun);
    } else if (command === "list") {
      const ranked = rankListings(store.getActiveListings(), config);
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
