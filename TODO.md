# TODO

## Open

- [ ] **Fix Zillow photo capture (`extension/content.js`):** Scope image scraping strictly to the active property's hero/gallery container (and/or `__NEXT_DATA__` JSON for that `zpid`) so it does not grab nearby/similar-listing photos from the page.
- [ ] **Manual RentCast poll from web UI (`src/ui.ts`):** Add a **Poll RentCast** button (respecting the 1/day SQLite guard, with an explicit confirm/override if already polled today) and live status feedback.
- [ ] **Fix `bun run typecheck` (`tsconfig.json`):** Align `"types"` with `@types/bun` and install devDependencies so `bun run typecheck` passes cleanly.
- [ ] **Enable daily systemd timer:** Enable `midessa-rental-watch.timer` (`systemctl --user enable --now midessa-rental-watch.timer`) once ready for automated 08:00 runs.
