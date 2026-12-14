# Operations runbook

Canonical procedure: `docs/DEPLOYMENT_AND_DR.md`. Release evidence:
`docs/RELEASE_CHECKLIST.md`. Alerts and first checks:
`docs/OBSERVABILITY.md`. This file is the short operator path.

## Release procedure

1. Confirm n8n health, disk, memory/swap/load, and private infrastructure
   health. Platform work never modifies n8n or Traefik.
2. `scripts/vps/deploy.sh <immutable-ref> --dry-run` — preflight must pass
   (env completeness, host/db guards, checksums, disk, clean tree).
3. `scripts/vps/deploy.sh <immutable-ref>` — verified backup first, exact
   checkout, SHA-tagged images, tracked migrator, application services
   only, health/readiness, smoke. Record backup id and ledger state.
4. Recheck n8n health and that only loopback 3300/3301 (or, after DNS,
   the Traefik routes) are reachable; infrastructure ports stay private.
5. Monitor logs/queues/alerts for the first hours; record the rollback
   decision (stay / image rollback / forward-fix / restore).

## Rollback

```bash
scripts/vps/rollback.sh --to-previous \
  --acknowledge-forward-only-migrations --yes
```

Image rollback only, when migrations are backward-compatible. Migrations
are forward-only and are never reversed automatically; when data has been
transformed, use a forward fix or the verified pre-deploy backup.

## Backup and restore

```bash
scripts/vps/backup.sh                      # verified, marker on success
scripts/vps/verify-backup.sh <backup-dir>  # checksums + pg_restore --list
scripts/vps/restore-drill.sh <backup-dir>  # scratch restore proof, monthly
scripts/vps/restore.sh <backup-dir> --yes-i-understand-this-replaces-data
```

Restore is destructive and last-resort: drill first, dry-run second,
explicit confirmation always. RPO ≤ 24 h, RTO ≤ 4 h targets and the
honest gaps (offsite, encryption, PITR, alert delivery) live in
`docs/DEPLOYMENT_AND_DR.md`.
