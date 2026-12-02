# Backup and recovery

## Recovery point

The recovery set contains a PostgreSQL custom-format dump, the private bytes referenced by live documents, a tenant/document inventory, and SHA-256 checksums. For S3 it also records the source version ID for each object. The database dump includes the migration ledger, indexes, RLS policies, privileges, identities, billing, audit and usage records, encrypted provider rows, chunks and vectors. A pinned OpenPGP signer authenticates the encrypted archive.

Use a trusted Linux recovery host with Bash, GNU coreutils and tar, GnuPG, PostgreSQL clients matching the server major version, and AWS CLI v2 for S3. Provision encrypted private scratch space for the dump, objects and decrypted archive. Use a private destination filesystem supporting hard links. Keep scratch, archives, and local document storage separate. Provision PostgreSQL roles, role memberships, database ownership/CONNECT privileges, tablespaces, encoding/locale and the matching pgvector binaries independently from the single-database dump. Include infrastructure configuration in the recovery inventory. Rehearse with the same application release as the source.

## Capture and verify

1. Block write traffic, including public chat, imports, integrations, migrations and external object writers. Drain active worker jobs and stop consumers. Confirm pending uploads, replacements and deletions have settled. Keep writers fenced through archive creation. The exported PostgreSQL snapshot coordinates database reads. Object storage does not participate in that transaction.
2. Supply the following settings through the recovery host's protected environment. Use a read-capable backup identity with access to all rows across tenants, using a protected pgpass file or equivalent. The backup fails if row security would filter the inventory. Use a GPG agent or hardware-backed signer. Pin full primary key fingerprints from a trusted source.
3. Run on the backup host. Example paths and hostnames below must resolve to the intended environment.

```bash
set -eu
umask 077
export PGHOST=db.internal PGPORT=5432 PGDATABASE=rag_platform PGUSER=backup_reader
export PGSSLMODE=verify-full PGSSLROOTCERT=/run/trust/db-ca.pem PGPASSFILE=/run/secrets/backup.pgpass
export TMPDIR=/mnt/private-encrypted/scratch GNUPGHOME=/run/backup-gpg
export BACKUP_SIGNER="$(cat /etc/rag/backup-signer.fpr)"
export BACKUP_RECIPIENT="$(cat /etc/rag/recovery-recipient.fpr)"
export STORAGE_DRIVER=local LOCAL_STORAGE_PATH=/srv/rag/private-documents
export RECOVERY_QUIESCED=yes
archive="/mnt/private-vault/rag-$(date -u +%Y%m%dT%H%M%SZ).gpg"
bash scripts/recovery.sh backup "$archive"
```

For S3 set `STORAGE_DRIVER=s3`, `S3_REGION`, `S3_BUCKET` and optionally `S3_ENDPOINT` (HTTPS). The recovery host uses the AWS CLI credential chain independently of the application S3 credential mode. Supply separate short-lived backup and isolated restore identities. Do not copy API/worker credentials into recovery jobs. For SSE-KMS allow source key decryption for capture and destination data-key generation and decryption for restore and readback. Use an AWS CLI role/profile scoped to the intended bucket and KMS key. For compatible endpoints configure addressing style in that profile if required. The capture identity needs versioning/public-access-block inspection and object/version read permissions. Keep versioning enabled and all four Block Public Access settings enabled. Restrict principals with IAM/bucket policy and require encryption at rest. Incompatible services lacking these versioning/privacy APIs fail closed. Retain noncurrent versions and deletion markers through the recovery window. Capture follows the current live inventory and pins each version. Missing current data, including a current delete marker on a referenced object, fails the backup. Deleted documents and unrelated historical objects are excluded from document recovery. Database soft-deleted records remain in the protected dump.

4. Release the write fence following the attempt. Preserve earlier successful sets on failure. Transfer the encrypted set to private immutable offsite storage under separate administrative control. On an independent recovery host use the pinned signer public key and recovery recipient private key to verify the transferred copy.

```bash
bash scripts/recovery.sh verify "$archive"
```

Schedule capture and verification with a monitored job. Each command returns nonzero on failure and emits a stage and error without document contents. Never enable shell tracing. Alert on a failed command or on the age of the last successfully verified offsite copy exceeding the configured RPO. Record archive identity, signature fingerprint, completion times, verification result, application release and escrow version reference in an access-controlled register. Exclude secret values. After a killed job quarantine interrupted scratch on the encrypted volume. Only an archive published under its final name and independently verified qualifies.

## Key escrow

Store the original Base64 32-byte `CREDENTIAL_ENCRYPTION_KEY` in a versioned secret manager with independent offsite recovery, access auditing and dual-control retrieval. API and worker must receive the same recovered version. The database stores AES-256-GCM ciphertext. Neither the database dump nor a new random key can recover a lost original. For rotation retain every required historical key through the archive retention period, verify a controlled re-encryption of live rows and rehearse restoring pre- and post-rotation checkpoints. The current decryption path takes one active environment key. Mixed-key datasets require a separately validated recovery/re-encryption procedure. Escrow the OpenPGP archive decryption key and its unlock mechanism separately as well. Never place either private key, app environment files or plaintext provider credentials in a recovery set or report.

## Isolated restore and release checklist

1. Select a verified recovery point and record its timestamp. Create a clean, network-isolated cluster and empty private storage. Deny access from the restore identity to the source cluster and source bucket. Disable external email, public traffic and outbound provider requests during the drill. Provision the roles required by the archived owners/ACLs. Give the restore identity create-database and restore privileges on the isolated cluster.
2. Set libpq TLS/authentication settings for that cluster and use the recovery keyring on encrypted scratch. Example for a local-storage archive:

```bash
export PGHOST=restore-db.internal PGDATABASE=postgres PGUSER=restore_admin
export PGPASSFILE=/run/secrets/restore.pgpass GNUPGHOME=/run/recovery-gpg
export RESTORE_DATABASE="rag_restore_$(date -u +%Y%m%d%H%M%S)" RECOVERY_ISOLATED=yes
export LOCAL_STORAGE_PATH="/mnt/restore/$RESTORE_DATABASE"
bash scripts/recovery.sh verify "$archive"
bash scripts/recovery.sh restore "$archive"
```

For an S3 archive set the destination region, optional HTTPS endpoint and a separate new bucket named `rag-restore-*`. Configure versioning, private encryption, Block Public Access and restricted IAM first. Permit version listing, conditional object creation and readback. The script checks for existing versions and markers, restores original tenant-scoped keys and MIME types with fresh version IDs, and compares readback bytes. It never removes markers or objects from the source. Isolate the bucket from other writers. Preserve the storage driver recorded in the archive. For local storage provision a private parent and grant the intended API/worker OS identity access after restore.

3. Verify the ledger and data counts, ciphertext decryption under the escrowed key, scoped document reads, pgvector similarity, RLS with the non-owner runtime role, billing balances and usage records. Run the real document worker against a representative restored document in isolation. A restore with missing roles, capacity, keys, bytes or privileges must remain offline. Quarantine the new targets on failure, fix the cause, and retry into fresh targets. Leave source and earlier recovery sets intact.
4. Point API and worker to the isolated database and recovered storage. Use a fresh isolated Redis queue, reconcile queued work against PostgreSQL and submit eligible documents via the normal authenticated retry/re-index workflow. Redis jobs and external provider receipts are outside the logical dump. Reconcile ambiguous token reservations, payment activity since the recovery point, privacy deletions and account suspensions before cutover. Revoke stale sessions/invitations/reset tokens under approved incident procedures before exposing restored services. Promote only under a separately authorized cutover with write fencing, rollback and ownership of DNS/secrets established.
5. Set operational targets with the service owner. Example targets are a six-hour RPO and four-hour RTO; schedule more frequently than the RPO to allow copying and verification. Example retention is six-hourly sets for seven days, daily sets for 35 days and monthly sets for one year, subject to privacy/legal holds. Apply lifecycle policies only after authorization and verification of replacement coverage. Measure actual RPO from the last verified checkpoint, and RTO from incident declaration through validation and service restoration. Run an isolated drill quarterly and after changes to PostgreSQL, storage, keys or worker behavior. Shorter targets may require coordinated WAL/PITR and object-version retention.

The repository drill requires local Docker and a locally available `pgvector/pgvector:pg16` image. Run `pnpm exec vitest run apps/api/src/recovery.integration.test.ts`. It creates a separate ephemeral cluster and test-only keys. Run a separate controlled restore with production-sized encrypted copies, the organization's escrow process and its real storage service before accepting production recovery targets.
