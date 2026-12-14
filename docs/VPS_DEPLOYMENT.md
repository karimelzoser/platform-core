# VPS deployment package

This directory is the self-contained, repository-owned PRENEURA deployment path for a Linux VPS. It is deliberately separate from the Railway development preview and from any pre-existing n8n installation.

## What it runs

The Compose topology builds application images directly from the checked-out Git revision and runs:

- Web (Next.js)
- API (NestJS)
- Worker / durable Recovery Temporal worker
- AI Gateway
- PostgreSQL 16 + pgvector
- Keycloak 26.8
- Temporal 1.29
- NATS JetStream
- Valkey
- OPA
- Caddy TLS edge
- one-shot platform migration service

Only Caddy publishes host ports (`80` and `443`). Database, NATS, Valkey, OPA, Temporal, API, worker and Keycloak containers remain on the private Compose network. API and Keycloak are exposed to users only through their dedicated TLS hostnames.

## DNS

Before installation, create public DNS records pointing to the VPS for three names, for example:

- `app.example.com` — Web
- `api.example.com` — API
- `auth.example.com` — Keycloak

Caddy obtains and renews certificates automatically. Ports 80/tcp, 443/tcp and 443/udp must reach the VPS.

## Host prerequisites

Use a supported Linux host with:

- Docker Engine
- Docker Compose v2 (`docker compose`)
- Git
- OpenSSL
- `envsubst` (usually package `gettext-base`)
- curl

Do not co-locate this Compose project's Postgres/NATS/Keycloak/Temporal ports with public listeners. If the VPS already has Traefik or another reverse proxy, either keep Caddy on separate ports during validation or adapt the edge only after the isolated stack passes smoke checks.

## First installation

```bash
git clone https://github.com/karimelzoser/platform-core.git
cd platform-core
cp docker/vps/.env.example docker/vps/.env
nano docker/vps/.env
# Set PLATFORM_DOMAIN, API_DOMAIN, AUTH_DOMAIN and ACME_EMAIL.
# Leave CHANGE_ME secrets in place; install.sh replaces them with 256-bit random hex values.
./scripts/vps/install.sh
```

`install.sh`:

1. generates missing secrets into `docker/vps/.env` with mode 0600;
2. renders the production Keycloak realm without preview users;
3. validates Compose;
4. builds repository-local app images;
5. starts private stateful infrastructure;
6. creates Temporal schemas;
7. imports the Keycloak realm;
8. applies SQL migrations under the dedicated `platform_migrator` role through the tracked, idempotent migrator (see Migrations);
9. starts API/worker/AI/Web/Caddy;
10. runs public and private smoke checks.

The production realm uses Authorization Code + PKCE, disables direct password grants, maps the `platform-web` audience, and emits OIDC `amr` in access/ID tokens. No application user is committed to Git.

## Secrets

Never commit `docker/vps/.env` or `docker/vps/rendered/`. All generated passwords are local to the VPS. Rotate credentials through a controlled maintenance procedure; changing database passwords requires updating the database role and the local `.env` atomically.

For a mature production deployment, move secrets to the final approved secrets backend when the Production Connector / Admin / Governance workstreams close. This package intentionally does not pretend that provider credentials exist yet.

## Migrations

The one-shot `migrate` service (`scripts/vps/apply-migrations.sh`) is tracked and idempotent, following the hosted pattern in `scripts/hosted/migrate.sh`. Each migration runs in its own transaction under an advisory lock and is recorded in `platform.schema_migrations` with the SHA-256 of the applied file. Re-running the migrator — on upgrade, on stack restart, or after a restore — skips already-applied migrations after verifying their checksums, and aborts if an applied migration's file content changed or if the ledger contains a version newer than the migrator image. Migrations `0001`–`0003` are additionally verified against `migrations/SHA256SUMS` before the database is touched. Migration files are append-only; never edit an applied migration.

First run against a database created by the old untracked runner (the deployed VPS, where `0001`–`0047` were applied without ledger rows): the migrator probes the schema for evidence of each migration (an object or row only that migration creates). Evidence for a contiguous prefix `0001`–`N` records those versions as baselined in the ledger without re-running their SQL, then applies everything after `N` normally. No evidence means a fresh database and everything is applied. Evidence with a gap aborts without changes, because the schema matches no applied prefix that can be assumed safely. An operator who has verified the applied state out of band can set `PLATFORM_MIGRATIONS_BASELINE_THROUGH=NNNN` for that first run only; it is rejected on a fresh-looking database and once the ledger is non-empty. `PLATFORM_MIGRATIONS_DRY_RUN=1` verifies the files and prints the migration/probe plan without connecting to a database.

## Backup, restore, upgrade, rollback

The canonical procedures live in `docs/DEPLOYMENT_AND_DR.md` (queue item
22); the short version:

```bash
scripts/vps/backup.sh                 # verified backup + marker
scripts/vps/verify-backup.sh <dir>    # checksums + pg_restore --list
scripts/vps/restore-drill.sh <dir>    # scratch-database restore proof
scripts/vps/deploy.sh <ref>           # preflight, backup, migrate, deploy, smoke
scripts/vps/rollback.sh --to-previous --acknowledge-forward-only-migrations --yes
scripts/vps/restore.sh <dir> --yes-i-understand-this-replaces-data
```

Backups are timestamped directories with custom-format dumps of
`platform`, `keycloak`, `temporal`, `temporal_visibility`, PostgreSQL
globals, the local media volume, a provenance manifest, and `SHA256SUMS`;
every dump is verified with `pg_restore --list`. Optional age/gpg
encryption and rclone/scp/rsync offsite copy are env-configured; unset
means disabled and loudly warned — a local-only plaintext backup is not
disaster recovery. Schedule with `ops/systemd/` or `ops/cron/` (one, not
both). `upgrade.sh` remains as a wrapper around `deploy.sh`.

On a host where Traefik already owns 80/443 (the production VPS), set
`DEPLOY_EDGE=external`: Caddy is not started and web/API publish on
loopback 127.0.0.1:3300/3301 only. The Caddy edge in this package is for
clean VPS installs only.

## Operations

```bash
# Status
docker compose --env-file docker/vps/.env -f docker/vps/compose.yml \
  -f ops/compose.loopback.yml ps

# Follow application logs (rotated: 10 MB x 5 per container)
docker compose --env-file docker/vps/.env -f docker/vps/compose.yml \
  -f ops/compose.loopback.yml logs -f web api worker

# Re-run smoke checks (loopback; SMOKE_MODE=public after DNS)
scripts/vps/smoke.sh
```

## Important release boundary

This makes the backend/runtime **installable from GitHub on a clean VPS**. It does not by itself make the full platform production-ready. Real provider adapters, complete production authentication/session UX, all remaining business modules, full Temporal/Automation/Configuration/AI/commercial/governance closure, adversarial security, SLO/load evidence and final release acceptance remain governed by `docs/CODEX_EXECUTION_QUEUE.md`.
