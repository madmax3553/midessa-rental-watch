# midessa-rental-watch

Lightweight Bun + TypeScript rental monitor that polls active long-term rentals via [RentCast](https://www.rentcast.io/api), caches listings and enrichments in SQLite (`bun:sqlite`), scores matches for single-story/garage/yard/commute priorities (with fiber as a non-blocking tie-breaker), pushes instant alerts via **ntfy**, and sends a daily HTML + Markdown digest email via **Resend**.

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
   - `RENTCAST_API_KEY` — free developer tier (50 calls/month; 1 daily poll uses ~30 calls/month).
   - `RESEND_API_KEY` & `EMAIL_TO` — free tier (3,000 emails/month, 100/day). Without a custom domain, `RESEND_FROM=Rental Watch <onboarding@resend.dev>` can email your Resend signup address directly.
   - `NTFY_TOPIC` (optional) — use a long random topic name if using public `https://ntfy.sh`.

3. **Run manually:**
   ```bash
   bun run poll --dry-run    # fetch, enrich, store, preview ntfy alert
   bun run digest --dry-run  # generate data/digests/YYYY-MM-DD.{md,html}
   bun run list              # view ranked active listings in terminal
   bun run run               # full poll + ntfy alert + Resend daily digest
   ```

## Daily Scheduling (`systemd --user`)

```bash
mkdir -p ~/.config/systemd/user
cp systemd/midessa-rental-watch.service ~/.config/systemd/user/
cp systemd/midessa-rental-watch.timer ~/.config/systemd/user/
systemctl --user daemon-reload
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
