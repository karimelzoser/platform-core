# Production deployment and disaster recovery

Queue item 22 foundation. This is the one canonical procedure for deploying
the platform and recovering it. If another document disagrees, this one wins
for operations; `docs/CI_CD_DEPLOYMENT.md` still owns CI/release policy.

**Status honesty:** everything here is repository-side and stub-tested
(`scripts/vps/ops.test.sh`). Nothing in this slice was deployed to the VPS.
The first real deploy happens only after CI is green on the exact head and
the branch is merged (see `docs/RELEASE_CHECKLIST.md`). Items that still
need Karim are listed at the end and are not silently assumed done.

## Topology (production host)

- One VPS (2 vCPU, ~8 GiB RAM, 4 GiB swap) shared with the production n8n
  stack. n8n, its database/Redis, and the existing Traefik are **never**
  modified by platform deploys, backups, or restores.
- Traefik owns public 80/443. The platform therefore runs with
  `DEPLOY_EDGE=external`: Caddy is not started, and web/API publish on
  host loopback only (`127.0.0.1:3300` web, `127.0.0.1:3301` API) via
  `ops/compose.loopback.yml`. Public access arrives as Traefik routes to
  those loopback ports once DNS exists (pending, below).
- `DEPLOY_EDGE=caddy` is only for a clean VPS with no other edge. Never use
  it on the production host: it would fight Traefik for 80/443.
- Compose project `preneura-vps` (`docker/vps/compose.yml`) runs private
  infrastructure (PostgreSQL, Valkey, NATS, Temporal, Keycloak, OPA) plus
  platform services (web, API, worker, AI gateway, one-shot migrator).
  Only the edge/loopback ports above are host-visible; infrastructure
  ports are never published.
- Every service has log rotation (`json-file`, 10 MB × 5), a memory/CPU cap
  sized for the shared host, `restart: unless-stopped` (one-shots: `no`),
  and `no-new-privileges`. API/worker share the `docker/vps/ops-state`
  bind mount at `/srv/platform/ops`: the worker writes
  `worker-health.json` there and the backup job writes `backup-marker`;
  the API reads both (admin panel + `platform_backup_*` metrics).
- Images are tagged by commit SHA (`PLATFORM_IMAGE_TAG=<sha-12>`), set by
  the deploy script. `latest`/`local` tags are never a production state.
  The digest-pinned overlay `docker/compose.production.yml` is the target
  shape once CI publishes images to a registry; until then it must not be
  pointed at production because there are no digests to pull.

## Environment contract (deploy-critical)

`docker/vps/.env` (mode 0600, never committed) is the single operator file;
`docker/vps/.env.example` documents every name. `scripts/vps/preflight.sh`
enforces completeness before anything changes and never prints values:

- `APP_ENV=production`, development fixtures off;
- generated secrets ≥ 32 chars, including `AI_GATEWAY_SERVICE_TOKEN`,
  `METRICS_TOKEN` (protected `/metrics`), and
  `PLATFORM_SECRET_DEVELOPER_WEBHOOK_SIGNING_MASTER`
  (`secret://env/developer/webhook-signing-master`; rotating it invalidates
  existing webhook subscription secrets — treat it as a root key).
  `install.sh` seeds all of them when left as `CHANGE_ME`;
- domains: placeholders warn while `DEPLOY_EDGE=external` and DNS is
  pending, and fail hard for the Caddy edge or when
  `PREFLIGHT_REQUIRE_PUBLIC_DOMAINS=1`;
- target guards: `PLATFORM_EXPECTED_HOSTNAME` and
  `PLATFORM_DB_NAME`/`PLATFORM_EXPECTED_DB_NAME` make deploy/backup/restore
  refuse the wrong host or database;
- pinned migration checksums (0001–0003, verified by basename because
  `migrations/SHA256SUMS` records baseline-machine absolute paths), disk
  headroom, clean git tree, compose rendering.

## Deploy procedure

```bash
scripts/vps/deploy.sh <immutable-tag-or-sha> --dry-run   # plan first
scripts/vps/deploy.sh <immutable-tag-or-sha>
```

Steps, in order, stopping at the first failure:

1. **Preflight** (above). Read-only; also runs in dry-run.
2. **Verified backup** (`backup.sh`). There is no skip flag in production.
3. **Checkout the exact ref**, pin `PLATFORM_IMAGE_TAG` to its SHA, render
   the Keycloak realm, record provenance in
   `docker/vps/ops-state/deploy-state.env` (previous/new SHA+tag, backup id).
4. **Build platform services only** (`migrate api worker ai-gateway web`).
   Infrastructure and n8n/Traefik are never rebuilt or recreated.
5. **Tracked migrator** (`apply-migrations.sh`): per-migration transactions,
   advisory lock, checksum ledger in `platform.schema_migrations`,
   skip-if-applied. On the legacy production database (0001–0047 applied
   untracked) the first run baselines that contiguous prefix from schema
   evidence without re-running SQL, then applies 0048+ normally.
6. **Recreate application services only** (`api worker ai-gateway web`,
   plus `caddy` only when `DEPLOY_EDGE=caddy`).
7. **Health + readiness + smoke**: web `/health`, API `/health/ready`,
   then `smoke.sh` (loopback mode while DNS is pending; public mode checks
   HTTPS hostnames + Keycloak discovery). Smoke also scrapes protected
   `/metrics` and reports the backup-marker series. Smoke never mutates
   customer data.

Idempotent: re-running the same ref rebuilds the same tag, the migrator
no-ops, and compose recreates only changed services.

**Failure after migrations:** the script stops and prints the rollback and
restore commands. It never auto-restores a database.

### Rollback

```bash
scripts/vps/rollback.sh --to-previous \
  --acknowledge-forward-only-migrations --yes
```

Image-tag rollback only: verifies the previous images exist locally, pins
the tag, recreates app services, re-checks health/smoke. It does not check
out old code and does not touch the database.

**Forward-only honesty:** migrations are never reversed automatically. A
rollback is safe only when the applied schema is backward-compatible with
the old code (expand/migrate/contract discipline). If it is not, the honest
options are a forward-fix release or restoring the verified pre-deploy
backup (destructive, below). The acknowledgement flag makes that decision
explicit. Previous images must still exist on the host; pruning old
`preneura/*` images destroys the rollback path, so keep at least the
previous release's images until the next deploy is proven.

## Backup system

```bash
scripts/vps/backup.sh [--dry-run]
scripts/vps/verify-backup.sh <backup-dir> [--checksums-only]
```

Each run creates `BACKUP_DIR/<UTC-stamp>/` (mode 0700/0600) with custom-
format `pg_dump` of `platform`, `keycloak`, `temporal`,
`temporal_visibility` (owners/ACLs preserved), `pg_dumpall --globals-only`
(roles, for full-cluster DR), the local media volume tar when present,
`manifest.txt` provenance (time, git SHA, image tag, migration-ledger
count/max, encryption/offsite state), and `SHA256SUMS` over every artifact.
Every dump is verified with `pg_restore --list` before the backup counts.
A lock directory prevents concurrent runs; partial backups are removed on
failure and never touch the marker.

- **Marker:** `docker/vps/ops-state/backup-marker` is written only after
  dump + verification + encryption + offsite all succeed. That is what
  `platform_backup_age_seconds` measures and `PlatformBackupStale` pages
  on (> 25 h). Silence from that alert before the timer is installed means
  "not wired", not "backed up".
- **Encryption at rest:** `BACKUP_ENCRYPTION=age|gpg` encrypts artifacts
  (age recipient / gpg recipient from env; private keys are operator-held
  and never enter the repo or env file). `none` is allowed but warned on
  every run. Requesting encryption without a recipient fails closed.
- **Offsite:** `BACKUP_OFFSITE_TARGET` + `BACKUP_OFFSITE_CMD=rclone|scp|rsync`.
  Unset means disabled and loudly warned: a local-only backup is not DR.
  Offsite failure fails the run and leaves the marker untouched.
- **Retention:** `BACKUP_RETENTION_DAYS` (14) with `BACKUP_RETENTION_MIN_KEEP`
  (3) — pruning never drops below the minimum and never removes the backup
  just created.
- **Schedule:** install ONE of `ops/systemd/` (daily backup 02:30, monthly
  restore drill) or `ops/cron/platform-backup.cron`, adjusting the checkout
  path (`/opt/platform-core` placeholder). Units run as root because they
  drive Docker; a dedicated docker-group user is preferred once one exists.

**Known gaps, stated plainly:** no PITR/WAL archiving yet (RPO is the backup
interval), Valkey/NATS state is not backed up (Valkey is cache/coordination
only by design; NATS JetStream contents are reconstructible from the
transactional outbox, but that claim needs the restore drill on a real host
to stay honest), and media backup covers the local volume only until object
storage lands.

## Restore drill (prove it, monthly)

```bash
scripts/vps/restore-drill.sh <backup-dir> [--keep] [--skip-boot-check]
```

Verifies checksums, restores `platform.dump` into a scratch database,
runs the tracked migrator against scratch (baselines legacy ledgers,
applies anything newer, aborts on checksum drift), checks the migration
ledger equals the repo migration count, sanity-counts key tables
(organizations, users, customers, outbox), boots the real API image
against scratch and requires `/health/live`, then drops the scratch and
writes a measured report to `docker/vps/ops-state/restore-drills/`.

The scratch name is hard-guarded to `platform_restore_drill[_suffix]`;
production database names are refused by shape, so a typo cannot turn a
drill into a destructive restore.

### RPO / RTO targets

- **RPO ≤ 24 h** with the daily backup (≤ 1 h once offsite + more frequent
  backups are configured; PITR would tighten this further and is not built).
- **RTO ≤ 4 h** for full-host disaster recovery (new host, install,
  globals + databases + media restore, smoke). The drill measures the
  database-restore portion on every run; the report records the measured
  number and the backup's age (RPO exposure) honestly, including misses.

Drill report template (the script writes this shape automatically):
backup id/created-at, verification results, ledger count/max vs repo,
row counts, API boot result, measured RTO seconds, RPO exposure, targets.

## Destructive restore (last resort)

```bash
scripts/vps/restore-drill.sh <backup-dir>          # prove it first
scripts/vps/restore.sh <backup-dir> --dry-run
scripts/vps/restore.sh <backup-dir> --yes-i-understand-this-replaces-data
```

Verifies the backup first, decrypts when needed, stops app services,
applies `globals.sql` best-effort (existing roles error individually on a
same-cluster restore; that is expected), drops/recreates/restores the four
databases, restores media, restarts, and smokes. The migrator runs via
service dependencies on boot: an older backup is migrated forward, a newer
backup than the code aborts loudly instead of corrupting state.

## Release flow

CI green on exact head → merge → backup → migrate → deploy → smoke →
monitor. The checklist with owners and evidence is
`docs/RELEASE_CHECKLIST.md`.

## Pending Karim / external (not done by this slice)

1. **DNS:** A/AAAA records for the app/api/auth hostnames → VPS, then
   Traefik routes to `127.0.0.1:3300/3301` (and Keycloak), TLS issuance,
   `PREFLIGHT_REQUIRE_PUBLIC_DOMAINS=1`, public smoke. Keycloak hostname/
   redirect URIs finalize only with real domains.
2. **First real deploy** after CI green + merge, including the first
   tracked-migrator baseline run against production (0001–0047) and
   seeding the new secrets (`METRICS_TOKEN`, webhook signing master) into
   the live env file.
3. **Offsite target + encryption key custody:** choose the offsite
   destination (rclone remote/scp host), generate the age/gpg recipient,
   store the private key off-host, set the env values, install the timers.
4. **CI image publishing** to a registry with digest provenance/SBOM, which
   unlocks `docker/compose.production.yml` and registry-based rollback.
5. **Alert delivery:** Prometheus/Alertmanager (or equivalent) scraping
   `/metrics` with `METRICS_TOKEN`, loading `ops/prometheus/alerts.yml`,
   plus node_exporter for the disk rule. Rules exist; delivery does not.
6. **PITR/WAL archiving** if RPO must go below the backup interval.
