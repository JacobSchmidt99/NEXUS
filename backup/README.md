# NEXUS daily content backups

Read-only owner export plus AES-256-GCM archives. Independent of the review runner. No AI calls, paid APIs, or database migration. The backup route defaults off.

This replaces the Windows scheduled task from draft PR #34. Cloud scheduling lives in private NEXUS-Relay and stays off until the named secrets exist.

## Coverage and limits

A single read selects only the configured owner's notes (including remaining Trash), proposals, workspaces, conversations, messages and task history. Credentials, sessions, agent configuration, queues for execution, other accounts and database infrastructure are excluded. Sensitive text pasted into a note or prompt remains part of that record. This is a content archive. A provider-level PostgreSQL recovery plan is still needed for full service restoration.

The client downloads over HTTPS and encrypts with AES-256-GCM. Each new archive is read back and compared before publication. Empty note exports and failed requests cannot replace a prior copy. Decompressed content is limited to 128 MiB. No automatic pruning. Keep the recovery key separately. Never commit the key, token, or plaintext export.

## Secret names

Hosted app:
- `DISPATCH_OWNER_ID`
- `NEXUS_BACKUP_SHA256` — SHA-256 hex digest of the backup bearer token

Cloud runner (NEXUS-Relay Actions):
- `NEXUS_BACKUP_TOKEN` — bearer token matching that digest (`nxb_` plus 64 hex chars)
- `NEXUS_BACKUP_KEY` — 64 hex character AES recovery key
- `NEXUS_BACKUP_URL` — optional export URL, default `https://nexusbrain.apps.grok.bot/api/backup`

Do not enable a live daily schedule until those secrets are set. This change does not write production secrets.

## Setup after release approval

1. Generate the token and recovery key offline. Store both in a password manager. Never post them.
2. Set `NEXUS_BACKUP_SHA256` on the hosted app to the token digest. Remove the digest to disable export.
3. After this export route is deployed, add the Relay secrets and run the workflow once by hand.
4. Only then add a daily `schedule` to the Relay workflow.

## Recovery

Copy a `.nxb` archive to a private folder. Recover with the offline key using `backup/daily.mjs recover`. That writes a new plaintext JSON file. Keep it private. Rehearse with `node backup/rehearse.mjs`. Never overwrite production or requeue archived work.
