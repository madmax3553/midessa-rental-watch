import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { extname, resolve } from "node:path";
import { PROJECT_ROOT } from "./config.ts";
import type { RentalStore } from "./db.ts";
import { runSingleDeepDive } from "./deepDive.ts";
import {
  buildQuickLinks,
  buildZillowHomedetailsUrl,
  enrichListing,
  extractUnitToken,
  normalizeAddressForZillow,
} from "./enrich.ts";
import { formatDateLocal, runPoll } from "./poll.ts";
import { buildListingClusters, scoreListing } from "./scoring.ts";
import type {
  AppConfig,
  ListingRecord,
  StoredListing,
  TriageStatus,
  ZillowDetailsRecord,
  ZillowRoomInfo,
} from "./types.ts";

const VALID_TRIAGE_STATUSES = new Set<TriageStatus>(["new", "saved", "contacted", "off_market", "hidden"]);
const THUMB_DIR = resolve(PROJECT_ROOT, "data/thumbs");
const MAX_CAPTURED_PHOTOS = 30;

function sanitizeFileKey(id: string): string {
  return id.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 140);
}

function galleryDir(listingId: string): string {
  return resolve(THUMB_DIR, sanitizeFileKey(listingId));
}

function legacyCustomThumbPath(listingId: string): string {
  return resolve(THUMB_DIR, `${sanitizeFileKey(listingId)}_custom.jpg`);
}

function sanitizeZillowDetails(
  raw: unknown
): Omit<ZillowDetailsRecord, "listingId" | "capturedAt"> | null {
  if (!raw || typeof raw !== "object") return null;
  const d = raw as Record<string, unknown>;
  const cleanStr = (v: unknown, max = 300): string | null =>
    typeof v === "string" && v.trim() ? v.trim().slice(0, max) : null;
  const cleanNum = (v: unknown): number | null => {
    const n = Number(v);
    return Number.isFinite(n) && n > 0 ? n : null;
  };

  const appliances = Array.isArray(d.appliances)
    ? d.appliances
        .map((a) => (typeof a === "string" ? a.trim().slice(0, 80) : ""))
        .filter(Boolean)
        .slice(0, 20)
    : [];

  const rooms: ZillowRoomInfo[] = [];
  if (Array.isArray(d.rooms)) {
    for (const r of d.rooms) {
      if (!r || typeof r !== "object") continue;
      const rr = r as Record<string, unknown>;
      const roomType = cleanStr(rr.roomType, 80);
      if (!roomType) continue;
      rooms.push({
        roomType,
        level: cleanStr(rr.level, 40),
        dimensions: cleanStr(rr.dimensions, 60),
      });
      if (rooms.length >= 25) break;
    }
  }

  const out: Omit<ZillowDetailsRecord, "listingId" | "capturedAt"> = {
    description: cleanStr(d.description, 6000),
    zillowPrice: cleanNum(d.zillowPrice),
    homeStatus: cleanStr(d.homeStatus, 40),
    rentZestimate: cleanNum(d.rentZestimate),
    stories: cleanNum(d.stories),
    garageSpaces: cleanNum(d.garageSpaces),
    petPolicy: cleanStr(d.petPolicy, 240),
    laundry: cleanStr(d.laundry, 200),
    fencing: cleanStr(d.fencing, 200),
    appliances,
    cooling: cleanStr(d.cooling, 160),
    heating: cleanStr(d.heating, 160),
    depositAndFees: cleanStr(d.depositAndFees, 240),
    leaseTerm: cleanStr(d.leaseTerm, 160),
    rooms,
  };

  const hasAny = Boolean(
    out.description || out.zillowPrice || out.homeStatus || out.rentZestimate ||
    out.stories || out.garageSpaces || out.petPolicy || out.laundry || out.fencing ||
    out.appliances.length || out.cooling || out.heating || out.depositAndFees ||
    out.leaseTerm || out.rooms.length
  );
  return hasAny ? out : null;
}

interface FbCaptureInput {
  itemId?: unknown;
  url?: unknown;
  title?: unknown;
  location?: unknown;
  city?: unknown;
  state?: unknown;
  zipCode?: unknown;
  latitude?: unknown;
  longitude?: unknown;
  price?: unknown;
  bedrooms?: unknown;
  bathrooms?: unknown;
  squareFootage?: unknown;
  description?: unknown;
  images?: unknown;
}

function defaultCoordsForCity(city: string, config: AppConfig): { lat: number; lon: number } {
  const c = city.trim().toLowerCase();
  if (c.includes("odessa")) return { lat: 31.8457, lon: -102.3676 };
  if (c.includes("midland")) return { lat: 31.9973, lon: -102.0779 };
  if (c.includes("gardendale")) return { lat: 32.0209, lon: -102.3712 };
  return { lat: config.search.latitude, lon: config.search.longitude };
}

async function ingestFbListing(
  raw: FbCaptureInput,
  config: AppConfig,
  store: RentalStore,
  options: { replacePhotos: boolean }
): Promise<{ listingId: string; isNew: boolean; photosSaved: number } | null> {
  const itemId = typeof raw.itemId === "string" ? raw.itemId.replace(/\D/g, "") : "";
  const price = Number(raw.price);
  if (!itemId || !Number.isFinite(price) || price < 350 || price > 15000) return null;

  const id = `fb-${itemId}`;
  const url =
    typeof raw.url === "string" && /^https?:\/\//i.test(raw.url)
      ? raw.url.trim()
      : `https://www.facebook.com/marketplace/item/${itemId}/`;
  const title = typeof raw.title === "string" && raw.title.trim() ? raw.title.trim().slice(0, 180) : `FB Rental #${itemId}`;
  const location = typeof raw.location === "string" ? raw.location.trim().slice(0, 120) : "";
  const city = typeof raw.city === "string" && raw.city.trim() ? raw.city.trim() : location.split(",")[0]?.trim() || "Midland";
  const state = typeof raw.state === "string" && raw.state.trim() ? raw.state.trim() : "TX";
  const zipCode = typeof raw.zipCode === "string" ? raw.zipCode.trim() : "";

  const formattedAddress =
    location && !title.toLowerCase().includes(city.toLowerCase())
      ? `${title} (${location})`
      : title;

  const latNum = Number(raw.latitude);
  const lonNum = Number(raw.longitude);
  const fallbackCoords = defaultCoordsForCity(city, config);
  const latitude = Number.isFinite(latNum) && latNum > 25 && latNum < 37 ? latNum : fallbackCoords.lat;
  const longitude = Number.isFinite(lonNum) && lonNum > -107 && lonNum < -93 ? lonNum : fallbackCoords.lon;

  const bedrooms = raw.bedrooms != null && Number.isFinite(Number(raw.bedrooms)) ? Number(raw.bedrooms) : null;
  const bathrooms = raw.bathrooms != null && Number.isFinite(Number(raw.bathrooms)) ? Number(raw.bathrooms) : null;
  const squareFootage =
    raw.squareFootage != null && Number.isFinite(Number(raw.squareFootage)) ? Number(raw.squareFootage) : null;

  const nowIso = new Date().toISOString();
  const record: ListingRecord = {
    id,
    formattedAddress,
    addressLine1: title,
    city,
    state,
    zipCode,
    latitude,
    longitude,
    propertyType: "Single Family",
    bedrooms,
    bathrooms,
    squareFootage,
    lotSize: null,
    yearBuilt: null,
    price,
    status: "Active",
    listedDate: nowIso,
    daysOnMarket: 0,
    agentName: "Facebook Marketplace",
    agentPhone: null,
    agentEmail: null,
    agentWebsite: url,
    rawJson: JSON.stringify({ source: "facebook_marketplace", ...raw }),
  };

  const outcome = store.upsertListing(record, nowIso);

  if (!store.getEnrichment(id)) {
    try {
      const { enrichment } = await enrichListing(record, config, false, nowIso);
      store.saveEnrichment(enrichment);
    } catch {
      // Non-fatal; listing still saved
    }
  }

  const images = Array.isArray(raw.images)
    ? raw.images.filter((u): u is string => typeof u === "string" && /^https?:\/\//i.test(u))
    : [];
  let photosSaved = 0;
  if (images.length > 0 && (options.replacePhotos || getGalleryFiles(id).length === 0)) {
    photosSaved = await saveGalleryImages(id, images);
  }

  const description =
    typeof raw.description === "string" && raw.description.trim()
      ? raw.description.trim().slice(0, 6000)
      : null;
  if (description) {
    store.saveZillowDetails(
      id,
      {
        description,
        zillowPrice: null,
        homeStatus: null,
        rentZestimate: null,
        stories: null,
        garageSpaces: null,
        petPolicy: null,
        laundry: null,
        fencing: null,
        appliances: [],
        cooling: null,
        heating: null,
        depositAndFees: null,
        leaseTerm: null,
        rooms: [],
      },
      nowIso
    );
  }

  return { listingId: id, isNew: outcome.isNew, photosSaved };
}

function getGalleryFiles(listingId: string): string[] {
  const dir = galleryDir(listingId);
  if (existsSync(dir)) {
    const files = readdirSync(dir)
      .filter((f) => /^\d+\.(?:jpg|jpeg|webp|png)$/i.test(f))
      .sort((a, b) => Number.parseInt(a, 10) - Number.parseInt(b, 10))
      .map((f) => resolve(dir, f));
    if (files.length > 0) return files;
  }
  const legacy = legacyCustomThumbPath(listingId);
  if (existsSync(legacy)) return [legacy];
  return [];
}

function promoteGalleryPhoto(listingId: string, keyIndex: number): boolean {
  const files = getGalleryFiles(listingId);
  if (files.length === 0 || !Number.isInteger(keyIndex) || keyIndex < 0 || keyIndex >= files.length) {
    return false;
  }
  if (keyIndex === 0 || files.length === 1) return true;

  const dir = galleryDir(listingId);
  if (!existsSync(dir)) return false;

  const ordered = [files[keyIndex]!, ...files.filter((_, i) => i !== keyIndex)];
  const tempPaths = ordered.map((src, i) => {
    const ext = (extname(src) || ".jpg").toLowerCase();
    const tmp = resolve(dir, `tmp_reorder_${i}_${Date.now()}${ext}`);
    renameSync(src, tmp);
    return { tmp, ext };
  });
  tempPaths.forEach(({ tmp, ext }, i) => {
    renameSync(tmp, resolve(dir, `${i}${ext}`));
  });
  return true;
}

function normalizeAddr(s: string): string {
  return s
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function matchListingForCapture(
  listings: StoredListing[],
  zpid: number | null,
  address: string
): StoredListing | null {
  if (zpid && zpid > 0) {
    const byZpid = listings.find((l) => l.zpid === zpid);
    if (byZpid) return byZpid;
  }

  const norm = normalizeAddr(normalizeAddressForZillow(address));
  if (!norm) return null;

  // Exact formatted address match (normalized for County Rd / Hwy / unit formatting)
  for (const l of listings) {
    if (normalizeAddr(normalizeAddressForZillow(l.formattedAddress)) === norm) return l;
  }

  // Street line + zip or city match, respecting unit numbers on multi-unit addresses
  const incomingUnit = extractUnitToken(address);
  for (const l of listings) {
    const listingUnit = extractUnitToken(l.formattedAddress);
    if ((incomingUnit || listingUnit) && incomingUnit !== listingUnit) continue;
    const line1 = normalizeAddr(normalizeAddressForZillow(l.addressLine1));
    if (!line1) continue;
    if (norm.includes(line1) && (!l.zipCode || norm.includes(l.zipCode) || norm.includes(l.city.toLowerCase()))) {
      return l;
    }
  }

  return null;
}

function buildEsriSatelliteUrl(lat: number, lon: number, width = 440, height = 290): string {
  const dLat = 0.00032;
  const cosLat = Math.max(0.2, Math.cos((lat * Math.PI) / 180));
  const dLon = (dLat * (width / height)) / cosLat;
  const bbox = `${(lon - dLon).toFixed(6)},${(lat - dLat).toFixed(6)},${(lon + dLon).toFixed(6)},${(lat + dLat).toFixed(6)}`;
  const params = new URLSearchParams({
    bbox,
    bboxSR: "4326",
    imageSR: "4326",
    size: `${width},${height}`,
    format: "jpg",
    f: "image",
  });
  return `https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/export?${params.toString()}`;
}

interface ZillowAutocompleteResult {
  display?: string;
  resultType?: string;
  metaData?: {
    addressType?: string;
    streetNumber?: string;
    city?: string;
    zipCode?: string;
    unitNumber?: string;
    zpid?: number;
  };
}

function pickValidatedZillowMatch(
  results: ZillowAutocompleteResult[],
  listing: StoredListing,
  listingUnit: string | null,
  allowBuildingFallback: boolean
): { zpid: number; display: string; unit: string | null } | null {
  const expectedStreetNum = listing.addressLine1.trim().match(/^\d+/)?.[0] ?? null;
  const valid: Array<{ zpid: number; display: string; unit: string | null; isRental: boolean }> = [];

  for (const r of results) {
    if (r.resultType && r.resultType !== "Address") continue;
    const meta = r.metaData;
    const zpid = meta?.zpid;
    if (typeof zpid !== "number" || zpid <= 0) continue;

    if (expectedStreetNum && meta?.streetNumber && meta.streetNumber.trim() !== expectedStreetNum) {
      continue;
    }
    if (listing.zipCode && meta?.zipCode && meta.zipCode.trim() !== listing.zipCode.trim()) {
      continue;
    }
    if (!meta?.zipCode && listing.city && meta?.city && meta.city.trim().toLowerCase() !== listing.city.trim().toLowerCase()) {
      continue;
    }

    const resultUnit = meta?.unitNumber?.trim()
      ? meta.unitNumber.trim().toUpperCase()
      : extractUnitToken(r.display ?? "");

    if (listingUnit) {
      if (!allowBuildingFallback) {
        if (resultUnit !== listingUnit) continue;
      } else if (resultUnit && resultUnit !== listingUnit) {
        continue;
      }
    } else if (resultUnit) {
      continue;
    }

    valid.push({
      zpid,
      display: r.display?.trim() || listing.formattedAddress,
      unit: resultUnit,
      isRental: meta?.addressType === "rental_address",
    });
  }

  if (valid.length === 0) return null;
  const best = valid.find((v) => v.isRental) ?? valid[0]!;
  return { zpid: best.zpid, display: best.display, unit: best.unit };
}

async function resolveZillowUrl(listing: StoredListing, store: RentalStore): Promise<string> {
  if (listing.zpid && listing.zpid > 0) {
    return buildZillowHomedetailsUrl(listing.formattedAddress, listing.zpid);
  }

  const listingUnit = extractUnitToken(listing.formattedAddress);
  const normalized = normalizeAddressForZillow(listing.formattedAddress);
  const raw = listing.formattedAddress.trim();
  const withoutUnit = normalized
    .replace(/\s+#[A-Za-z0-9-]+\b/g, "")
    .replace(/\s+/g, " ")
    .trim();

  const queries: Array<{ q: string; allowBuildingFallback: boolean }> = [
    { q: normalized, allowBuildingFallback: false },
  ];
  if (raw && raw !== normalized) {
    queries.push({ q: raw, allowBuildingFallback: false });
  }
  if (withoutUnit && withoutUnit !== normalized) {
    queries.push({ q: withoutUnit, allowBuildingFallback: true });
  }

  for (const { q, allowBuildingFallback } of queries) {
    try {
      const res = await fetch(
        `https://www.zillowstatic.com/autocomplete/v3/suggestions?q=${encodeURIComponent(q)}`,
        {
          headers: { "User-Agent": "midessa-rental-watch/0.1", Accept: "application/json" },
          signal: AbortSignal.timeout(4000),
        }
      );
      if (!res.ok) continue;
      const json = (await res.json()) as { results?: ZillowAutocompleteResult[] };
      const match = pickValidatedZillowMatch(
        json.results ?? [],
        listing,
        listingUnit,
        allowBuildingFallback
      );
      if (match) {
        if (!listingUnit || match.unit === listingUnit) {
          listing.zpid = match.zpid;
          store.saveZpid(listing.id, match.zpid);
        }
        return buildZillowHomedetailsUrl(match.display, match.zpid);
      }
    } catch {
      // Try next candidate or fall back to address slug below
    }
  }

  return buildQuickLinks(listing).zillow;
}

async function fetchImageBytes(imageUrl: string): Promise<{ bytes: Uint8Array; ext: string } | null> {
  if (!/^https?:\/\//i.test(imageUrl)) return null;
  try {
    const res = await fetch(imageUrl, {
      headers: {
        "User-Agent":
          "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
      },
      signal: AbortSignal.timeout(8000),
    });
    const ct = (res.headers.get("content-type") ?? "").toLowerCase();
    if (!res.ok || !ct.startsWith("image/")) return null;
    const bytes = new Uint8Array(await res.arrayBuffer());
    if (bytes.byteLength < 1000) return null;
    const ext = ct.includes("webp") ? "webp" : ct.includes("png") ? "png" : "jpg";
    return { bytes, ext };
  } catch {
    return null;
  }
}

async function saveGalleryImages(listingId: string, imageUrls: string[]): Promise<number> {
  const unique = Array.from(new Set(imageUrls.map((u) => u.trim()).filter(Boolean))).slice(
    0,
    MAX_CAPTURED_PHOTOS
  );
  if (unique.length === 0) return 0;

  const results = await Promise.all(unique.map((u) => fetchImageBytes(u)));
  const valid = results.filter((r): r is { bytes: Uint8Array; ext: string } => r !== null);
  if (valid.length === 0) return 0;

  const dir = galleryDir(listingId);
  if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });

  valid.forEach((img, idx) => {
    writeFileSync(resolve(dir, `${idx}.${img.ext}`), img.bytes);
  });

  const legacy = legacyCustomThumbPath(listingId);
  if (existsSync(legacy)) unlinkSync(legacy);

  return valid.length;
}

function clearGalleryImages(listingId: string): void {
  const dir = galleryDir(listingId);
  if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
  const legacy = legacyCustomThumbPath(listingId);
  if (existsSync(legacy)) unlinkSync(legacy);
}

async function fetchOrCacheThumbnail(
  listing: StoredListing,
  idx = 0
): Promise<{ bytes: Uint8Array; contentType: string } | null> {
  mkdirSync(THUMB_DIR, { recursive: true });

  const gallery = getGalleryFiles(listing.id);
  if (gallery.length > 0) {
    const safeIdx = ((idx % gallery.length) + gallery.length) % gallery.length;
    const filePath = gallery[safeIdx]!;
    const contentType = filePath.endsWith(".webp")
      ? "image/webp"
      : filePath.endsWith(".png")
        ? "image/png"
        : "image/jpeg";
    return { bytes: new Uint8Array(readFileSync(filePath)), contentType };
  }

  const googleKey = (process.env.GOOGLE_MAPS_API_KEY ?? "").trim();
  const mode = googleKey ? "sv" : "sat";
  const cachePath = resolve(THUMB_DIR, `${sanitizeFileKey(listing.id)}_${mode}.jpg`);

  if (existsSync(cachePath)) {
    return { bytes: new Uint8Array(readFileSync(cachePath)), contentType: "image/jpeg" };
  }

  const urls: string[] = [];
  if (googleKey) {
    urls.push(
      `https://maps.googleapis.com/maps/api/streetview?size=440x290&location=${listing.latitude},${listing.longitude}&return_error_code=true&key=${encodeURIComponent(googleKey)}`
    );
  }
  urls.push(buildEsriSatelliteUrl(listing.latitude, listing.longitude));

  for (const url of urls) {
    const fetched = await fetchImageBytes(url);
    if (!fetched) continue;
    writeFileSync(cachePath, fetched.bytes);
    return { bytes: fetched.bytes, contentType: "image/jpeg" };
  }

  return null;
}

function renderUiHtml(): string {
  return `<!doctype html>
<html lang="en" data-theme="dark">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Midessa Rental Watch</title>
  <script>
    (() => {
      const saved = localStorage.getItem("mrw-theme");
      document.documentElement.setAttribute("data-theme", saved === "light" ? "light" : "dark");
    })();
  </script>
  <style>
    :root, [data-theme="dark"] {
      --bg: #0d1117;
      --surface: #161b22;
      --surface-alt: #1f2630;
      --surface-hover: #262f3d;
      --border: #30363d;
      --border-soft: #242b33;
      --text: #e6edf3;
      --text-secondary: #c9d1d9;
      --muted: #8b949e;
      --accent: #58a6ff;
      --accent-strong: #1f6feb;
      --accent-soft: rgba(56, 139, 253, 0.15);
      --accent-border: rgba(56, 139, 253, 0.35);
      --green: #3fb950;
      --green-soft: rgba(46, 160, 67, 0.16);
      --green-border: rgba(63, 185, 80, 0.35);
      --amber: #d29922;
      --amber-soft: rgba(210, 153, 34, 0.18);
      --red: #f85149;
      --red-soft: rgba(248, 81, 73, 0.16);
      --red-border: rgba(248, 81, 73, 0.38);
      --purple: #bc8cff;
      --purple-soft: rgba(188, 140, 255, 0.16);
      --purple-border: rgba(188, 140, 255, 0.38);
      --shadow: 0 2px 8px rgba(0, 0, 0, 0.32);
      --radius: 10px;
      color-scheme: dark;
    }

    [data-theme="light"] {
      --bg: #f5f6f8;
      --surface: #ffffff;
      --surface-alt: #f6f8fa;
      --surface-hover: #eaeef2;
      --border: #d8dee4;
      --border-soft: #ebeff3;
      --text: #161b22;
      --text-secondary: #24292f;
      --muted: #57606a;
      --accent: #0969da;
      --accent-strong: #0969da;
      --accent-soft: #ddf4ff;
      --accent-border: #a6d5fa;
      --green: #1a7f37;
      --green-soft: #dafbe1;
      --green-border: #9be9a8;
      --amber: #9a6700;
      --amber-soft: #fff8c5;
      --red: #cf222e;
      --red-soft: #ffebe9;
      --red-border: #ffcecb;
      --purple: #8250df;
      --purple-soft: #fbefff;
      --purple-border: #d8b9ff;
      --shadow: 0 1px 3px rgba(0, 0, 0, 0.05);
      color-scheme: light;
    }

    * { box-sizing: border-box; }
    body {
      margin: 0;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      background: var(--bg);
      color: var(--text);
      line-height: 1.45;
    }

    .container { max-width: 1160px; margin: 0 auto; padding: 20px 16px 64px; }

    header {
      display: flex;
      justify-content: space-between;
      align-items: center;
      flex-wrap: wrap;
      gap: 12px;
      margin-bottom: 16px;
    }

    h1 { margin: 0; font-size: 22px; letter-spacing: -0.01em; }
    .subtitle { font-size: 13px; color: var(--muted); margin-top: 2px; }

    .header-right { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
    .stats { display: flex; gap: 8px; flex-wrap: wrap; font-size: 12px; }
    .stat-pill {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 999px;
      padding: 4px 10px;
      color: var(--muted);
    }
    .stat-pill strong { color: var(--text); }

    .theme-btn {
      border: 1px solid var(--border);
      background: var(--surface);
      color: var(--text);
      border-radius: 8px;
      padding: 6px 11px;
      font-size: 12.5px;
      font-weight: 600;
      cursor: pointer;
    }
    .theme-btn:hover { background: var(--surface-hover); }

    .poll-btn {
      border: 1px solid var(--accent-border);
      background: var(--accent-soft);
      color: var(--accent);
      border-radius: 8px;
      padding: 6px 12px;
      font-size: 12.5px;
      font-weight: 600;
      cursor: pointer;
    }
    .poll-btn:hover:not(:disabled) { background: var(--accent-strong); border-color: var(--accent-strong); color: #fff; }
    .poll-btn:disabled { opacity: 0.6; cursor: wait; }

    .poll-status {
      font-size: 12px;
      margin-top: 4px;
      color: var(--accent);
      min-height: 16px;
    }
    .poll-status.ok { color: var(--green); }
    .poll-status.warn { color: var(--amber); }
    .poll-status.err { color: var(--red); }

    .panel {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: var(--radius);
      padding: 14px 16px;
      margin-bottom: 14px;
      box-shadow: var(--shadow);
    }

    .tabs {
      display: flex;
      gap: 6px;
      flex-wrap: wrap;
      margin-bottom: 12px;
      border-bottom: 1px solid var(--border-soft);
      padding-bottom: 10px;
    }

    .tab {
      border: 1px solid transparent;
      background: transparent;
      color: var(--muted);
      padding: 6px 12px;
      border-radius: 8px;
      font-size: 13px;
      font-weight: 600;
      cursor: pointer;
    }
    .tab:hover { background: var(--surface-alt); color: var(--text); }
    .tab.active {
      background: var(--accent-soft);
      color: var(--accent);
      border-color: var(--accent-border);
    }

    .filters-grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(150px, 1fr));
      gap: 10px;
      align-items: end;
    }

    .field { display: flex; flex-direction: column; gap: 4px; }
    .field.wide { grid-column: span 2; }
    @media (max-width: 640px) { .field.wide { grid-column: span 1; } }

    .field label {
      font-size: 11px;
      font-weight: 600;
      text-transform: uppercase;
      letter-spacing: 0.03em;
      color: var(--muted);
    }

    input[type="text"], input[type="number"] {
      width: 100%;
      padding: 7px 10px;
      border: 1px solid var(--border);
      border-radius: 7px;
      font-size: 13px;
      background: var(--surface-alt);
      color: var(--text);
    }

    input:focus {
      outline: none;
      border-color: var(--accent);
      box-shadow: 0 0 0 2px var(--accent-soft);
    }

    .zip-bar {
      display: flex;
      align-items: center;
      gap: 6px;
      flex-wrap: wrap;
      margin-top: 12px;
      padding-top: 10px;
      border-top: 1px solid var(--border-soft);
      font-size: 12px;
    }

    .bar-label { font-weight: 600; color: var(--muted); margin-right: 4px; font-size: 12px; }

    .chip {
      border: 1px solid var(--border);
      background: var(--surface-alt);
      color: var(--muted);
      border-radius: 999px;
      padding: 3px 10px;
      font-size: 12px;
      cursor: pointer;
    }
    .chip:hover { color: var(--text); background: var(--surface-hover); }
    .chip.active { background: var(--accent-strong); border-color: var(--accent-strong); color: #fff; }

    .chip-action {
      border: none;
      background: none;
      color: var(--accent);
      font-size: 12px;
      font-weight: 600;
      cursor: pointer;
      padding: 3px 6px;
    }

    .sort-bar {
      display: flex;
      justify-content: space-between;
      align-items: center;
      flex-wrap: wrap;
      gap: 10px;
      margin: 0 2px 12px;
    }

    .sort-pills { display: flex; align-items: center; flex-wrap: wrap; gap: 6px; }
    .sort-pill {
      border: 1px solid var(--border);
      background: var(--surface);
      color: var(--muted);
      border-radius: 7px;
      padding: 5px 10px;
      font-size: 12.5px;
      font-weight: 600;
      cursor: pointer;
    }
    .sort-pill:hover { background: var(--surface-hover); color: var(--text); }
    .sort-pill.active {
      background: var(--accent-soft);
      color: var(--accent);
      border-color: var(--accent-border);
    }

    .results-count { font-size: 13px; color: var(--muted); }
    .cards { display: flex; flex-direction: column; gap: 12px; }

    .card {
      display: grid;
      grid-template-columns: 240px 1fr;
      gap: 16px;
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: var(--radius);
      padding: 14px;
      box-shadow: var(--shadow);
      transition: border-color 0.15s ease;
    }
    @media (max-width: 760px) { .card { grid-template-columns: 1fr; } }

    .card.status-saved { border-left: 4px solid var(--green); }
    .card.status-contacted { border-left: 4px solid var(--purple); }
    .card.status-hidden { opacity: 0.6; }

    .thumb-wrap {
      position: relative;
      display: block;
      width: 100%;
      aspect-ratio: 440 / 290;
      border-radius: 8px;
      overflow: hidden;
      background: var(--surface-alt);
      border: 1px solid var(--border-soft);
      align-self: start;
    }

    .thumb-link { display: block; width: 100%; height: 100%; }
    .thumb-img {
      width: 100%;
      height: 100%;
      object-fit: cover;
      display: block;
      transition: transform 0.2s ease;
    }
    .thumb-wrap:hover .thumb-img { transform: scale(1.02); }

    .thumb-pin {
      position: absolute;
      left: 50%;
      top: 50%;
      width: 12px;
      height: 12px;
      transform: translate(-50%, -50%);
      border-radius: 50%;
      background: rgba(88, 166, 255, 0.9);
      border: 2px solid #fff;
      box-shadow: 0 0 0 3px rgba(0, 0, 0, 0.45);
      pointer-events: none;
    }

    .thumb-nav {
      position: absolute;
      top: 50%;
      transform: translateY(-50%);
      width: 26px;
      height: 26px;
      border-radius: 50%;
      border: 1px solid rgba(255, 255, 255, 0.25);
      background: rgba(13, 17, 23, 0.72);
      color: #fff;
      font-size: 16px;
      line-height: 1;
      display: flex;
      align-items: center;
      justify-content: center;
      cursor: pointer;
    }
    .thumb-nav:hover { background: rgba(13, 17, 23, 0.95); }
    .thumb-nav.prev { left: 6px; }
    .thumb-nav.next { right: 6px; }

    .thumb-count {
      position: absolute;
      top: 7px;
      right: 7px;
      padding: 2px 7px;
      border-radius: 999px;
      font-size: 11px;
      font-weight: 600;
      color: #fff;
      background: rgba(13, 17, 23, 0.78);
      border: 1px solid rgba(255, 255, 255, 0.2);
      pointer-events: none;
    }

    .thumb-overlay {
      position: absolute;
      left: 7px;
      right: 7px;
      bottom: 7px;
      display: flex;
      justify-content: space-between;
      align-items: center;
      pointer-events: none;
    }

    .thumb-pill {
      pointer-events: auto;
      padding: 3px 7px;
      border-radius: 6px;
      font-size: 11px;
      font-weight: 600;
      text-decoration: none;
      color: #fff;
      background: rgba(13, 17, 23, 0.78);
      border: 1px solid rgba(255, 255, 255, 0.2);
      backdrop-filter: blur(4px);
      cursor: pointer;
    }
    .thumb-pill:hover { background: rgba(13, 17, 23, 0.95); }

    .card-body { min-width: 0; display: flex; flex-direction: column; }

    .card-top {
      display: flex;
      justify-content: space-between;
      align-items: baseline;
      gap: 12px;
      flex-wrap: wrap;
    }

    .address { font-size: 16px; font-weight: 700; color: var(--text); }
    .price-wrap { display: flex; align-items: baseline; gap: 8px; }
    .price { font-size: 17px; font-weight: 700; color: var(--accent); }
    .price-drop {
      font-size: 12px;
      font-weight: 600;
      background: var(--amber-soft);
      color: var(--amber);
      padding: 2px 7px;
      border-radius: 999px;
    }

    .badges { display: flex; flex-wrap: wrap; gap: 6px; margin: 7px 0; font-size: 12px; }
    .badge {
      display: inline-flex;
      align-items: center;
      padding: 2px 9px;
      border-radius: 999px;
      font-weight: 600;
      background: var(--surface-alt);
      color: var(--muted);
      border: 1px solid var(--border);
    }
    .badge.score { background: var(--accent-soft); color: var(--accent); border-color: var(--accent-border); }
    .badge.facebook { background: rgba(24, 119, 242, 0.16); color: #60a5fa; border-color: rgba(24, 119, 242, 0.4); }
    .badge.fiber { background: var(--green-soft); color: var(--green); border-color: var(--green-border); }
    .badge.saved { background: var(--green-soft); color: var(--green); border-color: var(--green-border); }
    .badge.contacted { background: var(--purple-soft); color: var(--purple); border-color: var(--purple-border); }
    .badge.off_market { background: var(--amber-soft); color: var(--amber); border-color: var(--amber); }
    .badge.hidden { background: var(--red-soft); color: var(--red); border-color: var(--red-border); }
    .badge.deal-good { background: var(--green-soft); color: var(--green); border-color: var(--green-border); }
    .badge.deal-high { background: var(--amber-soft); color: var(--amber); border-color: var(--amber); }
    .badge.deal-fair { background: var(--surface-alt); color: var(--text-secondary); border-color: var(--border); }
    .badge.complex { background: var(--amber-soft); color: var(--amber); border-color: transparent; }

    .deep-dive-box {
      margin: 6px 0 2px;
      padding: 8px 10px;
      border-radius: 8px;
      background: var(--surface-alt);
      border: 1px solid var(--border-soft);
      font-size: 12.5px;
      color: var(--text-secondary);
    }
    .deep-dive-meta { display: flex; flex-wrap: wrap; gap: 10px; align-items: center; }
    .deep-dive-comps { margin-top: 6px; }
    .deep-dive-comps summary { cursor: pointer; color: var(--accent); font-weight: 600; }
    .deep-dive-comps ul { margin: 6px 0 0; padding-left: 18px; color: var(--muted); }
    .deep-dive-comps li { margin: 2px 0; }

    .deep-dive-btn {
      display: inline-flex;
      align-items: center;
      padding: 5px 10px;
      border-radius: 7px;
      font-size: 12.5px;
      font-weight: 600;
      background: var(--purple-soft);
      color: var(--purple);
      border: 1px solid var(--purple-border);
      cursor: pointer;
    }
    .deep-dive-btn:hover:not(:disabled) { background: var(--surface-hover); }
    .deep-dive-btn:disabled { opacity: 0.6; cursor: wait; }

    .specs { font-size: 13.5px; color: var(--text-secondary); margin: 5px 0; }
    .contact {
      font-size: 13px;
      color: var(--muted);
      margin: 5px 0;
      display: flex;
      flex-wrap: wrap;
      gap: 10px;
      align-items: center;
    }
    .contact strong { color: var(--text-secondary); }
    .contact a { color: var(--accent); text-decoration: none; }
    .contact a:hover { text-decoration: underline; }

    .actions-row {
      display: flex;
      justify-content: space-between;
      align-items: center;
      flex-wrap: wrap;
      gap: 10px;
      margin-top: 10px;
      padding-top: 10px;
      border-top: 1px solid var(--border-soft);
    }

    .links { display: flex; flex-wrap: wrap; gap: 7px; }
    .link-btn {
      display: inline-flex;
      align-items: center;
      padding: 5px 10px;
      border-radius: 7px;
      font-size: 12.5px;
      font-weight: 600;
      text-decoration: none;
      background: var(--accent-soft);
      color: var(--accent);
      border: 1px solid var(--accent-border);
    }
    .link-btn:hover { background: var(--surface-hover); }
    .link-btn.secondary {
      background: var(--surface-alt);
      color: var(--text-secondary);
      border-color: var(--border);
    }
    .link-btn.secondary:hover { background: var(--surface-hover); }

    .triage-btns { display: flex; gap: 6px; flex-wrap: wrap; }
    .triage-btn {
      border: 1px solid var(--border);
      background: var(--surface-alt);
      color: var(--muted);
      border-radius: 7px;
      padding: 5px 10px;
      font-size: 12px;
      font-weight: 600;
      cursor: pointer;
    }
    .triage-btn:hover { background: var(--surface-hover); color: var(--text); }
    .triage-btn.active-saved { background: var(--green-soft); color: var(--green); border-color: var(--green-border); }
    .triage-btn.active-contacted { background: var(--purple-soft); color: var(--purple); border-color: var(--purple-border); }
    .triage-btn.active-off_market { background: var(--amber-soft); color: var(--amber); border-color: var(--amber); }
    .triage-btn.active-hidden { background: var(--red-soft); color: var(--red); border-color: var(--red-border); }
    .card.is-off-market { opacity: 0.74; }
    .card.is-off-market .address { text-decoration: line-through; text-decoration-color: var(--muted); }

    .notes-row { display: flex; gap: 8px; align-items: center; margin-top: 9px; }
    .notes-input { flex: 1; font-size: 12.5px !important; padding: 6px 9px !important; }
    .notes-status { font-size: 11.5px; color: var(--green); min-width: 48px; text-align: right; }

    .empty {
      text-align: center;
      padding: 40px 20px;
      color: var(--muted);
      background: var(--surface);
      border: 1px dashed var(--border);
      border-radius: var(--radius);
    }

    .reviewer-switcher {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      background: var(--surface-alt);
      border: 1px solid var(--border);
      border-radius: 999px;
      padding: 3px;
    }
    .reviewer-pill {
      border: none;
      background: transparent;
      color: var(--muted);
      border-radius: 999px;
      padding: 4px 10px;
      font-size: 12px;
      font-weight: 600;
      cursor: pointer;
    }
    .reviewer-pill:hover { color: var(--text); }
    .reviewer-pill.active {
      background: var(--accent);
      color: #fff;
    }

    .ai-prompt-btn {
      border: 1px solid var(--purple-border);
      background: var(--purple-soft);
      color: var(--purple);
      border-radius: 8px;
      padding: 6px 11px;
      font-size: 12.5px;
      font-weight: 600;
      cursor: pointer;
      white-space: nowrap;
    }
    .ai-prompt-btn:hover { background: var(--surface-hover); }

    .card.highlighted {
      border-color: var(--accent);
      box-shadow: 0 0 0 2px var(--accent-soft), 0 8px 24px rgba(0, 0, 0, 0.25);
    }

    .review-box {
      margin-top: 9px;
      padding: 8px 10px;
      border-radius: 8px;
      background: var(--surface-alt);
      border: 1px solid var(--border-soft);
      display: flex;
      flex-direction: column;
      gap: 7px;
    }
    .review-me {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 8px;
    }
    .review-label {
      font-size: 12px;
      font-weight: 700;
      color: var(--text-secondary);
      min-width: 52px;
    }
    .stars-row {
      display: inline-flex;
      gap: 2px;
      align-items: center;
    }
    .star-btn {
      border: 1px solid var(--border);
      background: var(--surface);
      color: var(--muted);
      border-radius: 5px;
      width: 26px;
      height: 24px;
      font-size: 12px;
      font-weight: 700;
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      padding: 0;
    }
    .star-btn:hover { border-color: var(--amber); color: var(--amber); }
    .star-btn.active {
      background: var(--amber-soft);
      border-color: var(--amber);
      color: var(--amber);
    }
    .review-note-input {
      flex: 1;
      min-width: 180px;
      font-size: 12.5px !important;
      padding: 5px 8px !important;
    }
    .review-status {
      font-size: 11px;
      color: var(--green);
      min-width: 42px;
      text-align: right;
    }
    .partner-reviews {
      display: flex;
      flex-wrap: wrap;
      gap: 8px;
      font-size: 12px;
      color: var(--muted);
      padding-top: 4px;
      border-top: 1px dashed var(--border-soft);
    }
    .partner-chip {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      flex-wrap: wrap;
    }
    .partner-chip strong { color: var(--text-secondary); }
    .partner-stars { color: var(--amber); font-weight: 700; }

    .compare-toolbar {
      display: flex;
      justify-content: space-between;
      align-items: center;
      flex-wrap: wrap;
      gap: 10px;
      margin-bottom: 12px;
      padding: 10px 14px;
      border-radius: var(--radius);
      background: var(--surface);
      border: 1px solid var(--border);
    }
    .compare-toolbar-actions { display: flex; gap: 8px; flex-wrap: wrap; }
    .compare-cols {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
      gap: 10px;
      margin-top: 8px;
    }
    .compare-col {
      padding: 8px 10px;
      border-radius: 8px;
      background: var(--surface-alt);
      border: 1px solid var(--border-soft);
      display: flex;
      flex-direction: column;
      gap: 6px;
    }
    .compare-col.is-me { border-color: var(--accent-border); }
    .compare-col-head {
      display: flex;
      justify-content: space-between;
      align-items: center;
      font-size: 12.5px;
      font-weight: 700;
      color: var(--text-secondary);
    }
    .compare-col-note {
      font-size: 12.5px;
      color: var(--text-secondary);
      white-space: pre-wrap;
    }
    .compare-col-empty { font-size: 12px; color: var(--muted); font-style: italic; }

    .badge.agree-love { background: var(--green-soft); color: var(--green); border-color: var(--green-border); }
    .badge.agree-aligned { background: var(--accent-soft); color: var(--accent); border-color: var(--accent-border); }
    .badge.agree-split { background: var(--red-soft); color: var(--red); border-color: var(--red-border); }
    .badge.agree-waiting { background: var(--amber-soft); color: var(--amber); border-color: transparent; }

    .modal-backdrop {
      position: fixed;
      inset: 0;
      background: rgba(0, 0, 0, 0.65);
      display: none;
      align-items: center;
      justify-content: center;
      padding: 16px;
      z-index: 1000;
    }
    .modal-backdrop.open { display: flex; }
    .modal {
      width: 100%;
      max-width: 760px;
      max-height: 88vh;
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: var(--radius);
      padding: 16px;
      display: flex;
      flex-direction: column;
      gap: 10px;
      box-shadow: 0 18px 48px rgba(0, 0, 0, 0.45);
    }
    .modal-header {
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 10px;
    }
    .modal-header h2 { margin: 0; font-size: 16px; }
    .modal-controls {
      display: flex;
      flex-wrap: wrap;
      gap: 8px;
      align-items: center;
    }
    .modal-controls select,
    .modal-controls input {
      background: var(--surface-alt);
      color: var(--text);
      border: 1px solid var(--border);
      border-radius: 7px;
      padding: 6px 9px;
      font-size: 12.5px;
    }
    .modal-controls input { flex: 1; min-width: 220px; }
    .prompt-textarea {
      width: 100%;
      min-height: 300px;
      max-height: 50vh;
      resize: vertical;
      background: var(--surface-alt);
      color: var(--text);
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 10px;
      font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
      font-size: 12px;
      line-height: 1.45;
    }
    .modal-actions {
      display: flex;
      justify-content: flex-end;
      gap: 8px;
    }

    .toast {
      position: fixed;
      right: 18px;
      bottom: 18px;
      background: var(--surface);
      color: var(--text);
      border: 1px solid var(--accent-border);
      border-radius: 9px;
      padding: 9px 14px;
      font-size: 13px;
      font-weight: 600;
      box-shadow: 0 8px 24px rgba(0, 0, 0, 0.35);
      opacity: 0;
      pointer-events: none;
      transform: translateY(8px);
      transition: opacity 0.18s ease, transform 0.18s ease;
      z-index: 1100;
    }
    .toast.show { opacity: 1; transform: translateY(0); }

    .ico {
      width: 13px;
      height: 13px;
      display: inline-block;
      vertical-align: -2px;
      flex-shrink: 0;
      margin-right: 4px;
    }
    .thumb-pill .ico { margin-right: 0; }

    .address.clickable { cursor: pointer; }
    .address.clickable:hover { color: var(--accent); text-decoration: underline; }
    .thumb-link { cursor: pointer; }

    .detail-backdrop {
      position: fixed;
      inset: 0;
      background: rgba(0, 0, 0, 0.75);
      display: none;
      align-items: center;
      justify-content: center;
      padding: 14px;
      z-index: 950;
    }
    .detail-backdrop.open { display: flex; }
    .detail-modal {
      width: 100%;
      max-width: 1080px;
      max-height: 92vh;
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: var(--radius);
      display: flex;
      flex-direction: column;
      overflow: hidden;
      box-shadow: 0 24px 64px rgba(0, 0, 0, 0.55);
    }
    .detail-topbar {
      display: flex;
      justify-content: space-between;
      align-items: center;
      flex-wrap: wrap;
      gap: 10px;
      padding: 12px 16px;
      background: var(--surface-alt);
      border-bottom: 1px solid var(--border);
    }
    .detail-topbar-left { display: flex; align-items: baseline; flex-wrap: wrap; gap: 10px; }
    .detail-topbar-price { font-size: 20px; font-weight: 800; color: var(--accent); }
    .detail-topbar-addr { font-size: 15px; font-weight: 700; color: var(--text); }
    .detail-topbar-actions { display: flex; align-items: center; gap: 7px; flex-wrap: wrap; }
    .detail-scroll {
      overflow-y: auto;
      padding: 16px;
      display: flex;
      flex-direction: column;
      gap: 16px;
    }

    .detail-gallery {
      display: flex;
      flex-direction: column;
      gap: 8px;
    }
    .detail-stage {
      position: relative;
      width: 100%;
      height: 400px;
      max-height: 52vh;
      border-radius: 10px;
      overflow: hidden;
      background: #0b0d12;
      border: 1px solid var(--border);
      display: flex;
      align-items: center;
      justify-content: center;
    }
    .detail-stage img {
      width: 100%;
      height: 100%;
      object-fit: contain;
      display: block;
    }
    .detail-stage-nav {
      position: absolute;
      top: 50%;
      transform: translateY(-50%);
      width: 38px;
      height: 38px;
      border-radius: 50%;
      border: 1px solid rgba(255, 255, 255, 0.25);
      background: rgba(15, 18, 25, 0.72);
      color: #fff;
      font-size: 22px;
      line-height: 1;
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      justify-content: center;
    }
    .detail-stage-nav:hover { background: rgba(15, 18, 25, 0.92); }
    .detail-stage-nav.prev { left: 12px; }
    .detail-stage-nav.next { right: 12px; }
    .detail-stage-overlay {
      position: absolute;
      left: 12px;
      right: 12px;
      bottom: 12px;
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 8px;
      pointer-events: none;
    }
    .detail-stage-overlay > * { pointer-events: auto; }
    .detail-stage-pill {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      padding: 5px 10px;
      border-radius: 999px;
      background: rgba(15, 18, 25, 0.8);
      color: #fff;
      border: 1px solid rgba(255, 255, 255, 0.22);
      font-size: 12px;
      font-weight: 600;
      cursor: pointer;
    }
    .detail-stage-pill:hover { background: rgba(15, 18, 25, 0.95); }
    .detail-stage-pill.is-key {
      background: var(--green-soft);
      color: var(--green);
      border-color: var(--green-border);
      cursor: default;
    }
    .detail-strip {
      display: flex;
      gap: 7px;
      overflow-x: auto;
      padding-bottom: 2px;
    }
    .detail-strip-item {
      position: relative;
      flex: 0 0 88px;
      height: 60px;
      border-radius: 7px;
      overflow: hidden;
      border: 2px solid transparent;
      cursor: pointer;
      padding: 0;
      background: #0b0d12;
    }
    .detail-strip-item.active { border-color: var(--accent); }
    .detail-strip-item img { width: 100%; height: 100%; object-fit: cover; display: block; }
    .detail-strip-key {
      position: absolute;
      left: 3px;
      top: 3px;
      background: rgba(15, 18, 25, 0.82);
      color: var(--amber);
      font-size: 10px;
      font-weight: 700;
      padding: 1px 5px;
      border-radius: 4px;
    }

    .detail-grid {
      display: grid;
      grid-template-columns: minmax(0, 1.45fr) minmax(280px, 1fr);
      gap: 16px;
      align-items: start;
    }
    @media (max-width: 820px) {
      .detail-grid { grid-template-columns: 1fr; }
      .detail-stage { height: 260px; }
    }
    .detail-section {
      background: var(--surface-alt);
      border: 1px solid var(--border-soft);
      border-radius: 10px;
      padding: 12px 14px;
      display: flex;
      flex-direction: column;
      gap: 9px;
    }
    .detail-section h3 {
      margin: 0;
      font-size: 13px;
      text-transform: uppercase;
      letter-spacing: 0.04em;
      color: var(--muted);
    }
    .detail-facts {
      display: grid;
      grid-template-columns: repeat(auto-fill, minmax(128px, 1fr));
      gap: 8px;
    }
    .detail-fact {
      background: var(--surface);
      border: 1px solid var(--border-soft);
      border-radius: 8px;
      padding: 7px 9px;
    }
    .detail-fact-label { font-size: 11px; color: var(--muted); }
    .detail-fact-val { font-size: 14px; font-weight: 700; color: var(--text); margin-top: 2px; }
    .detail-map {
      width: 100%;
      height: 210px;
      border: 1px solid var(--border);
      border-radius: 8px;
      background: var(--surface);
    }
    .detail-textarea {
      width: 100%;
      min-height: 76px;
      resize: vertical;
      background: var(--surface);
      color: var(--text);
      border: 1px solid var(--border);
      border-radius: 7px;
      padding: 8px 9px;
      font-family: inherit;
      font-size: 13px;
    }
    .detail-col { display: flex; flex-direction: column; gap: 14px; }
  </style>
</head>
<body>
  <div class="container">
    <header>
      <div>
        <h1>Midessa Rental Watch</h1>
        <div class="subtitle" id="poll-meta">Loading local SQLite database...</div>
        <div class="poll-status" id="poll-status"></div>
      </div>
      <div class="header-right">
        <div class="reviewer-switcher" id="reviewer-switcher" title="Switch active reviewer"></div>
        <div class="stats" id="stats-bar"></div>
        <button class="ai-prompt-btn" id="ai-prompt-btn" type="button" title="Generate an AI decision prompt from your saved & rated listings"><svg class="ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9z"/></svg>AI Prompt</button>
        <button class="poll-btn" id="poll-btn" type="button" title="Pull latest active rentals from RentCast">↻ Poll RentCast</button>
        <button class="theme-btn" id="theme-toggle" type="button">Light</button>
      </div>
    </header>

    <div class="panel">
      <div class="tabs" id="triage-tabs">
        <button class="tab active" data-tab="active">Active (unhidden)</button>
        <button class="tab" data-tab="saved">Saved</button>
        <button class="tab" data-tab="compare">Compare</button>
        <button class="tab" data-tab="contacted">Contacted</button>
        <button class="tab" data-tab="off_market">Off Market</button>
        <button class="tab" data-tab="hidden">Hidden</button>
        <button class="tab" data-tab="all">All</button>
      </div>

      <div class="filters-grid">
        <div class="field wide">
          <label for="f-search">Search</label>
          <input id="f-search" type="text" placeholder="Address, agent name, email, notes..." />
        </div>
        <div class="field">
          <label for="f-max-price">Max Price ($/mo)</label>
          <input id="f-max-price" type="number" step="50" min="0" placeholder="No cap" />
        </div>
        <div class="field">
          <label for="f-min-beds">Min Beds</label>
          <input id="f-min-beds" type="number" min="0" step="1" />
        </div>
        <div class="field">
          <label for="f-min-baths">Min Baths</label>
          <input id="f-min-baths" type="number" min="0" step="0.5" />
        </div>
      </div>

      <div class="zip-bar" id="zip-bar"></div>
    </div>

    <div class="sort-bar">
      <div class="sort-pills" id="sort-pills"></div>
      <span class="results-count" id="results-count">Loading...</span>
    </div>

    <div class="cards" id="cards"></div>
  </div>

  <div class="modal-backdrop" id="prompt-modal" aria-hidden="true">
    <div class="modal" role="dialog" aria-modal="true" aria-labelledby="prompt-modal-title">
      <div class="modal-header">
        <h2 id="prompt-modal-title"><svg class="ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9z"/></svg>AI Decision Prompt</h2>
        <button class="triage-btn" id="prompt-close-btn" type="button">✕ Close</button>
      </div>
      <div class="modal-controls">
        <select id="prompt-scope">
          <option value="shortlist">Shortlist (Saved, Contacted &amp; Rated)</option>
          <option value="current">Current filtered view</option>
        </select>
        <input id="prompt-extra" type="text" placeholder="Optional priorities (e.g., quiet street, fenced yard, move-in next month)..." />
      </div>
      <textarea class="prompt-textarea" id="prompt-output" spellcheck="false"></textarea>
      <div class="modal-actions">
        <button class="triage-btn" id="prompt-copy-btn" type="button"><svg class="ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>Copy Prompt</button>
      </div>
    </div>
  </div>

  <div class="detail-backdrop" id="detail-modal" aria-hidden="true">
    <div class="detail-modal" role="dialog" aria-modal="true" aria-labelledby="detail-title">
      <div class="detail-topbar">
        <div class="detail-topbar-left">
          <span class="detail-topbar-price" id="detail-price"></span>
          <span class="detail-topbar-addr" id="detail-title"></span>
        </div>
        <div class="detail-topbar-actions" id="detail-topbar-actions"></div>
      </div>
      <div class="detail-scroll" id="detail-body"></div>
    </div>
  </div>

  <div class="toast" id="toast"></div>

  <script>
    const SORT_FIELDS = [
      { key: "score", label: "Score", defaultDir: "desc" },
      { key: "combined", label: "Combined ★", defaultDir: "desc" },
      { key: "myRating", label: "My ★", defaultDir: "desc" },
      { key: "price", label: "Rent", defaultDir: "asc" },
      { key: "work", label: "Work Drive", defaultDir: "asc" },
      { key: "airport", label: "Airport", defaultDir: "asc" },
      { key: "sqft", label: "Sqft", defaultDir: "desc" },
      { key: "lot", label: "Lot", defaultDir: "desc" },
      { key: "beds", label: "Beds", defaultDir: "desc" },
      { key: "dom", label: "DOM", defaultDir: "asc" },
      { key: "newest", label: "Newest", defaultDir: "desc" },
    ];

    const state = {
      items: [],
      meta: null,
      reviewer: "",
      highlightedId: null,
      detailId: null,
      detailPhotoIdx: 0,
      tab: "active",
      selectedZips: new Set(),
      search: "",
      maxPrice: null,
      minBeds: 0,
      minBaths: 0,
      sortKey: "score",
      sortDir: "desc",
      thumbIdx: {},
      thumbBust: {},
    };

    const esc = (s) =>
      String(s ?? "")
        .replaceAll("&", "&amp;")
        .replaceAll("<", "&lt;")
        .replaceAll(">", "&gt;")
        .replaceAll('"', "&quot;")
        .replaceAll("'", "&#39;");

    const fmtMoney = (n) => "$" + Math.round(n).toLocaleString() + "/mo";

    const normalizeUrl = (u) => {
      if (!u) return "";
      const trimmed = String(u).trim();
      if (/^https?:\\/\\//i.test(trimmed)) return trimmed;
      return "https://" + trimmed;
    };

    const fmtPhone = (p) => {
      const digits = String(p ?? "").replace(/\\D/g, "");
      if (digits.length === 10) {
        return "(" + digits.slice(0, 3) + ") " + digits.slice(3, 6) + "-" + digits.slice(6);
      }
      return p;
    };

    const getStatus = (item) => item.listing.triage?.status ?? "new";
    const getNotes = (item) => item.listing.triage?.notes ?? "";
    const isOffMarket = (item) => getStatus(item) === "off_market" || !item.listing.active;
    const getReviewers = () => (state.meta?.reviewers?.length ? state.meta.reviewers : ["Me", "Wife"]);
    const getReview = (item, name) => item.listing.reviews?.[name] ?? { rating: null, notes: "" };

    function getCombinedRating(item) {
      const ratings = getReviewers()
        .map((name) => getReview(item, name).rating)
        .filter((r) => typeof r === "number" && r > 0);
      if (ratings.length === 0) return null;
      return ratings.reduce((a, b) => a + b, 0) / ratings.length;
    }

    function isShortlisted(item) {
      const st = getStatus(item);
      if (st === "hidden" || isOffMarket(item)) return false;
      if (st === "saved" || st === "contacted") return true;
      return getReviewers().some((name) => {
        const rev = getReview(item, name);
        return (typeof rev.rating === "number" && rev.rating > 0) || Boolean((rev.notes || "").trim());
      });
    }

    function getAgreementInfo(item) {
      const reviewers = getReviewers();
      const rated = reviewers
        .map((name) => ({ name, rating: getReview(item, name).rating }))
        .filter((x) => typeof x.rating === "number" && x.rating > 0);
      if (rated.length === 0) return { label: "Unrated", cls: "" };
      if (rated.length < reviewers.length) {
        const missing = reviewers.filter((n) => !rated.some((r) => r.name === n));
        return { label: "Waiting on " + missing.join(", "), cls: "agree-waiting" };
      }
      const vals = rated.map((r) => r.rating);
      const min = Math.min(...vals);
      const max = Math.max(...vals);
      if (min >= 4) return { label: "Both love it", cls: "agree-love" };
      if (max - min >= 2) return { label: "Split opinion (" + min + " vs " + max + ")", cls: "agree-split" };
      return { label: "Aligned", cls: "agree-aligned" };
    }

    let toastTimer = null;
    function showToast(msg) {
      const el = document.getElementById("toast");
      el.textContent = msg;
      el.classList.add("show");
      if (toastTimer) clearTimeout(toastTimer);
      toastTimer = setTimeout(() => el.classList.remove("show"), 2400);
    }

    async function copyText(text) {
      try {
        if (navigator.clipboard?.writeText) {
          await navigator.clipboard.writeText(text);
          return true;
        }
      } catch {
        // Fall through to execCommand fallback (needed on non-HTTPS LAN origins)
      }
      try {
        const ta = document.createElement("textarea");
        ta.value = text;
        ta.style.position = "fixed";
        ta.style.opacity = "0";
        document.body.appendChild(ta);
        ta.focus();
        ta.select();
        const ok = document.execCommand("copy");
        document.body.removeChild(ta);
        return ok;
      } catch {
        return false;
      }
    }

    async function shareLink(url, title) {
      if (navigator.share) {
        try {
          await navigator.share({ title, url });
          return;
        } catch (err) {
          if (err && err.name === "AbortError") return;
        }
      }
      const ok = await copyText(url);
      showToast(ok ? "Share link copied!" : "Copy failed — link: " + url);
    }

    function renderReviewerSwitcher() {
      const wrap = document.getElementById("reviewer-switcher");
      const reviewers = getReviewers();
      wrap.innerHTML = reviewers
        .map(
          (name) =>
            '<button class="reviewer-pill ' +
            (state.reviewer === name ? "active" : "") +
            '" type="button" data-reviewer="' +
            esc(name) +
            '">' +
            esc(name) +
            "</button>"
        )
        .join("");
      wrap.querySelectorAll("[data-reviewer]").forEach((btn) => {
        btn.addEventListener("click", () => {
          state.reviewer = btn.getAttribute("data-reviewer");
          localStorage.setItem("mrw-reviewer", state.reviewer);
          renderReviewerSwitcher();
          renderList();
          if (state.detailId) renderDetailModal();
        });
      });
    }

    async function saveReview(listingId, reviewer, rating, notes, statusEl) {
      const res = await fetch("/api/review", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ listingId, reviewer, rating, notes }),
      });
      if (!res.ok) return;
      const body = await res.json();
      const target = state.items.find((i) => i.listing.id === listingId);
      if (target) {
        if (!target.listing.reviews) target.listing.reviews = {};
        if (body.review.rating === null && !(body.review.notes || "").trim()) {
          delete target.listing.reviews[reviewer];
        } else {
          target.listing.reviews[reviewer] = body.review;
        }
      }
      renderStats();
      if (statusEl) {
        statusEl.textContent = "Saved";
        setTimeout(() => {
          if (statusEl.textContent === "Saved") statusEl.textContent = "";
        }, 1500);
      }
    }

    function buildAiDecisionPrompt(scope, extraContext) {
      const reviewers = getReviewers();
      const source =
        scope === "current"
          ? filterAndSort()
          : state.items
              .filter((i) => isShortlisted(i))
              .sort((a, b) => {
                const ca = getCombinedRating(a) ?? -1;
                const cb = getCombinedRating(b) ?? -1;
                if (cb !== ca) return cb - ca;
                return b.score - a.score;
              });

      if (source.length === 0) {
        return "No saved or rated listings yet. Save or rate a few homes first, then generate the decision prompt!";
      }

      const lines = [
        "We are choosing a rental home together (" + reviewers.join(" & ") + ").",
        "Commute targets: " + state.meta.workLabel + " (work) and " + state.meta.airportLabel + " (airport).",
      ];
      if (extraContext && extraContext.trim()) {
        lines.push("Extra priorities / context: " + extraContext.trim());
      }
      lines.push(
        "",
        "Please analyze the " + source.length + " candidate rental" + (source.length === 1 ? "" : "s") + " below and help us decide:",
        "1. Rank our Top 3 choices with clear trade-off reasoning.",
        "2. Highlight where " + reviewers.join(" and ") + " agree vs. disagree, and help us weigh those differences.",
        "3. Flag any pricing, commute, HOA, or landlord red flags.",
        "4. Suggest specific questions to ask the landlord/agent before touring or applying.",
        "",
        "---",
        ""
      );

      source.forEach((item, idx) => {
        const l = item.listing;
        const e = l.enrichment;
        const dd = l.deepDive;
        const combined = getCombinedRating(item);
        const st = getStatus(item);
        lines.push("### " + (idx + 1) + ". " + l.formattedAddress + " — " + fmtMoney(l.price));
        const meta = ["App Score: " + item.score];
        if (st !== "new") meta.push("Status: " + st);
        if (combined != null) meta.push("Combined Rating: " + combined.toFixed(1) + "/5");
        if (l.previousPrice != null && l.price < l.previousPrice) {
          meta.push("Price Drop: -$" + Math.round(l.previousPrice - l.price) + "/mo");
        }
        lines.push("- " + meta.join(" | "));
        lines.push("- Specs: " + fmtSpecs(item));
        if (e?.fiberStatus === "fiber_likely") {
          lines.push("- Internet: Fiber likely" + (e.fiberProviders?.length ? " (" + e.fiberProviders.join(", ") + ")" : ""));
        }
        if (dd) {
          const ddParts = [];
          if (dd.avmRent) {
            const diff = Math.round(l.price - dd.avmRent);
            ddParts.push("RentCast AVM: $" + Math.round(dd.avmRent).toLocaleString() + "/mo (" + (diff >= 0 ? "+" : "") + "$" + diff + ")");
          }
          if (dd.hoaFee != null) ddParts.push("HOA: $" + Math.round(dd.hoaFee) + "/mo");
          if (dd.ownerName) {
            ddParts.push("Owner: " + dd.ownerName + (dd.ownerType ? " (" + dd.ownerType + (dd.ownerMailingState ? ", " + dd.ownerMailingState : "") + ")" : ""));
          }
          if (ddParts.length) lines.push("- Deep Dive: " + ddParts.join(" | "));
        }
        const sharedNote = getNotes(item).trim();
        if (sharedNote) lines.push("- Shared Notes: " + sharedNote);
        const zd = l.zillowDetails;
        if (zd) {
          const zBits = [];
          if (zd.zillowPrice && zd.zillowPrice !== l.price) zBits.push("Zillow Price: $" + Math.round(zd.zillowPrice).toLocaleString() + "/mo");
          if (zd.rentZestimate) zBits.push("Rent Zestimate: $" + Math.round(zd.rentZestimate).toLocaleString() + "/mo");
          if (zd.homeStatus && zd.homeStatus !== "FOR_RENT") zBits.push("Zillow Status: " + zd.homeStatus);
          if (zd.petPolicy) zBits.push("Pets: " + zd.petPolicy);
          if (zd.fencing) zBits.push("Fence: " + zd.fencing);
          if (zd.laundry) zBits.push("Laundry: " + zd.laundry);
          if (zBits.length) lines.push("- Zillow Info: " + zBits.join(" | "));
          if (zd.rooms && zd.rooms.length) {
            const roomSummary = zd.rooms
              .slice(0, 8)
              .map((r) => r.roomType + (r.dimensions ? " (" + r.dimensions + ")" : ""))
              .join(", ");
            lines.push("- Rooms: " + roomSummary);
          }
          if (zd.description) {
            const excerpt = zd.description.replace(/\\s+/g, " ").trim().slice(0, 420);
            lines.push("- Description: " + excerpt + (zd.description.length > 420 ? "..." : ""));
          }
        }
        for (const name of reviewers) {
          const rev = getReview(item, name);
          const ratingTxt = rev.rating ? rev.rating + "/5" : "unrated";
          const noteTxt = (rev.notes || "").trim();
          lines.push("- " + name + ": " + ratingTxt + (noteTxt ? " — " + noteTxt : ""));
        }
        lines.push("");
      });

      return lines.join("\\n").trim();
    }

    function openPromptModal(defaultScope) {
      const modal = document.getElementById("prompt-modal");
      const scopeEl = document.getElementById("prompt-scope");
      const extraEl = document.getElementById("prompt-extra");
      const outEl = document.getElementById("prompt-output");
      if (defaultScope) scopeEl.value = defaultScope;
      outEl.value = buildAiDecisionPrompt(scopeEl.value, extraEl.value);
      modal.classList.add("open");
      modal.setAttribute("aria-hidden", "false");
    }

    const ICONS = {
      camera: '<svg class="ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z"/><circle cx="12" cy="13" r="4"/></svg>',
      share: '<svg class="ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="18" cy="5" r="3"/><circle cx="6" cy="12" r="3"/><circle cx="18" cy="19" r="3"/><line x1="8.6" y1="13.5" x2="15.4" y2="17.5"/><line x1="15.4" y1="6.5" x2="8.6" y2="10.5"/></svg>',
      search: '<svg class="ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg>',
      ban: '<svg class="ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><line x1="4.93" y1="4.93" x2="19.07" y2="19.07"/></svg>',
      sparkle: '<svg class="ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9z"/></svg>',
      sun: '<svg class="ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M4.93 19.07l1.41-1.41M17.66 6.34l1.41-1.41"/></svg>',
      moon: '<svg class="ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/></svg>',
    };

    function syncThemeButton() {
      const btn = document.getElementById("theme-toggle");
      const current = document.documentElement.getAttribute("data-theme") || "dark";
      btn.innerHTML = current === "dark" ? ICONS.sun + "Light" : ICONS.moon + "Dark";
    }

    document.getElementById("theme-toggle").addEventListener("click", () => {
      const current = document.documentElement.getAttribute("data-theme") || "dark";
      const next = current === "dark" ? "light" : "dark";
      document.documentElement.setAttribute("data-theme", next);
      localStorage.setItem("mrw-theme", next);
      syncThemeButton();
    });
    syncThemeButton();

    function renderSortBar() {
      const wrap = document.getElementById("sort-pills");
      wrap.innerHTML =
        '<span class="bar-label">Sort:</span>' +
        SORT_FIELDS.map((f) => {
          const active = state.sortKey === f.key;
          const arrow = active ? (state.sortDir === "asc" ? " ↑" : " ↓") : "";
          return (
            '<button class="sort-pill ' +
            (active ? "active" : "") +
            '" data-sort="' +
            f.key +
            '">' +
            esc(f.label) +
            arrow +
            "</button>"
          );
        }).join("");

      wrap.querySelectorAll("[data-sort]").forEach((btn) => {
        btn.addEventListener("click", () => {
          const key = btn.getAttribute("data-sort");
          if (state.sortKey === key) {
            state.sortDir = state.sortDir === "asc" ? "desc" : "asc";
          } else {
            const def = SORT_FIELDS.find((f) => f.key === key);
            state.sortKey = key;
            state.sortDir = def?.defaultDir ?? "desc";
          }
          renderSortBar();
          renderList();
        });
      });
    }

    function renderZipBar() {
      const bar = document.getElementById("zip-bar");
      const allZips = state.meta.allZips;
      const configured = state.meta.defaults.zipCodes;
      const chips = allZips
        .map((z) => {
          const active = state.selectedZips.has(z) ? "active" : "";
          return '<button class="chip ' + active + '" data-zip="' + esc(z) + '">' + esc(z) + "</button>";
        })
        .join("");

      bar.innerHTML =
        '<span class="bar-label">ZIPs:</span>' +
        chips +
        '<button class="chip-action" id="zip-all">All</button>' +
        (configured.length > 0 ? '<button class="chip-action" id="zip-default">Config defaults</button>' : "");

      bar.querySelectorAll("[data-zip]").forEach((btn) => {
        btn.addEventListener("click", () => {
          const z = btn.getAttribute("data-zip");
          if (state.selectedZips.has(z)) state.selectedZips.delete(z);
          else state.selectedZips.add(z);
          renderZipBar();
          renderList();
        });
      });

      document.getElementById("zip-all")?.addEventListener("click", () => {
        state.selectedZips = new Set(allZips);
        renderZipBar();
        renderList();
      });

      document.getElementById("zip-default")?.addEventListener("click", () => {
        state.selectedZips = new Set(configured);
        renderZipBar();
        renderList();
      });
    }

    function renderStats() {
      const counts = { total: state.items.length, active: 0, saved: 0, compare: 0, contacted: 0, offMarket: 0, hidden: 0 };
      for (const item of state.items) {
        const st = getStatus(item);
        const off = isOffMarket(item);
        if (st === "hidden") {
          counts.hidden++;
        } else if (off) {
          counts.offMarket++;
        } else {
          counts.active++;
          if (st === "saved") counts.saved++;
          else if (st === "contacted") counts.contacted++;
        }
        if (isShortlisted(item)) counts.compare++;
      }

      document.getElementById("stats-bar").innerHTML =
        '<span class="stat-pill"><strong>' + counts.active + "</strong> active</span>" +
        '<span class="stat-pill"><strong>' + counts.saved + "</strong> saved</span>" +
        '<span class="stat-pill"><strong>' + counts.compare + "</strong> shortlisted</span>" +
        (counts.offMarket > 0 ? '<span class="stat-pill"><strong>' + counts.offMarket + "</strong> off market</span>" : "") +
        '<span class="stat-pill"><strong>' + counts.hidden + "</strong> hidden</span>";

      const tabLabels = {
        active: "Active (" + counts.active + ")",
        saved: "Saved (" + counts.saved + ")",
        compare: "Compare (" + counts.compare + ")",
        contacted: "Contacted (" + counts.contacted + ")",
        off_market: "Off Market (" + counts.offMarket + ")",
        hidden: "Hidden (" + counts.hidden + ")",
        all: "All (" + counts.total + ")",
      };
      document.querySelectorAll("#triage-tabs .tab").forEach((btn) => {
        const key = btn.getAttribute("data-tab");
        btn.textContent = tabLabels[key];
        btn.classList.toggle("active", key === state.tab);
      });
    }

    function getSortMetric(item, key, dir) {
      const l = item.listing;
      const e = l.enrichment;
      switch (key) {
        case "combined": return getCombinedRating(item) ?? (dir === "asc" ? 99 : -1);
        case "myRating": return getReview(item, state.reviewer).rating ?? (dir === "asc" ? 99 : -1);
        case "price": return l.price;
        case "work": return e?.workDriveMinutes ?? (dir === "asc" ? 9999 : -1);
        case "airport": return e?.airportDriveMinutes ?? (dir === "asc" ? 9999 : -1);
        case "sqft": return l.squareFootage ?? -1;
        case "lot": return l.lotSize ?? -1;
        case "beds": return l.bedrooms ?? -1;
        case "dom": return l.daysOnMarket ?? (dir === "asc" ? 9999 : -1);
        case "newest": return Date.parse(l.firstSeenAt) || 0;
        case "score":
        default: return item.score;
      }
    }

    function filterAndSort() {
      const q = state.search.trim().toLowerCase();
      const allowedTypes = new Set(state.meta.defaults.propertyTypes.map((t) => t.toLowerCase()));

      const filtered = state.items.filter((item) => {
        const l = item.listing;
        const st = getStatus(item);

        const off = isOffMarket(item);

        if (state.tab === "compare") {
          if (!isShortlisted(item)) return false;
        } else if (state.tab === "off_market") {
          if (!off || st === "hidden") return false;
        } else {
          if (state.tab === "active" && (st === "hidden" || off)) return false;
          if (state.tab === "saved" && (st !== "saved" || off)) return false;
          if (state.tab === "contacted" && (st !== "contacted" || off)) return false;
          if (state.tab === "hidden" && st !== "hidden") return false;

          if (state.selectedZips.size > 0 && l.zipCode && !state.selectedZips.has(l.zipCode)) return false;
          if (state.maxPrice != null && state.maxPrice > 0 && l.price > state.maxPrice) return false;
          if (l.bedrooms != null && l.bedrooms < state.minBeds) return false;
          if (l.bathrooms != null && l.bathrooms < state.minBaths) return false;
          if (allowedTypes.size > 0 && !allowedTypes.has(l.propertyType.toLowerCase())) return false;
        }

        if (q) {
          const reviewTexts = getReviewers().map((n) => getReview(item, n).notes);
          const hay = [
            l.formattedAddress,
            l.zipCode,
            l.propertyType,
            l.agentName,
            l.agentEmail,
            l.agentPhone,
            getNotes(item),
            ...reviewTexts,
          ]
            .filter(Boolean)
            .join(" ")
            .toLowerCase();
          if (!hay.includes(q)) return false;
        }
        return true;
      });

      const mult = state.sortDir === "asc" ? 1 : -1;
      filtered.sort((a, b) => {
        const diff =
          (getSortMetric(a, state.sortKey, state.sortDir) -
            getSortMetric(b, state.sortKey, state.sortDir)) *
          mult;
        if (diff !== 0) return diff;
        return b.score - a.score || a.listing.price - b.listing.price;
      });

      return filtered;
    }

    function fmtSpecs(item) {
      const l = item.listing;
      const e = l.enrichment;
      const parts = [(l.bedrooms ?? "?") + "bd / " + (l.bathrooms ?? "?") + "ba", l.propertyType];
      if (l.squareFootage) parts.push(l.squareFootage.toLocaleString() + " sqft");
      if (l.lotSize) parts.push(l.lotSize.toLocaleString() + " sqft lot");
      if (l.yearBuilt) parts.push("Built " + l.yearBuilt);
      if (e?.floorCount === 1) parts.push("1-story");
      else if (e?.floorCount && e.floorCount >= 2) parts.push(e.floorCount + "-story");
      if (e?.hasGarage === true) parts.push(e.garageSpaces ? e.garageSpaces + "-car garage" : "Garage");
      if (e?.workDriveMinutes != null) parts.push(e.workDriveMinutes + "m to " + state.meta.workLabel);
      if (e?.airportDriveMinutes != null) parts.push(e.airportDriveMinutes + "m to " + state.meta.airportLabel);
      if (l.daysOnMarket != null) parts.push(l.daysOnMarket + "d on market");
      return parts.join(" · ");
    }

    async function saveTriage(listingId, status, notes, statusEl) {
      const res = await fetch("/api/triage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ listingId, status, notes }),
      });
      if (!res.ok) return;
      const updated = await res.json();
      const target = state.items.find((i) => i.listing.id === listingId);
      if (target) target.listing.triage = updated;
      renderStats();
      if (statusEl) {
        statusEl.textContent = "Saved";
        setTimeout(() => { statusEl.textContent = ""; }, 1200);
      }
    }

    function buildThumbSrc(id, idx) {
      const q = new URLSearchParams({ idx: String(idx) });
      if (state.thumbBust[id]) q.set("v", String(state.thumbBust[id]));
      return "/api/thumb/" + encodeURIComponent(id) + "?" + q.toString();
    }

    function renderList() {
      const list = filterAndSort();
      const container = document.getElementById("cards");
      document.getElementById("results-count").textContent =
        "Showing " + list.length + " of " + state.items.length + " active listings";

      if (list.length === 0) {
        container.innerHTML =
          state.tab === "compare"
            ? '<div class="empty">No saved or rated listings to compare yet. Star-rate or Save a few homes first!</div>'
            : '<div class="empty">No listings match the current filters.</div>';
        return;
      }

      const reviewers = getReviewers();
      const others = reviewers.filter((n) => n !== state.reviewer);

      const uncapturedShortlist = state.items.filter(
        (i) => isShortlisted(i) && !i.listing.zillowDetails
      );
      const syncNextBtnHtml =
        uncapturedShortlist.length > 0
          ? '<button class="link-btn" type="button" id="sync-next-zillow-btn" title="Opens the next shortlisted home missing full photos &amp; details in a single reusable tab">Sync Next Details (' + uncapturedShortlist.length + " left) ↗</button>"
          : "";

      const compareToolbarHtml =
        state.tab === "compare" || (state.tab === "saved" && uncapturedShortlist.length > 0)
          ? '<div class="compare-toolbar">' +
              '<div><strong>' + (state.tab === "compare" ? "Side-by-Side Compare" : "Saved Homes") + '</strong> · Reviewing as <strong>' + esc(state.reviewer) + "</strong></div>" +
              '<div class="compare-toolbar-actions">' +
                syncNextBtnHtml +
                (state.tab === "compare"
                  ? '<button class="link-btn secondary" type="button" id="share-compare-btn">' + ICONS.share + 'Share Compare</button>' +
                    '<button class="ai-prompt-btn" type="button" id="compare-ai-prompt-btn">' + ICONS.sparkle + 'Copy AI Decision Prompt</button>'
                  : "") +
              "</div>" +
            "</div>"
          : "";

      container.innerHTML = compareToolbarHtml + list
        .map((item) => {
          const l = item.listing;
          const e = l.enrichment;
          const st = getStatus(item);
          const notes = getNotes(item);
          const dropped = l.previousPrice != null && l.price < l.previousPrice;
          const photoCount = item.photoCount || 0;
          const idx = photoCount > 0 ? (state.thumbIdx[l.id] || 0) % photoCount : 0;
          const thumbUrl = buildThumbSrc(l.id, idx);
          const isFb = l.id.startsWith("fb-");
          const zillowHref = isFb
            ? (l.agentWebsite || "https://www.facebook.com/marketplace/item/" + l.id.slice(3) + "/")
            : "/api/zillow/" + encodeURIComponent(l.id);
          const primarySourceLabel = isFb ? "Facebook ↗" : "Zillow ↗";
          const sourceBadge = isFb ? '<span class="badge facebook">Facebook</span>' : "";
          const showPin = photoCount === 0 && !state.meta.hasGoogleStreetView;

          const fiberBadge =
            e?.fiberStatus === "fiber_likely"
              ? '<span class="badge fiber">Fiber likely' +
                (e.fiberProviders.length ? " (" + esc(e.fiberProviders.join(", ")) + ")" : "") +
                "</span>"
              : "";

          const off = isOffMarket(item);
          const offMarketBadge =
            st === "off_market"
              ? '<span class="badge off_market">Off Market</span>'
              : !l.active
                ? '<span class="badge off_market">Off Market (delisted)</span>'
                : "";

          const statusBadge =
            st !== "new" && st !== "off_market"
              ? '<span class="badge ' + esc(st) + '">' + esc(st.charAt(0).toUpperCase() + st.slice(1)) + "</span>"
              : "";

          const clusterBadge =
            item.clusterSize && item.clusterSize > 1
              ? '<span class="badge complex" title="Same building/complex: ' +
                esc((item.clusterOthers || []).join("; ")) +
                '">Complex: ' + item.clusterSize + " units</span>"
              : "";

          const dd = l.deepDive;
          let dealBadge = "";
          if (dd?.avmRent && dd.avmRent > 0) {
            const diff = Math.round(l.price - dd.avmRent);
            const pct = Math.round(((l.price - dd.avmRent) / dd.avmRent) * 100);
            const rangeTxt =
              dd.avmRentLow && dd.avmRentHigh
                ? " (range $" + Math.round(dd.avmRentLow).toLocaleString() + "–$" + Math.round(dd.avmRentHigh).toLocaleString() + ")"
                : "";
            if (diff <= -50 && pct <= -5) {
              dealBadge =
                '<span class="badge deal-good" title="RentCast AVM est $' +
                Math.round(dd.avmRent).toLocaleString() + rangeTxt +
                '">Good Deal (-$' + Math.abs(diff) + "/mo vs est)</span>";
            } else if (diff >= 100 && pct >= 7) {
              dealBadge =
                '<span class="badge deal-high" title="RentCast AVM est $' +
                Math.round(dd.avmRent).toLocaleString() + rangeTxt +
                '">Above Market (+$' + diff + "/mo vs est)</span>";
            } else {
              dealBadge =
                '<span class="badge deal-fair" title="RentCast AVM est $' +
                Math.round(dd.avmRent).toLocaleString() + rangeTxt +
                '">Fair Price (est $' + Math.round(dd.avmRent).toLocaleString() + ")</span>";
            }
          }

          let deepDiveHtml = "";
          if (dd) {
            const metaParts = [];
            if (dd.ownerName) {
              const typeTag =
                dd.ownerType === "organization"
                  ? "LLC/Corp"
                  : dd.ownerType === "individual"
                    ? "Individual"
                    : "";
              const stateTag =
                dd.ownerMailingState && dd.ownerMailingState.toUpperCase() !== "TX"
                  ? "out-of-state: " + dd.ownerMailingState
                  : dd.ownerMailingState || "";
              const tags = [typeTag, stateTag].filter(Boolean).join(", ");
              metaParts.push("<span><strong>Owner:</strong> " + esc(dd.ownerName) + (tags ? " (" + esc(tags) + ")" : "") + "</span>");
            }
            if (dd.hoaFee != null) {
              metaParts.push("<span><strong>HOA:</strong> $" + Math.round(dd.hoaFee).toLocaleString() + "/mo</span>");
            }
            if (dd.lastSalePrice != null) {
              const saleYear = dd.lastSaleDate ? String(dd.lastSaleDate).slice(0, 4) : "";
              metaParts.push(
                "<span><strong>Last sale:</strong> $" +
                  Math.round(dd.lastSalePrice).toLocaleString() +
                  (saleYear ? " (" + esc(saleYear) + ")" : "") +
                  "</span>"
              );
            }
            if (dd.avmRent != null) {
              const range =
                dd.avmRentLow && dd.avmRentHigh
                  ? " ($" + Math.round(dd.avmRentLow).toLocaleString() + "–$" + Math.round(dd.avmRentHigh).toLocaleString() + ")"
                  : "";
              metaParts.push("<span><strong>Rent Est:</strong> $" + Math.round(dd.avmRent).toLocaleString() + "/mo" + range + "</span>");
            }

            const comps = Array.isArray(dd.avmComps) ? dd.avmComps : [];
            const compsHtml = comps.length
              ? '<details class="deep-dive-comps"><summary>View ' + comps.length + ' rental comp' + (comps.length === 1 ? "" : "s") + "</summary><ul>" +
                comps
                  .map((c) => {
                    const bits = [
                      esc(c.formattedAddress),
                      "$" + Math.round(c.price).toLocaleString() + "/mo",
                      (c.bedrooms ?? "?") + "bd/" + (c.bathrooms ?? "?") + "ba",
                    ];
                    if (c.squareFootage) bits.push(Math.round(c.squareFootage).toLocaleString() + " sqft");
                    if (c.distance != null) bits.push(c.distance + " mi");
                    return "<li>" + bits.join(" · ") + "</li>";
                  })
                  .join("") +
                "</ul></details>"
              : "";

            if (metaParts.length || compsHtml) {
              deepDiveHtml =
                '<div class="deep-dive-box">' +
                (metaParts.length ? '<div class="deep-dive-meta">' + metaParts.join("") + "</div>" : "") +
                compsHtml +
                "</div>";
            }
          }

          const missingCalls = (dd?.propertyFetchedAt ? 0 : 1) + (dd?.avmFetchedAt ? 0 : 1);
          const deepDiveBtnHtml =
            missingCalls > 0
              ? '<button class="deep-dive-btn" type="button" data-deep-dive="' + missingCalls + '">' +
                (missingCalls === 2 ? ICONS.search + "Deep Dive (2 calls)" : ICONS.search + "Finish Deep Dive (1 call)") +
                "</button>"
              : "";

          const contactParts = [];
          if (l.agentName) contactParts.push("<span><strong>" + esc(l.agentName) + "</strong></span>");
          if (l.agentPhone) {
            contactParts.push('<a href="tel:' + esc(l.agentPhone) + '">' + esc(fmtPhone(l.agentPhone)) + "</a>");
          }
          if (l.agentEmail) {
            contactParts.push('<a href="mailto:' + esc(l.agentEmail) + '">' + esc(l.agentEmail) + "</a>");
          }
          if (l.agentWebsite) {
            contactParts.push(
              '<a href="' + esc(normalizeUrl(l.agentWebsite)) + '" target="mrw-external">Agent site ↗</a>'
            );
          }

          const myRev = getReview(item, state.reviewer);
          const combined = getCombinedRating(item);
          const agree = getAgreementInfo(item);
          const combinedBadge =
            combined != null
              ? '<span class="badge deal-fair" title="Average rating across reviewers">★ ' + combined.toFixed(1) + "/5</span>"
              : "";
          const agreeBadge =
            state.tab === "compare" && agree.label !== "Unrated"
              ? '<span class="badge ' + esc(agree.cls) + '">' + esc(agree.label) + "</span>"
              : "";

          const myStarsHtml = [1, 2, 3, 4, 5]
            .map(
              (n) =>
                '<button class="star-btn ' +
                (myRev.rating && n <= myRev.rating ? "active" : "") +
                '" type="button" data-rate="' +
                n +
                '" title="Rate ' +
                n +
                '/5 (click again to clear)">★</button>'
            )
            .join("");

          let reviewSectionHtml = "";
          if (state.tab === "compare") {
            const cols = reviewers
              .map((name) => {
                const rev = getReview(item, name);
                const isMe = name === state.reviewer;
                if (isMe) {
                  return (
                    '<div class="compare-col is-me">' +
                      '<div class="compare-col-head"><span>' + esc(name) + ' (you)</span><span class="stars-row">' + myStarsHtml + "</span></div>" +
                      '<input class="review-note-input" type="text" placeholder="Your thoughts on this home..." value="' + esc(rev.notes || "") + '" />' +
                      '<span class="review-status"></span>' +
                    "</div>"
                  );
                }
                return (
                  '<div class="compare-col">' +
                    '<div class="compare-col-head"><span>' + esc(name) + '</span><span class="partner-stars">' +
                      (rev.rating ? "★ " + rev.rating + "/5" : "Unrated") +
                    "</span></div>" +
                    (rev.notes && rev.notes.trim()
                      ? '<div class="compare-col-note">' + esc(rev.notes) + "</div>"
                      : '<div class="compare-col-empty">No thoughts added yet</div>') +
                  "</div>"
                );
              })
              .join("");
            reviewSectionHtml = '<div class="compare-cols">' + cols + "</div>";
          } else {
            const partnerChips = others
              .map((name) => {
                const rev = getReview(item, name);
                if (!rev.rating && !(rev.notes || "").trim()) {
                  return '<span class="partner-chip"><strong>' + esc(name) + ":</strong> <span>not rated yet</span></span>";
                }
                return (
                  '<span class="partner-chip"><strong>' + esc(name) + ":</strong> " +
                  (rev.rating ? '<span class="partner-stars">★ ' + rev.rating + "/5</span>" : "") +
                  (rev.notes && rev.notes.trim() ? "<span>“" + esc(rev.notes) + "”</span>" : "") +
                  "</span>"
                );
              })
              .join("");
            reviewSectionHtml =
              '<div class="review-box">' +
                '<div class="review-me">' +
                  '<span class="review-label">' + esc(state.reviewer) + ":</span>" +
                  '<span class="stars-row">' + myStarsHtml + "</span>" +
                  '<input class="review-note-input" type="text" placeholder="' + esc(state.reviewer) + ' thoughts (e.g., love the kitchen, too close to highway)..." value="' + esc(myRev.notes || "") + '" />' +
                  '<span class="review-status"></span>' +
                "</div>" +
                (partnerChips ? '<div class="partner-reviews">' + partnerChips + "</div>" : "") +
              "</div>";
          }

          return (
            '<div class="card status-' + esc(st) + (off ? " is-off-market" : "") + (l.id === state.highlightedId ? " highlighted" : "") + '" data-id="' + esc(l.id) + '">' +
              '<div class="thumb-wrap">' +
                '<div class="thumb-link" data-open-detail title="Open listing details &amp; photo gallery">' +
                  '<img class="thumb-img" src="' + esc(thumbUrl) + '" alt="' + esc(l.formattedAddress) + '" loading="lazy" />' +
                "</div>" +
                (showPin ? '<span class="thumb-pin" title="Property location"></span>' : "") +
                (photoCount > 1
                  ? '<button class="thumb-nav prev" type="button" data-nav="-1" title="Previous photo">‹</button>' +
                    '<button class="thumb-nav next" type="button" data-nav="1" title="Next photo">›</button>' +
                    '<span class="thumb-count">' + (idx + 1) + "/" + photoCount + "</span>"
                  : "") +
                '<div class="thumb-overlay">' +
                  '<button class="thumb-pill" type="button" data-set-photo title="Paste a Zillow photo URL or clear cached photos">' + ICONS.camera + '</button>' +
                  '<a class="thumb-pill" href="' + esc(item.links.streetView) + '" target="mrw-external">Street View ↗</a>' +
                "</div>" +
              "</div>" +
              '<div class="card-body">' +
                '<div class="card-top">' +
                  '<div class="address clickable" data-open-detail title="Open listing details">' + esc(l.formattedAddress) + "</div>" +
                  '<div class="price-wrap">' +
                    (dropped
                      ? '<span class="price-drop">-$' + Math.round(l.previousPrice - l.price) + "/mo</span>"
                      : "") +
                    '<span class="price">' + esc(fmtMoney(l.price)) + "</span>" +
                  "</div>" +
                "</div>" +
                '<div class="badges">' +
                  '<span class="badge score">Score ' + item.score + "</span>" +
                  sourceBadge +
                  offMarketBadge +
                  combinedBadge +
                  agreeBadge +
                  dealBadge +
                  clusterBadge +
                  statusBadge +
                  fiberBadge +
                "</div>" +
                '<div class="specs">' + esc(fmtSpecs(item)) + "</div>" +
                deepDiveHtml +
                (contactParts.length
                  ? '<div class="contact">Contact: ' + contactParts.join(" · ") + "</div>"
                  : "") +
                '<div class="actions-row">' +
                  '<div class="links">' +
                    '<a class="link-btn" href="' + esc(zillowHref) + '" target="mrw-external">' + primarySourceLabel + '</a>' +
                    '<a class="link-btn secondary" href="' + esc(item.links.googleMaps) + '" target="mrw-external">Maps ↗</a>' +
                    '<a class="link-btn secondary" href="' + esc(item.links.streetView) + '" target="mrw-external">Street View ↗</a>' +
                    '<a class="link-btn secondary" href="' + esc(item.links.googleSearch) + '" target="mrw-external">Google ↗</a>' +
                    '<a class="link-btn secondary" href="' + esc(item.links.attFiber) + '" target="mrw-external">AT&amp;T Fiber ↗</a>' +
                    '<button class="link-btn secondary" type="button" data-share title="Copy direct link to this listing">' + ICONS.share + 'Share</button>' +
                    deepDiveBtnHtml +
                  "</div>" +
                  '<div class="triage-btns">' +
                    '<button class="triage-btn ' + (st === "saved" ? "active-saved" : "") + '" data-set-status="saved">★ Save</button>' +
                    '<button class="triage-btn ' + (st === "contacted" ? "active-contacted" : "") + '" data-set-status="contacted">✉ Contacted</button>' +
                    '<button class="triage-btn ' + (st === "off_market" ? "active-off_market" : "") + '" data-set-status="off_market">' + ICONS.ban + 'Off Market</button>' +
                    '<button class="triage-btn ' + (st === "hidden" ? "active-hidden" : "") + '" data-set-status="hidden">✕ Hide</button>' +
                  "</div>" +
                "</div>" +
                reviewSectionHtml +
                '<div class="notes-row">' +
                  '<input class="notes-input" type="text" placeholder="Shared notes (e.g., called agent, tour Tuesday, deposit amount)..." value="' + esc(notes) + '" />' +
                  '<span class="notes-status"></span>' +
                "</div>" +
              "</div>" +
            "</div>"
          );
        })
        .join("");

      document.getElementById("sync-next-zillow-btn")?.addEventListener("click", () => {
        const next = state.items.find((i) => isShortlisted(i) && !i.listing.zillowDetails);
        if (!next) {
          showToast("All shortlisted homes already have full details!");
          return;
        }
        const isFb = next.listing.id.startsWith("fb-");
        const targetUrl = isFb
          ? (next.listing.agentWebsite || "https://www.facebook.com/marketplace/item/" + next.listing.id.slice(3) + "/")
          : "/api/zillow/" + encodeURIComponent(next.listing.id);
        window.open(targetUrl, "mrw-external");
        showToast(
          isFb
            ? "Opened FB listing — click '+ Save to Midessa' on the page to pull all photos & description."
            : "Opened " + next.listing.formattedAddress + " — switch back after it loads to see captured details."
        );
      });

      document.getElementById("share-compare-btn")?.addEventListener("click", () => {
        const shareUrl = location.origin + "/?tab=compare";
        shareLink(shareUrl, "Midessa Rental Watch — Compare Shortlist");
      });

      document.getElementById("compare-ai-prompt-btn")?.addEventListener("click", () => {
        openPromptModal("shortlist");
      });

      container.querySelectorAll(".card").forEach((card) => {
        const id = card.getAttribute("data-id");
        const input = card.querySelector(".notes-input");
        const statusEl = card.querySelector(".notes-status");
        const revInput = card.querySelector(".review-note-input");
        const revStatusEl = card.querySelector(".review-status");

        card.querySelectorAll("[data-open-detail]").forEach((el) => {
          el.addEventListener("click", (e) => {
            e.preventDefault();
            openDetail(id, true);
          });
        });

        card.querySelector("[data-share]")?.addEventListener("click", () => {
          const item = state.items.find((i) => i.listing.id === id);
          const addr = item?.listing?.formattedAddress || id;
          const shareUrl = location.origin + "/?listing=" + encodeURIComponent(id);
          shareLink(shareUrl, addr);
        });

        card.querySelectorAll("[data-rate]").forEach((btn) => {
          btn.addEventListener("click", async () => {
            const val = Number(btn.getAttribute("data-rate"));
            const item = state.items.find((i) => i.listing.id === id);
            const cur = getReview(item, state.reviewer);
            const nextRating = cur.rating === val ? null : val;
            await saveReview(id, state.reviewer, nextRating, revInput ? revInput.value : cur.notes || "", revStatusEl);
            renderList();
          });
        });

        if (revInput) {
          let lastSavedRevNote = revInput.value;
          const persistRevNote = async () => {
            if (revInput.value === lastSavedRevNote) return;
            lastSavedRevNote = revInput.value;
            const item = state.items.find((i) => i.listing.id === id);
            const cur = getReview(item, state.reviewer);
            await saveReview(id, state.reviewer, cur.rating ?? null, revInput.value, revStatusEl);
          };
          revInput.addEventListener("blur", persistRevNote);
          revInput.addEventListener("keydown", (e) => {
            if (e.key === "Enter") revInput.blur();
          });
        }

        card.querySelectorAll("[data-nav]").forEach((btn) => {
          btn.addEventListener("click", (e) => {
            e.preventDefault();
            e.stopPropagation();
            const item = state.items.find((i) => i.listing.id === id);
            const count = item?.photoCount || 0;
            if (count <= 1) return;
            const delta = Number(btn.getAttribute("data-nav"));
            const nextIdx = (((state.thumbIdx[id] || 0) + delta) % count + count) % count;
            state.thumbIdx[id] = nextIdx;
            const img = card.querySelector(".thumb-img");
            const badge = card.querySelector(".thumb-count");
            if (img) img.setAttribute("src", buildThumbSrc(id, nextIdx));
            if (badge) badge.textContent = (nextIdx + 1) + "/" + count;
          });
        });

        card.querySelector("[data-set-photo]")?.addEventListener("click", async () => {
          const item = state.items.find((i) => i.listing.id === id);
          const msg = (item?.photoCount || 0) > 0
            ? "Paste a new photo URL, or leave blank and click OK to revert to satellite:"
            : "Right-click a photo on Zillow → Copy image address, then paste it here:";
          const raw = window.prompt(msg);
          if (raw === null) return;
          const trimmed = raw.trim();
          const payload = trimmed ? { imageUrl: trimmed } : { clear: true };
          const res = await fetch("/api/thumb/" + encodeURIComponent(id), {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(payload),
          });
          if (!res.ok) {
            window.alert("Could not save that image URL.");
            return;
          }
          if (item) item.photoCount = trimmed ? 1 : 0;
          state.thumbIdx[id] = 0;
          state.thumbBust[id] = Date.now();
          renderList();
        });

        card.querySelectorAll("[data-set-status]").forEach((btn) => {
          btn.addEventListener("click", async () => {
            const targetStatus = btn.getAttribute("data-set-status");
            const item = state.items.find((i) => i.listing.id === id);
            const current = getStatus(item);
            const next = current === targetStatus ? "new" : targetStatus;
            await saveTriage(id, next, input.value);
            renderList();
          });
        });

        card.querySelector("[data-deep-dive]")?.addEventListener("click", async (e) => {
          const btn = e.currentTarget;
          const calls = Number(btn.getAttribute("data-deep-dive") || 2);
          const item = state.items.find((i) => i.listing.id === id);
          const addr = item?.listing?.formattedAddress || id;
          const ok = window.confirm(
            "Run RentCast Deep Dive on " + addr + "? This uses " + calls + " API call" + (calls === 1 ? "" : "s") + " (Property Records + Rent AVM/comps) and caches the result permanently."
          );
          if (!ok) return;

          btn.disabled = true;
          btn.textContent = "Fetching...";
          try {
            const res = await fetch("/api/deep-dive", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ listingId: id }),
            });
            const body = await res.json();
            if (!res.ok || !body.ok) {
              window.alert(body.error || "Deep dive failed");
              btn.disabled = false;
              btn.innerHTML = calls === 2 ? ICONS.search + "Deep Dive (2 calls)" : ICONS.search + "Finish Deep Dive (1 call)";
              return;
            }
            const idx = state.items.findIndex((i) => i.listing.id === id);
            if (idx !== -1 && body.item) {
              state.items[idx] = {
                ...state.items[idx],
                ...body.item,
              };
            }
            renderList();
          } catch (err) {
            window.alert("Deep dive error: " + String(err));
            btn.disabled = false;
          }
        });

        let lastSavedNote = input.value;
        const persistNote = async () => {
          if (input.value === lastSavedNote) return;
          lastSavedNote = input.value;
          const item = state.items.find((i) => i.listing.id === id);
          await saveTriage(id, getStatus(item), input.value, statusEl);
        };
        input.addEventListener("blur", persistNote);
        input.addEventListener("keydown", (e) => {
          if (e.key === "Enter") input.blur();
        });
      });
    }

    async function setKeyPhoto(listingId, keyIndex) {
      const res = await fetch("/api/thumb/" + encodeURIComponent(listingId), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ keyIndex }),
      });
      if (!res.ok) {
        showToast("Could not update key photo");
        return false;
      }
      state.thumbIdx[listingId] = 0;
      state.thumbBust[listingId] = Date.now();
      state.detailPhotoIdx = 0;
      showToast("Key photo updated!");
      return true;
    }

    function openDetail(id, pushUrl = true) {
      const item = state.items.find((i) => i.listing.id === id);
      if (!item) return;
      state.detailId = id;
      state.detailPhotoIdx = state.thumbIdx[id] || 0;
      if (pushUrl) {
        const nextUrl = "/?listing=" + encodeURIComponent(id);
        history.pushState({ listing: id }, "", nextUrl);
      }
      renderDetailModal();
      const modal = document.getElementById("detail-modal");
      modal.classList.add("open");
      modal.setAttribute("aria-hidden", "false");
      document.body.style.overflow = "hidden";
    }

    function closeDetail(pushUrl = true) {
      if (!state.detailId) return;
      state.detailId = null;
      const modal = document.getElementById("detail-modal");
      modal.classList.remove("open");
      modal.setAttribute("aria-hidden", "true");
      document.body.style.overflow = "";
      if (pushUrl) {
        const nextUrl = state.tab && state.tab !== "active" ? "/?tab=" + encodeURIComponent(state.tab) : "/";
        history.pushState({}, "", nextUrl);
      }
      renderList();
    }

    function renderDetailModal() {
      const item = state.items.find((i) => i.listing.id === state.detailId);
      if (!item) return;
      const l = item.listing;
      const e = l.enrichment;
      const dd = l.deepDive;
      const st = getStatus(item);
      const off = isOffMarket(item);
      const photoCount = item.photoCount || 0;
      const pIdx = photoCount > 0 ? ((state.detailPhotoIdx % photoCount) + photoCount) % photoCount : 0;
      state.detailPhotoIdx = pIdx;
      const isFb = l.id.startsWith("fb-");
      const zillowHref = isFb
        ? (l.agentWebsite || "https://www.facebook.com/marketplace/item/" + l.id.slice(3) + "/")
        : "/api/zillow/" + encodeURIComponent(l.id);
      const primarySourceLabel = isFb ? "Facebook ↗" : "Zillow ↗";
      const reviewers = getReviewers();
      const myRev = getReview(item, state.reviewer);
      const combined = getCombinedRating(item);
      const agree = getAgreementInfo(item);

      document.getElementById("detail-price").textContent = fmtMoney(l.price);
      document.getElementById("detail-title").textContent = l.formattedAddress;
      document.getElementById("detail-topbar-actions").innerHTML =
        '<button class="link-btn secondary" type="button" id="detail-share-btn">' + ICONS.share + 'Share</button>' +
        '<a class="link-btn" href="' + esc(zillowHref) + '" target="mrw-external">' + primarySourceLabel + '</a>' +
        '<button class="triage-btn" type="button" id="detail-close-btn">✕ Close</button>';

      const stripHtml =
        photoCount > 1
          ? '<div class="detail-strip">' +
              Array.from({ length: photoCount }, (_, i) =>
                '<button class="detail-strip-item ' + (i === pIdx ? "active" : "") + '" type="button" data-detail-thumb="' + i + '">' +
                  '<img src="' + esc(buildThumbSrc(l.id, i)) + '" alt="Photo ' + (i + 1) + '" loading="lazy" />' +
                  (i === 0 ? '<span class="detail-strip-key">★ Key</span>' : "") +
                "</button>"
              ).join("") +
            "</div>"
          : "";

      const keyBtnHtml =
        photoCount > 1
          ? pIdx === 0
            ? '<span class="detail-stage-pill is-key">★ Key Photo</span>'
            : '<button class="detail-stage-pill" type="button" id="detail-set-key">★ Set as Key Photo</button>'
          : "";

      const zd = l.zillowDetails;
      const storiesVal = e?.floorCount ?? zd?.stories ?? null;
      const garageSpacesVal = e?.garageSpaces ?? zd?.garageSpaces ?? null;
      const hasGarageVal = e?.hasGarage === true || (garageSpacesVal != null && garageSpacesVal > 0);
      const facts = [
        ["Beds", l.bedrooms ?? "—"],
        ["Baths", l.bathrooms ?? "—"],
        ["Sqft", l.squareFootage ? l.squareFootage.toLocaleString() : "—"],
        ["Lot", l.lotSize ? l.lotSize.toLocaleString() + " sqft" : "—"],
        ["Year Built", l.yearBuilt ?? "—"],
        ["Type", l.propertyType || "—"],
        ["Stories", storiesVal ? storiesVal + "-story" : "—"],
        ["Garage", hasGarageVal ? (garageSpacesVal ? garageSpacesVal + "-car" : "Yes") : e?.hasGarage === false ? "No" : "—"],
        ["Days on Market", l.daysOnMarket != null ? l.daysOnMarket + "d" : "—"],
        ["Listed", l.listedDate ? String(l.listedDate).slice(0, 10) : "—"],
      ];

      let zillowDetailsHtml = "";
      if (zd) {
        const zRows = [];
        if (zd.zillowPrice && zd.zillowPrice !== l.price) {
          zRows.push('<div><strong>Zillow Asking Price:</strong> <span style="color:var(--amber);font-weight:700;">' + esc(fmtMoney(zd.zillowPrice)) + '</span> (RentCast shows ' + esc(fmtMoney(l.price)) + ")</div>");
        }
        if (zd.rentZestimate) {
          zRows.push("<div><strong>Zillow Rent Zestimate:</strong> $" + Math.round(zd.rentZestimate).toLocaleString() + "/mo</div>");
        }
        if (zd.homeStatus && zd.homeStatus !== "FOR_RENT") {
          zRows.push('<div><strong>Zillow Status:</strong> <span style="color:var(--amber);font-weight:700;">' + esc(zd.homeStatus) + "</span></div>");
        }
        if (zd.petPolicy) zRows.push("<div><strong>Pets:</strong> " + esc(zd.petPolicy) + "</div>");
        if (zd.fencing) zRows.push("<div><strong>Fencing:</strong> " + esc(zd.fencing) + "</div>");
        if (zd.laundry) zRows.push("<div><strong>Laundry:</strong> " + esc(zd.laundry) + "</div>");
        if (zd.appliances && zd.appliances.length) zRows.push("<div><strong>Appliances:</strong> " + esc(zd.appliances.join(", ")) + "</div>");
        if (zd.cooling) zRows.push("<div><strong>Cooling:</strong> " + esc(zd.cooling) + "</div>");
        if (zd.heating) zRows.push("<div><strong>Heating:</strong> " + esc(zd.heating) + "</div>");
        if (zd.leaseTerm) zRows.push("<div><strong>Lease Term:</strong> " + esc(zd.leaseTerm) + "</div>");
        if (zd.depositAndFees) zRows.push("<div><strong>Deposit &amp; Fees:</strong> " + esc(zd.depositAndFees) + "</div>");

        const roomsHtml =
          zd.rooms && zd.rooms.length
            ? '<div class="detail-section"><h3>Room Dimensions (from Zillow)</h3><div class="detail-facts">' +
                zd.rooms
                  .map(
                    (r) =>
                      '<div class="detail-fact"><div class="detail-fact-label">' +
                        esc(r.roomType) + (r.level ? " · " + esc(r.level) : "") +
                      '</div><div class="detail-fact-val">' + esc(r.dimensions || "Listed") + "</div></div>"
                  )
                  .join("") +
              "</div></div>"
            : "";

        const descHtml = zd.description
          ? '<div class="detail-section"><h3>Listing Description (from Zillow)</h3><div class="compare-col-note" style="line-height:1.5;">' + esc(zd.description) + "</div></div>"
          : "";

        const featuresHtml = zRows.length
          ? '<div class="detail-section"><h3>Zillow Features &amp; Policies</h3>' + zRows.join("") + "</div>"
          : "";

        zillowDetailsHtml = descHtml + roomsHtml + featuresHtml;
      } else {
        zillowDetailsHtml =
          '<div class="detail-section"><h3>Zillow Details</h3>' +
            '<div class="compare-col-empty">Not captured yet — click <strong>Zillow ↗</strong> above with the Chrome extension enabled to auto-capture description, room dimensions, pet policy &amp; features (0 API calls).</div>' +
          "</div>";
      }

      const missingCalls = (dd?.propertyFetchedAt ? 0 : 1) + (dd?.avmFetchedAt ? 0 : 1);
      let deepDiveSection = "";
      if (dd) {
        const ddRows = [];
        if (dd.avmRent) {
          const diff = Math.round(l.price - dd.avmRent);
          const range = dd.avmRentLow && dd.avmRentHigh
            ? " ($" + Math.round(dd.avmRentLow).toLocaleString() + "–$" + Math.round(dd.avmRentHigh).toLocaleString() + ")"
            : "";
          ddRows.push("<div><strong>RentCast AVM:</strong> $" + Math.round(dd.avmRent).toLocaleString() + "/mo (" + (diff >= 0 ? "+" : "") + "$" + diff + ")" + range + "</div>");
        }
        if (dd.hoaFee != null) ddRows.push("<div><strong>HOA:</strong> $" + Math.round(dd.hoaFee).toLocaleString() + "/mo</div>");
        if (dd.ownerName) {
          const tags = [dd.ownerType, dd.ownerMailingState].filter(Boolean).join(", ");
          ddRows.push("<div><strong>Owner:</strong> " + esc(dd.ownerName) + (tags ? " (" + esc(tags) + ")" : "") + "</div>");
        }
        if (dd.lastSalePrice != null) {
          const yr = dd.lastSaleDate ? String(dd.lastSaleDate).slice(0, 4) : "";
          ddRows.push("<div><strong>Last Sale:</strong> $" + Math.round(dd.lastSalePrice).toLocaleString() + (yr ? " (" + yr + ")" : "") + "</div>");
        }
        const compsHtml =
          dd.avmComps && dd.avmComps.length
            ? '<details class="deep-dive-comps" open><summary>' + dd.avmComps.length + " Rent Comps</summary><ul>" +
                dd.avmComps
                  .slice(0, 6)
                  .map((c) => {
                    const bits = [esc(c.formattedAddress), "$" + Math.round(c.price).toLocaleString() + "/mo"];
                    if (c.bedrooms != null || c.bathrooms != null) bits.push((c.bedrooms ?? "?") + "bd/" + (c.bathrooms ?? "?") + "ba");
                    if (c.squareFootage) bits.push(c.squareFootage.toLocaleString() + " sqft");
                    if (c.distance != null) bits.push(c.distance.toFixed(2) + " mi");
                    return "<li>" + bits.join(" · ") + "</li>";
                  })
                  .join("") +
              "</ul></details>"
            : "";
        deepDiveSection =
          '<div class="detail-section"><h3>Deep Dive &amp; Market Comps</h3>' +
            ddRows.join("") +
            compsHtml +
            (missingCalls > 0
              ? '<div><button class="deep-dive-btn" type="button" id="detail-deep-dive" data-calls="' + missingCalls + '">' + ICONS.search + 'Finish Deep Dive (' + missingCalls + ' call)</button></div>'
              : "") +
          "</div>";
      } else {
        deepDiveSection =
          '<div class="detail-section"><h3>Deep Dive &amp; Market Comps</h3>' +
            '<div class="compare-col-empty">Fetch RentCast Property Records (HOA, owner, last sale) + Rent AVM &amp; nearby comps.</div>' +
            '<div><button class="deep-dive-btn" type="button" id="detail-deep-dive" data-calls="2">' + ICONS.search + 'Run Deep Dive (2 calls)</button></div>' +
          "</div>";
      }

      const dLat = 0.008;
      const dLon = 0.012;
      const osmBbox = [
        (l.longitude - dLon).toFixed(5),
        (l.latitude - dLat).toFixed(5),
        (l.longitude + dLon).toFixed(5),
        (l.latitude + dLat).toFixed(5),
      ].join(",");
      const osmSrc =
        "https://www.openstreetmap.org/export/embed.html?bbox=" +
        encodeURIComponent(osmBbox) +
        "&layer=mapnik&marker=" +
        encodeURIComponent(l.latitude + "," + l.longitude);

      const myStarsHtml = [1, 2, 3, 4, 5]
        .map(
          (n) =>
            '<button class="star-btn ' +
            (myRev.rating && n <= myRev.rating ? "active" : "") +
            '" type="button" data-detail-rate="' +
            n +
            '" title="Rate ' +
            n +
            '/5">★</button>'
        )
        .join("");

      const partnerCardsHtml = reviewers
        .filter((n) => n !== state.reviewer)
        .map((name) => {
          const rev = getReview(item, name);
          return (
            '<div class="detail-section">' +
              '<div class="compare-col-head"><span>' + esc(name) + ' Review</span><span class="partner-stars">' +
                (rev.rating ? "★ " + rev.rating + "/5" : "Not rated yet") +
              "</span></div>" +
              (rev.notes && rev.notes.trim()
                ? '<div class="compare-col-note">' + esc(rev.notes) + "</div>"
                : '<div class="compare-col-empty">No thoughts added yet</div>') +
            "</div>"
          );
        })
        .join("");

      const contactParts = [];
      if (l.agentName) contactParts.push("<span><strong>" + esc(l.agentName) + "</strong></span>");
      if (l.agentPhone) contactParts.push('<a href="tel:' + esc(l.agentPhone) + '">' + esc(fmtPhone(l.agentPhone)) + "</a>");
      if (l.agentEmail) contactParts.push('<a href="mailto:' + esc(l.agentEmail) + '">' + esc(l.agentEmail) + "</a>");
      if (l.agentWebsite) contactParts.push('<a href="' + esc(normalizeUrl(l.agentWebsite)) + '" target="mrw-external">Agent site ↗</a>');

      document.getElementById("detail-body").innerHTML =
        '<div class="detail-gallery">' +
          '<div class="detail-stage">' +
            '<img src="' + esc(buildThumbSrc(l.id, pIdx)) + '" alt="' + esc(l.formattedAddress) + '" />' +
            (photoCount > 1
              ? '<button class="detail-stage-nav prev" type="button" data-detail-nav="-1" title="Previous photo">‹</button>' +
                '<button class="detail-stage-nav next" type="button" data-detail-nav="1" title="Next photo">›</button>'
              : "") +
            '<div class="detail-stage-overlay">' +
              '<div style="display:flex;gap:7px;align-items:center;">' +
                (photoCount > 0 ? '<span class="detail-stage-pill">' + (pIdx + 1) + " / " + photoCount + "</span>" : '<span class="detail-stage-pill">Satellite Preview</span>') +
                keyBtnHtml +
              "</div>" +
              '<button class="detail-stage-pill" type="button" id="detail-set-photo">' + ICONS.camera + (photoCount > 0 ? " Replace / Clear" : " Add Photo URL") + "</button>" +
            "</div>" +
          "</div>" +
          stripHtml +
        "</div>" +
        '<div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:10px;">' +
          '<div class="badges" style="margin:0;">' +
            '<span class="badge score">Score ' + item.score + "</span>" +
            (isFb ? '<span class="badge facebook">Facebook</span>' : "") +
            (st === "off_market" ? '<span class="badge off_market">Off Market</span>' : !l.active ? '<span class="badge off_market">Off Market (delisted)</span>' : "") +
            (combined != null ? '<span class="badge deal-fair">★ ' + combined.toFixed(1) + "/5</span>" : "") +
            (agree.label !== "Unrated" ? '<span class="badge ' + esc(agree.cls) + '">' + esc(agree.label) + "</span>" : "") +
            (item.clusterSize > 1 ? '<span class="badge complex">Complex: ' + item.clusterSize + " units</span>" : "") +
            (e?.fiberStatus === "fiber_likely" ? '<span class="badge fiber">Fiber likely</span>' : "") +
          "</div>" +
          '<div class="triage-btns">' +
            '<button class="triage-btn ' + (st === "saved" ? "active-saved" : "") + '" data-detail-status="saved">★ Save</button>' +
            '<button class="triage-btn ' + (st === "contacted" ? "active-contacted" : "") + '" data-detail-status="contacted">✉ Contacted</button>' +
            '<button class="triage-btn ' + (st === "off_market" ? "active-off_market" : "") + '" data-detail-status="off_market">' + ICONS.ban + 'Off Market</button>' +
            '<button class="triage-btn ' + (st === "hidden" ? "active-hidden" : "") + '" data-detail-status="hidden">✕ Hide</button>' +
          "</div>" +
        "</div>" +
        '<div class="detail-grid">' +
          '<div class="detail-col">' +
            '<div class="detail-section"><h3>Facts &amp; Specs</h3><div class="detail-facts">' +
              facts.map(([k, v]) => '<div class="detail-fact"><div class="detail-fact-label">' + esc(k) + '</div><div class="detail-fact-val">' + esc(v) + "</div></div>").join("") +
            "</div></div>" +
            zillowDetailsHtml +
            '<div class="detail-section"><h3>Commute &amp; Internet</h3>' +
              '<div><strong>' + esc(state.meta.workLabel) + ":</strong> " + (e?.workDriveMinutes != null ? e.workDriveMinutes + " min" + (e.workDistanceMiles != null ? " (" + e.workDistanceMiles.toFixed(1) + " mi)" : "") : "Unknown") + "</div>" +
              '<div><strong>' + esc(state.meta.airportLabel) + ":</strong> " + (e?.airportDriveMinutes != null ? e.airportDriveMinutes + " min" + (e.airportDistanceMiles != null ? " (" + e.airportDistanceMiles.toFixed(1) + " mi)" : "") : "Unknown") + "</div>" +
              '<div><strong>Internet:</strong> ' + (e?.fiberStatus === "fiber_likely" ? "Fiber likely" + (e.fiberProviders?.length ? " (" + esc(e.fiberProviders.join(", ")) + ")" : "") : "Unknown / check AT&amp;T") + "</div>" +
            "</div>" +
            deepDiveSection +
            '<div class="detail-section"><h3>Location &amp; Links</h3>' +
              '<iframe class="detail-map" loading="lazy" referrerpolicy="no-referrer" src="' + esc(osmSrc) + '"></iframe>' +
              '<div class="links">' +
                '<a class="link-btn" href="' + esc(zillowHref) + '" target="mrw-external">' + primarySourceLabel + '</a>' +
                '<a class="link-btn secondary" href="' + esc(item.links.googleMaps) + '" target="mrw-external">Maps ↗</a>' +
                '<a class="link-btn secondary" href="' + esc(item.links.streetView) + '" target="mrw-external">Street View ↗</a>' +
                '<a class="link-btn secondary" href="' + esc(item.links.googleSearch) + '" target="mrw-external">Google ↗</a>' +
                '<a class="link-btn secondary" href="' + esc(item.links.attFiber) + '" target="mrw-external">AT&amp;T Fiber ↗</a>' +
              "</div>" +
              (contactParts.length ? '<div class="contact" style="margin:2px 0 0;">Contact: ' + contactParts.join(" · ") + "</div>" : "") +
            "</div>" +
          "</div>" +
          '<div class="detail-col">' +
            '<div class="detail-section" style="border-color:var(--accent-border);">' +
              '<div class="compare-col-head"><span>' + esc(state.reviewer) + ' (you)</span><span class="stars-row">' + myStarsHtml + "</span></div>" +
              '<textarea class="detail-textarea" id="detail-my-note" placeholder="Write your thoughts on this home...">' + esc(myRev.notes || "") + "</textarea>" +
              '<div style="display:flex;justify-content:space-between;align-items:center;"><span style="font-size:11.5px;color:var(--muted);">Auto-saves when you click away</span><span class="review-status" id="detail-my-status"></span></div>' +
            "</div>" +
            partnerCardsHtml +
            '<div class="detail-section">' +
              '<h3>Shared Notes</h3>' +
              '<textarea class="detail-textarea" id="detail-shared-note" placeholder="Tour dates, landlord notes, deposit, pet policy...">' + esc(getNotes(item)) + "</textarea>" +
              '<div style="display:flex;justify-content:space-between;align-items:center;"><span style="font-size:11.5px;color:var(--muted);">Shared by ' + esc(reviewers.join(" & ")) + '</span><span class="notes-status" id="detail-shared-status"></span></div>' +
            "</div>" +
          "</div>" +
        "</div>";

      // Wire detail modal interactions
      document.getElementById("detail-close-btn")?.addEventListener("click", () => closeDetail(true));
      document.getElementById("detail-share-btn")?.addEventListener("click", () => {
        shareLink(location.origin + "/?listing=" + encodeURIComponent(l.id), l.formattedAddress);
      });
      document.querySelectorAll("[data-detail-nav]").forEach((btn) => {
        btn.addEventListener("click", () => {
          state.detailPhotoIdx += Number(btn.getAttribute("data-detail-nav"));
          renderDetailModal();
        });
      });
      document.querySelectorAll("[data-detail-thumb]").forEach((btn) => {
        btn.addEventListener("click", () => {
          state.detailPhotoIdx = Number(btn.getAttribute("data-detail-thumb"));
          renderDetailModal();
        });
      });
      document.getElementById("detail-set-key")?.addEventListener("click", async () => {
        const ok = await setKeyPhoto(l.id, state.detailPhotoIdx);
        if (ok) renderDetailModal();
      });
      document.getElementById("detail-set-photo")?.addEventListener("click", async () => {
        const msg = photoCount > 0
          ? "Paste a new photo URL, or leave blank and click OK to revert to satellite:"
          : "Right-click a photo on Zillow → Copy image address, then paste it here:";
        const raw = window.prompt(msg);
        if (raw === null) return;
        const trimmed = raw.trim();
        const res = await fetch("/api/thumb/" + encodeURIComponent(l.id), {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(trimmed ? { imageUrl: trimmed } : { clear: true }),
        });
        if (!res.ok) {
          window.alert("Could not save that image URL.");
          return;
        }
        item.photoCount = trimmed ? 1 : 0;
        state.thumbIdx[l.id] = 0;
        state.detailPhotoIdx = 0;
        state.thumbBust[l.id] = Date.now();
        renderDetailModal();
      });
      document.querySelectorAll("[data-detail-status]").forEach((btn) => {
        btn.addEventListener("click", async () => {
          const targetStatus = btn.getAttribute("data-detail-status");
          const next = getStatus(item) === targetStatus ? "new" : targetStatus;
          const sharedVal = document.getElementById("detail-shared-note")?.value ?? getNotes(item);
          await saveTriage(l.id, next, sharedVal);
          renderDetailModal();
        });
      });
      document.querySelectorAll("[data-detail-rate]").forEach((btn) => {
        btn.addEventListener("click", async () => {
          const val = Number(btn.getAttribute("data-detail-rate"));
          const cur = getReview(item, state.reviewer);
          const nextRating = cur.rating === val ? null : val;
          const myNoteVal = document.getElementById("detail-my-note")?.value ?? cur.notes ?? "";
          await saveReview(l.id, state.reviewer, nextRating, myNoteVal, document.getElementById("detail-my-status"));
          renderDetailModal();
        });
      });
      const myNoteEl = document.getElementById("detail-my-note");
      if (myNoteEl) {
        let lastVal = myNoteEl.value;
        myNoteEl.addEventListener("blur", async () => {
          if (myNoteEl.value === lastVal) return;
          lastVal = myNoteEl.value;
          const cur = getReview(item, state.reviewer);
          await saveReview(l.id, state.reviewer, cur.rating ?? null, myNoteEl.value, document.getElementById("detail-my-status"));
        });
      }
      const sharedNoteEl = document.getElementById("detail-shared-note");
      if (sharedNoteEl) {
        let lastShared = sharedNoteEl.value;
        sharedNoteEl.addEventListener("blur", async () => {
          if (sharedNoteEl.value === lastShared) return;
          lastShared = sharedNoteEl.value;
          await saveTriage(l.id, getStatus(item), sharedNoteEl.value, document.getElementById("detail-shared-status"));
        });
      }
      document.getElementById("detail-deep-dive")?.addEventListener("click", async (ev) => {
        const btn = ev.currentTarget;
        const calls = Number(btn.getAttribute("data-calls") || 2);
        const ok = window.confirm(
          "Run RentCast Deep Dive on " + l.formattedAddress + "? This uses " + calls + " API call" + (calls === 1 ? "" : "s") + " and caches the result permanently."
        );
        if (!ok) return;
        btn.disabled = true;
        btn.textContent = "Fetching...";
        try {
          const res = await fetch("/api/deep-dive", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ listingId: l.id }),
          });
          const body = await res.json();
          if (!res.ok || !body.ok) {
            window.alert(body.error || "Deep dive failed");
            btn.disabled = false;
            return;
          }
          const idx = state.items.findIndex((i) => i.listing.id === l.id);
          if (idx !== -1 && body.item) {
            state.items[idx] = { ...state.items[idx], ...body.item };
          }
          renderDetailModal();
        } catch (err) {
          window.alert("Deep dive error: " + String(err));
          btn.disabled = false;
        }
      });
    }

    document.getElementById("detail-modal").addEventListener("click", (e) => {
      if (e.target === e.currentTarget) closeDetail(true);
    });

    document.addEventListener("keydown", (e) => {
      if (!state.detailId) return;
      const tag = (document.activeElement?.tagName || "").toLowerCase();
      if (tag === "input" || tag === "textarea") {
        if (e.key === "Escape") document.activeElement.blur();
        return;
      }
      if (e.key === "Escape") {
        closeDetail(true);
      } else if (e.key === "ArrowLeft") {
        state.detailPhotoIdx -= 1;
        renderDetailModal();
      } else if (e.key === "ArrowRight") {
        state.detailPhotoIdx += 1;
        renderDetailModal();
      }
    });

    window.addEventListener("popstate", () => {
      const p = new URLSearchParams(window.location.search);
      const lid = p.get("listing");
      if (lid && state.items.some((i) => i.listing.id === lid)) {
        openDetail(lid, false);
      } else if (state.detailId) {
        closeDetail(false);
      }
    });

    async function refreshCapturedPhotos() {
      try {
        const res = await fetch("/api/listings");
        if (!res.ok) return;
        const data = await res.json();
        const incoming = new Map(data.items.map((i) => [i.listing.id, i]));
        let changed = false;
        for (const item of state.items) {
          const fresh = incoming.get(item.listing.id);
          if (!fresh) continue;
          const nextCount = fresh.photoCount || 0;
          if (nextCount !== (item.photoCount || 0)) {
            item.photoCount = nextCount;
            state.thumbIdx[item.listing.id] = 0;
            state.thumbBust[item.listing.id] = Date.now();
            changed = true;
          }
          if (JSON.stringify(fresh.listing.reviews || {}) !== JSON.stringify(item.listing.reviews || {})) {
            item.listing.reviews = fresh.listing.reviews || {};
            changed = true;
          }
          if (JSON.stringify(fresh.listing.triage || null) !== JSON.stringify(item.listing.triage || null)) {
            item.listing.triage = fresh.listing.triage || null;
            changed = true;
          }
          if (JSON.stringify(fresh.listing.zillowDetails || null) !== JSON.stringify(item.listing.zillowDetails || null)) {
            item.listing.zillowDetails = fresh.listing.zillowDetails || null;
            changed = true;
          }
        }
        if (changed) {
          renderStats();
          renderList();
          if (state.detailId) renderDetailModal();
        }
      } catch {
        // Ignore transient errors
      }
    }

    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible" && state.items.length > 0) {
        refreshCapturedPhotos();
      }
    });

    async function init() {
      const res = await fetch("/api/listings");
      const data = await res.json();
      state.items = data.items;
      state.meta = data.meta;

      const d = data.meta.defaults;
      state.maxPrice = d.maxPrice > 0 ? d.maxPrice : null;
      state.minBeds = d.minBedrooms;
      state.minBaths = d.minBathrooms;
      state.selectedZips = new Set(d.zipCodes.length > 0 ? d.zipCodes : data.meta.allZips);

      document.getElementById("f-max-price").value = state.maxPrice ?? "";
      document.getElementById("f-min-beds").value = state.minBeds;
      document.getElementById("f-min-baths").value = state.minBaths;

      const lastPoll = data.meta.lastPoll;
      document.getElementById("poll-meta").textContent = lastPoll
        ? "Last RentCast poll: " + lastPoll.runDate + " (" + lastPoll.rawCount + " raw listings)"
        : "Reading local SQLite database (data/rentals.db)";

      const pollBtn = document.getElementById("poll-btn");
      const pollStatus = document.getElementById("poll-status");
      const setPollStatus = (text, kind = "") => {
        pollStatus.textContent = text;
        pollStatus.className = "poll-status" + (kind ? " " + kind : "");
      };

      const syncPollBtn = () => {
        if (!state.meta) return;
        pollBtn.textContent = state.meta.polledToday ? "↻ Re-poll RentCast" : "↻ Poll RentCast";
      };
      syncPollBtn();

      pollBtn.addEventListener("click", async () => {
        let force = false;
        if (state.meta?.polledToday) {
          const ok = window.confirm(
            "Already polled RentCast today (" +
              state.meta.today +
              "). Spend 1 extra RentCast API call to force a fresh pull?"
          );
          if (!ok) return;
          force = true;
        }

        pollBtn.disabled = true;
        pollBtn.textContent = "Polling...";
        setPollStatus("Fetching active rental dump from RentCast & enriching new matches...");

        try {
          const res = await fetch("/api/poll", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ force }),
          });
          const body = await res.json();
          if (!res.ok || !body.ok) {
            setPollStatus(body.error || "Poll failed", "err");
            return;
          }

          const s = body.summary;
          if (s.skipped) {
            setPollStatus("Already polled on " + s.today + " (0 API calls used).", "warn");
          } else {
            const parts = [
              s.fetchedCount + " listings pulled",
              s.newCount + " new",
              s.priceDropCount + " price drop" + (s.priceDropCount === 1 ? "" : "s"),
            ];
            if (s.deactivatedCount > 0) parts.push(s.deactivatedCount + " deactivated");
            if (s.hitLimit) parts.push("WARN: hit 500-listing cap");
            setPollStatus("Poll complete: " + parts.join(" · "), s.hitLimit ? "warn" : "ok");

            // Reload fresh listings and metadata while preserving current filters
            const freshRes = await fetch("/api/listings");
            if (freshRes.ok) {
              const fresh = await freshRes.json();
              state.items = fresh.items;
              state.meta = fresh.meta;
              const lp = fresh.meta.lastPoll;
              document.getElementById("poll-meta").textContent = lp
                ? "Last RentCast poll: " + lp.runDate + " (" + lp.rawCount + " raw listings)"
                : "Reading local SQLite database (data/rentals.db)";
              renderZipBar();
              renderStats();
              renderList();
            }
          }
        } catch (err) {
          setPollStatus("Poll error: " + String(err), "err");
        } finally {
          pollBtn.disabled = false;
          syncPollBtn();
        }
      });

      document.querySelectorAll("#triage-tabs .tab").forEach((btn) => {
        btn.addEventListener("click", () => {
          state.tab = btn.getAttribute("data-tab");
          renderStats();
          renderList();
        });
      });

      document.getElementById("f-search").addEventListener("input", (e) => {
        state.search = e.target.value;
        renderList();
      });
      document.getElementById("f-max-price").addEventListener("input", (e) => {
        const v = Number(e.target.value);
        state.maxPrice = e.target.value === "" || v <= 0 ? null : v;
        renderList();
      });
      document.getElementById("f-min-beds").addEventListener("input", (e) => {
        state.minBeds = Number(e.target.value || 0);
        renderList();
      });
      document.getElementById("f-min-baths").addEventListener("input", (e) => {
        state.minBaths = Number(e.target.value || 0);
        renderList();
      });

      const reviewers = getReviewers();
      const savedReviewer = localStorage.getItem("mrw-reviewer");
      state.reviewer = savedReviewer && reviewers.includes(savedReviewer) ? savedReviewer : reviewers[0];
      renderReviewerSwitcher();

      const promptModal = document.getElementById("prompt-modal");
      const promptScope = document.getElementById("prompt-scope");
      const promptExtra = document.getElementById("prompt-extra");
      const promptOutput = document.getElementById("prompt-output");
      const closePromptModal = () => {
        promptModal.classList.remove("open");
        promptModal.setAttribute("aria-hidden", "true");
      };
      document.getElementById("ai-prompt-btn").addEventListener("click", () => {
        openPromptModal(state.tab === "compare" ? "shortlist" : "shortlist");
      });
      document.getElementById("prompt-close-btn").addEventListener("click", closePromptModal);
      promptModal.addEventListener("click", (e) => {
        if (e.target === promptModal) closePromptModal();
      });
      promptScope.addEventListener("change", () => {
        promptOutput.value = buildAiDecisionPrompt(promptScope.value, promptExtra.value);
      });
      promptExtra.addEventListener("input", () => {
        promptOutput.value = buildAiDecisionPrompt(promptScope.value, promptExtra.value);
      });
      document.getElementById("prompt-copy-btn").addEventListener("click", async () => {
        const ok = await copyText(promptOutput.value);
        showToast(ok ? "AI decision prompt copied!" : "Select and copy the prompt manually.");
      });

      const params = new URLSearchParams(window.location.search);
      const deepListingId = params.get("listing");
      const deepTab = params.get("tab");
      const validTabs = new Set(["active", "saved", "compare", "contacted", "off_market", "hidden", "all"]);
      if (deepTab && validTabs.has(deepTab)) {
        state.tab = deepTab;
      }

      if (deepListingId) {
        const target = state.items.find((i) => i.listing.id === deepListingId);
        if (target) {
          state.highlightedId = deepListingId;
          state.tab = "all";
          state.maxPrice = null;
          state.minBeds = 0;
          state.minBaths = 0;
          state.selectedZips = new Set(data.meta.allZips);
          document.getElementById("f-max-price").value = "";
          document.getElementById("f-min-beds").value = "0";
          document.getElementById("f-min-baths").value = "0";
        }
      }

      renderSortBar();
      renderZipBar();
      renderStats();
      renderList();

      if (state.highlightedId) {
        const cardEl = document.querySelector('.card[data-id="' + CSS.escape(state.highlightedId) + '"]');
        if (cardEl) {
          cardEl.scrollIntoView({ behavior: "smooth", block: "center" });
        }
        openDetail(state.highlightedId, false);
      }
    }

    init();
  </script>
</body>
</html>`;
}

export async function startUiServer(
  config: AppConfig,
  store: RentalStore,
  port = 3456,
  host = "127.0.0.1"
): Promise<void> {
  const html = renderUiHtml();
  const hasGoogleStreetView = Boolean((process.env.GOOGLE_MAPS_API_KEY ?? "").trim());
  const listingMap = new Map<string, StoredListing>();
  let pollInFlight = false;

  const refreshMap = () => {
    listingMap.clear();
    for (const l of store.getUiListings()) {
      listingMap.set(l.id, l);
    }
  };
  refreshMap();

  const server = Bun.serve({
    port,
    hostname: host,
    async fetch(req) {
      const url = new URL(req.url);

      if (req.method === "GET" && url.pathname === "/") {
        return new Response(html, {
          headers: { "Content-Type": "text/html; charset=utf-8" },
        });
      }

      if (req.method === "GET" && url.pathname === "/api/listings") {
        refreshMap();
        const active = Array.from(listingMap.values());
        const scored = active.map((l) => scoreListing(l, config));
        const clusters = buildListingClusters(scored);
        const items = scored.map((s) => {
          const c = clusters.get(s.listing.id);
          return {
            ...s,
            photoCount: getGalleryFiles(s.listing.id).length,
            clusterSize: c?.size ?? 1,
            clusterOthers: c?.others ?? [],
          };
        });
        const allZips = Array.from(
          new Set(active.map((l) => l.zipCode.trim()).filter(Boolean))
        ).sort();

        const today = formatDateLocal();
        return Response.json({
          items,
          meta: {
            today,
            polledToday: store.hasPolledOnDate(today),
            lastPoll: store.getLastPollRun(),
            workLabel: config.commute.work.label,
            airportLabel: config.commute.airport.label,
            reviewers: config.reviewers.names,
            hasGoogleStreetView,
            allZips,
            defaults: {
              minBedrooms: config.search.min_bedrooms,
              minBathrooms: config.search.min_bathrooms,
              maxPrice: config.search.max_price,
              zipCodes: config.search.zip_codes,
              propertyTypes: config.search.property_types,
            },
          },
        });
      }

      if (req.method === "POST" && url.pathname === "/api/deep-dive") {
        let listingId = "";
        let force = false;
        try {
          const body = (await req.json()) as { listingId?: unknown; force?: unknown };
          listingId = typeof body.listingId === "string" ? body.listingId.trim() : "";
          force = body.force === true;
        } catch {
          return Response.json({ ok: false, error: "Invalid JSON body" }, { status: 400 });
        }

        if (!listingId) {
          return Response.json({ ok: false, error: "listingId is required" }, { status: 400 });
        }

        refreshMap();
        const listing = listingMap.get(listingId);
        if (!listing) {
          return Response.json({ ok: false, error: "Listing not found" }, { status: 404 });
        }

        try {
          const result = await runSingleDeepDive(listing, config, store, { force });
          refreshMap();
          const updated = listingMap.get(listingId);
          const item = updated
            ? {
                ...scoreListing(updated, config),
                photoCount: getGalleryFiles(updated.id).length,
              }
            : null;
          return Response.json({ ok: true, result, item });
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          console.error("[ui] Deep dive failed:", message);
          return Response.json({ ok: false, error: message }, { status: 500 });
        }
      }

      if (req.method === "POST" && url.pathname === "/api/poll") {
        if (pollInFlight) {
          return Response.json({ ok: false, error: "A RentCast poll is already in progress." }, { status: 409 });
        }
        let force = false;
        try {
          const body = (await req.json()) as { force?: unknown };
          force = body.force === true;
        } catch {
          // Empty or non-JSON body defaults to force = false
        }

        pollInFlight = true;
        try {
          const summary = await runPoll(config, store, false, force);
          refreshMap();
          return Response.json({ ok: true, summary });
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          console.error("[ui] Poll failed:", message);
          return Response.json({ ok: false, error: message }, { status: 500 });
        } finally {
          pollInFlight = false;
        }
      }

      if (req.method === "GET" && url.pathname.startsWith("/api/zillow/")) {
        const id = decodeURIComponent(url.pathname.slice("/api/zillow/".length));
        let listing = listingMap.get(id);
        if (!listing) {
          refreshMap();
          listing = listingMap.get(id);
        }
        if (!listing) return new Response("Not Found", { status: 404 });
        const target = await resolveZillowUrl(listing, store);
        return Response.redirect(target, 302);
      }

      if (url.pathname === "/api/zillow-capture") {
        const corsHeaders: Record<string, string> = {
          "Access-Control-Allow-Origin": "*",
          "Access-Control-Allow-Methods": "POST, OPTIONS",
          "Access-Control-Allow-Headers": "Content-Type",
          "Access-Control-Allow-Private-Network": "true",
        };

        if (req.method === "OPTIONS") {
          return new Response(null, { status: 204, headers: corsHeaders });
        }

        if (req.method === "POST") {
          try {
            const body = (await req.json()) as {
              zpid?: unknown;
              address?: unknown;
              images?: unknown;
              details?: unknown;
            };
            const zpid = typeof body.zpid === "number" && body.zpid > 0 ? body.zpid : null;
            const address = typeof body.address === "string" ? body.address.trim() : "";
            const images = Array.isArray(body.images)
              ? body.images.filter((u): u is string => typeof u === "string")
              : [];
            const details = sanitizeZillowDetails(body.details);

            if (images.length === 0 && !details) {
              return Response.json(
                { ok: false, error: "No images or details provided" },
                { status: 400, headers: corsHeaders }
              );
            }

            refreshMap();
            const allListings = Array.from(listingMap.values());
            const matched = matchListingForCapture(allListings, zpid, address);
            if (!matched) {
              return Response.json(
                { ok: false, matched: false },
                { status: 200, headers: corsHeaders }
              );
            }

            // Never let a stale SPA capture overwrite an existing ZPID or hijack photos
            if (zpid && matched.zpid && matched.zpid !== zpid) {
              console.warn(
                `[ui] Ignored Zillow capture for ${matched.formattedAddress}: incoming zpid ${zpid} != stored zpid ${matched.zpid}`
              );
              return Response.json(
                { ok: false, matched: false, reason: "zpid_mismatch" },
                { status: 200, headers: corsHeaders }
              );
            }

            if (zpid && !matched.zpid) {
              const claimedByOther = allListings.some((l) => l.id !== matched.id && l.zpid === zpid);
              if (!claimedByOther) {
                matched.zpid = zpid;
                store.saveZpid(matched.id, zpid);
              }
            }

            const saved = images.length > 0 ? await saveGalleryImages(matched.id, images) : 0;
            let detailsSaved = false;
            if (details) {
              matched.zillowDetails = store.saveZillowDetails(matched.id, details);
              detailsSaved = true;
            }
            console.log(
              `[ui] Captured Zillow data for ${matched.formattedAddress} (${saved} photo(s), details=${detailsSaved})`
            );
            return Response.json(
              { ok: true, listingId: matched.id, saved, detailsSaved },
              { headers: corsHeaders }
            );
          } catch {
            return Response.json(
              { ok: false, error: "Invalid JSON body" },
              { status: 400, headers: corsHeaders }
            );
          }
        }
      }

      if (url.pathname === "/api/fb-capture" || url.pathname === "/api/fb-capture-batch") {
        const corsHeaders: Record<string, string> = {
          "Access-Control-Allow-Origin": "*",
          "Access-Control-Allow-Methods": "POST, OPTIONS",
          "Access-Control-Allow-Headers": "Content-Type",
          "Access-Control-Allow-Private-Network": "true",
        };

        if (req.method === "OPTIONS") {
          return new Response(null, { status: 204, headers: corsHeaders });
        }

        if (req.method === "POST") {
          try {
            if (url.pathname === "/api/fb-capture") {
              const body = (await req.json()) as FbCaptureInput;
              const result = await ingestFbListing(body, config, store, { replacePhotos: true });
              if (!result) {
                return Response.json(
                  { ok: false, error: "Invalid Facebook Marketplace listing payload" },
                  { status: 400, headers: corsHeaders }
                );
              }
              refreshMap();
              console.log(`[ui] Saved FB Marketplace listing ${result.listingId} (${result.photosSaved} photo(s))`);
              return Response.json({ ok: true, ...result }, { headers: corsHeaders });
            }

            const body = (await req.json()) as { items?: unknown };
            const items = Array.isArray(body.items) ? (body.items as FbCaptureInput[]) : [];
            if (items.length === 0) {
              return Response.json(
                { ok: false, error: "No items provided" },
                { status: 400, headers: corsHeaders }
              );
            }

            let processed = 0;
            let newCount = 0;
            let photosSaved = 0;
            const seenFbIds = new Set<string>();
            for (const item of items.slice(0, 100)) {
              const r = await ingestFbListing(item, config, store, { replacePhotos: false });
              if (r) {
                processed++;
                seenFbIds.add(r.listingId);
                if (r.isNew) newCount++;
                photosSaved += r.photosSaved;
              }
            }
            // Only prune stale unrated/unsaved FB listings when a real feed scan returned >= 5 items
            const pruned = processed >= 5 ? store.markMissingFbInactive(seenFbIds) : 0;
            refreshMap();
            console.log(
              `[ui] Synced ${processed} FB Marketplace listing(s) (${newCount} new, ${photosSaved} photo(s), ${pruned} pruned)`
            );
            return Response.json(
              { ok: true, processed, newCount, photosSaved, pruned },
              { headers: corsHeaders }
            );
          } catch {
            return Response.json(
              { ok: false, error: "Invalid JSON body" },
              { status: 400, headers: corsHeaders }
            );
          }
        }
      }

      if (url.pathname.startsWith("/api/thumb/")) {
        const id = decodeURIComponent(url.pathname.slice("/api/thumb/".length));
        let listing = listingMap.get(id);
        if (!listing) {
          refreshMap();
          listing = listingMap.get(id);
        }
        if (!listing) return new Response("Not Found", { status: 404 });

        if (req.method === "GET") {
          const idx = Number.parseInt(url.searchParams.get("idx") ?? "0", 10) || 0;
          const thumb = await fetchOrCacheThumbnail(listing, idx);
          if (!thumb) return new Response("Thumbnail unavailable", { status: 502 });
          return new Response(Buffer.from(thumb.bytes), {
            headers: {
              "Content-Type": thumb.contentType,
              "Cache-Control": "no-cache",
            },
          });
        }

        if (req.method === "POST") {
          try {
            const body = (await req.json()) as {
              imageUrl?: unknown;
              clear?: unknown;
              keyIndex?: unknown;
            };
            if (body.clear === true) {
              clearGalleryImages(id);
              return Response.json({ ok: true, cleared: true });
            }
            if (typeof body.keyIndex === "number") {
              const ok = promoteGalleryPhoto(id, body.keyIndex);
              if (!ok) return Response.json({ error: "Invalid keyIndex" }, { status: 400 });
              return Response.json({ ok: true, photoCount: getGalleryFiles(id).length });
            }
            const imageUrl = typeof body.imageUrl === "string" ? body.imageUrl.trim() : "";
            if (!imageUrl) return Response.json({ error: "Missing imageUrl" }, { status: 400 });
            const saved = await saveGalleryImages(id, [imageUrl]);
            if (saved === 0) return Response.json({ error: "Failed to fetch image" }, { status: 400 });
            return Response.json({ ok: true, saved });
          } catch {
            return Response.json({ error: "Invalid JSON body" }, { status: 400 });
          }
        }
      }

      if (req.method === "POST" && url.pathname === "/api/triage") {
        try {
          const body = (await req.json()) as {
            listingId?: unknown;
            status?: unknown;
            notes?: unknown;
          };
          const listingId = typeof body.listingId === "string" ? body.listingId.trim() : "";
          const status = body.status as TriageStatus;
          const notes = typeof body.notes === "string" ? body.notes : "";

          if (!listingId || !VALID_TRIAGE_STATUSES.has(status)) {
            return Response.json({ error: "Invalid listingId or status" }, { status: 400 });
          }

          const saved = store.saveTriage(listingId, status, notes);
          return Response.json(saved);
        } catch {
          return Response.json({ error: "Invalid JSON body" }, { status: 400 });
        }
      }

      if (req.method === "POST" && url.pathname === "/api/review") {
        try {
          const body = (await req.json()) as {
            listingId?: unknown;
            reviewer?: unknown;
            rating?: unknown;
            notes?: unknown;
          };
          const listingId = typeof body.listingId === "string" ? body.listingId.trim() : "";
          const reviewer = typeof body.reviewer === "string" ? body.reviewer.trim() : "";
          const notes = typeof body.notes === "string" ? body.notes : "";
          let rating: number | null = null;
          if (body.rating !== null && body.rating !== undefined) {
            const num = Number(body.rating);
            if (!Number.isInteger(num) || num < 1 || num > 5) {
              return Response.json({ error: "rating must be null or integer 1..5" }, { status: 400 });
            }
            rating = num;
          }

          if (!listingId || !reviewer || reviewer.length > 40) {
            return Response.json({ error: "Invalid listingId or reviewer" }, { status: 400 });
          }

          const review = store.saveReview(listingId, reviewer, rating, notes);
          return Response.json({ ok: true, review });
        } catch {
          return Response.json({ error: "Invalid JSON body" }, { status: 400 });
        }
      }

      return new Response("Not Found", { status: 404 });
    },
  });

  console.log(`[ui] Midessa Rental Watch UI running at http://${host}:${server.port}`);
  console.log("[ui] Press Ctrl+C to stop.");

  await new Promise<void>((resolve) => {
    const shutdown = () => {
      server.stop();
      resolve();
    };
    process.once("SIGINT", shutdown);
    process.once("SIGTERM", shutdown);
  });
}
