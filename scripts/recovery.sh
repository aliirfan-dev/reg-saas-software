#!/usr/bin/env bash
# Logical recovery sets. Run on a trusted Linux recovery host; see docs/recovery.md.
set -Eeuo pipefail
umask 077
export LC_ALL=C
unset CREDENTIAL_ENCRYPTION_KEY
exec 3>&2
exec 2>/dev/null # SQL errors/relay diagnostics may contain customer data.
stage=preflight
fail() { printf 'Recovery failed (%s): %s\n' "$stage" "$1" >&3; exit 1; }
trap 'fail "command failed at line $LINENO"' ERR
mode=${1:-}
[[ $mode =~ ^(backup|verify|restore)$ && $# == 2 ]] || fail 'usage: recovery.sh backup|verify|restore ARCHIVE.gpg'
archive=$(realpath -m -- "$2")
[[ ${BACKUP_SIGNER:-} =~ ^[0-9A-F]{40}$ ]] || fail 'supply the pinned backup signing fingerprint'
[[ ${TMPDIR:-/tmp} == /* ]] || fail 'scratch directory must be absolute'
work=$(mktemp -d)
partial=''
cleanup() { rm -rf -- "$work"; if [[ -n $partial ]]; then rm -f -- "$partial"; fi; }
trap cleanup EXIT
trap 'exit 130' INT TERM HUP
mkdir "$work/set"
cd "$work/set"

# Both inventories and pg_dump use the same exported MVCC snapshot.
inventory_sql="COPY (SELECT tenant_id,id,storage_key,byte_size,mime_type FROM public.documents WHERE deleted_at IS NULL AND status <> 'deleted' ORDER BY tenant_id,id) TO STDOUT"
snapshot_sql() {
  psql -Xqw -v ON_ERROR_STOP=1 <<SQL
BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
SET LOCAL row_security=off;
SELECT EXISTS (SELECT FROM public.documents WHERE deleted_at IS NULL AND
  (status IN ('extracting','chunking','embedding','deleting') OR error_code IN ('UPLOAD_INCOMPLETE','DELETE_FAILED'))) AS unresolved \gset
\if :unresolved
  SELECT 1/0; -- Stop: settle interrupted operations before taking a recovery point.
\endif
SELECT pg_export_snapshot() AS snapshot \gset
\setenv RAG_SNAPSHOT :snapshot
\o inventory.tsv
$inventory_sql;
\o
\! pg_dump --no-password --format=custom --snapshot="\$RAG_SNAPSHOT" --file=db.partial && mv db.partial database.dump
COMMIT;
SQL
  [[ -s database.dump ]] || fail 'pg_dump did not complete'
}
s3() {
  local args=(--no-cli-pager --region "${S3_REGION:?}")
  if [[ -n ${S3_ENDPOINT:-} ]]; then
    [[ $S3_ENDPOINT == https://* ]] || fail 'S3 endpoint requires HTTPS'
    args+=(--endpoint-url "$S3_ENDPOINT")
  fi
  aws "${args[@]}" s3api "$@"
}
private_bucket() {
  local bucket=$1 flag
  [[ $(s3 get-bucket-versioning --bucket "$bucket" --query Status --output text) == Enabled ]] || fail 'versioning required'
  for flag in BlockPublicAcls IgnorePublicAcls BlockPublicPolicy RestrictPublicBuckets; do
    [[ $(s3 get-public-access-block --bucket "$bucket" --query "PublicAccessBlockConfiguration.$flag" --output text) == True ]] || fail 'Block Public Access required'
  done
}
# Inventory fields come from the DB. Reject noncanonical paths before filesystem access.
check_entry() {
  local uuid='^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
  [[ $tenant =~ $uuid && $doc =~ $uuid && $size =~ ^[0-9]+$ && $mime =~ ^[a-zA-Z0-9.+-]+/[a-zA-Z0-9.+-]+$ ]] || fail 'invalid document metadata'
  local expected="$tenant/$doc"
  [[ $driver == local ]] || expected="tenants/$tenant/documents/$doc"
  [[ $key == "$expected" ]] || fail 'storage key does not match tenant and document'
}
objects() {
  local operation=$1 tenant doc key size mime file version saved
  while IFS=$'\t' read -r tenant doc key size mime; do
    check_entry
    file="objects/$key"
    if [[ $operation == capture ]]; then
      mkdir -p -- "$(dirname "$file")"
      if [[ $driver == local ]]; then
        [[ $(realpath -e -- "$root/$key") == "$root/$key" && -f $root/$key ]] || fail 'missing or indirect document'
        cp -- "$root/$key" "$file"
      else
        version=$(s3 head-object --bucket "$S3_BUCKET" --key "$key" --query VersionId --output text)
        [[ -n $version && $version != None && $version != null ]] || fail 'missing immutable object version'
        s3 get-object --bucket "$S3_BUCKET" --key "$key" --version-id "$version" "$file" >/dev/null
        printf '%s\t%s\n' "$key" "$version" >> versions.tsv
      fi
    fi
    [[ -f $file && ! -L $file && $(stat -c %s "$file") == "$size" ]] || fail 'missing document or byte count mismatch'
    if [[ $operation == recover ]]; then
      if [[ $driver == local ]]; then
        mkdir -p -- "$(dirname "$root/$key")"
        cp -- "$file" "$root/$key"
        cmp -s -- "$file" "$root/$key" || fail 'restored bytes differ'
      else
        saved=$(s3 put-object --bucket "$S3_BUCKET" --key "$key" --body "$file" --content-type "$mime" --if-none-match '*' --query VersionId --output text)
        [[ -n $saved && $saved != None && $saved != null ]] || fail 'destination did not version object'
        s3 get-object --bucket "$S3_BUCKET" --key "$key" --version-id "$saved" "$work/readback" >/dev/null
        cmp -s -- "$file" "$work/readback" || fail 'restored object differs'
      fi
    fi
  done < inventory.tsv
}

if [[ $mode == backup ]]; then
  [[ ${PGDATABASE:-} =~ ^[a-zA-Z0-9_][a-zA-Z0-9_-]*$ && ${RECOVERY_QUIESCED:-} == yes ]] || fail 'supply a plain database name and confirm all writers drained'
  [[ ${BACKUP_RECIPIENT:-} =~ ^[0-9A-F]{40}$ && ! -e $archive ]] || fail 'recipient fingerprint and new archive pathname required'
  driver=${STORAGE_DRIVER:-local}
  case $driver in
    local) [[ ${LOCAL_STORAGE_PATH:-} == /* ]] || fail 'storage path must be absolute'; root=$(realpath -e -- "${LOCAL_STORAGE_PATH:?}"); [[ -d $root && $archive != "$root"/* && $work != "$root"/* ]] || fail 'storage must be separate from scratch and archive' ;;
    s3) private_bucket "${S3_BUCKET:?}"; printf '%s\n' "$S3_BUCKET" > source-bucket ;;
    *) fail 'unknown storage driver' ;;
  esac
  stage=snapshot
  snapshot_sql
  pg_restore --list database.dump >/dev/null
  printf '%s\n' "$driver" > driver
  printf '%s\n' "$PGDATABASE" > source-database
  mkdir objects
  : > versions.tsv
  stage=documents
  objects capture
  stage=seal
  find . -type f -print0 | sort -z | xargs -0 sha256sum > "$work/checksums"
  mv "$work/checksums" SHA256SUMS
  partial=$(mktemp -- "$(dirname "$archive")/.rag-unpublished.XXXXXXXX")
  tar -cf - . | gpg --batch --trust-model always --local-user "$BACKUP_SIGNER" --recipient "$BACKUP_RECIPIENT" --sign --encrypt > "$partial"
  # Hard link on the same filesystem: atomic publish, even concurrent runs cannot overwrite.
  ln -- "$partial" "$archive"
  echo 'Encrypted recovery set created'
  exit 0
fi

stage=authenticate
[[ -f $archive ]] || fail 'archive missing'
gpg --batch --status-fd 4 --output "$work/set.tar" --decrypt "$archive" 4>"$work/status"
awk -v signer="$BACKUP_SIGNER" '$2=="VALIDSIG" && ($3==signer || $NF==signer){sig=1} $2=="DECRYPTION_OKAY"{dec=1} END{exit !(sig && dec)}' "$work/status" || fail 'archive encryption or trusted signature missing'
stage=validate
tar --no-same-owner --no-same-permissions -xf "$work/set.tar"
sha256sum --check --strict --status SHA256SUMS
pg_restore --list database.dump >/dev/null
driver=$(cat driver)
[[ $driver == local || $driver == s3 ]] || fail 'unknown archive format'
objects validate
if [[ $mode == verify ]]; then echo 'Archive verified'; exit 0; fi

stage=restore-preflight
[[ ${RECOVERY_ISOLATED:-} == yes ]] || fail 'confirm destination is isolated'
target=${RESTORE_DATABASE:-}
[[ $target =~ ^rag_restore_[a-z0-9_]{1,45}$ && $target != "$(cat source-database)" ]] || fail 'supply a new rag_restore_ database name'
if [[ $driver == local ]]; then
  root=${LOCAL_STORAGE_PATH:?}
  [[ $root == /* && ! -e $root && ! -L $root ]] || fail 'local destination must be a new absolute directory'
else
  [[ ${S3_BUCKET:-} == rag-restore-* && $S3_BUCKET != "$(cat source-bucket)" ]] || fail 'use a separate isolated restore bucket'
  private_bucket "$S3_BUCKET"
  [[ $(s3 list-object-versions --bucket "$S3_BUCKET" --no-paginate --query '[length(Versions || `[]`),length(DeleteMarkers || `[]`)]' --output text) == $'0\t0' ]] || fail 'destination bucket must be empty, including versions and markers'
fi
# CREATE DATABASE atomically refuses any existing target; never use --clean or --create on pg_restore.
createdb --no-password --template=template0 -- "$target"
stage=restore-documents
if [[ $driver == local ]]; then mkdir -m 700 -- "$root"; fi
objects recover
stage=restore-database
pg_restore --no-password --single-transaction --exit-on-error --dbname="$target" database.dump
PGOPTIONS='-c row_security=off' psql -Xqw -v ON_ERROR_STOP=1 -d "$target" -c "$inventory_sql" > "$work/restored.tsv"
cmp -s inventory.tsv "$work/restored.tsv" || fail 'database/document inventory mismatch'
echo 'Restored isolated database and documents; keep application offline until validation'
