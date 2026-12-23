# TODO

## Open

- [ ] **Capture Street View / Virtual Tour preview images (`extension/content.js`):** Broaden `#__NEXT_DATA__` and scoped hero/gallery capture to include Zillow Street View & Virtual Tour preview URLs (`hiResImageLink`, `desktopWebHdpImageLink`, `streetViewTileImageUrlMedium*`, `maps.googleapis.com/maps/api/streetview`, `streetviewpixels`, `matterport`), with optional cropped `captureVisibleTab` fallback for pure interactive `<iframe>`/`<canvas>` hero tiles.
- [ ] **Enable daily systemd timer:** Enable `midessa-rental-watch.timer` (`systemctl --user enable --now midessa-rental-watch.timer`) once ready for automated 08:00 runs.

## Done

- [x] **Fix Zillow photo capture (`extension/content.js`):** Scoped image scraping to `#__NEXT_DATA__` (`gdpClientCache` matched to the active `zpid`) with a strict gallery-container DOM fallback excluding nearby/similar listing carousels.
- [x] **Manual RentCast poll from web UI (`src/ui.ts`, `src/poll.ts`):** Added `POST /api/poll` (with in-flight lock and 1/day SQLite guard) and a **Poll RentCast** button with explicit override confirmation and live status feedback.
- [x] **Fix `bun run typecheck` (`tsconfig.json`):** Switched `"types"` to `["bun"]` for `@types/bun` and verified `bun run typecheck` passes.
