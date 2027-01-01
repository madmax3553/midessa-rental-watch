export interface CommuteTarget {
  label: string;
  address: string;
  latitude: number;
  longitude: number;
}

export interface AppConfig {
  search: {
    latitude: number;
    longitude: number;
    radius_miles: number;
    min_bedrooms: number;
    min_bathrooms: number;
    max_price: number;
    property_types: string[];
    zip_codes: string[];
  };
  commute: {
    work: CommuteTarget;
    airport: CommuteTarget;
  };
  enrichment: {
    enrich_property_features: boolean;
    max_property_lookups_per_run: number;
    enable_osrm: boolean;
    enable_fcc_fiber: boolean;
  };
  scoring: {
    preferred_bedrooms: number;
    preferred_bathrooms: number;
    single_story_bonus: number;
    multi_story_penalty: number;
    garage_bonus: number;
    large_lot_bonus: number;
    work_commute_max_points: number;
    airport_commute_max_points: number;
    layout_match_bonus: number;
    fiber_tiebreaker_bonus: number;
  };
  notifications: {
    min_alert_score: number;
    digest_top_count: number;
  };
  reviewers: {
    names: string[];
  };
  secrets: {
    rentcastApiKey: string;
    resendApiKey: string;
    resendFrom: string;
    emailTo: string;
    ntfyServer: string;
    ntfyTopic: string;
    ntfyToken: string;
  };
}

export interface LocalFilterOverrides {
  minBedrooms?: number;
  minBathrooms?: number;
  maxPrice?: number;
  zipCodes?: string[];
  propertyTypes?: string[];
}

export interface ListingRecord {
  id: string;
  formattedAddress: string;
  addressLine1: string;
  city: string;
  state: string;
  zipCode: string;
  latitude: number;
  longitude: number;
  propertyType: string;
  bedrooms: number | null;
  bathrooms: number | null;
  squareFootage: number | null;
  lotSize: number | null;
  yearBuilt: number | null;
  price: number;
  status: string;
  listedDate: string | null;
  daysOnMarket: number | null;
  agentName: string | null;
  agentPhone: string | null;
  agentEmail: string | null;
  agentWebsite: string | null;
  rawJson?: string | null;
}

export type FiberStatus = "fiber_likely" | "no_fiber_detected" | "unknown";

export type TriageStatus = "new" | "saved" | "contacted" | "off_market" | "hidden";

export interface TriageRecord {
  listingId: string;
  status: TriageStatus;
  notes: string;
  updatedAt: string;
}

export interface ReviewRecord {
  listingId: string;
  reviewer: string;
  rating: number | null;
  notes: string;
  updatedAt: string;
}

export interface ZillowRoomInfo {
  roomType: string;
  level: string | null;
  dimensions: string | null;
}

export interface ZillowDetailsRecord {
  listingId: string;
  description: string | null;
  zillowPrice: number | null;
  homeStatus: string | null;
  rentZestimate: number | null;
  stories: number | null;
  garageSpaces: number | null;
  petPolicy: string | null;
  laundry: string | null;
  fencing: string | null;
  appliances: string[];
  cooling: string | null;
  heating: string | null;
  depositAndFees: string | null;
  leaseTerm: string | null;
  rooms: ZillowRoomInfo[];
  capturedAt: string;
}

export interface EnrichmentRecord {
  listingId: string;
  floorCount: number | null;
  hasGarage: boolean | null;
  garageSpaces: number | null;
  garageType: string | null;
  workDriveMinutes: number | null;
  workDistanceMiles: number | null;
  airportDriveMinutes: number | null;
  airportDistanceMiles: number | null;
  fiberStatus: FiberStatus;
  fiberProviders: string[];
  enrichedAt: string;
}

export type OwnerType = "individual" | "organization" | "unknown";

export interface PropertyRecordDetails {
  floorCount: number | null;
  hasGarage: boolean | null;
  garageSpaces: number | null;
  garageType: string | null;
  hoaFee: number | null;
  ownerName: string | null;
  ownerType: OwnerType;
  ownerOccupied: boolean | null;
  ownerMailingState: string | null;
  lastSaleDate: string | null;
  lastSalePrice: number | null;
  rawJson: string;
}

export interface RentComp {
  formattedAddress: string;
  price: number;
  bedrooms: number | null;
  bathrooms: number | null;
  squareFootage: number | null;
  distance: number | null;
  correlation: number | null;
  daysOnMarket: number | null;
}

export interface RentEstimateRecord {
  rent: number | null;
  rentRangeLow: number | null;
  rentRangeHigh: number | null;
  comps: RentComp[];
  rawJson: string;
}

export interface DeepDiveRecord {
  listingId: string;
  propertyFetchedAt: string | null;
  hoaFee: number | null;
  ownerName: string | null;
  ownerType: OwnerType | null;
  ownerOccupied: boolean | null;
  ownerMailingState: string | null;
  lastSaleDate: string | null;
  lastSalePrice: number | null;
  propertyRawJson: string | null;
  avmFetchedAt: string | null;
  avmRent: number | null;
  avmRentLow: number | null;
  avmRentHigh: number | null;
  avmComps: RentComp[];
  avmRawJson: string | null;
}

export interface StoredListing extends ListingRecord {
  zpid?: number | null;
  firstSeenAt: string;
  lastSeenAt: string;
  active: boolean;
  previousPrice: number | null;
  priceChangedAt: string | null;
  enrichment: EnrichmentRecord | null;
  triage: TriageRecord | null;
  deepDive: DeepDiveRecord | null;
  reviews?: Record<string, ReviewRecord>;
  zillowDetails?: ZillowDetailsRecord | null;
}

export interface ScoredListing {
  listing: StoredListing;
  score: number;
  reasons: string[];
  links: {
    zillow: string;
    googleMaps: string;
    streetView: string;
    googleSearch: string;
    attFiber: string;
  };
}

export interface PriceDrop {
  listing: ScoredListing;
  oldPrice: number;
  newPrice: number;
  delta: number;
}

export interface PollRunRecord {
  runDate: string;
  ranAt: string;
  rawCount: number;
  hitLimit: boolean;
}
