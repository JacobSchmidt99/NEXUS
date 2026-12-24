# NEXUS daily content backups

Personal pilot for your current Windows account. This is independent of the review runner and needs no AI calls, new hosting or database migration. The backup route defaults off. Do not enable the review route for this.

## Coverage and limits

A single read selects only the configured owner's notes (including remaining Trash), proposals, workspaces, conversations, messages and task history. Credentials, sessions, agent configuration, queues for execution, other accounts and database infrastructure are excluded. Sensitive text pasted into a note or prompt remains part of that record. This is a content archive. A provider-level PostgreSQL recovery plan is still needed for full service restoration.

Windows downloads over HTTPS and encrypts locally with AES-256-GCM. Each new archive is read back and compared before publication. Empty note exports and failed requests cannot replace a prior copy. Decompressed content is limited to 128 MiB. No automatic pruning. Periodically copy encrypted archives off the PC and check free space. Keep the recovery key separately. A process running as your Windows account can access your saved settings.

## Setup after release approval

1. Use a trusted copy of this folder outside the review checkout. Open PowerShell 7.4+ normally in this folder with Node 24+ on PATH. Stop screen sharing and transcripts. Run `./Daily.ps1 Prepare` once. Save the displayed recovery key privately, then confirm it. The recovery key never goes to the host. Local settings are protected with Windows DPAPI. Never post screenshots of setup secrets.
2. In the hosted app settings verify DISPATCH_OWNER_ID matches the intended internal user. Set only NEXUS_BACKUP_SHA256 to the displayed digest. Never use a worker key. The dedicated backup bearer authorizes full owner content reads. Remove its digest to disable access. Existing MCP or account resets do not revoke it automatically.
3. After the endpoint is deployed, run `./Daily.ps1 Install`. This makes the first verified archive before registering the limited, interactive task. If registration fails, the archive may exist without a schedule. Confirm a next run with `./Daily.ps1 Status`.
4. The task runs at 8 PM Windows local time (use Central), requests catch-up after missed starts and checks at sign-in. Your account must be signed in and online. Failures request three retries 15 minutes apart. At most one archive per Central calendar day, including an early catch-up. Missed historical states cannot be reconstructed. Check Status regularly. A nonzero task result or a missing recent file needs attention. Use `./Daily.ps1 Run` to retry. No push notifications.
5. To stop, run `./Daily.ps1 Remove` and remove the hosted digest. The files remain under `%LOCALAPPDATA%\NexusDailyBackup`. Preserve the key and archives.

## Test recovery before relying on the schedule

Copy a .nxb archive to an empty private local folder outside cloud sync. From the backup script directory run `./Daily.ps1 Recover -Archive 'C:\private\YYYY-MM-DD.nxb'`. Enter the offline key. This writes a NEW **plaintext** .nxb.json file alongside the copy. Keep it private. Recovery can run on another Windows PC with the same scripts and key.

From a trusted NEXUS checkout with dependencies installed, run `node backup/rehearse.mjs "C:\private\YYYY-MM-DD.nxb.json"`. The rehearsal loads the records into a fresh in-memory PGlite database, compares them and closes it. It keeps job history inert and never contacts the host. Verify counts and a known note. Remove the temporary plaintext when finished. Retain the encrypted original. A live restore requires a separate reviewed import into an isolated target. Never overwrite production or requeue archived work.
