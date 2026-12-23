import type { AppConfig, PriceDrop, ScoredListing } from "./types.ts";

function escapeHtml(s: string): string {
  return s
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function fmtMoney(n: number): string {
  return `$${Math.round(n).toLocaleString()}/mo`;
}

function fmtFiberTag(item: ScoredListing): string {
  const e = item.listing.enrichment;
  if (!e || e.fiberStatus === "unknown") return "Internet: Check AT&T / Starlink";
  if (e.fiberStatus === "fiber_likely") {
    return e.fiberProviders.length > 0
      ? `Fiber likely (${e.fiberProviders.join(", ")})`
      : "Fiber likely";
  }
  return "Starlink likely (no FCC fiber)";
}

function fmtMeta(item: ScoredListing, config: AppConfig): string {
  const l = item.listing;
  const e = l.enrichment;
  const parts: string[] = [];

  parts.push(`${l.bedrooms ?? "?"}bd / ${l.bathrooms ?? "?"}ba`);
  if (l.squareFootage) parts.push(`${l.squareFootage.toLocaleString()} sqft`);
  if (l.lotSize) parts.push(`${l.lotSize.toLocaleString()} sqft lot`);
  if (e?.floorCount === 1) parts.push("1-story");
  else if (e?.floorCount && e.floorCount >= 2) parts.push(`${e.floorCount}-story`);
  if (e?.hasGarage === true) parts.push(e.garageSpaces ? `${e.garageSpaces}-car garage` : "garage");
  if (e?.workDriveMinutes != null) parts.push(`${e.workDriveMinutes}m to ${config.commute.work.label}`);
  if (e?.airportDriveMinutes != null) parts.push(`${e.airportDriveMinutes}m to ${config.commute.airport.label}`);

  return parts.join(" · ");
}

export interface DigestInput {
  dateLabel: string;
  newToday: ScoredListing[];
  priceDrops: PriceDrop[];
  topActive: ScoredListing[];
  totalActive: number;
  truncationWarning?: boolean;
}

export function renderMarkdownDigest(input: DigestInput, config: AppConfig): string {
  const lines: string[] = [];
  lines.push(`# Rental Watch Daily Digest — ${input.dateLabel}`);
  lines.push("");
  if (input.truncationWarning) {
    lines.push(
      "> **WARNING:** Last RentCast poll hit the 500-listing cap — results may be truncated. Tighten `radius_miles` in `config.toml`."
    );
    lines.push("");
  }
  lines.push(
    `**Summary:** ${input.newToday.length} new · ${input.priceDrops.length} price drop(s) · ${input.totalActive} active matches`
  );
  lines.push("");

  const renderSection = (title: string, items: ScoredListing[], emptyMsg: string) => {
    lines.push(`## ${title}`);
    lines.push("");
    if (items.length === 0) {
      lines.push(`_${emptyMsg}_`);
      lines.push("");
      return;
    }
    for (const item of items) {
      const l = item.listing;
      lines.push(`### ${l.formattedAddress} — ${fmtMoney(l.price)} (Score: ${item.score})`);
      lines.push(`- **Specs:** ${fmtMeta(item, config)}`);
      lines.push(`- **Internet:** ${fmtFiberTag(item)}`);
      if (l.agentName || l.agentPhone || l.agentEmail) {
        const contact = [l.agentName, l.agentPhone, l.agentEmail].filter(Boolean).join(" | ");
        lines.push(`- **Contact:** ${contact}`);
      }
      lines.push(
        `- **Links:** [Zillow](${item.links.zillow}) · [Google Maps](${item.links.googleMaps}) · [Street View](${item.links.streetView}) · [AT&T Fiber Check](${item.links.attFiber})`
      );
      lines.push("");
    }
  };

  renderSection("New Today", input.newToday, "No new matching listings in the last 24 hours.");

  lines.push("## Price Drops");
  lines.push("");
  if (input.priceDrops.length === 0) {
    lines.push("_No price drops in the last 24 hours._");
    lines.push("");
  } else {
    for (const drop of input.priceDrops) {
      const item = drop.listing;
      const l = item.listing;
      lines.push(
        `### ${l.formattedAddress} — ${fmtMoney(drop.newPrice)} (down $${Math.abs(drop.delta)} from $${Math.round(drop.oldPrice).toLocaleString()}) [Score: ${item.score}]`
      );
      lines.push(`- **Specs:** ${fmtMeta(item, config)}`);
      lines.push(`- **Internet:** ${fmtFiberTag(item)}`);
      lines.push(
        `- **Links:** [Zillow](${item.links.zillow}) · [Google Maps](${item.links.googleMaps}) · [Street View](${item.links.streetView})`
      );
      lines.push("");
    }
  }

  renderSection(
    `Top ${input.topActive.length} Active Matches`,
    input.topActive,
    "No active listings tracked yet."
  );

  return lines.join("\n");
}

export function renderHtmlDigest(input: DigestInput, config: AppConfig): string {
  const card = (item: ScoredListing, badge?: string) => {
    const l = item.listing;
    const contact = [l.agentName, l.agentPhone, l.agentEmail].filter(Boolean).join(" &middot; ");
    const fiberText = fmtFiberTag(item);
    const fiberBg = l.enrichment?.fiberStatus === "fiber_likely" ? "#e6f4ea" : "#f1f3f4";
    const fiberColor = l.enrichment?.fiberStatus === "fiber_likely" ? "#137333" : "#444";

    return `
      <div style="border:1px solid #e0e0e0;border-radius:8px;padding:14px 16px;margin-bottom:12px;background:#fff;">
        <div style="display:flex;justify-content:space-between;align-items:baseline;gap:8px;flex-wrap:wrap;">
          <strong style="font-size:16px;color:#111;">${escapeHtml(l.formattedAddress)}</strong>
          <span style="font-size:16px;font-weight:700;color:#0b57d0;">${escapeHtml(fmtMoney(l.price))}</span>
        </div>
        <div style="margin:6px 0;font-size:13px;color:#444;">
          <span style="display:inline-block;background:#eef3fd;color:#1a56db;font-weight:600;padding:2px 8px;border-radius:12px;margin-right:6px;">Score ${item.score}</span>
          ${badge ? `<span style="display:inline-block;background:#fef3c7;color:#92400e;font-weight:600;padding:2px 8px;border-radius:12px;margin-right:6px;">${escapeHtml(badge)}</span>` : ""}
          <span style="display:inline-block;background:${fiberBg};color:${fiberColor};padding:2px 8px;border-radius:12px;">${escapeHtml(fiberText)}</span>
        </div>
        <div style="margin:6px 0;font-size:13px;color:#333;">${escapeHtml(fmtMeta(item, config))}</div>
        ${contact ? `<div style="margin:4px 0;font-size:12px;color:#555;">Contact: ${escapeHtml(contact)}</div>` : ""}
        <div style="margin-top:8px;font-size:13px;">
          <a href="${escapeHtml(item.links.zillow)}" style="color:#0b57d0;text-decoration:none;margin-right:12px;">Zillow</a>
          <a href="${escapeHtml(item.links.googleMaps)}" style="color:#0b57d0;text-decoration:none;margin-right:12px;">Google Maps</a>
          <a href="${escapeHtml(item.links.streetView)}" style="color:#0b57d0;text-decoration:none;margin-right:12px;">Street View</a>
          <a href="${escapeHtml(item.links.attFiber)}" style="color:#0b57d0;text-decoration:none;">AT&amp;T Fiber Check</a>
        </div>
      </div>
    `;
  };

  const section = (title: string, htmlCards: string, emptyMsg: string) => `
    <h2 style="font-size:17px;color:#111;border-bottom:2px solid #eee;padding-bottom:6px;margin-top:24px;">${escapeHtml(title)}</h2>
    ${htmlCards || `<p style="color:#666;font-style:italic;font-size:14px;">${escapeHtml(emptyMsg)}</p>`}
  `;

  const newHtml = input.newToday.map((i) => card(i, "NEW")).join("");
  const dropHtml = input.priceDrops
    .map((d) => card(d.listing, `-$${Math.abs(Math.round(d.delta))}/mo`))
    .join("");
  const topHtml = input.topActive.map((i) => card(i)).join("");

  return `<!doctype html>
<html>
  <body style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;background:#f7f8fa;margin:0;padding:20px;color:#222;">
    <div style="max-width:680px;margin:0 auto;">
      <h1 style="font-size:20px;margin:0 0 6px 0;color:#111;">Rental Watch Daily Digest &mdash; ${escapeHtml(input.dateLabel)}</h1>
      ${
        input.truncationWarning
          ? `<div style="background:#fef2f2;border:1px solid #fecaca;color:#991b1b;padding:10px 12px;border-radius:6px;margin-bottom:12px;font-size:13px;"><strong>Warning:</strong> Last RentCast poll hit the 500-listing cap &mdash; results may be truncated. Tighten <code>radius_miles</code> in <code>config.toml</code>.</div>`
          : ""
      }
      <p style="margin:0 0 16px 0;font-size:14px;color:#555;">
        <strong>${input.newToday.length}</strong> new &middot;
        <strong>${input.priceDrops.length}</strong> price drop(s) &middot;
        <strong>${input.totalActive}</strong> active matches
      </p>
      ${section("New Today", newHtml, "No new matching listings in the last 24 hours.")}
      ${section("Price Drops", dropHtml, "No price drops in the last 24 hours.")}
      ${section(`Top ${input.topActive.length} Active Matches`, topHtml, "No active listings tracked yet.")}
    </div>
  </body>
</html>`;
}

export function renderNtfyAlert(
  newAlerts: ScoredListing[],
  priceDrops: PriceDrop[],
  config: AppConfig
): { title: string; message: string; clickUrl?: string } {
  const parts: string[] = [];
  if (newAlerts.length > 0) parts.push(`${newAlerts.length} new`);
  if (priceDrops.length > 0) parts.push(`${priceDrops.length} price drop(s)`);
  const title = `Rental Watch: ${parts.join(", ")}`;

  const lines: string[] = [];
  for (const item of newAlerts.slice(0, 5)) {
    const l = item.listing;
    lines.push(`NEW ${fmtMoney(l.price)} [S:${item.score}] ${l.formattedAddress}`);
    lines.push(`  ${fmtMeta(item, config)} | ${fmtFiberTag(item)}`);
    lines.push(`  ${item.links.zillow}`);
  }
  for (const drop of priceDrops.slice(0, 5)) {
    const item = drop.listing;
    const l = item.listing;
    lines.push(
      `DROP -$${Math.abs(Math.round(drop.delta))} -> ${fmtMoney(drop.newPrice)} [S:${item.score}] ${l.formattedAddress}`
    );
    lines.push(`  ${fmtMeta(item, config)}`);
    lines.push(`  ${item.links.zillow}`);
  }

  const firstUrl = newAlerts[0]?.links.zillow ?? priceDrops[0]?.listing.links.zillow;
  return { title, message: lines.join("\n"), clickUrl: firstUrl };
}
