#!/usr/bin/env bash
# Installs a systemd user service that runs the dashboard server from login on.
set -euo pipefail
repo="$(cd "$(dirname "$0")/.." && pwd)"
bun_path="$(command -v bun)"
unit_dir="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
unit=agent-usage-dashboard-server.service
mkdir -p "$unit_dir"
sed -e "s|@REPO@|$repo|g" -e "s|@BUN@|$bun_path|g" "$repo/deploy/$unit" > "$unit_dir/$unit"
systemctl --user daemon-reload
systemctl --user enable "$unit"
systemctl --user restart "$unit"
systemctl --user status "$unit" --no-pager --lines=0
