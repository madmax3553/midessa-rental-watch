import type {
  AppConfig,
  ListingRecord,
  OwnerType,
  PropertyRecordDetails,
  RentComp,
  RentEstimateRecord,
} from "../types.ts";

const RENTCAST_BASE = "https://api.rentcast.io/v1";
const RENTCAST_MAX_LIMIT = 500;

export interface PropertyFeatures {
  floorCount: number | null;
  hasGarage: boolean | null;
  garageSpaces: number | null;
  garageType: string | null;
}

export interface RentCastDumpResult {
  listings: ListingRecord[];
  rawCount: number;
  hitLimit: boolean;
}

export async function fetchRentCastDump(config: AppConfig): Promise<RentCastDumpResult> {
  const apiKey = config.secrets.rentcastApiKey;
  if (!apiKey) {
    throw new Error("RENTCAST_API_KEY is not set in .env or environment.");
  }

  // Light API-side guards keep the response well under 500 (drops apartment bloat)
  // while leaving ZIPs, price caps, and stricter bed/bath slicing 100% local in SQLite.
  const params = new URLSearchParams({
    latitude: String(config.search.latitude),
    longitude: String(config.search.longitude),
    radius: String(config.search.radius_miles),
    status: "Active",
    bedrooms: `${config.search.min_bedrooms}:*`,
    bathrooms: `${config.search.min_bathrooms}:*`,
    limit: String(RENTCAST_MAX_LIMIT),
  });

  if (config.search.property_types.length > 0) {
    params.set("propertyType", config.search.property_types.join("|"));
  }

  const res = await fetch(`${RENTCAST_BASE}/listings/rental/long-term?${params.toString()}`, {
    headers: {
      "X-Api-Key": apiKey,
      Accept: "application/json",
    },
  });

  if (!res.ok) {
    const body = await res.text();
    throw new Error(`RentCast listings request failed (${res.status}): ${body.slice(0, 300)}`);
  }

  const raw = (await res.json()) as any[];
  const rawCount = Array.isArray(raw) ? raw.length : 0;
  const hitLimit = rawCount >= RENTCAST_MAX_LIMIT;

  const listings: ListingRecord[] = [];
  for (const item of raw) {
    const price = Number(item.price ?? 0);
    const lat = Number(item.latitude);
    const lon = Number(item.longitude);
    if (!item.id || !price || Number.isNaN(lat) || Number.isNaN(lon)) continue;

    listings.push({
      id: String(item.id),
      formattedAddress: String(item.formattedAddress ?? item.addressLine1 ?? item.id),
      addressLine1: String(item.addressLine1 ?? ""),
      city: String(item.city ?? ""),
      state: String(item.state ?? ""),
      zipCode: String(item.zipCode ?? "").trim(),
      latitude: lat,
      longitude: lon,
      propertyType: String(item.propertyType ?? "Unknown"),
      bedrooms: item.bedrooms != null ? Number(item.bedrooms) : null,
      bathrooms: item.bathrooms != null ? Number(item.bathrooms) : null,
      squareFootage: item.squareFootage != null ? Number(item.squareFootage) : null,
      lotSize: item.lotSize != null ? Number(item.lotSize) : null,
      yearBuilt: item.yearBuilt != null ? Number(item.yearBuilt) : null,
      price,
      status: String(item.status ?? "Active"),
      listedDate: item.listedDate ? String(item.listedDate) : null,
      daysOnMarket: item.daysOnMarket != null ? Number(item.daysOnMarket) : null,
      agentName: item.listingAgent?.name ? String(item.listingAgent.name) : null,
      agentPhone: item.listingAgent?.phone ? String(item.listingAgent.phone) : null,
      agentEmail: item.listingAgent?.email ? String(item.listingAgent.email) : null,
      agentWebsite: item.listingAgent?.website ? String(item.listingAgent.website) : null,
      rawJson: JSON.stringify(item),
    });
  }

  return { listings, rawCount, hitLimit };
}

const ORG_NAME_RE = /\b(llc|l\.l\.c\.|lp|l\.p\.|inc|corp|trust|properties|holdings|investments|homes|rentals|realty|management|partners|capital|ventures|group|residential)\b/i;

function classifyOwnerType(rawType: unknown, ownerName: string | null): OwnerType {
  if (typeof rawType === "string") {
    const t = rawType.trim().toLowerCase();
    if (t === "individual" || t === "person") return "individual";
    if (t === "organization" || t === "company" || t === "corporate" || t === "entity") {
      return "organization";
    }
  }
  if (ownerName) {
    return ORG_NAME_RE.test(ownerName) ? "organization" : "individual";
  }
  return "unknown";
}

export async function fetchPropertyDetails(
  address: string,
  apiKey: string
): Promise<PropertyRecordDetails | null> {
  if (!apiKey) {
    throw new Error("RENTCAST_API_KEY is not set in .env or environment.");
  }

  const params = new URLSearchParams({ address });
  const res = await fetch(`${RENTCAST_BASE}/properties?${params.toString()}`, {
    headers: {
      "X-Api-Key": apiKey,
      Accept: "application/json",
    },
  });

  if (res.status === 404) return null;
  if (!res.ok) {
    const body = await res.text();
    throw new Error(`RentCast property request failed (${res.status}): ${body.slice(0, 300)}`);
  }

  const data = (await res.json()) as any;
  const prop = Array.isArray(data) ? data[0] : data;
  if (!prop || typeof prop !== "object") return null;

  const f = prop.features ?? {};
  const names: string[] = Array.isArray(prop.owner?.names)
    ? prop.owner.names.map((n: unknown) => String(n ?? "").trim()).filter(Boolean)
    : typeof prop.owner?.name === "string" && prop.owner.name.trim()
      ? [prop.owner.name.trim()]
      : [];
  const ownerName = names.length > 0 ? names.join(" / ") : null;

  return {
    floorCount: f.floorCount != null ? Number(f.floorCount) : null,
    hasGarage:
      typeof f.garage === "boolean"
        ? f.garage
        : f.garageSpaces != null
          ? Number(f.garageSpaces) > 0
          : null,
    garageSpaces: f.garageSpaces != null ? Number(f.garageSpaces) : null,
    garageType: f.garageType ? String(f.garageType) : null,
    hoaFee: prop.hoa?.fee != null ? Number(prop.hoa.fee) : null,
    ownerName,
    ownerType: classifyOwnerType(prop.owner?.type, ownerName),
    ownerOccupied: typeof prop.ownerOccupied === "boolean" ? prop.ownerOccupied : null,
    ownerMailingState: prop.owner?.mailingAddress?.state
      ? String(prop.owner.mailingAddress.state).trim()
      : null,
    lastSaleDate: prop.lastSaleDate ? String(prop.lastSaleDate) : null,
    lastSalePrice: prop.lastSalePrice != null ? Number(prop.lastSalePrice) : null,
    rawJson: JSON.stringify(prop),
  };
}

export async function fetchPropertyFeatures(
  address: string,
  apiKey: string
): Promise<PropertyFeatures | null> {
  if (!apiKey) return null;
  try {
    const details = await fetchPropertyDetails(address, apiKey);
    if (!details) return null;
    return {
      floorCount: details.floorCount,
      hasGarage: details.hasGarage,
      garageSpaces: details.garageSpaces,
      garageType: details.garageType,
    };
  } catch {
    return null;
  }
}

export async function fetchRentEstimate(
  listing: ListingRecord,
  apiKey: string,
  compCount = 5
): Promise<RentEstimateRecord | null> {
  if (!apiKey) {
    throw new Error("RENTCAST_API_KEY is not set in .env or environment.");
  }

  const params = new URLSearchParams({
    address: listing.formattedAddress,
    compCount: String(compCount),
  });
  if (listing.propertyType && listing.propertyType !== "Unknown") {
    params.set("propertyType", listing.propertyType);
  }
  if (listing.bedrooms != null) params.set("bedrooms", String(listing.bedrooms));
  if (listing.bathrooms != null) params.set("bathrooms", String(listing.bathrooms));
  if (listing.squareFootage != null && listing.squareFootage > 0) {
    params.set("squareFootage", String(Math.round(listing.squareFootage)));
  }

  const res = await fetch(`${RENTCAST_BASE}/avm/rent/long-term?${params.toString()}`, {
    headers: {
      "X-Api-Key": apiKey,
      Accept: "application/json",
    },
  });

  if (res.status === 404) return null;
  if (!res.ok) {
    const body = await res.text();
    throw new Error(`RentCast rent AVM request failed (${res.status}): ${body.slice(0, 300)}`);
  }

  const data = (await res.json()) as any;
  if (!data || typeof data !== "object") return null;

  const rawComps: any[] = Array.isArray(data.comparables) ? data.comparables : [];
  const comps: RentComp[] = rawComps
    .map((c) => ({
      formattedAddress: String(c.formattedAddress ?? c.addressLine1 ?? "").trim(),
      price: Number(c.price ?? 0),
      bedrooms: c.bedrooms != null ? Number(c.bedrooms) : null,
      bathrooms: c.bathrooms != null ? Number(c.bathrooms) : null,
      squareFootage: c.squareFootage != null ? Number(c.squareFootage) : null,
      distance: c.distance != null ? Math.round(Number(c.distance) * 100) / 100 : null,
      correlation: c.correlation != null ? Math.round(Number(c.correlation) * 1000) / 1000 : null,
      daysOnMarket: c.daysOnMarket != null ? Number(c.daysOnMarket) : null,
    }))
    .filter((c) => c.formattedAddress && c.price > 0);

  return {
    rent: data.rent != null ? Number(data.rent) : null,
    rentRangeLow: data.rentRangeLow != null ? Number(data.rentRangeLow) : null,
    rentRangeHigh: data.rentRangeHigh != null ? Number(data.rentRangeHigh) : null,
    comps,
    rawJson: JSON.stringify(data),
  };
}
