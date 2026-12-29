import { mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { loadConfig, PROJECT_ROOT } from "./config.ts";
import { RentalStore } from "./db.ts";
import { runBatchDeepDive } from "./deepDive.ts";
import { renderHtmlDigest, renderMarkdownDigest } from "./digest.ts";
import { sendResendEmail } from "./notify.ts";
import { formatDateLocal, runPoll } from "./poll.ts";
import { rankListings } from "./scoring.ts";
import { startUiServer } from "./ui.ts";
import type { AppConfig, LocalFilterOverrides, PriceDrop, ScoredListing } from "./types.ts";

function readFlag(argv: string[], name: string): string | undefined {
  const idx = argv.indexOf(name);
  return idx !== -1 ? argv[idx + 1] : undefined;
}

function parseArgs(argv: string[]) {
  const command = argv[0] ?? "help";
  const dryRun = argv.includes("--dry-run");
  const force = argv.includes("--force");
  const savedOnly = argv.includes("--saved");
  const allZips = argv.includes("--all-zips");
  const defaultLimit = command === "deep-dive" ? 5 : 20;
  const limit = Number(readFlag(argv, "--limit") ?? defaultLimit);
  const host = readFlag(argv, "--host") ?? process.env.MRW_UI_HOST ?? "127.0.0.1";
  const port = Number(readFlag(argv, "--port") ?? 3456);
  const sort = (readFlag(argv, "--sort") ?? "score").toLowerCase();
  const sortDir: "asc" | "desc" | undefined = argv.includes("--asc")
    ? "asc"
    : argv.includes("--desc")
      ? "desc"
      : undefined;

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

  return { command, dryRun, force, savedOnly, limit, host, port, sort, sortDir, overrides };
}

function sortScoredListings(
  items: ScoredListing[],
  sort: string,
  dirOverride?: "asc" | "desc"
): ScoredListing[] {
  const defaultDir: "asc" | "desc" =
    sort === "price" || sort === "work" || sort === "airport" || sort === "dom" ? "asc" : "desc";
  const dir = dirOverride ?? defaultDir;
  const mult = dir === "asc" ? 1 : -1;

  const metric = (item: ScoredListing): number => {
    const l = item.listing;
    const e = l.enrichment;
    switch (sort) {
      case "price":
      case "rent":
        return l.price;
      case "work":
        return e?.workDriveMinutes ?? (dir === "asc" ? 9999 : -1);
      case "airport":
        return e?.airportDriveMinutes ?? (dir === "asc" ? 9999 : -1);
      case "sqft":
        return l.squareFootage ?? -1;
      case "lot":
        return l.lotSize ?? -1;
      case "beds":
        return l.bedrooms ?? -1;
      case "dom":
        return l.daysOnMarket ?? (dir === "asc" ? 9999 : -1);
      case "newest":
        return Date.parse(l.firstSeenAt) || 0;
      case "score":
      default:
        return item.score;
    }
  };

  return [...items].sort((a, b) => {
    const diff = (metric(a) - metric(b)) * mult;
    if (diff !== 0) return diff;
    return b.score - a.score || a.listing.price - b.listing.price;
  });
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
  bun run deep-dive [--limit 5] [--saved] [--dry-run] [--force]
                                        Deep-dive top distinct homes (Property Records + Rent AVM/comps, deduped by complex)
  bun run ui [--host 127.0.0.1] [--port 3456]  Launch browser UI for browsing & triage (0 API calls)

List flags:
  --min-beds N        Override min_bedrooms locally
  --min-baths N       Override min_bathrooms locally
  --max-price N       Override max_price locally (0 = unlimited)
  --zip Z1,Z2         Override zip_codes locally (comma-separated)
  --all-zips          Ignore zip_codes allowlist locally
  --sort KEY          Sort by: score, price, work, airport, sqft, lot, beds, dom, newest
  --asc / --desc      Override sort direction
  --limit N           Max rows to display (default: 20)
`);
}

async function main(): Promise<void> {
  const { command, dryRun, force, savedOnly, limit, host, port, sort, sortDir, overrides } = parseArgs(
    process.argv.slice(2)
  );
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
      const ranked = sortScoredListings(
        rankListings(store.getActiveListings(), config, overrides),
        sort,
        sortDir
      );
      printTable(ranked.slice(0, limit), config);
    } else if (command === "deep-dive") {
      await runBatchDeepDive(config, store, { limit, dryRun, savedOnly, force, overrides });
    } else if (command === "ui") {
      await startUiServer(config, store, port, host);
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
