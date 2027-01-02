import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { PROJECT_ROOT } from "./config.ts";
import type {
  DeepDiveRecord,
  EnrichmentRecord,
  FiberStatus,
  ListingRecord,
  OwnerType,
  PollRunRecord,
  PropertyRecordDetails,
  RentComp,
  RentEstimateRecord,
  ReviewRecord,
  StoredListing,
  TriageRecord,
  TriageStatus,
  ZillowDetailsRecord,
} from "./types.ts";

export interface UpsertOutcome {
  isNew: boolean;
  previousPrice: number | null;
  priceDropped: boolean;
}

export class RentalStore {
  private db: Database;

  constructor(dbPath = resolve(PROJECT_ROOT, "data/rentals.db")) {
    mkdirSync(dirname(dbPath), { recursive: true });
    this.db = new Database(dbPath, { create: true });
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.initSchema();
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS listings (
        id TEXT PRIMARY KEY,
        formatted_address TEXT NOT NULL,
        address_line1 TEXT NOT NULL,
        city TEXT NOT NULL,
        state TEXT NOT NULL,
        zip_code TEXT NOT NULL,
        latitude REAL NOT NULL,
        longitude REAL NOT NULL,
        property_type TEXT NOT NULL,
        bedrooms REAL,
        bathrooms REAL,
        square_footage REAL,
        lot_size REAL,
        year_built INTEGER,
        price REAL NOT NULL,
        previous_price REAL,
        price_changed_at TEXT,
        status TEXT NOT NULL,
        listed_date TEXT,
        days_on_market INTEGER,
        agent_name TEXT,
        agent_phone TEXT,
        agent_email TEXT,
        agent_website TEXT,
        raw_json TEXT,
        first_seen_at TEXT NOT NULL,
        last_seen_at TEXT NOT NULL,
        active INTEGER NOT NULL DEFAULT 1
      );

      CREATE TABLE IF NOT EXISTS enrichments (
        listing_id TEXT PRIMARY KEY,
        floor_count INTEGER,
        has_garage INTEGER,
        garage_spaces INTEGER,
        garage_type TEXT,
        work_drive_minutes REAL,
        work_distance_miles REAL,
        airport_drive_minutes REAL,
        airport_distance_miles REAL,
        fiber_status TEXT NOT NULL DEFAULT 'unknown',
        fiber_providers TEXT NOT NULL DEFAULT '[]',
        enriched_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS price_history (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        listing_id TEXT NOT NULL,
        price REAL NOT NULL,
        recorded_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS poll_runs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        run_date TEXT NOT NULL,
        ran_at TEXT NOT NULL,
        raw_count INTEGER NOT NULL,
        hit_limit INTEGER NOT NULL DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS listing_triage (
        listing_id TEXT PRIMARY KEY,
        status TEXT NOT NULL DEFAULT 'new',
        notes TEXT NOT NULL DEFAULT '',
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS listing_deep_dives (
        listing_id TEXT PRIMARY KEY,
        property_fetched_at TEXT,
        hoa_fee REAL,
        owner_name TEXT,
        owner_type TEXT,
        owner_occupied INTEGER,
        owner_mailing_state TEXT,
        last_sale_date TEXT,
        last_sale_price REAL,
        property_raw_json TEXT,
        avm_fetched_at TEXT,
        avm_rent REAL,
        avm_rent_low REAL,
        avm_rent_high REAL,
        avm_comps TEXT NOT NULL DEFAULT '[]',
        avm_raw_json TEXT
      );

      CREATE TABLE IF NOT EXISTS listing_reviews (
        listing_id TEXT NOT NULL,
        reviewer TEXT NOT NULL,
        rating INTEGER,
        notes TEXT NOT NULL DEFAULT '',
        updated_at TEXT NOT NULL,
        PRIMARY KEY (listing_id, reviewer)
      );

      CREATE TABLE IF NOT EXISTS listing_zillow_details (
        listing_id TEXT PRIMARY KEY,
        details_json TEXT NOT NULL,
        captured_at TEXT NOT NULL
      );
    `);

    // Safe migrations for DBs created before newer columns existed
    const cols = this.db.query<{ name: string }, []>("PRAGMA table_info(listings)").all();
    if (!cols.some((c) => c.name === "raw_json")) {
      this.db.exec("ALTER TABLE listings ADD COLUMN raw_json TEXT;");
    }
    if (!cols.some((c) => c.name === "zpid")) {
      this.db.exec("ALTER TABLE listings ADD COLUMN zpid INTEGER;");
    }
  }

  saveZpid(listingId: string, zpid: number): void {
    this.db.query("UPDATE listings SET zpid = ? WHERE id = ?").run(zpid, listingId);
  }

  hasPolledOnDate(dateLabel: string): boolean {
    const run = this.db
      .query<{ id: number }, [string]>("SELECT id FROM poll_runs WHERE run_date = ? LIMIT 1")
      .get(dateLabel);
    if (run) return true;

    // Also guard if listings were already pulled today before poll_runs existed
    const latest = this.db
      .query<{ last_seen_at: string | null }, []>("SELECT MAX(last_seen_at) AS last_seen_at FROM listings")
      .get();
    if (latest?.last_seen_at) {
      const seenDate = new Date(latest.last_seen_at);
      const y = seenDate.getFullYear();
      const m = String(seenDate.getMonth() + 1).padStart(2, "0");
      const d = String(seenDate.getDate()).padStart(2, "0");
      if (`${y}-${m}-${d}` === dateLabel) return true;
    }

    return false;
  }

  recordPollRun(dateLabel: string, ranAt: string, rawCount: number, hitLimit: boolean): void {
    this.db
      .query("INSERT INTO poll_runs (run_date, ran_at, raw_count, hit_limit) VALUES (?, ?, ?, ?)")
      .run(dateLabel, ranAt, rawCount, hitLimit ? 1 : 0);
  }

  getLastPollRun(): PollRunRecord | null {
    const row = this.db
      .query<{ run_date: string; ran_at: string; raw_count: number; hit_limit: number }, []>(
        "SELECT run_date, ran_at, raw_count, hit_limit FROM poll_runs ORDER BY id DESC LIMIT 1"
      )
      .get();
    if (!row) return null;
    return {
      runDate: row.run_date,
      ranAt: row.ran_at,
      rawCount: row.raw_count,
      hitLimit: Boolean(row.hit_limit),
    };
  }

  upsertListing(listing: ListingRecord, nowIso: string): UpsertOutcome {
    const existing = this.db
      .query<{ price: number; previous_price: number | null; price_changed_at: string | null }, [string]>(
        "SELECT price, previous_price, price_changed_at FROM listings WHERE id = ?"
      )
      .get(listing.id);

    if (!existing) {
      this.db
        .query(
          `INSERT INTO listings (
            id, formatted_address, address_line1, city, state, zip_code,
            latitude, longitude, property_type, bedrooms, bathrooms,
            square_footage, lot_size, year_built, price, previous_price,
            price_changed_at, status, listed_date, days_on_market,
            agent_name, agent_phone, agent_email, agent_website, raw_json,
            first_seen_at, last_seen_at, active
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`
        )
        .run(
          listing.id,
          listing.formattedAddress,
          listing.addressLine1,
          listing.city,
          listing.state,
          listing.zipCode,
          listing.latitude,
          listing.longitude,
          listing.propertyType,
          listing.bedrooms,
          listing.bathrooms,
          listing.squareFootage,
          listing.lotSize,
          listing.yearBuilt,
          listing.price,
          listing.status,
          listing.listedDate,
          listing.daysOnMarket,
          listing.agentName,
          listing.agentPhone,
          listing.agentEmail,
          listing.agentWebsite,
          listing.rawJson ?? null,
          nowIso,
          nowIso
        );

      this.db
        .query("INSERT INTO price_history (listing_id, price, recorded_at) VALUES (?, ?, ?)")
        .run(listing.id, listing.price, nowIso);

      return { isNew: true, previousPrice: null, priceDropped: false };
    }

    const priceChanged = existing.price !== listing.price;
    const priceDropped = listing.price < existing.price;
    const prevPrice = priceChanged ? existing.price : existing.previous_price;
    const changedAt = priceChanged ? nowIso : existing.price_changed_at;

    this.db
      .query(
        `UPDATE listings SET
          formatted_address = ?, address_line1 = ?, city = ?, state = ?, zip_code = ?,
          latitude = ?, longitude = ?, property_type = ?, bedrooms = ?, bathrooms = ?,
          square_footage = ?, lot_size = ?, year_built = ?, price = ?,
          previous_price = ?, price_changed_at = ?, status = ?, listed_date = ?,
          days_on_market = ?, agent_name = ?, agent_phone = ?, agent_email = ?,
          agent_website = ?, raw_json = COALESCE(?, raw_json), last_seen_at = ?, active = 1
        WHERE id = ?`
      )
      .run(
        listing.formattedAddress,
        listing.addressLine1,
        listing.city,
        listing.state,
        listing.zipCode,
        listing.latitude,
        listing.longitude,
        listing.propertyType,
        listing.bedrooms,
        listing.bathrooms,
        listing.squareFootage,
        listing.lotSize,
        listing.yearBuilt,
        listing.price,
        prevPrice,
        changedAt,
        listing.status,
        listing.listedDate,
        listing.daysOnMarket,
        listing.agentName,
        listing.agentPhone,
        listing.agentEmail,
        listing.agentWebsite,
        listing.rawJson ?? null,
        nowIso,
        listing.id
      );

    if (priceChanged) {
      this.db
        .query("INSERT INTO price_history (listing_id, price, recorded_at) VALUES (?, ?, ?)")
        .run(listing.id, listing.price, nowIso);
    }

    return {
      isNew: false,
      previousPrice: priceChanged ? existing.price : null,
      priceDropped,
    };
  }

  markMissingInactive(seenIds: Set<string>): number {
    const activeRows = this.db
      .query<{ id: string }, []>("SELECT id FROM listings WHERE active = 1 AND id NOT LIKE 'fb-%'")
      .all();
    let count = 0;
    const update = this.db.query("UPDATE listings SET active = 0 WHERE id = ?");
    for (const row of activeRows) {
      if (!seenIds.has(row.id)) {
        update.run(row.id);
        count++;
      }
    }
    return count;
  }

  /**
   * Deactivate FB Marketplace listings missing from a feed sync,
   * unless saved/contacted/off_market or rated >= 4 by any reviewer.
   */
  markMissingFbInactive(seenFbIds: Set<string>): number {
    const activeFb = this.db
      .query<{ id: string }, []>(
        `SELECT l.id
         FROM listings l
         LEFT JOIN listing_triage t ON t.listing_id = l.id
         WHERE l.active = 1
           AND l.id LIKE 'fb-%'
           AND (t.status IS NULL OR t.status NOT IN ('saved', 'contacted', 'off_market'))
           AND NOT EXISTS (
             SELECT 1 FROM listing_reviews r
             WHERE r.listing_id = l.id AND r.rating >= 4
           )`
      )
      .all();

    let count = 0;
    const update = this.db.query("UPDATE listings SET active = 0 WHERE id = ?");
    for (const row of activeFb) {
      if (!seenFbIds.has(row.id)) {
        update.run(row.id);
        count++;
      }
    }
    return count;
  }

  getEnrichment(listingId: string): EnrichmentRecord | null {
    const row = this.db
      .query<any, [string]>("SELECT * FROM enrichments WHERE listing_id = ?")
      .get(listingId);
    if (!row) return null;
    return this.rowToEnrichment(row);
  }

  saveEnrichment(e: EnrichmentRecord): void {
    this.db
      .query(
        `INSERT INTO enrichments (
          listing_id, floor_count, has_garage, garage_spaces, garage_type,
          work_drive_minutes, work_distance_miles, airport_drive_minutes,
          airport_distance_miles, fiber_status, fiber_providers, enriched_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(listing_id) DO UPDATE SET
          floor_count = excluded.floor_count,
          has_garage = excluded.has_garage,
          garage_spaces = excluded.garage_spaces,
          garage_type = excluded.garage_type,
          work_drive_minutes = excluded.work_drive_minutes,
          work_distance_miles = excluded.work_distance_miles,
          airport_drive_minutes = excluded.airport_drive_minutes,
          airport_distance_miles = excluded.airport_distance_miles,
          fiber_status = excluded.fiber_status,
          fiber_providers = excluded.fiber_providers,
          enriched_at = excluded.enriched_at`
      )
      .run(
        e.listingId,
        e.floorCount,
        e.hasGarage === null ? null : e.hasGarage ? 1 : 0,
        e.garageSpaces,
        e.garageType,
        e.workDriveMinutes,
        e.workDistanceMiles,
        e.airportDriveMinutes,
        e.airportDistanceMiles,
        e.fiberStatus,
        JSON.stringify(e.fiberProviders),
        e.enrichedAt
      );
  }

  saveTriage(
    listingId: string,
    status: TriageStatus,
    notes: string,
    nowIso = new Date().toISOString()
  ): TriageRecord {
    this.db
      .query(
        `INSERT INTO listing_triage (listing_id, status, notes, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(listing_id) DO UPDATE SET
           status = excluded.status,
           notes = excluded.notes,
           updated_at = excluded.updated_at`
      )
      .run(listingId, status, notes, nowIso);

    return {
      listingId,
      status,
      notes,
      updatedAt: nowIso,
    };
  }

  saveReview(
    listingId: string,
    reviewer: string,
    rating: number | null,
    notes: string,
    nowIso = new Date().toISOString()
  ): ReviewRecord {
    const cleanReviewer = reviewer.trim();
    const cleanNotes = notes.trim();
    if (rating === null && cleanNotes === "") {
      this.db
        .query("DELETE FROM listing_reviews WHERE listing_id = ? AND reviewer = ?")
        .run(listingId, cleanReviewer);
      return {
        listingId,
        reviewer: cleanReviewer,
        rating: null,
        notes: "",
        updatedAt: nowIso,
      };
    }

    this.db
      .query(
        `INSERT INTO listing_reviews (listing_id, reviewer, rating, notes, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(listing_id, reviewer) DO UPDATE SET
           rating = excluded.rating,
           notes = excluded.notes,
           updated_at = excluded.updated_at`
      )
      .run(listingId, cleanReviewer, rating, notes, nowIso);

    return {
      listingId,
      reviewer: cleanReviewer,
      rating,
      notes,
      updatedAt: nowIso,
    };
  }

  saveZillowDetails(
    listingId: string,
    details: Omit<ZillowDetailsRecord, "listingId" | "capturedAt">,
    nowIso = new Date().toISOString()
  ): ZillowDetailsRecord {
    const record: ZillowDetailsRecord = {
      listingId,
      ...details,
      capturedAt: nowIso,
    };
    this.db
      .query(
        `INSERT INTO listing_zillow_details (listing_id, details_json, captured_at)
         VALUES (?, ?, ?)
         ON CONFLICT(listing_id) DO UPDATE SET
           details_json = excluded.details_json,
           captured_at = excluded.captured_at`
      )
      .run(listingId, JSON.stringify(record), nowIso);
    return record;
  }

  getDeepDive(listingId: string): DeepDiveRecord | null {
    const row = this.db
      .query<any, [string]>("SELECT * FROM listing_deep_dives WHERE listing_id = ?")
      .get(listingId);
    if (!row) return null;
    return this.rowToDeepDive(row);
  }

  savePropertyDeepDive(
    listingId: string,
    details: PropertyRecordDetails | null,
    nowIso = new Date().toISOString()
  ): void {
    this.db
      .query(
        `INSERT INTO listing_deep_dives (
          listing_id, property_fetched_at, hoa_fee, owner_name, owner_type,
          owner_occupied, owner_mailing_state, last_sale_date, last_sale_price,
          property_raw_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(listing_id) DO UPDATE SET
          property_fetched_at = excluded.property_fetched_at,
          hoa_fee = excluded.hoa_fee,
          owner_name = excluded.owner_name,
          owner_type = excluded.owner_type,
          owner_occupied = excluded.owner_occupied,
          owner_mailing_state = excluded.owner_mailing_state,
          last_sale_date = excluded.last_sale_date,
          last_sale_price = excluded.last_sale_price,
          property_raw_json = excluded.property_raw_json`
      )
      .run(
        listingId,
        nowIso,
        details?.hoaFee ?? null,
        details?.ownerName ?? null,
        details?.ownerType ?? null,
        details?.ownerOccupied == null ? null : details.ownerOccupied ? 1 : 0,
        details?.ownerMailingState ?? null,
        details?.lastSaleDate ?? null,
        details?.lastSalePrice ?? null,
        details?.rawJson ?? null
      );

    if (details) {
      const existing = this.getEnrichment(listingId);
      this.saveEnrichment({
        listingId,
        floorCount: details.floorCount ?? existing?.floorCount ?? null,
        hasGarage: details.hasGarage ?? existing?.hasGarage ?? null,
        garageSpaces: details.garageSpaces ?? existing?.garageSpaces ?? null,
        garageType: details.garageType ?? existing?.garageType ?? null,
        workDriveMinutes: existing?.workDriveMinutes ?? null,
        workDistanceMiles: existing?.workDistanceMiles ?? null,
        airportDriveMinutes: existing?.airportDriveMinutes ?? null,
        airportDistanceMiles: existing?.airportDistanceMiles ?? null,
        fiberStatus: existing?.fiberStatus ?? "unknown",
        fiberProviders: existing?.fiberProviders ?? [],
        enrichedAt: existing?.enrichedAt ?? nowIso,
      });
    }
  }

  saveAvmDeepDive(
    listingId: string,
    avm: RentEstimateRecord | null,
    nowIso = new Date().toISOString()
  ): void {
    this.db
      .query(
        `INSERT INTO listing_deep_dives (
          listing_id, avm_fetched_at, avm_rent, avm_rent_low, avm_rent_high,
          avm_comps, avm_raw_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(listing_id) DO UPDATE SET
          avm_fetched_at = excluded.avm_fetched_at,
          avm_rent = excluded.avm_rent,
          avm_rent_low = excluded.avm_rent_low,
          avm_rent_high = excluded.avm_rent_high,
          avm_comps = excluded.avm_comps,
          avm_raw_json = excluded.avm_raw_json`
      )
      .run(
        listingId,
        nowIso,
        avm?.rent ?? null,
        avm?.rentRangeLow ?? null,
        avm?.rentRangeHigh ?? null,
        JSON.stringify(avm?.comps ?? []),
        avm?.rawJson ?? null
      );
  }

  getActiveListings(): StoredListing[] {
    return this.queryListings("WHERE l.active = 1");
  }

  getUiListings(): StoredListing[] {
    return this.queryListings(
      `WHERE l.active = 1
          OR (t.status IS NOT NULL AND t.status IN ('saved', 'contacted', 'off_market', 'hidden'))
          OR EXISTS (SELECT 1 FROM listing_reviews r WHERE r.listing_id = l.id)`
    );
  }

  private queryListings(whereClause: string): StoredListing[] {
    const rows = this.db
      .query<any, []>(
        `SELECT l.*,
          e.floor_count, e.has_garage, e.garage_spaces, e.garage_type,
          e.work_drive_minutes, e.work_distance_miles,
          e.airport_drive_minutes, e.airport_distance_miles,
          e.fiber_status, e.fiber_providers, e.enriched_at,
          t.status AS triage_status, t.notes AS triage_notes, t.updated_at AS triage_updated_at,
          d.property_fetched_at, d.hoa_fee, d.owner_name, d.owner_type,
          d.owner_occupied, d.owner_mailing_state, d.last_sale_date, d.last_sale_price,
          d.property_raw_json, d.avm_fetched_at, d.avm_rent, d.avm_rent_low,
          d.avm_rent_high, d.avm_comps, d.avm_raw_json,
          zd.details_json AS zillow_details_json
        FROM listings l
        LEFT JOIN enrichments e ON e.listing_id = l.id
        LEFT JOIN listing_triage t ON t.listing_id = l.id
        LEFT JOIN listing_deep_dives d ON d.listing_id = l.id
        LEFT JOIN listing_zillow_details zd ON zd.listing_id = l.id
        ${whereClause}`
      )
      .all();

    const reviewRows = this.db
      .query<
        { listing_id: string; reviewer: string; rating: number | null; notes: string; updated_at: string },
        []
      >("SELECT listing_id, reviewer, rating, notes, updated_at FROM listing_reviews")
      .all();

    const reviewMap = new Map<string, Record<string, ReviewRecord>>();
    for (const rr of reviewRows) {
      let bucket = reviewMap.get(rr.listing_id);
      if (!bucket) {
        bucket = {};
        reviewMap.set(rr.listing_id, bucket);
      }
      bucket[rr.reviewer] = {
        listingId: rr.listing_id,
        reviewer: rr.reviewer,
        rating: rr.rating != null ? Number(rr.rating) : null,
        notes: rr.notes ?? "",
        updatedAt: rr.updated_at,
      };
    }

    return rows.map((r) => ({
      id: r.id,
      formattedAddress: r.formatted_address,
      addressLine1: r.address_line1,
      city: r.city,
      state: r.state,
      zipCode: r.zip_code,
      latitude: r.latitude,
      longitude: r.longitude,
      propertyType: r.property_type,
      bedrooms: r.bedrooms,
      bathrooms: r.bathrooms,
      squareFootage: r.square_footage,
      lotSize: r.lot_size,
      yearBuilt: r.year_built,
      price: r.price,
      previousPrice: r.previous_price,
      priceChangedAt: r.price_changed_at,
      status: r.status,
      listedDate: r.listed_date,
      daysOnMarket: r.days_on_market,
      agentName: r.agent_name,
      agentPhone: r.agent_phone,
      agentEmail: r.agent_email,
      agentWebsite: r.agent_website,
      rawJson: r.raw_json ?? null,
      zpid: r.zpid != null ? Number(r.zpid) : null,
      firstSeenAt: r.first_seen_at,
      lastSeenAt: r.last_seen_at,
      active: Boolean(r.active),
      enrichment: r.enriched_at ? this.rowToEnrichment({ ...r, listing_id: r.id }) : null,
      triage: r.triage_updated_at
        ? {
            listingId: r.id,
            status: (r.triage_status ?? "new") as TriageStatus,
            notes: r.triage_notes ?? "",
            updatedAt: r.triage_updated_at,
          }
        : null,
      deepDive:
        r.property_fetched_at || r.avm_fetched_at
          ? this.rowToDeepDive({ ...r, listing_id: r.id })
          : null,
      reviews: reviewMap.get(r.id) ?? {},
      zillowDetails: (() => {
        if (!r.zillow_details_json) return null;
        try {
          return JSON.parse(r.zillow_details_json) as ZillowDetailsRecord;
        } catch {
          return null;
        }
      })(),
    }));
  }

  private rowToDeepDive(r: any): DeepDiveRecord {
    let comps: RentComp[] = [];
    try {
      const parsed = JSON.parse(r.avm_comps ?? "[]");
      if (Array.isArray(parsed)) comps = parsed;
    } catch {
      comps = [];
    }
    return {
      listingId: r.listing_id,
      propertyFetchedAt: r.property_fetched_at ?? null,
      hoaFee: r.hoa_fee ?? null,
      ownerName: r.owner_name ?? null,
      ownerType: (r.owner_type ?? null) as OwnerType | null,
      ownerOccupied:
        r.owner_occupied === null || r.owner_occupied === undefined
          ? null
          : Boolean(r.owner_occupied),
      ownerMailingState: r.owner_mailing_state ?? null,
      lastSaleDate: r.last_sale_date ?? null,
      lastSalePrice: r.last_sale_price ?? null,
      propertyRawJson: r.property_raw_json ?? null,
      avmFetchedAt: r.avm_fetched_at ?? null,
      avmRent: r.avm_rent ?? null,
      avmRentLow: r.avm_rent_low ?? null,
      avmRentHigh: r.avm_rent_high ?? null,
      avmComps: comps,
      avmRawJson: r.avm_raw_json ?? null,
    };
  }

  private rowToEnrichment(r: any): EnrichmentRecord {
    return {
      listingId: r.listing_id,
      floorCount: r.floor_count ?? null,
      hasGarage: r.has_garage === null || r.has_garage === undefined ? null : Boolean(r.has_garage),
      garageSpaces: r.garage_spaces ?? null,
      garageType: r.garage_type ?? null,
      workDriveMinutes: r.work_drive_minutes ?? null,
      workDistanceMiles: r.work_distance_miles ?? null,
      airportDriveMinutes: r.airport_drive_minutes ?? null,
      airportDistanceMiles: r.airport_distance_miles ?? null,
      fiberStatus: (r.fiber_status ?? "unknown") as FiberStatus,
      fiberProviders: JSON.parse(r.fiber_providers ?? "[]"),
      enrichedAt: r.enriched_at,
    };
  }

  close(): void {
    this.db.close();
  }
}
