#!/bin/sh
# All paths are passed as arguments by the trusted main process, never shell code.
set -eu
old_pid=$1 target=$2 staged=$3 backup=$4 opener=$5
models='Contents/Resources/model-cache'

rollback() {
  [ -d "$target/$models" ] && [ -d "$backup" ] && /bin/mv "$target/$models" "$backup/$models" || true
  [ -d "$target" ] && /bin/mv "$target" "$staged" || true
  [ -d "$backup" ] && /bin/mv "$backup" "$target" || true
  "$opener" -n "$target" || true
  exit 1
}

attempt=0
while kill -0 "$old_pid" 2>/dev/null; do
  attempt=$((attempt + 1))
  [ "$attempt" -gt 120 ] && { echo 'KeepVocab did not quit. The existing app has been left in place.'; exit 1; }
  sleep 1
done
[ -d "$target" ] && [ -d "$staged" ] && [ ! -e "$backup" ] || { echo 'Invalid replacement paths. The existing app has been left in place.'; exit 1; }

/bin/mv "$target" "$backup" || { "$opener" -n "$target" || true; exit 1; }
/bin/mv "$staged" "$target" || rollback
if [ -d "$backup/$models" ]; then /bin/mv "$backup/$models" "$target/$models" || rollback; fi
"$opener" -n "$target" || rollback
echo 'Updated and reopened KeepVocab. Previous app retained for recovery.'
