# midessa-rental-watch

Lightweight Bun + TypeScript rental monitor that pulls a **1-call/day** active rental dump via [RentCast](https://www.rentcast.io/api) (~30 calls/month, inside the 50/month free tier), stores the complete raw dump in SQLite (`bun:sqlite`) for zero-API local filtering, scores matches by commute/layout/property features (with fiber as a non-blocking tie-breaker), pushes instant alerts via **ntfy**, and emails a daily HTML + Markdown digest via **Resend**.

Zero runtime npm dependencies — runs directly on [Bun](https://bun.sh).

## Quick Start

1. **Install Bun** (if not installed):
   ```bash
   curl -fsSL https://bun.sh/install | bash
   ```

2. **Create local config & secrets** (both are gitignored):
   ```bash
   cp config.example.toml config.toml
   cp .env.example .env
   ```
   Edit `config.toml` with your search coordinates, commute targets, and scoring weights.

   Edit `.env` with:
   - `RENTCAST_API_KEY` — free developer tier (50 calls/month). A built-in SQLite daily guard prevents polling more than once per calendar day unless `--force` is passed.
   - `RESEND_API_KEY` & `EMAIL_TO` — free tier (3,000 emails/month, 100/day). Without a custom domain, `RESEND_FROM=Rental Watch <onboarding@resend.dev>` can email your Resend signup address directly.
   - `NTFY_TOPIC` (optional) — use a long random topic name if using public `https://ntfy.sh`.

3. **Run & slice locally:**
   ```bash
   bun run poll --dry-run                       # 1-call/day dump + preview ntfy alert
   bun run poll --force --dry-run               # override daily guard if needed
   bun run digest --dry-run                     # generate data/digests/YYYY-MM-DD.{md,html}
   bun run run                                  # full poll + ntfy alert + Resend daily digest

   # Zero-API local slicing against SQLite:
   bun run list                                 # ranked matches using config.toml filters
   bun run list --max-price 2500 --limit 15
   bun run list --min-beds 2 --min-baths 1 --all-zips
   bun run list --zip 79765
   bun run list --sort price --asc              # sort by: score, price, work, airport, sqft, lot, beds, dom, newest

   # Deep-dive top distinct homes (Property Records + Rent AVM/comps, deduped by building/complex, cached in SQLite):
   bun run deep-dive --limit 5 --dry-run        # preview selected homes & skipped complex duplicates (0 API calls)
   bun run deep-dive --limit 5                  # run 2 calls/home (max 10 calls) on top 5 distinct homes
   bun run deep-dive --saved                    # deep-dive only saved listings

   # Browser UI for browsing, triaging, dual-reviewer ranking/compare, share links, AI decision prompts, deep dives, and photo galleries:
   bun run ui                                   # http://127.0.0.1:3456 (override with --host / --port)
   bun run ui:lan                               # http://0.0.0.0:3456 (reachable on LAN)
   ```

4. **Optional Listing Capture Extension (`extension/`):**
   Load `extension/` as an unpacked Chrome/Chromium MV3 extension (`chrome://extensions` → Developer mode → Load unpacked) to automatically cache Zillow listing photos/details and 1-click sync Facebook Marketplace rental feeds into the UI (`http://127.0.0.1:3456` by default). To point the extension at a remote/LAN UI host, copy `extension/local.example.json` to `extension/local.json` (gitignored) and set `apiBase`.

## Always-On Web UI & Daily Scheduling (`systemd --user`)

```bash
mkdir -p ~/.config/systemd/user
cp systemd/midessa-rental-watch.service ~/.config/systemd/user/
cp systemd/midessa-rental-watch.timer ~/.config/systemd/user/
cp systemd/midessa-rental-watch-ui.service ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now midessa-rental-watch-ui.service
systemctl --user enable --now midessa-rental-watch.timer
systemctl --user list-timers midessa-rental-watch.timer
```

## Deploying to a Linode

Because this repo is public and contains no personal data:

```bash
git clone https://github.com/<your-user>/midessa-rental-watch.git ~/projects/midessa-rental-watch
# From your local machine:
scp config.toml .env user@your-linode:~/projects/midessa-rental-watch/
```

Then install the systemd timer above (and run `sudo loginctl enable-linger $USER` so the user timer runs without an active SSH session).
