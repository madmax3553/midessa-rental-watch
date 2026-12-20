import type { AppConfig, ListingRecord } from "../types.ts";

const RENTCAST_BASE = "https://api.rentcast.io/v1";

export interface PropertyFeatures {
  floorCount: number | null;
  hasGarage: boolean | null;
  garageSpaces: number | null;
  garageType: string | null;
}

export async function fetchRentCastListings(config: AppConfig): Promise<ListingRecord[]> {
  const apiKey = config.secrets.rentcastApiKey;
  if (!apiKey) {
    throw new Error("RENTCAST_API_KEY is not set in .env or environment.");
  }

  const params = new URLSearchParams({
    latitude: String(config.search.latitude),
    longitude: String(config.search.longitude),
    radius: String(config.search.radius_miles),
    status: "Active",
    bedrooms: `${config.search.min_bedrooms}:*`,
    bathrooms: `${config.search.min_bathrooms}:*`,
    limit: "500",
  });

  if (config.search.max_price > 0) {
    params.set("price", `*:${config.search.max_price}`);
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
  const allowedTypes = new Set(config.search.property_types.map((t) => t.toLowerCase()));
  const allowedZips = new Set(config.search.zip_codes.map((z) => z.trim()).filter(Boolean));

  const results: ListingRecord[] = [];
  for (const item of raw) {
    const propType = String(item.propertyType ?? "Unknown");
    const zip = String(item.zipCode ?? "").trim();
    const price = Number(item.price ?? 0);
    const lat = Number(item.latitude);
    const lon = Number(item.longitude);

    if (!item.id || !price || Number.isNaN(lat) || Number.isNaN(lon)) continue;
    if (allowedTypes.size > 0 && !allowedTypes.has(propType.toLowerCase())) continue;
    if (allowedZips.size > 0 && !allowedZips.has(zip)) continue;
    if (config.search.max_price > 0 && price > config.search.max_price) continue;

    results.push({
      id: String(item.id),
      formattedAddress: String(item.formattedAddress ?? item.addressLine1 ?? item.id),
      addressLine1: String(item.addressLine1 ?? ""),
      city: String(item.city ?? ""),
      state: String(item.state ?? ""),
      zipCode: zip,
      latitude: lat,
      longitude: lon,
      propertyType: propType,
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
    });
  }

  return results;
}

export async function fetchPropertyFeatures(
  address: string,
  apiKey: string
): Promise<PropertyFeatures | null> {
  if (!apiKey) return null;

  const params = new URLSearchParams({ address });
  const res = await fetch(`${RENTCAST_BASE}/properties?${params.toString()}`, {
    headers: {
      "X-Api-Key": apiKey,
      Accept: "application/json",
    },
  });

  if (!res.ok) return null;

  const data = (await res.json()) as any[];
  const prop = Array.isArray(data) ? data[0] : data;
  if (!prop?.features) return null;

  const f = prop.features;
  return {
    floorCount: f.floorCount != null ? Number(f.floorCount) : null,
    hasGarage: typeof f.garage === "boolean" ? f.garage : f.garageSpaces != null ? Number(f.garageSpaces) > 0 : null,
    garageSpaces: f.garageSpaces != null ? Number(f.garageSpaces) : null,
    garageType: f.garageType ? String(f.garageType) : null,
  };
}
