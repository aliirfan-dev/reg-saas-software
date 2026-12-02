#!/usr/bin/env bash
# Test-only AWS CLI double for the isolated recovery drill.
set -eu
[[ $1 == --no-cli-pager && $2 == --region && $3 == us-east-1 && $4 == s3api ]]
op=$5
shift 5
declare -A opt
dest=''
while (($#)); do
  case "$1" in
    --no-paginate) shift ;;
    --*) opt["$1"]=$2; shift 2 ;;
    *) dest=$1; shift ;;
  esac
done
bucket=${opt[--bucket]}
[[ $bucket == fixture-source || $bucket == rag-restore-fixture ]]
root=/drill/mock-s3
case "$op" in
  get-bucket-versioning) echo Enabled ;;
  get-public-access-block) echo True ;;
  list-object-versions) printf '0\t0\n' ;;
  head-object) [[ $bucket == fixture-source ]]; echo source-version ;;
  get-object)
    if [[ $bucket == fixture-source ]]; then
      [[ ${opt[--version-id]} == source-version ]]
      cp "$root/source" "$dest"
    else
      [[ ${opt[--version-id]} == restored-version ]]
      cp "$root/restored" "$dest"
    fi ;;
  put-object)
    [[ $bucket == rag-restore-fixture && ${opt[--if-none-match]} == '*' && ${opt[--content-type]} == text/plain ]]
    # Atomic create simulates a competing writer after the empty-bucket preflight.
    set -o noclobber
    cat "${opt[--body]}" > "$root/restored"
    echo restored-version ;;
  *) exit 2 ;;
esac
