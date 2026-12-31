#!/bin/sh
set -eu
umask 022
[ "$(id -u)" = 0 ] || { echo 'Run with sudo sh scripts/service.sh <action>' >&2; exit 1; }
base=/opt/nginx-monitor
unit=/etc/systemd/system/nginx-monitor.service
config=/etc/nginx-monitor/monitor.env
action=${1:-}
case "$action" in
  install|update|rollback|uninstall) ;;
  *) exit 2 ;;
esac
if [ -f "$unit" ] && ! grep -qx '# managed by nginx-monitor installer' "$unit"; then
  echo 'Refusing to replace an unmanaged service' >&2
  exit 1
fi
if [ "$action" = uninstall ]; then
  [ -f "$unit" ] || exit 0
  systemctl disable --now nginx-monitor.service
  rm -f "$unit"
  systemctl daemon-reload
  echo 'Service removed. Configuration, user, state and releases retained.'
  exit 0
fi
if [ "$action" != install ]; then test -f "$unit"; fi
if [ "$action" = install ] && [ -f "$unit" ]; then echo 'Use update'; exit 1; fi
if ! id nginx-monitor >/dev/null 2>&1; then
  useradd --system --no-create-home --home-dir /var/lib/nginx-monitor --shell /usr/sbin/nologin nginx-monitor
fi
install -d -m 0755 "$base" "$base/releases" /etc/nginx-monitor
if [ ! -f "$config" ]; then install -m 0600 .env "$config"; fi
old=$(readlink "$base/current" || true)
if [ "$action" = rollback ]; then
  next=$(readlink "$base/previous")
else
  node_bin=$(command -v node) || { echo 'Node 22+ is required in the installation PATH' >&2; exit 1; }
  case "$node_bin" in
    *[!a-zA-Z0-9_./-]*) echo 'Use a system Node path without special characters' >&2; exit 1 ;;
  esac
  "$node_bin" -e "if (parseInt(process.versions.node) < 22) process.exit(1)"
  next=$(mktemp -d "$base/releases/build.XXXXXXXX")
  chmod 0755 "$next"
  cp nginx-monitor.js package.json package-lock.json "$next/"
  cp -R src "$next/"
  sed "s|ExecStart=/usr/bin/node |ExecStart=$node_bin |" examples/nginx-monitor.service > "$next/unit"
  (cd "$next" && npm ci --omit=dev --ignore-scripts && "$node_bin" --check nginx-monitor.js)
fi
test -f "$next/unit"
switch_release() {
  ln -sfn "$1" "$base/current.next"
  mv -Tf "$base/current.next" "$base/current"
  {
    echo '# managed by nginx-monitor installer'
    sed -e 's|/opt/nginx-monitor/.env|/etc/nginx-monitor/monitor.env|' \
      -e 's|/opt/nginx-monitor/nginx-monitor.js|/opt/nginx-monitor/current/nginx-monitor.js|' "$1/unit"
  } > "$unit"
  systemctl daemon-reload
}
switch_release "$next"
systemctl enable nginx-monitor.service
if systemctl restart nginx-monitor.service && sleep 3 && systemctl is-active --quiet nginx-monitor.service; then
  if [ -n "$old" ]; then ln -sfn "$old" "$base/previous"; fi
else
  systemctl status nginx-monitor.service --no-pager --lines=0 || true
  if [ -n "$old" ]; then
    switch_release "$old"
    systemctl restart nginx-monitor.service
  else
    systemctl disable --now nginx-monitor.service
  fi
  exit 1
fi
