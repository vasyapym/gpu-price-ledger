#!/bin/sh
# tick.sh /ABSOLUTE/PRIVATE/worker.env (main is parsed whole first, so this file may be fast-forwarded while it runs)
set -eu; umask 077; export GIT_TERMINAL_PROMPT=0
say() { printf '%s tick %s\n' "$(/bin/date -u +%FT%TZ)" "$*"; }
forward() {
  [ "$(git -C "$1" symbolic-ref --short HEAD)" = main ] && [ -z "$(git -C "$1" status --porcelain)" ] &&
    git -C "$1" fetch --quiet origin && git -C "$1" merge --quiet --ff-only origin/main
}
update() {
  { forward "$repo" && [ "$(git rev-parse HEAD)" = "$(git rev-parse origin/main)" ]; } || { say 'refused: code clone edited, unpushed, diverged or unreachable'; return 75; }
  forward "$portfolio" || say 'portfolio clone not forwarded; the sheet may be late'
  if cmp -s package-lock.json node_modules/.tick-lock; then return 0; fi
  npm ci --no-audit --no-fund || { say 'dependency install failed'; return 75; }
  cp package-lock.json node_modules/.tick-lock
}
main() {
  env_file=${1:?absolute env file required}; repo=$(cd "$(dirname "$0")/.." && pwd -P); portfolio=$(dirname "$repo")/vasyapym.io; cd "$repo"
  if [ "${2:-}" = update ]; then update; return; fi
  say start; rc=0
  node scripts/host-lock.ts /bin/sh "$repo/ops/tick.sh" "$env_file" update || rc=$?
  if [ "$rc" -eq 0 ]; then set -a; . "$env_file"; set +a; node --import tsx scripts/daily.ts tick || rc=$?; fi
  say "exit=$rc head=$(git rev-parse --short HEAD)"; return "$rc"
}
main "$@"; exit
