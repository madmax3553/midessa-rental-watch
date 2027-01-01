import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { PROJECT_ROOT } from "./config.ts";
import type { RentalStore } from "./db.ts";
import { runSingleDeepDive } from "./deepDive.ts";
import {
  buildQuickLinks,
  buildZillowHomedetailsUrl,
  extractUnitToken,
  normalizeAddressForZillow,
} from "./enrich.ts";
import { formatDateLocal, runPoll } from "./poll.ts";
import { buildListingClusters, scoreListing } from "./scoring.ts";
import type { AppConfig, StoredListing, TriageStatus } from "./types.ts";

const VALID_TRIAGE_STATUSES = new Set<TriageStatus>(["new", "saved", "contacted", "hidden"]);
const THUMB_DIR = resolve(PROJECT_ROOT, "data/thumbs");
const MAX_CAPTURED_PHOTOS = 8;

function sanitizeFileKey(id: string): string {
  return id.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 140);
}

function galleryDir(listingId: string): string {
  return resolve(THUMB_DIR, sanitizeFileKey(listingId));
}

function legacyCustomThumbPath(listingId: string): string {
  return resolve(THUMB_DIR, `${sanitizeFileKey(listingId)}_custom.jpg`);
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
    .badge.fiber { background: var(--green-soft); color: var(--green); border-color: var(--green-border); }
    .badge.saved { background: var(--green-soft); color: var(--green); border-color: var(--green-border); }
    .badge.contacted { background: var(--purple-soft); color: var(--purple); border-color: var(--purple-border); }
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
    .triage-btn.active-hidden { background: var(--red-soft); color: var(--red); border-color: var(--red-border); }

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
        <div class="stats" id="stats-bar"></div>
        <button class="poll-btn" id="poll-btn" type="button" title="Pull latest active rentals from RentCast">↻ Poll RentCast</button>
        <button class="theme-btn" id="theme-toggle" type="button">☀️ Light</button>
      </div>
    </header>

    <div class="panel">
      <div class="tabs" id="triage-tabs">
        <button class="tab active" data-tab="active">Active (unhidden)</button>
        <button class="tab" data-tab="saved">Saved</button>
        <button class="tab" data-tab="contacted">Contacted</button>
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

  <script>
    const SORT_FIELDS = [
      { key: "score", label: "Score", defaultDir: "desc" },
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

    function syncThemeButton() {
      const btn = document.getElementById("theme-toggle");
      const current = document.documentElement.getAttribute("data-theme") || "dark";
      btn.textContent = current === "dark" ? "☀️ Light" : "🌙 Dark";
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
      const counts = { total: state.items.length, saved: 0, contacted: 0, hidden: 0 };
      for (const item of state.items) {
        const st = getStatus(item);
        if (st === "saved") counts.saved++;
        else if (st === "contacted") counts.contacted++;
        else if (st === "hidden") counts.hidden++;
      }

      document.getElementById("stats-bar").innerHTML =
        '<span class="stat-pill"><strong>' + counts.total + "</strong> in DB</span>" +
        '<span class="stat-pill"><strong>' + counts.saved + "</strong> saved</span>" +
        '<span class="stat-pill"><strong>' + counts.contacted + "</strong> contacted</span>" +
        '<span class="stat-pill"><strong>' + counts.hidden + "</strong> hidden</span>";

      const tabLabels = {
        active: "Active (" + (counts.total - counts.hidden) + ")",
        saved: "Saved (" + counts.saved + ")",
        contacted: "Contacted (" + counts.contacted + ")",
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

        if (state.tab === "active" && st === "hidden") return false;
        if (state.tab === "saved" && st !== "saved") return false;
        if (state.tab === "contacted" && st !== "contacted") return false;
        if (state.tab === "hidden" && st !== "hidden") return false;

        if (state.selectedZips.size > 0 && !state.selectedZips.has(l.zipCode)) return false;
        if (state.maxPrice != null && state.maxPrice > 0 && l.price > state.maxPrice) return false;
        if (l.bedrooms != null && l.bedrooms < state.minBeds) return false;
        if (l.bathrooms != null && l.bathrooms < state.minBaths) return false;
        if (allowedTypes.size > 0 && !allowedTypes.has(l.propertyType.toLowerCase())) return false;

        if (q) {
          const hay = [
            l.formattedAddress,
            l.zipCode,
            l.propertyType,
            l.agentName,
            l.agentEmail,
            l.agentPhone,
            getNotes(item),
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
        container.innerHTML = '<div class="empty">No listings match the current filters.</div>';
        return;
      }

      container.innerHTML = list
        .map((item) => {
          const l = item.listing;
          const e = l.enrichment;
          const st = getStatus(item);
          const notes = getNotes(item);
          const dropped = l.previousPrice != null && l.price < l.previousPrice;
          const photoCount = item.photoCount || 0;
          const idx = photoCount > 0 ? (state.thumbIdx[l.id] || 0) % photoCount : 0;
          const thumbUrl = buildThumbSrc(l.id, idx);
          const zillowHref = "/api/zillow/" + encodeURIComponent(l.id);
          const showPin = photoCount === 0 && !state.meta.hasGoogleStreetView;

          const fiberBadge =
            e?.fiberStatus === "fiber_likely"
              ? '<span class="badge fiber">Fiber likely' +
                (e.fiberProviders.length ? " (" + esc(e.fiberProviders.join(", ")) + ")" : "") +
                "</span>"
              : "";

          const statusBadge =
            st !== "new"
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
                (missingCalls === 2 ? "🔍 Deep Dive (2 calls)" : "🔍 Finish Deep Dive (1 call)") +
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
              '<a href="' + esc(normalizeUrl(l.agentWebsite)) + '" target="_blank" rel="noopener noreferrer">Agent site ↗</a>'
            );
          }

          return (
            '<div class="card status-' + esc(st) + '" data-id="' + esc(l.id) + '">' +
              '<div class="thumb-wrap">' +
                '<a class="thumb-link" href="' + esc(zillowHref) + '" target="_blank" rel="noopener noreferrer" title="Open on Zillow">' +
                  '<img class="thumb-img" src="' + esc(thumbUrl) + '" alt="' + esc(l.formattedAddress) + '" loading="lazy" />' +
                "</a>" +
                (showPin ? '<span class="thumb-pin" title="Property location"></span>' : "") +
                (photoCount > 1
                  ? '<button class="thumb-nav prev" type="button" data-nav="-1" title="Previous photo">‹</button>' +
                    '<button class="thumb-nav next" type="button" data-nav="1" title="Next photo">›</button>' +
                    '<span class="thumb-count">' + (idx + 1) + "/" + photoCount + "</span>"
                  : "") +
                '<div class="thumb-overlay">' +
                  '<button class="thumb-pill" type="button" data-set-photo title="Paste a Zillow photo URL or clear cached photos">📷</button>' +
                  '<a class="thumb-pill" href="' + esc(item.links.streetView) + '" target="_blank" rel="noopener noreferrer">Street View ↗</a>' +
                "</div>" +
              "</div>" +
              '<div class="card-body">' +
                '<div class="card-top">' +
                  '<div class="address">' + esc(l.formattedAddress) + "</div>" +
                  '<div class="price-wrap">' +
                    (dropped
                      ? '<span class="price-drop">-$' + Math.round(l.previousPrice - l.price) + "/mo</span>"
                      : "") +
                    '<span class="price">' + esc(fmtMoney(l.price)) + "</span>" +
                  "</div>" +
                "</div>" +
                '<div class="badges">' +
                  '<span class="badge score">Score ' + item.score + "</span>" +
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
                    '<a class="link-btn" href="' + esc(zillowHref) + '" target="_blank" rel="noopener noreferrer">Zillow ↗</a>' +
                    '<a class="link-btn secondary" href="' + esc(item.links.googleMaps) + '" target="_blank" rel="noopener noreferrer">Maps ↗</a>' +
                    '<a class="link-btn secondary" href="' + esc(item.links.streetView) + '" target="_blank" rel="noopener noreferrer">Street View ↗</a>' +
                    '<a class="link-btn secondary" href="' + esc(item.links.googleSearch) + '" target="_blank" rel="noopener noreferrer">Google ↗</a>' +
                    '<a class="link-btn secondary" href="' + esc(item.links.attFiber) + '" target="_blank" rel="noopener noreferrer">AT&amp;T Fiber ↗</a>' +
                    deepDiveBtnHtml +
                  "</div>" +
                  '<div class="triage-btns">' +
                    '<button class="triage-btn ' + (st === "saved" ? "active-saved" : "") + '" data-set-status="saved">★ Save</button>' +
                    '<button class="triage-btn ' + (st === "contacted" ? "active-contacted" : "") + '" data-set-status="contacted">✉ Contacted</button>' +
                    '<button class="triage-btn ' + (st === "hidden" ? "active-hidden" : "") + '" data-set-status="hidden">✕ Hide</button>' +
                  "</div>" +
                "</div>" +
                '<div class="notes-row">' +
                  '<input class="notes-input" type="text" placeholder="Add notes (e.g., fenced yard, called agent, tour Tuesday)..." value="' + esc(notes) + '" />' +
                  '<span class="notes-status"></span>' +
                "</div>" +
              "</div>" +
            "</div>"
          );
        })
        .join("");

      container.querySelectorAll(".card").forEach((card) => {
        const id = card.getAttribute("data-id");
        const input = card.querySelector(".notes-input");
        const statusEl = card.querySelector(".notes-status");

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
              btn.textContent = calls === 2 ? "🔍 Deep Dive (2 calls)" : "🔍 Finish Deep Dive (1 call)";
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

    async function refreshCapturedPhotos() {
      try {
        const res = await fetch("/api/listings");
        if (!res.ok) return;
        const data = await res.json();
        const incoming = new Map(data.items.map((i) => [i.listing.id, i.photoCount || 0]));
        let changed = false;
        for (const item of state.items) {
          const nextCount = incoming.get(item.listing.id) ?? 0;
          if (nextCount !== (item.photoCount || 0)) {
            item.photoCount = nextCount;
            state.thumbIdx[item.listing.id] = 0;
            state.thumbBust[item.listing.id] = Date.now();
            changed = true;
          }
        }
        if (changed) renderList();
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

      renderSortBar();
      renderZipBar();
      renderStats();
      renderList();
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
    for (const l of store.getActiveListings()) {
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
            };
            const zpid = typeof body.zpid === "number" && body.zpid > 0 ? body.zpid : null;
            const address = typeof body.address === "string" ? body.address.trim() : "";
            const images = Array.isArray(body.images)
              ? body.images.filter((u): u is string => typeof u === "string")
              : [];

            if (images.length === 0) {
              return Response.json(
                { ok: false, error: "No images provided" },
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

            const saved = await saveGalleryImages(matched.id, images);
            console.log(`[ui] Captured ${saved} Zillow photo(s) for ${matched.formattedAddress}`);
            return Response.json(
              { ok: true, listingId: matched.id, saved },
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
            const body = (await req.json()) as { imageUrl?: unknown; clear?: unknown };
            if (body.clear === true) {
              clearGalleryImages(id);
              return Response.json({ ok: true, cleared: true });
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
