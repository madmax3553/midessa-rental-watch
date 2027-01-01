import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { AppConfig } from "./types.ts";

export const PROJECT_ROOT = resolve(import.meta.dir, "..");

function loadDotEnv(envPath: string): void {
  if (!existsSync(envPath)) return;
  const content = readFileSync(envPath, "utf8");
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (process.env[key] === undefined) {
      process.env[key] = value;
    }
  }
}

export function loadConfig(configPath?: string): AppConfig {
  loadDotEnv(resolve(PROJECT_ROOT, ".env"));

  const filePath = resolve(configPath ?? resolve(PROJECT_ROOT, "config.toml"));
  if (!existsSync(filePath)) {
    throw new Error(
      `Missing ${filePath}. Copy config.example.toml to config.toml and customize it.`
    );
  }

  const parsed = Bun.TOML.parse(readFileSync(filePath, "utf8")) as Record<string, any>;

  return {
    search: {
      latitude: Number(parsed.search?.latitude),
      longitude: Number(parsed.search?.longitude),
      radius_miles: Number(parsed.search?.radius_miles ?? 12),
      min_bedrooms: Number(parsed.search?.min_bedrooms ?? 2),
      min_bathrooms: Number(parsed.search?.min_bathrooms ?? 2),
      max_price: Number(parsed.search?.max_price ?? 0),
      property_types: Array.isArray(parsed.search?.property_types)
        ? parsed.search.property_types.map(String)
        : ["Single Family", "Duplex", "Townhouse"],
      zip_codes: Array.isArray(parsed.search?.zip_codes)
        ? parsed.search.zip_codes.map(String)
        : [],
    },
    commute: {
      work: {
        label: String(parsed.commute?.work?.label ?? "Work"),
        address: String(parsed.commute?.work?.address ?? ""),
        latitude: Number(parsed.commute?.work?.latitude),
        longitude: Number(parsed.commute?.work?.longitude),
      },
      airport: {
        label: String(parsed.commute?.airport?.label ?? "Airport"),
        address: String(parsed.commute?.airport?.address ?? ""),
        latitude: Number(parsed.commute?.airport?.latitude),
        longitude: Number(parsed.commute?.airport?.longitude),
      },
    },
    enrichment: {
      enrich_property_features: Boolean(parsed.enrichment?.enrich_property_features ?? true),
      max_property_lookups_per_run: Number(parsed.enrichment?.max_property_lookups_per_run ?? 3),
      enable_osrm: Boolean(parsed.enrichment?.enable_osrm ?? true),
      enable_fcc_fiber: Boolean(parsed.enrichment?.enable_fcc_fiber ?? true),
    },
    scoring: {
      preferred_bedrooms: Number(parsed.scoring?.preferred_bedrooms ?? 2),
      preferred_bathrooms: Number(parsed.scoring?.preferred_bathrooms ?? 2),
      single_story_bonus: Number(parsed.scoring?.single_story_bonus ?? 30),
      multi_story_penalty: Number(parsed.scoring?.multi_story_penalty ?? -35),
      garage_bonus: Number(parsed.scoring?.garage_bonus ?? 20),
      large_lot_bonus: Number(parsed.scoring?.large_lot_bonus ?? 15),
      work_commute_max_points: Number(parsed.scoring?.work_commute_max_points ?? 25),
      airport_commute_max_points: Number(parsed.scoring?.airport_commute_max_points ?? 15),
      layout_match_bonus: Number(parsed.scoring?.layout_match_bonus ?? 10),
      fiber_tiebreaker_bonus: Number(parsed.scoring?.fiber_tiebreaker_bonus ?? 5),
    },
    notifications: {
      min_alert_score: Number(parsed.notifications?.min_alert_score ?? 40),
      digest_top_count: Number(parsed.notifications?.digest_top_count ?? 15),
    },
    reviewers: {
      names: (() => {
        const raw = Array.isArray(parsed.reviewers?.names)
          ? parsed.reviewers.names.map((n: unknown) => String(n).trim()).filter(Boolean)
          : [];
        return raw.length > 0 ? raw : ["Me", "Wife"];
      })(),
    },
    secrets: {
      rentcastApiKey: (process.env.RENTCAST_API_KEY ?? "").trim(),
      resendApiKey: (process.env.RESEND_API_KEY ?? "").trim(),
      resendFrom: (process.env.RESEND_FROM ?? "Rental Watch <onboarding@resend.dev>").trim(),
      emailTo: (process.env.EMAIL_TO ?? "").trim(),
      ntfyServer: (process.env.NTFY_SERVER ?? "https://ntfy.sh").trim().replace(/\/+$/, ""),
      ntfyTopic: (process.env.NTFY_TOPIC ?? "").trim(),
      ntfyToken: (process.env.NTFY_TOKEN ?? "").trim(),
    },
  };
}
