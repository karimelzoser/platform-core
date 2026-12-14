# Release checklist

One release, in order: **CI green → merge → backup → migrate → deploy →
smoke → monitor.** The procedure behind each step is
`docs/DEPLOYMENT_AND_DR.md`; this file is the evidence checklist. A box is
checked only with the named evidence, never from memory.

## Before merge

- [ ] CI is green on the exact head SHA: format, lint, typecheck, tests,
      builds, migration/RLS, connector, Temporal, UI, AI gateway, and
      security gates. Record the run URL/ID.
- [ ] New migrations are append-only; historical checksums (0001–0003)
      still verify; no applied migration was edited.
- [ ] Schema changes are backward-compatible with the previous release's
      code (expand/migrate/contract), or the release notes say plainly that
      image rollback is not safe and forward-fix/restore is the path.
- [ ] Threat model, runbook, release notes, and implementation status are
      current for what this release changes.

## Merge and provenance

- [ ] PR merged; release ref is an immutable tag or full SHA (never a
      moving branch name for production).
- [ ] Image tag will be the commit SHA (`PLATFORM_IMAGE_TAG=<sha-12>`,
      set by `deploy.sh`). Digest/SBOM provenance applies once CI image
      publishing exists; until then, do not claim it.

## Deploy (on the VPS)

- [ ] n8n health, disk, memory/swap/load checked; deploy window agreed.
      Platform deploys never modify n8n, Traefik, or infrastructure
      containers.
- [ ] `scripts/vps/deploy.sh <ref> --dry-run` reviewed: preflight passes
      (env complete incl. `METRICS_TOKEN`, webhook signing master, AI
      gateway token; host/db guards; domains state understood).
- [ ] `scripts/vps/deploy.sh <ref>` completed: verified pre-deploy backup
      taken (record backup id), tracked migrator ran (record ledger
      count/max), application services only recreated.
- [ ] Health/readiness + smoke passed without customer-data mutation
      (loopback mode while DNS is pending; public mode after DNS/Traefik).
      Backup-marker series present in `/metrics`.
- [ ] Previous release images still on the host (rollback path intact);
      `docker/vps/ops-state/deploy-state.env` records previous/new
      SHA+tag and the pre-deploy backup id.

## Monitor (first hours)

- [ ] Logs: no new error-rate or processor-degraded signals
      (`docs/OBSERVABILITY.md` alert first-checks).
- [ ] Queues draining: outbox unpublished age, webhook deliveries, stuck
      items not growing.
- [ ] Backup timer still scheduled; next backup + marker update observed
      or explicitly scheduled. `PlatformBackupStale` not firing (or, until
      alert delivery is wired, marker age checked by hand).
- [ ] Rollback decision recorded: stay, image rollback, forward-fix, or
      restore. Migrations are forward-only; a restore is destructive and
      needs the verified backup + drill first.

## Disaster-recovery readiness (standing, reviewed monthly)

- [ ] Daily backup timer installed (systemd or cron, not both); offsite
      copy configured and observed; encryption configured or the plaintext
      risk explicitly accepted.
- [ ] Monthly restore drill passed; report under
      `docker/vps/ops-state/restore-drills/` with measured RTO and RPO
      exposure against targets (RPO ≤ 24 h, RTO ≤ 4 h).
- [ ] Pending external items reviewed: DNS/Traefik/Keycloak public access,
      CI image publishing, alert delivery, PITR decision
      (`docs/DEPLOYMENT_AND_DR.md`, pending section).
