#!/usr/bin/env bash
set -euo pipefail

repo=$(cd -- "$(dirname -- "$0")/../.." && pwd)
archive=$1
test_dir=$(mktemp -d)
trap 'rm -rf -- "$test_dir"' EXIT

mkdir "$test_dir/app" "$test_dir/tmp"
tar -xzf "$archive" -C "$test_dir/app" --strip-components=1
export APO_IDE_EXE="$test_dir/app/apotheosys"
export TMPDIR="$test_dir/tmp"
test -x "$APO_IDE_EXE"

runner=(env ELECTRON_RUN_AS_NODE=1 "$APO_IDE_EXE" "$repo/test/integration/run.js" --builtin)
if [[ $(id -u) == 0 ]]; then
  runner+=(--no-sandbox)
fi
if command -v dbus-run-session > /dev/null; then
  runner=(dbus-run-session -- "${runner[@]}")
fi
if [[ -z ${DISPLAY:-} && -z ${WAYLAND_DISPLAY:-} ]]; then
  if ! command -v xvfb-run > /dev/null; then
    echo 'O teste gráfico do pacote Linux precisa de uma sessão gráfica ou do xvfb-run.' >&2
    exit 1
  fi
  runner=(xvfb-run -a "${runner[@]}")
fi
"${runner[@]}"
