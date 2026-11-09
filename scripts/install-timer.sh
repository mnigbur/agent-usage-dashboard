#!/usr/bin/env bash
# Installs a systemd user timer that imports new session data every 15 minutes.
set -euo pipefail
repo="$(cd "$(dirname "$0")/.." && pwd)"
bun_path="$(command -v bun)"
unit_dir="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
mkdir -p "$unit_dir"
sed -e "s|@REPO@|$repo|g" -e "s|@BUN@|$bun_path|g" "$repo/deploy/agent-usage-dashboard-import.service" > "$unit_dir/agent-usage-dashboard-import.service"
cp "$repo/deploy/agent-usage-dashboard-import.timer" "$unit_dir/agent-usage-dashboard-import.timer"
systemctl --user daemon-reload
systemctl --user enable --now agent-usage-dashboard-import.timer
systemctl --user list-timers agent-usage-dashboard-import.timer --no-pager
