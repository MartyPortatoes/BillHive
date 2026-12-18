<p align="center">
  <img src="screenshots/logo.png" width="100" alt="BillHive" />
</p>

<h1 align="center">SelfHive Web</h1>

<p align="center">Self-hosted household bill management. One person fronts every bill — BillHive tracks the splits, generates Zelle/Venmo/Cash App/Apple Cash/PayPal payment handoffs, and sends HTML email summaries to everyone who owes money.</p>

<p align="center">Runs as a <strong>single Docker container</strong> with a SQLite database. No cloud, no subscription, no external services required.</p>

---

## Screenshots

<p align="center">
  <img src="screenshots/bills.png" width="32%" alt="Bills tab" />
  &nbsp;
  <img src="screenshots/pay-collect.png" width="32%" alt="Pay & Collect tab" />
  &nbsp;
  <img src="screenshots/trends.png" width="32%" alt="Trends tab" />
</p>

<p align="center">
  <img src="screenshots/summary.png" width="48%" alt="Summary tab" />
  &nbsp;
  <img src="screenshots/settings.png" width="48%" alt="Settings — Appearance, Household, Email Relay" />
</p>

<p align="center">
  <em>Light theme</em><br>
  <img src="screenshots/bills-light.png" width="48%" alt="Bills tab in light theme" />
  &nbsp;
  <img src="screenshots/pay-collect-light.png" width="48%" alt="Pay & Collect tab in light theme" />
</p>

---

## Features

**Bill splitting**
- Split bills by **percentage** or **fixed dollar amounts** per line
- Assign each line to a household member
- "Covered by" relationships — Dad can pay on Mom's behalf while Mom shows $0 owed
- Set a **remainder line** to absorb rounding on fixed-split bills
- **Auto-carry forward** amounts month-to-month for bills that don't change
- **Auto-pay** flag — skip bills you've set to draft automatically from the Pay tab and checklist

**Payment collection (Pay & Collect tab)**
- **Zelle, Venmo, Cash App, Apple Cash, and PayPal** handoffs generated for collecting balances
- Custom Zelle URLs supported for banks with their own enrollment flows
- One-click **HTML email summaries** sent to each person with their itemized bill breakdown
- Payment request dates and paid/unpaid status sync with the SelfHive iOS app
- Supports **Mailgun, SendGrid, Resend, and SMTP** — API keys stored server-side, never exposed to the browser
- Per-person greetings configurable from Settings

**Tracking & history**
- Summary tab shows each person's total owed with a full bill-by-bill breakdown
- Full Bill Breakdown can be printed or saved as a PDF from the Summary tab
- Editable **Checks** and **Trips** surfaces support restaurant checks, anonymous check claim links, travel expenses, per-member trip invite links, receipt/itinerary attachments, balances, suggested settlements, itinerary/checklist planning, and synced SelfHive state; Shared Bills references remain read-only guest records
- **Trend charts** — per-person and per-bill views with line charts, donut breakdowns, and stacked bar charts powered by Chart.js
- **Monthly checklist** auto-generated from your people and bills — tracks what's been emailed, paid, and collected

**Look & feel**
- A separate gear switches between **Bills, Checks, Trips, and Settings**, while the task bar stays scoped to the active workspace
- Readable neutral balances, opaque financial cards, and inline email/payment-link setup with Save and Cancel
- **Light, dark, and system** themes — toggle in Settings, persisted per user. Mirrors the iOS app's design language
- Real-time multi-device sync via Server-Sent Events — open the app in two tabs and watch one update the other instantly

**Infrastructure**
- Single Docker container — Node.js serves both the frontend and REST API
- Vanilla-JS frontend — no build step, no framework, no bundler
- SQLite database in a named Docker volume — no external database required
- **Multi-user safe** — deploy behind Authelia or Authentik; BillHive reads the `Remote-User` / `X-Authentik-Username` header and scopes all data per user
- **Browser sessions are HMAC-signed and HttpOnly**; per-device API keys for the iOS companion app
- Hardened defaults: Helmet headers, rate limiting, non-root container, sanitized email HTML
- Full JSON **export/import** backup via the Settings tab

---

## Quick Start

```bash
docker run -d \
  --name billhive \
  -p 8080:8080 \
  -v billhive-data:/data \
  ghcr.io/martyportatoes/billflow:latest
```

Open **http://localhost:8080**

---

## Docker Compose

```yaml
services:
  billhive:
    image: ghcr.io/martyportatoes/billflow:latest
    container_name: billhive
    restart: unless-stopped
    ports:
      - "8080:8080"
    volumes:
      - billhive-data:/data

volumes:
  billhive-data:
```

---

## Reverse Proxy Setup

**Before upgrading a proxy installation**, explicitly set `TRUSTED_AUTH_HEADERS` to the identity header your proxy supplies, for example `remote-user` for Authelia. Set `AUTH_ADMIN_USERS` to your administrator usernames. Block direct connections to port 8080 before enabling header trust. With no configured identity header, requests carrying the following headers are rejected to prevent an accidental switch to the shared local account.

| Header | Set by |
|---|---|
| `Remote-User` | Authelia |
| `X-Authentik-Username` | Authentik |
| `X-Forwarded-User` | Generic proxies |
| `X-Remote-User` | Generic proxies |

Without a proxy, all data is stored under user ID `local` (single-user mode). This compatibility mode is unauthenticated until you enable required device keys. Keep the container on a trusted private network. Restrict ingress to your authentication proxy and have it strip and overwrite identity headers; Express `TRUST_PROXY` alone does not authenticate those headers. Header identity is disabled by default.

You can override the trusted header list with the `TRUSTED_AUTH_HEADERS` env var if your proxy uses a different name, or to lock things down.

### Traefik labels

```yaml
labels:
  - "traefik.enable=true"
  - "traefik.http.routers.billhive.rule=Host(`bills.yourdomain.com`)"
  - "traefik.http.routers.billhive.entrypoints=websecure"
  - "traefik.http.routers.billhive.tls.certresolver=letsencrypt"
  - "traefik.http.routers.billhive.middlewares=authelia@docker"
  - "traefik.http.services.billhive.loadbalancer.server.port=8080"
```

---

## Data Persistence

The native Android sync work adds an atomic household snapshot/commit protocol.
See [revision protocol and staged rollout](docs/sync-protocol.md) for its contract,
coverage limits and client compatibility requirements. Strict preconditions are
off by default; keep them off in production until the rollout gates are met.

The local Android continuation adds [exact decimal JSON compatibility](docs/decimal-json-protocol.md),
including lossless numeric storage/hashes and guards for older clients. Deploying
this companion change and qualifying mixed clients remain separate rollout gates.

[Bills invitation protocol](docs/bills-invite-protocol.md) adds protected native
create/rotate/revoke and read-only guest acceptance with exact projections and
durable receipts. Legacy invitation writers require current ETags in strict mode;
their unmodified Swift migration remains part of mixed-client qualification.

SQLite lives in a named Docker volume at `/data/billhive.db`.

**Host-mounted path** (easier backups):
```yaml
volumes:
  billhive-data:
    driver: local
    driver_opts:
      type: none
      o: bind
      device: /your/host/path/billhive-data
```

**Backup via UI:** Settings → Data & Backup → Export Backup → downloads full JSON

**Backup via CLI:**
```bash
docker exec billhive sqlite3 /data/billhive.db .dump > backup.sql
```

**Restore:** Settings → Data & Backup → Import Backup → select `.json` file

---

## Environment Variables

The optional official Android Play merchant is disabled by default and separate
from household authentication. See [merchant configuration and qualification
limits](docs/play-merchant.md) before enabling it. No Google credentials are
required for ordinary SelfHive operation.

| Variable | Default | Description |
|---|---|---|
| `HOST` | `0.0.0.0` | Bind address; use `127.0.0.1` for local-only development |
| `AUTH_ADMIN_USERS` | `local` | Comma-separated exact usernames allowed to change server-wide authentication policy; configure this for proxy users |
| `PORT` | `8080` | Port the server listens on |
| `DB_PATH` | `/data/billhive.db` | SQLite database path |
| `TRUST_PROXY` | `1` | Express trust-proxy hop count. Set `0` to disable, higher for chained proxies |
| `TRUSTED_AUTH_HEADERS` | empty | Comma-separated headers honored for proxy-auth identity |

---

## API

Auth: every `/api/*` request must authenticate via one of: `Authorization: Bearer <key>` (iOS device key), the `bh_session` cookie (issued only after an allowed local bootstrap, trusted proxy identity, or device-key exchange), or a trusted reverse-proxy header. `/api/health` is always public so iOS can probe reachability.

| Method | Path | Description |
|---|---|---|
| GET | `/api/health` | Health check + current user + whether device keys are required *(public)* |
| GET | `/api/state` | Load config and synced mode state (settings, people, bills, checklist, checks, trips) |
| PUT | `/api/state` | Save full config |
| PATCH | `/api/state/:key` | Save a single config key |
| GET | `/api/months` | All monthly data |
| GET | `/api/months/:key` | Single month (`YYYY-MM`) |
| PUT | `/api/months/:key` | Save month data |
| DELETE | `/api/months/:key` | Delete a month |
| POST | `/api/bills/invite` | Create or return a household bills invite for one person |
| GET | `/api/bills/invites` | List active household bills invites |
| DELETE | `/api/bills/invite/:personId` | Revoke one household bills invite |
| GET | `/public/bills/invite/:token` | Preview a household bills invite *(public)* |
| POST | `/public/bills/invite/:token/join` | Join a household bills invite *(public)* |
| GET | `/public/bills/invite/:token/data` | Read the joined person's bills snapshot *(public)* |
| GET | `/public/trip/invite/:token/trip` | Read a joined trip using its active invite token |
| PUT | `/public/trip/invite/:token/trip` | Merge participant trip edits (`base` and `trip`) without replacing concurrent changes |
| GET | `/api/export` | Download full JSON backup |
| POST | `/api/import` | Restore from JSON backup |
| GET | `/api/email/config` | Get email config (secrets masked) |
| PUT | `/api/email/config` | Save email config |
| POST | `/api/email/test` | Send a test email |
| POST | `/api/email/send` | Send bill summary to a person |
| GET | `/api/keys` | List per-device API keys (no plaintext) |
| POST | `/api/keys` | Generate a new device key (returns plaintext **once**) |
| DELETE | `/api/keys/:id` | Revoke a device key |
| GET | `/api/auth/settings` | Whether iOS device keys are required + count |
| PUT | `/api/auth/settings` | Toggle the require-device-keys mode |
| POST | `/api/session` | Exchange a device key for an HttpOnly session; revoking the key also revokes that session |
| POST | `/api/reset-setup` | Clear editable setup and revoke share links atomically; retain history, attachments, and email settings |
| GET | `/api/events` | Server-Sent Events stream (real-time multi-tab sync) |

---

## Updating

```bash
docker compose pull && docker compose up -d
```

Data in the volume is preserved across updates.

---

## iOS Companion App

A native iOS app called **SelfHive** is available on the App Store: [SelfHive — Bill Splitting](https://apps.apple.com/us/app/selfhive-bill-splitting/id6760245713). It connects directly to your self-hosted BillHive server. Source code: [github.com/MartyPortatoes/BillHive-iOS](https://github.com/MartyPortatoes/BillHive-iOS).

A standalone version of the app — simply called **BillHive** — uses local JSON storage with optional iCloud sync, for anyone not interested in self-hosting. Both targets ship from the same Xcode project.

### Securing connections

If your server is reachable on a network where you don't fully trust every device — or you just want defense-in-depth — you can require iOS apps to authenticate with a per-device API key.

In the BillHive web app, go to **Settings → Connected Devices**:

1. Click **+ Generate Device Key**, name the device (e.g. "Marty's iPhone")
2. The key is shown **once** in plaintext — copy it now (we hash before storing)
3. In SelfHive, go to **Settings → Server → API Key** and paste it
4. Optionally flip **Require authenticated access** to ON — any iOS app without a valid key will be rejected

To revoke: open **Connected Devices**, click **Revoke** next to the device. The key stops working immediately.

The browser that enables required keys receives an administrator setup session. Other browsers must use the authentication proxy or enter a saved device key over HTTPS (loopback development is allowed). Device keys and their browser sessions cannot create or revoke keys or change the server-wide authentication requirement. Keep the setup browser available for device management. Its grant lasts up to 30 days and is replaced when the policy is saved. If it expires, use a trusted proxy with the same account identity to manage keys. For a standalone installation, configure a trusted proxy for the `local` account before losing access. Proxy cookies require a current trusted proxy identity; logging out at the proxy removes that access. The key-entry form clears the key immediately and never stores it in localStorage. Upgrading invalidates older administrator setup cookies. Verify access to a saved device key and a trusted administrator login before upgrading.

---

<p align="center">
  <a href="https://www.buymeacoffee.com/mportelos">
    <img src="https://cdn.buymeacoffee.com/buttons/v2/default-yellow.png" alt="Buy Me a Beer" height="60" />
  </a>
</p>

## Local development and validation

Use **Node 24 LTS**. The lockfile pins the dependency tree used by `npm ci` and Docker.

```sh
npm ci
HOST=127.0.0.1 PORT=8080 DB_PATH=/tmp/selfhive-dev/billhive.db TRUST_PROXY=0 npm start
npm test
npm audit --omit=dev
```

The root `index.html` and `public/` assets are served directly in development. Restart the server after editing inline scripts: CSP hashes are calculated at startup. The Docker image copies both the page and `public/`, including the guest claim page.

### Security and upgrade notes

- Proxy deployments must set `AUTH_ADMIN_USERS` to the intended administrator usernames. Other accounts and device-key sessions cannot change the server-wide authentication policy.
- The image now uses Node 24, better-sqlite3 13, Nodemailer 10 and patched sanitize-html. Back up the complete data volume before deployment. No schema-destructive database migration is introduced.
- SMTP now requires TLS and verifies certificates. For a private certificate authority, mount its CA certificate and set `NODE_EXTRA_CA_CERTS`; do not disable verification. Test your relay after rollout.
- HTML responses, APIs, guest-link responses and downloads are not cached. Uploaded attachments are delivered as downloads with `nosniff` and a restrictive sandbox CSP.
- Cookie-authenticated browser writes must originate from this origin. Configure the proxy to preserve the public Host and supply the correct forwarded protocol. Native SelfHive requests without browser Origin/Fetch Metadata headers continue to work.
- JSON backups contain records, not attachment bytes, relay credentials or device keys. Back up the server data volume to preserve those files and settings. Imports merge valid records and history, and reject embedded mobile attachment backups rather than silently discarding bytes.
- **Clear Bill Setup** clears editable configuration and revokes host sharing links. History, files, email settings and device credentials remain. It is not a full server-data erasure operation.
- Failed browser writes remain pending in memory, show **Not saved**, and can be retried. Keep the tab open until **Saved** appears. No offline financial data or credentials are persisted in browser storage.
- Browser appearance is stored in `webPreferences`, separately from mobile settings, so native saves do not erase it.

See [the parity review and screenshots](docs/parity/REVIEW.md) for implemented changes, verification, and remaining deployment checks.

### Joined-trip collaboration continuation (October 12, 2026)

Full participant edits now use the owner's existing revision transaction and
retain exact decimal values. The native client supplies an ETag; strict servers
reject missing or stale preconditions. Private attachment/provenance/activity
fields are preserved in canonical state, and durable deleted-ID records prevent
lost-response retries from recreating deleted records. Full-trip financial changes
clear dated payment requests; unchanged retries preserve newer request status.
`npm test` passes 250 tests. See `../iOS_App/docs/trip-sharing-collaboration.md`
for the three-repository implementation and remaining hosted/native acceptance gates.
