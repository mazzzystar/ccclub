#!/bin/sh
# One background sync. The LaunchAgent and the Claude Code hook run the copy of
# this file in ~/.ccclub/runtime/<version>/, which src/runtime.ts puts there
# together with the bundle it starts and the path of the Node that installed
# it. They used to run `npx ccclub@<version>`, which spends two CPU-seconds and
# a registry request before ccclub gets a say, and waits over a minute when the
# registry does not answer.
#
# Any failure to get a sync started exits non-zero: the caller then falls back
# to npx.
dir=${0%/*}

# Five minutes have not passed since the last sync: skip without starting Node.
# The same rule as THROTTLE_MS in src/commands/sync.ts, which has the last word.
# A failed sync leaves 0 here. A time in the future is a clock that was set
# back, and must not silence every sync until it comes round again.
last=
{ read -r last < "${dir%/*/*}/last-sync-time"; } 2>/dev/null
case $last in
  *[!0-9]* | 0* | ????????????????*) ;;
  ????*)
    age=$(($(date +%s) - ${last%???}))
    [ "$age" -ge 0 ] && [ "$age" -lt 300 ] && exit 0
    ;;
esac

[ -f "$dir/ccclub.mjs" ] || exit 127

node=
{ read -r node < "$dir/node-path"; } 2>/dev/null
if [ ! -x "$node" ]; then
  # That Node is gone: version managers delete the old one on upgrade, and
  # launchd runs this with a PATH as old as the plist. Look where they put the
  # next one. The sync it starts records where that is.
  node=
  for candidate in \
    "$(command -v node)" \
    /opt/homebrew/bin/node \
    /usr/local/bin/node \
    "${NVM_DIR:-$HOME/.nvm}"/versions/node/*/bin/node \
    "$HOME"/.local/share/fnm/node-versions/*/installation/bin/node \
    "$HOME/Library/Application Support/fnm/node-versions"/*/installation/bin/node \
    "$HOME"/.volta/tools/image/node/*/bin/node \
    "$HOME"/.asdf/installs/nodejs/*/bin/node \
    "$HOME"/.local/share/mise/installs/node/*/bin/node
  do
    [ -x "$candidate" ] || continue
    "$candidate" -e 'process.exit(parseInt(process.versions.node, 10) < 18 ? 1 : 0)' 2>/dev/null || continue
    node=$candidate
    break
  done
  [ -n "$node" ] || exit 127
fi

exec "$node" "$dir/ccclub.mjs"
