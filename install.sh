#!/usr/bin/env bash
# Per-user installation. Never evaluate stored settings as shell commands.
set -euo pipefail
umask 077
export LC_ALL=C GIT_TERMINAL_PROMPT=0
die() {
  printf 'Nook: %s\n' "$*" >&2
  exit 1
}
say() { printf '%s\n' "$*"; }
mode=${1:-install}
case "$mode" in
  -h | --help)
    cat <<'HELP'
./install.sh           Install Nook or verify the existing installation
./install.sh --adopt   Migrate this checkout's existing Compose deployment
nookctl update         Install the official main branch and its pinned Web build
nookctl uninstall      Confirm removal of the service and CLI, keeping your data

Provide NOOK_ORIGIN and NOOK_LOGIN or enter them when prompted.
Use NOOK_PROXY=https only behind your own authenticated HTTPS proxy.
Optional on first install: NOOK_ROOT, NOOK_CONTAINER and NOOK_PORT.
HELP
    exit
    ;;
  install | --adopt | --update | --upgrade) (($# <= 1)) || die "Run ./install.sh --help" ;;
  --uninstall) [[ $# == 1 || ($# == 2 && $2 == --confirm) ]] || die "Use nookctl uninstall" ;;
  *) die "Run ./install.sh --help" ;;
esac

[[ $(uname -s) == Linux && $HOME == /* ]] || die "Use a Linux account with a home directory."
for tool in bash docker flock realpath mktemp stat install awk; do
  command -v "$tool" >/dev/null || die "Install $tool first."
done
if [[ $mode != --uninstall ]]; then
  command -v git >/dev/null || die "Install Git."
  command -v tar >/dev/null || die "Install tar."
fi
endpoint=${DOCKER_HOST:-}
if [[ ! $endpoint || ${DOCKER_CONTEXT:-} ]]; then
  endpoint=$(docker context inspect --format '{{.Endpoints.docker.Host}}')
fi
[[ $endpoint == unix://* ]] || die "Use a local Docker engine."
docker info --format '{{.ServerVersion}}' >/dev/null || die "Check Docker access."

repo=$(cd "$(dirname "$0")" && pwd -P)
cfg=$HOME/.config/nook-server
bin=$HOME/.local/bin/nookctl
active=$cfg/current
mkdir -p "$cfg" "$HOME/.local/bin"
[[ -O $cfg && -d $cfg && ! -L $cfg && $(stat -c %a "$cfg") == 700 ]] \
  || die "Use a private settings directory owned by this account (mode 700)."
upstream=https://github.com/win-plutostudio-nook
if [[ $mode == --update ]]; then
  [[ -f $active/state ]] || die "No managed installation."
  checkout=$(mktemp -d "$cfg/source.XXXXXXXX")
  trap 'rm -rf -- "$checkout"' EXIT
  say "Checking Nook Server main…"
  git clone --quiet --single-branch --branch main "$upstream/nook-server.git" "$checkout"
  mapfile -t prior <"$active/state"
  [[ ${prior[8]:-} =~ ^[0-9a-f]{40}$ ]] || die "Invalid installation revision."
  git -C "$checkout" merge-base --is-ancestor "${prior[8]}" HEAD \
    || die "Update would not fast-forward the installed release."
  "$checkout/install.sh" --upgrade
  exit
fi
exec 9>"$cfg/lock"
flock -n 9 || die "Another Nook installation operation is in progress."

# A release contains two executables and a fixed list of values, never secrets.
previous=
retained=$cfg/retained
state=
if [[ -L $active ]]; then
  previous=$(readlink "$active")
  [[ $previous =~ ^release\.[[:alnum:]]{8}$ && ! -L $cfg/$previous && -f $active/state ]] \
    || die "Unexpected installation link."
  state=$active/state
elif [[ -e $active ]]; then
  die "Unexpected current installation."
elif [[ -f $retained ]]; then
  state=$retained
fi
uid=$(id -u):$(id -g)
old=
installed=
name=${NOOK_CONTAINER:-nook-server}
root=${NOOK_ROOT:-$HOME/.local/share/nook-server}
port=${NOOK_PORT:-18082}
origin=${NOOK_ORIGIN:-}
login=${NOOK_LOGIN:-}
proxy=${NOOK_PROXY:-}
if [[ $state ]]; then
  mapfile -t saved <"$state"
  [[ ${#saved[@]} == 9 && ${saved[7]} == "$uid" ]] || die "Invalid settings or changed account."
  name=${saved[0]}
  if [[ $previous ]]; then old=${saved[1]}; fi
  root=${saved[2]}
  origin=${saved[3]}
  login=${saved[4]}
  proxy=${saved[5]}
  port=${saved[6]}
  installed=${saved[8]}
  # An empty ID marks an initialized workspace that has never started.
  if [[ $state == "$retained" && ! ${saved[1]} ]]; then
    origin=${NOOK_ORIGIN-$origin}
    login=${NOOK_LOGIN-$login}
    proxy=${NOOK_PROXY-$proxy}
    port=${NOOK_PORT-$port}
  fi
  [[ $installed =~ ^[0-9a-f]{40}$ ]] || die "Invalid installation revision."
  [[ $mode != --adopt ]] || die "This installation is already registered."
fi
if [[ $mode == --uninstall || $mode == --upgrade ]]; then
  [[ $previous ]] || die "No managed installation."
fi
[[ $name =~ ^[a-zA-Z0-9][a-zA-Z0-9_-]*$ && $port =~ ^[1-9][0-9]{0,4}$ && $port -ge 1024 && $port -lt 65536 ]] \
  || die "Invalid container name or loopback port."
[[ $root == /* && $root != / && $root != *[[:cntrl:],]* && $(realpath -m "$root") == "$root" ]] \
  || die "Use a canonical, absolute storage path without symlinks or commas."
[[ $root != "$repo" && $root != "$repo/"* && $root != "$cfg" && $root != "$cfg/"* ]] \
  || die "Keep data outside the checkout and manager directories."
lookup() { docker container ls -a --no-trunc --filter "name=^/$name$" --format '{{.ID}}'; }
inspect() { docker container inspect --format "$1" "$old"; }
mount_path() {
  inspect "{{range .Mounts}}{{if eq .Destination \"$1\"}}{{.Type}}:{{.Source}}:{{.RW}}{{end}}{{end}}"
}
check_identity() {
  local live
  live=$(lookup)
  [[ $old =~ ^[0-9a-f]{64}$ && $live == "$old" ]] || die "Container identity changed."
  [[ $(inspect '{{.Config.User}} {{.HostConfig.NetworkMode}}') == "$uid host" &&
  $(mount_path /data) == "bind:$root/data:true" &&
  $(mount_path /keys) == "bind:$root/keys:true" ]] || die "Container ownership or mounts changed."
  if [[ $mode == --adopt ]]; then
    [[ $(inspect '{{.State.Running}}') == true &&
    $(inspect '{{index .Config.Labels "com.docker.compose.service"}}') == nook &&
    $(inspect '{{index .Config.Labels "com.docker.compose.project.config_files"}}') == "$repo/compose.yaml" &&
    $(mount_path /web) == bind:*:false ]] || die "Expected the original Compose checkout and a read-only Web mount."
  else
    [[ $(inspect '{{index .Config.Labels "app.nook.managed"}}') == "$installed" ]] \
      || die "Unrecognized container."
  fi
}
live=$(lookup)
if [[ $mode == --adopt ]]; then
  [[ $live && $name == nook-server && $port == 18082 ]] || die "Expected a running default Nook Compose service."
  old=$live
  check_identity
  vars=$(inspect '{{range .Config.Env}}{{println .}}{{end}}')
  origin='' login='' proxy=''
  while IFS= read -r line; do
    case "$line" in
      NOOK_ORIGIN=*) origin=${line#*=} ;;
      NOOK_LOGIN=*) login=${line#*=} ;;
      NOOK_PROXY=*) proxy=${line#*=} ;;
    esac
  done <<<"$vars"
  unset vars
elif [[ $previous ]]; then
  check_identity
elif [[ $live ]]; then
  die "Container already exists. For the original Compose deployment use ./install.sh --adopt."
fi
for field in ROOT CONTAINER ORIGIN LOGIN PROXY PORT; do
  key=NOOK_$field
  case $field in
    ROOT) expected=$root ;; CONTAINER) expected=$name ;; ORIGIN) expected=$origin ;;
    LOGIN) expected=$login ;; PROXY) expected=$proxy ;; PORT) expected=$port ;;
  esac
  [[ ! -v $key || ${!key} == "$expected" ]] || die "$key differs from the installation."
done
if [[ -L $bin ]]; then
  [[ $(readlink "$bin") == "$active/nookctl" ]] || die "Another nookctl owns this path."
elif [[ -e $bin ]]; then
  # Only replace the original, unmodified standalone CLI during migration.
  [[ $mode == --adopt && -f $bin && -O $bin && $(git hash-object "$bin") == 2f1e0440a7ca43c25d05e0772a12c908309fe510 ]] \
    || die "Move the existing ~/.local/bin/nookctl aside first."
fi

if [[ ! $state && ! $old ]]; then
  if [[ ! $origin ]]; then
    read -rp 'Private HTTPS origin (including port) / HTTPS 地址: ' origin || die "Set NOOK_ORIGIN."
  fi
  if [[ ! $login && $proxy != https ]]; then
    read -rp 'Tailscale owner login / 所有者账号: ' login || die "Set NOOK_LOGIN."
  fi
fi
[[ $origin =~ ^https://([a-z0-9][a-z0-9.-]*)(:([1-9][0-9]{0,4}))?$ ]] \
  || die "Enter an HTTPS origin with a lowercase hostname and no trailing slash."
host=${BASH_REMATCH[1]}
https_port=${BASH_REMATCH[3]:-}
[[ ! $https_port || ($https_port -lt 65536 && $https_port != 443) ]] || die "Invalid or redundant HTTPS port."
if [[ $proxy == https ]]; then
  [[ ! $login && $host != *.ts.net ]] || die "Use NOOK_LOGIN with Tailscale."
else
  [[ ! $proxy && $login =~ ^[[:graph:]]+$ ]] || die "Set the exact Tailscale login."
fi

fresh=false
for dir in "$root" "$root/data" "$root/keys"; do
  if [[ -e $dir || -L $dir ]]; then
    [[ -d $dir && -O $dir && ! -L $dir && $(stat -c %a "$dir") == 700 ]] || die "Check storage ownership and mode 700."
  fi
done
if [[ ! $state && ! $old ]]; then
  shopt -s nullglob dotglob
  contents=("$root/data/"* "$root/keys/"*)
  shopt -u nullglob dotglob
  ((${#contents[@]} == 0)) || die "Storage is not empty. Refusing to initialize it."
  mkdir -p "$root/data" "$root/keys"
  fresh=true
else
  for file in "$root/data/nook.sqlite" "$root/keys/data.key" "$root/keys/backup.key"; do
    [[ -s $file && -f $file && ! -L $file && -O $file ]] || die "Missing or invalid database or key. No initialization performed."
  done
fi
remove_release() {
  local dir=$cfg/$1
  rm -f -- "$dir/nookctl" "$dir/install.sh" "$dir/state"
  rmdir "$dir"
}
backup() {
  say "Verifying encrypted backup…"
  docker exec "$old" node nook.mjs backup >/dev/null
}
if [[ $mode == --uninstall ]]; then
  if [[ ${2:-} != --confirm ]]; then
    [[ -t 0 ]] || die "Run nookctl uninstall --confirm to remove the service and CLI."
    read -rp "Remove $name and nookctl, keeping $root? [y/N] " answer
    [[ $answer == y || $answer == Y ]] || die "Cancelled."
  fi
  backup
  check_identity
  cp --remove-destination "$active/state" "$retained"
  docker stop "$old" >/dev/null
  docker rm "$old" >/dev/null || {
    docker start "$old" >/dev/null
    die "Removal failed."
  }
  rm -f -- "$bin" "$active"
  remove_release "$previous"
  say "Removed Nook and nookctl. Kept $root and the settings for reinstall."
  exit
fi

# Verify real HTTP responses with the server's own host and owner settings.
ready() {
  docker exec "$1" node -e '
    const http = require("node:http")
    const { NOOK_ORIGIN, NOOK_LOGIN, PORT = 18082 } = process.env
    const headers = { Host: new URL(NOOK_ORIGIN).host }
    if (NOOK_LOGIN) headers["Tailscale-User-Login"] = NOOK_LOGIN
    function get(path, expected) {
      const req = http.get({host:"127.0.0.1", port:PORT, path, headers}, res => {
        res.resume()
        if (res.statusCode !== expected) process.exitCode = 1
      })
      req.setTimeout(2000, () => req.destroy())
      req.on("error", () => { process.exitCode = 1 })
    }
    get("/", 200)
    get("/api/v1/session", 401)
  '
}
finish() {
  say "Nook is ready on 127.0.0.1:$port. Run nookctl help."
  if [[ $(command -v nookctl || :) != "$bin" ]]; then
    local profile=$HOME/.profile answer shell=${SHELL:-}
    local export_line="export PATH=\"\$HOME/.local/bin:\$PATH\""
    case ${shell##*/} in
      zsh) profile=$HOME/.zprofile ;;
      bash)
        if [[ -f $HOME/.bash_profile ]]; then
          profile=$HOME/.bash_profile
        elif [[ -f $HOME/.bash_login ]]; then profile=$HOME/.bash_login; fi
        ;;
    esac
    if [[ -t 0 && $mode == install && ! -L $profile && (! -e $profile || (-f $profile && -O $profile)) ]] \
      && ! grep -Fq '.local/bin' "$profile" 2>/dev/null \
      && read -rp "Add ~/.local/bin to PATH in $profile? [y/N] " answer \
      && [[ $answer == y || $answer == Y ]]; then
      printf '\n%s\n' "$export_line" >>"$profile"
    fi
    say 'To use nookctl in this shell, run'
    say "$export_line"
    say 'Or use ~/.local/bin/nookctl directly.'
  fi
  if [[ $login ]]; then
    say "For a new Tailscale Serve route on an unused HTTPS port, run"
    say "tailscale serve --bg --https=${https_port:-443} http://127.0.0.1:$port"
  fi
}
if [[ $previous && $mode == install ]]; then
  ready "$old" || die "Existing service is not ready. Check nookctl logs."
  if [[ ! -L $bin ]]; then ln -s "$active/nookctl" "$bin"; fi
  say "Already installed. Use nookctl update to upgrade."
  finish
  exit
fi
revision=$(git -C "$repo" rev-parse HEAD)
[[ ! $(git -C "$repo" status --porcelain --untracked-files=no) ]] || die "Install from a clean checkout."
if [[ $installed ]]; then
  git -C "$repo" merge-base --is-ancestor "$installed" "$revision" || die "Cannot verify a fast-forward update."
  if [[ $previous && $revision == "$installed" ]]; then
    ready "$old" || die "Check nookctl logs."
    say "Nook is up to date."
    exit
  fi
fi
web=$(<"$repo/web.revision")
[[ $web =~ ^[a-f0-9]{40}$ ]] || die "Invalid Web revision."
work=$(mktemp -d "$cfg/build.XXXXXXXX")
release=
candidate=
stage=
switching=false
restart_old() {
  local current_name
  current_name=$(inspect '{{.Name}}') || return 1
  if [[ $current_name != "/$name" ]]; then docker rename "$old" "$name" || return 1; fi
  [[ $(lookup) == "$old" ]] || return 1
  docker start "$old" >/dev/null || return 1
  for attempt in {1..20}; do
    if ready "$old" 2>/dev/null; then return 0; fi
    sleep 0.5
  done
  return 1
}
cleanup() {
  local result=$?
  trap - EXIT INT TERM HUP
  set +e
  # The atomic current link swap is the commit point, including on signals.
  if [[ $release && $(readlink "$active") != "${release##*/}" ]]; then
    if [[ $stage && ! -L $stage/nookctl && $(readlink "$bin") == "$active/nookctl" ]]; then
      if [[ -f $stage/original ]]; then mv -Tf "$stage/original" "$bin"; else rm -f -- "$bin"; fi
    fi
    if [[ $candidate ]] && ! docker rm -f "$candidate" >/dev/null; then
      say "Cannot confirm removal of $candidate. Do not start ${old:-another container} until it is gone." >&2
    elif $switching; then
      say "Restarting previous container…"
      restart_old || say "Recovery failed. Check the previous container $old before retrying." >&2
    fi
    remove_release "${release##*/}"
  fi
  if [[ $stage ]]; then rm -rf -- "$stage"; fi
  rm -rf -- "$work"
  exit "$result"
}
trap cleanup EXIT
trap 'exit 1' HUP INT TERM
say "Building Server ${revision:0:8} and Web ${web:0:8}…"
mkdir -p "$work/build/web"
git -C "$repo" archive "$revision" Dockerfile package.json package-lock.json \
  nook.mjs store.mjs business.mjs ai.mjs agenda.mjs auth.mjs http.mjs | (
  umask 022
  tar -x -C "$work/build"
)
git init --quiet "$work/web"
git -C "$work/web" fetch --quiet --depth=1 "$upstream/nook-web.git" "$web"
git -C "$work/web" archive "$web" package.json package-lock.json index.html \
  public src tsconfig.json vite.config.ts | (
  umask 022
  tar -x -C "$work/build/web"
)
docker build --target bundled --iidfile "$work/image" "$work/build"
image=$(<"$work/image")
[[ $image =~ ^sha256:[0-9a-f]{64}$ ]] || die "Invalid Docker build result."
# The tmpfs flags are a single Docker argument.
options=(--user "$uid" --read-only --cap-drop ALL --security-opt no-new-privileges
  --tmpfs "/tmp:noexec,nosuid,size=64m"
  --mount "type=bind,src=$root/data,dst=/data"
  --mount "type=bind,src=$root/keys,dst=/keys")
release=$(mktemp -d "$cfg/release.XXXXXXXX")
install -m 700 "$repo/nookctl" "$repo/install.sh" "$release/"
ln -s "${release##*/}" "$work/current"
if [[ ! -L $bin ]]; then
  stage=$(mktemp -d "$HOME/.local/bin/.nook.XXXXXXXX")
  ln -s "$active/nookctl" "$stage/nookctl"
  if [[ -f $bin ]]; then cp -p "$bin" "$stage/original"; fi
fi
save_state() {
  printf '%s\n' "$name" "$1" "$root" "$origin" "$login" "$proxy" "$port" "$uid" "$revision" >"$2"
}

# Refuse replacements between the initial checks and the switchover.
if [[ $old ]]; then
  check_identity
  backup
  check_identity
  switching=true
  docker stop "$old" >/dev/null
  docker rename "$old" "$name.previous.${old:0:12}"
else
  live=$(lookup)
  [[ ! $live ]] || die "Container name is now in use."
  if $fresh; then
    docker run --rm --network none "${options[@]}" "$image" init >/dev/null
    # A failed first start can be retried without initializing again.
    save_state '' "$retained"
  fi
fi

candidate=$(docker create --name "$name" --label "app.nook.managed=$revision" \
  --init --network host --restart unless-stopped "${options[@]}" \
  -e "NOOK_ORIGIN=$origin" -e "NOOK_LOGIN=$login" -e "NOOK_PROXY=$proxy" \
  -e "PORT=$port" "$image" serve)
docker start "$candidate" >/dev/null
for attempt in {1..20}; do
  if docker logs "$candidate" 2>/dev/null | grep -Fxq 'Nook ready on loopback' \
    && ready "$candidate" 2>/dev/null; then break; fi
  ((attempt < 20)) || die "New server did not pass the local Web and API checks."
  sleep 0.5
done
save_state "$candidate" "$release/state"
if [[ $stage ]]; then mv -Tf "$stage/nookctl" "$bin"; fi
mv -Tf "$work/current" "$active"
if [[ $old ]]; then docker rm "$old" >/dev/null; fi
if [[ $previous ]]; then remove_release "$previous"; fi
rm -f -- "$retained"
finish
