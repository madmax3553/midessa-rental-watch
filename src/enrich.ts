import { fetchPropertyFeatures } from "./sources/rentcast.ts";
import type { AppConfig, EnrichmentRecord, FiberStatus, ListingRecord } from "./types.ts";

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

async function getDriveEstimate(
  fromLat: number,
  fromLon: number,
  toLat: number,
  toLon: number,
  enableOsrm: boolean
): Promise<{ minutes: number; miles: number }> {
  const straightMiles = haversineMiles(fromLat, fromLon, toLat, toLon);

  if (enableOsrm) {
    try {
      const url = `https://router.project-osrm.org/route/v1/driving/${fromLon},${fromLat};${toLon},${toLat}?overview=false`;
      const res = await fetch(url, { signal: AbortSignal.timeout(6000) });
      if (res.ok) {
        const json = (await res.json()) as any;
        const route = json?.routes?.[0];
        if (route?.duration != null && route?.distance != null) {
          return {
            minutes: Math.round((route.duration / 60) * 10) / 10,
            miles: Math.round((route.distance / 1609.344) * 10) / 10,
          };
        }
      }
    } catch {
      // Fall back to road-factor estimate below
    }
  }

  const roadMiles = Math.round(straightMiles * 1.25 * 10) / 10;
  const approxMinutes = Math.round((roadMiles / 38) * 60 * 10) / 10;
  return { minutes: approxMinutes, miles: roadMiles };
}

let cachedFccAsOfDate: string | null | undefined = undefined;

async function getFccAsOfDate(): Promise<string | null> {
  if (cachedFccAsOfDate !== undefined) return cachedFccAsOfDate;
  try {
    const res = await fetch("https://broadbandmap.fcc.gov/api/public/map/listAsOfDates", {
      headers: {
        "User-Agent": "midessa-rental-watch/0.1",
        Accept: "application/json",
      },
      signal: AbortSignal.timeout(6000),
    });
    if (!res.ok) {
      cachedFccAsOfDate = null;
      return null;
    }
    const json = (await res.json()) as any;
    const dates: any[] = json?.data ?? [];
    const availability = dates
      .filter((d) => String(d.data_type ?? "").toLowerCase() === "availability")
      .sort((a, b) => String(b.as_of_date).localeCompare(String(a.as_of_date)));
    cachedFccAsOfDate = availability[0]?.as_of_date ?? dates[0]?.as_of_date ?? null;
    return cachedFccAsOfDate ?? null;
  } catch {
    cachedFccAsOfDate = null;
    return null;
  }
}

async function checkFccFiber(
  lat: number,
  lon: number
): Promise<{ status: FiberStatus; providers: string[] }> {
  try {
    const asOfDate = await getFccAsOfDate();
    if (!asOfDate) return { status: "unknown", providers: [] };

    const url = `https://broadbandmap.fcc.gov/api/public/map/availability/location?latitude=${lat}&longitude=${lon}&as_of_date=${encodeURIComponent(asOfDate)}&unit_type=R`;
    const res = await fetch(url, {
      headers: {
        "User-Agent": "midessa-rental-watch/0.1",
        Accept: "application/json",
      },
      signal: AbortSignal.timeout(7000),
    });

    if (!res.ok) return { status: "unknown", providers: [] };

    const json = (await res.json()) as any;
    const rows: any[] = Array.isArray(json?.data) ? json.data : [];
    if (rows.length === 0) return { status: "unknown", providers: [] };

    const fiberProviders = Array.from(
      new Set(
        rows
          .filter((r) => String(r.technology_code ?? r.tech_code ?? "") === "50")
          .map((r) => String(r.brand_name ?? r.provider_name ?? "Fiber ISP").trim())
          .filter(Boolean)
      )
    );

    if (fiberProviders.length > 0) {
      return { status: "fiber_likely", providers: fiberProviders };
    }
    return { status: "no_fiber_detected", providers: [] };
  } catch {
    return { status: "unknown", providers: [] };
  }
}

export async function enrichListing(
  listing: ListingRecord,
  config: AppConfig,
  allowPropertyLookup: boolean,
  nowIso: string
): Promise<{ enrichment: EnrichmentRecord; usedPropertyLookup: boolean }> {
  const [workDrive, airportDrive, fiber] = await Promise.all([
    getDriveEstimate(
      listing.latitude,
      listing.longitude,
      config.commute.work.latitude,
      config.commute.work.longitude,
      config.enrichment.enable_osrm
    ),
    getDriveEstimate(
      listing.latitude,
      listing.longitude,
      config.commute.airport.latitude,
      config.commute.airport.longitude,
      config.enrichment.enable_osrm
    ),
    config.enrichment.enable_fcc_fiber
      ? checkFccFiber(listing.latitude, listing.longitude)
      : Promise.resolve({ status: "unknown" as FiberStatus, providers: [] }),
  ]);

  let floorCount: number | null = null;
  let hasGarage: boolean | null = null;
  let garageSpaces: number | null = null;
  let garageType: string | null = null;
  let usedPropertyLookup = false;

  if (allowPropertyLookup && config.enrichment.enrich_property_features) {
    const features = await fetchPropertyFeatures(
      listing.formattedAddress,
      config.secrets.rentcastApiKey
    );
    usedPropertyLookup = true;
    if (features) {
      floorCount = features.floorCount;
      hasGarage = features.hasGarage;
      garageSpaces = features.garageSpaces;
      garageType = features.garageType;
    }
  }

  return {
    usedPropertyLookup,
    enrichment: {
      listingId: listing.id,
      floorCount,
      hasGarage,
      garageSpaces,
      garageType,
      workDriveMinutes: workDrive.minutes,
      workDistanceMiles: workDrive.miles,
      airportDriveMinutes: airportDrive.minutes,
      airportDistanceMiles: airportDrive.miles,
      fiberStatus: fiber.status,
      fiberProviders: fiber.providers,
      enrichedAt: nowIso,
    },
  };
}

export function extractUnitToken(address: string): string | null {
  const m = address.match(/(?:^|[\s,])(?:unit|apt|apartment|suite|ste|#)\s*([A-Za-z0-9-]+)\b/i);
  return m?.[1] ? m[1].toUpperCase() : null;
}

export function normalizeAddressForZillow(address: string): string {
  return address
    .replace(/\b(County\s+Rd|Hwy|Highway|FM|CR)\s*,\s*(\d+)/gi, "$1 $2")
    .replace(/\bCounty\s+Rd\b/gi, "County Road")
    .replace(/\bHwy\b/gi, "Highway")
    .replace(/,\s*(?:Unit|Apt|Apartment|Suite|Ste|#)\s*([A-Za-z0-9-]+)\b/gi, " #$1")
    .replace(/\b(?:Unit|Apt|Apartment|Suite|Ste)\s+([A-Za-z0-9-]+)\b/gi, "#$1")
    .replace(/#\s+([A-Za-z0-9-]+)\b/g, "#$1")
    .replace(/\s+/g, " ")
    .trim();
}

export function buildZillowAddressSlug(address: string): string {
  return normalizeAddressForZillow(address)
    .replace(/#([A-Za-z0-9-]+)/g, "APT $1")
    .replace(/[^a-zA-Z0-9\s-]/g, "")
    .trim()
    .replace(/\s+/g, "-");
}

export function buildZillowHomedetailsUrl(address: string, zpid: number): string {
  const slug = buildZillowAddressSlug(address);
  return slug
    ? `https://www.zillow.com/homedetails/${slug}/${zpid}_zpid/`
    : `https://www.zillow.com/homedetails/${zpid}_zpid/`;
}

export function buildQuickLinks(listing: ListingRecord) {
  const q = encodeURIComponent(listing.formattedAddress);
  const zillowSlug = buildZillowAddressSlug(listing.formattedAddress);

  return {
    zillow: `https://www.zillow.com/homes/${zillowSlug}_rb/`,
    googleMaps: `https://www.google.com/maps/search/?api=1&query=${q}`,
    streetView: `https://www.google.com/maps/@?api=1&map_action=pano&viewpoint=${listing.latitude},${listing.longitude}`,
    googleSearch: `https://www.google.com/search?q=${encodeURIComponent(`${listing.formattedAddress} rent`)}`,
    attFiber: "https://www.att.com/availability/",
  };
}
