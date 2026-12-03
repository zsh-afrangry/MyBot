#!/bin/bash
# Root-owned bounded sudo entry point. Install outside user-writable directories.
set -eu
PATH=/usr/sbin:/usr/bin:/sbin:/bin
export PATH
fail() { printf '%s\n' 'kurumi-admin-helper: invalid or forbidden arguments' >&2; exit 2; }
valid_unit() {
  [[ "$1" =~ ^[a-zA-Z0-9@_.-]{1,128}\.service$ ]] || fail
  case "$1" in -*|.*|*..*) fail ;; esac
  [[ ! "$1" =~ ^(sshd|ssh|systemd-.*|dbus|NetworkManager|polkit|sudo)(@[^.]*)?\.service$ ]] || fail
}
valid_packages() {
  [[ "$#" -ge 1 && "$#" -le 16 ]] || fail
  for pkg in "$@"; do
    [[ "$pkg" =~ ^[a-z0-9][a-z0-9+.-]{0,127}$ ]] || fail
    case "$pkg" in *+|*-) fail ;; esac
  done
}
[[ "$#" -ge 1 ]] || fail
subcommand=$1
shift
case "$subcommand" in
  service)
    [[ "$#" -eq 2 ]] || fail
    case "$1" in status|start|stop|restart) ;; *) fail ;; esac
    valid_unit "$2"
    if [[ "$1" == status ]]; then
      exec /usr/bin/systemctl show -- "$2"
    fi
    exec /usr/bin/systemctl "$1" -- "$2"
    ;;
  apt-update)
    [[ "$#" -eq 0 ]] || fail
    export DEBIAN_FRONTEND=noninteractive
    exec /usr/bin/apt-get update
    ;;
  apt-install|apt-remove)
    valid_packages "$@"
    export DEBIAN_FRONTEND=noninteractive
    if [[ "$subcommand" == apt-install ]]; then
      exec /usr/bin/apt-get install -y --no-install-recommends -- "$@"
    fi
    for pkg in "$@"; do
      case "$pkg" in systemd|sudo|openssh-server|openssh-client|libc6|apt|dpkg|bash|coreutils|network-manager|tailscale|nodejs) fail ;; esac
    done
    exec /usr/bin/apt-get remove -y -- "$@"
    ;;
  dpkg-install)
    [[ "$#" -eq 1 && "$1" == /*.deb ]] || fail
    realPath=$(/usr/bin/realpath -e -- "$1") || fail
    [[ -f "$realPath" && "$realPath" == *.deb ]] || fail
    case "$realPath" in /home/afrangry/下载/*|/home/afrangry/kurumi-space/*|/tmp/*) ;; *) fail ;; esac
    [[ "$(/usr/bin/stat -c %u -- "$realPath")" == "${SUDO_UID:-$(/usr/bin/id -u)}" ]] || fail
    [[ "$(/usr/bin/stat -c %h -- "$realPath")" == 1 ]] || fail
    export DEBIAN_FRONTEND=noninteractive
    exec /usr/bin/apt-get install -y -- "$realPath"
    ;;
  *) fail ;;
esac
