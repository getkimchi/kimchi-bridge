#!/usr/bin/env bash
set -euo pipefail

# Native plugin management for the package in Kimchi's release. No inference settings.
umask 077
# The plugin the package registers with each client.
plugin=kimchi-work
prefix=${KIMCHI_BRIDGE_PREFIX:-"$HOME/.local/share/kimchi-bridge"}
bin_dir=${KIMCHI_BRIDGE_BIN_DIR:-"$HOME/.local/bin"}
action=${1:-install}
client=${2:-both}
requested=${3:-}
fail() { printf '%s\n' "$*" >&2; exit 1; }
case "$action" in install|update|uninstall|status|install-code) ;; *) fail 'Usage: install.sh install|update|uninstall|status|install-code claude|codex|omp|all [vVERSION]' ;; esac
# "both" stays accepted as an alias of "all": every released kimchi passes it as its default.
case "$client" in claude|codex|omp|all|both) ;; *) fail 'Choose claude, codex, omp or all.' ;; esac
case "$prefix:$bin_dir" in /*:/*) ;; *) fail 'Install and binary directories must be absolute.' ;; esac
# Releases are vMAJOR.MINOR.PATCH with an optional -rc.N suffix.
valid_version() {
  local core="${1#v}" rc=0
  [[ "v$core" == "$1" ]] || return 1
  case "$core" in *-rc.*) rc="${core#*-rc.}"; core="${core%%-rc.*}" ;; esac
  case "$core" in .*|*.|*..*|*.*.*.*|*[!0123456789.]*) return 1 ;; *.*.*) ;; *) return 1 ;; esac
  case "$rc" in ""|*[!0123456789]*) return 1 ;; esac
}
clients=()
if [[ "$action" != install-code ]]; then
  [[ "$client" == codex || "$client" == omp ]] || clients+=(claude)
  [[ "$client" == claude || "$client" == omp ]] || clients+=(codex)
  [[ "$client" == claude || "$client" == codex ]] || clients+=(omp)
fi

if [[ "$action" == status ]]; then
  for cli in "${clients[@]}"; do
    if [[ -f "$prefix/installed/$cli" ]]; then printf '%s: %s\n' "$cli" "$(cat "$prefix/installed/$cli")"; else printf '%s: not installed\n' "$cli"; fi
  done
  [[ ! -f "$prefix/installed/code" ]] || printf 'code: %s\n' "$(cat "$prefix/installed/code")"
  [[ ! -x "$bin_dir/kimchi-bridge" ]] || "$bin_dir/kimchi-bridge" status
  exit 0
fi
# A selected client that is not installed is skipped with a warning instead of failing the whole
# install, so a host with only one of them still gets the bridge — an omp-only host gets the
# gateway wiring. An install with none of them has nothing to wire, so it stays an error.
present=()
if [[ "$action" != install-code ]]; then
  if [[ "$action" == uninstall ]]; then
    for cli in "${clients[@]}"; do
      # Uninstalling skips a client the plugins were never added to; omp's extension is removed
      # through the bridge binary itself, so omp on PATH is never required for it.
      [[ "$cli" == omp ]] && continue
      [[ ! -f "$prefix/installed/$cli" && ! -f "$prefix/installed/$cli.cleanup" ]] && continue
      command -v "$cli" >/dev/null || fail "Install official $cli first."
    done
  else
    for cli in "${clients[@]}"; do
      if command -v "$cli" >/dev/null; then present+=("$cli"); else printf 'Skipping %s: not installed.\n' "$cli" >&2; fi
    done
    [[ ${#present[@]} -gt 0 ]] || fail 'Install claude, codex or omp first.'
  fi
fi
mkdir -p "$prefix/installed" "$bin_dir"
if [[ "$action" != uninstall && ( -e "$bin_dir/kimchi-bridge" || -L "$bin_dir/kimchi-bridge" ) ]]; then
  existing=$(readlink "$bin_dir/kimchi-bridge") || fail 'Refusing to replace an unmanaged kimchi-bridge binary.'
  case "$existing" in "$prefix/releases/"*/bin/kimchi-bridge|"$prefix/bin/kimchi-bridge") ;; *) fail 'Refusing to replace an unmanaged kimchi-bridge link.' ;; esac
fi
lock="$prefix/install.lock"
# A lock whose installer is gone (killed, or the machine lost power) would block every later
# install and update, so it is replaced. A lock without a pid is held for ten minutes: its
# installer may not have written the pid yet, or it came from an earlier release.
if ! mkdir "$lock" 2>/dev/null; then
  holder=$(cat "$lock/pid" 2>/dev/null) || holder=
  if [[ -n "$holder" ]] && kill -0 "$holder" 2>/dev/null; then fail "Another installer is running ($lock)."; fi
  if [[ -z "$holder" && -z "$(find "$lock" -maxdepth 0 -mmin +10 2>/dev/null)" ]]; then fail "Another installer is running ($lock)."; fi
  rm -rf -- "$lock"
  mkdir "$lock" 2>/dev/null || fail "Another installer is running ($lock)."
fi
printf '%s\n' "$$" > "$lock/pid"
trap 'rm -rf -- "$lock"' EXIT
# A client's receipt names its registered marketplace, kimchi-bridge-<hash>, which changes only
# with the plugin wiring. Earlier releases registered kimchi-work-<hash> or kimchi-work-<version>,
# and their receipts name that version; cleanup still removes those registrations.
market_of() { if valid_version "$1"; then printf 'kimchi-work-%s' "${1//./-}"; else printf '%s' "$1"; fi; }
valid_market() {
  local name
  case "$1" in kimchi-bridge-*) name=${1#kimchi-bridge-} ;; kimchi-work-*) name=${1#kimchi-work-} ;; *) return 1 ;; esac
  case "$name" in ""|*[!0123456789abcdefghijklmnopqrstuvwxyz-]*) return 1 ;; esac
}
remove_market() {
  local cli=$1 market selector output
  market=$(market_of "$2")
  valid_market "$market" || fail 'Invalid registration receipt.'
  selector="$plugin@$market"
  if [[ "$cli" == claude ]]; then
    if output=$(claude plugin uninstall "$selector" --scope user 2>&1); then printf '%s\n' "$output"; else
      case "$output" in *"Plugin \"$selector\" not found in installed plugins"*) ;; *) printf '%s\n' "$output" >&2;return 1 ;; esac
    fi
    if output=$(claude plugin marketplace remove "$market" 2>&1); then printf '%s\n' "$output"; else
      case "$output" in *"Marketplace '$market' not found"*) ;; *) printf '%s\n' "$output" >&2;return 1 ;; esac
    fi
  else
    codex plugin remove "$selector" --json
    if output=$(codex plugin marketplace remove "$market" --json 2>&1); then printf '%s\n' "$output"; else
      case "$output" in *"marketplace \`$market\` is not configured or installed"*) ;; *) printf '%s\n' "$output" >&2;return 1 ;; esac
    fi
  fi
}

if [[ "$action" == uninstall ]]; then
  for cli in "${clients[@]}"; do
    receipt="$prefix/installed/$cli"
    # Remove the Codex shell environment that traces agent commits before the plugin goes.
    if [[ "$cli" == codex && -x "$bin_dir/kimchi-bridge" ]]; then "$bin_dir/kimchi-bridge" codex-trace off || true; fi
    for state in "$receipt.cleanup" "$receipt"; do
      [[ -f "$state" ]] || continue
      if [[ "$cli" == omp ]]; then
        # omp's extension lives in omp's own config tree; the bridge removes it, and a missing
        # binary (already uninstalled) leaves nothing to remove.
        if [[ -x "$bin_dir/kimchi-bridge" ]]; then "$bin_dir/kimchi-bridge" omp-extension remove || true; fi
      else
        remove_market "$cli" "$(cat "$state")"
      fi
      rm -- "$state"
    done
  done
  if [[ ! -f "$prefix/installed/claude" && ! -f "$prefix/installed/codex" && ! -f "$prefix/installed/omp" && -x "$bin_dir/kimchi-bridge" ]]; then "$bin_dir/kimchi-bridge" disable; fi
  printf '%s\n' 'Selected plugins removed. Reporting credentials, ledger and release files are retained.'
  exit 0
fi

script_root=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
# A standalone package, extracted by the kimchi-bridge binary, carries a marker instead of the
# bundle and skips every Kimchi-runtime gate below.
standalone=
[[ ! -f "$script_root/standalone" ]] || standalone=1
if [[ -n "$standalone" ]]; then
  [[ -f "$script_root/VERSION" && -d "$script_root/markets" ]] || fail 'The standalone package is incomplete: run the kimchi-bridge installer.'
else
  [[ -f "$script_root/VERSION" && -f "$script_root/lib/kimchi-bridge.mjs" ]] || fail 'Kimchi installs and updates the plugins: run the Kimchi installer.'
fi
version=$(cat "$script_root/VERSION")
[[ -z "$requested" || "$requested" == "$version" ]] || fail 'Requested version differs from this package.'
valid_version "$version" || fail 'Invalid package version.'
# While Kimchi is installed it runs, registers and updates the plugins; a standalone package only
# leaves its binary in place, which the plugins' stub runs once Kimchi is removed. Registering it
# too could point the hooks at a wiring Kimchi's code does not have.
if [[ -n "$standalone" && -x "$prefix/runtime" ]]; then
  printf '%s\n' "Kimchi is installed: it runs and updates the plugins. kimchi-bridge $version takes over if Kimchi is removed."
  exit 0
fi
# The plugins run on Kimchi's runtime; Kimchi's installer and updater pass its path. A
# standalone package runs the kimchi-bridge binary instead, so it needs no runtime.
runtime=
if [[ -z "$standalone" ]]; then
  runtime=${KIMCHI_BIN:-$(command -v kimchi || true)}
  [[ "$runtime" == /* && -x "$runtime" ]] || fail 'Kimchi runs the plugins: install Kimchi first.'
fi

target="$prefix/releases/$version"
mkdir -p "$prefix/releases"
if [[ ! -d "$target" ]]; then
  staged=$(mktemp -d "$prefix/releases/.install.XXXXXXXX")
  cp -R "$script_root/." "$staged/"
  # A Kimchi update can replace the package while it is copied; never keep a mixed copy.
  if [[ "$(cat "$staged/VERSION" 2>/dev/null)" != "$version" || ( -z "$standalone" && ! -f "$staged/lib/kimchi-bridge.mjs" ) ]]; then
    rm -rf -- "$staged"
    fail 'The package changed while it was copied: run the installer again.'
  fi
  mv -- "$staged" "$target"
elif [[ -z "$standalone" && ! -f "$target/lib/kimchi-bridge.mjs" ]]; then
  # The standalone binary installed this version without the bundle Kimchi's runtime runs; add
  # it before current.mjs links to it.
  staged=$(mktemp -d "$target/.lib.XXXXXXXX")
  cp "$script_root/lib/kimchi-bridge.mjs" "$staged/"
  rm -rf -- "$target/lib"
  mv -- "$staged" "$target/lib"
fi
# Every registered plugin runs this code, so link it before registering. Each link changes with
# one rename: a running hook sees the old or the new target. A harness install keeps the user's
# command on the release's stub; a standalone install points it at the binary, but never disturbs
# a link the harness owns (a removed Kimchi leaves that stub to find the binary on its own). The
# check above allowed only managed links, so a dangling one, a removed Kimchi's, is replaced.
if [[ -z "$standalone" ]]; then
  ln -s "$runtime" "$prefix/.runtime.$$"
  mv -f -- "$prefix/.runtime.$$" "$prefix/runtime"
  ln -s "$target/lib/kimchi-bridge.mjs" "$prefix/.current.$$"
  mv -f -- "$prefix/.current.$$" "$prefix/current.mjs"
  ln -s "$target/bin/kimchi-bridge" "$bin_dir/.kimchi-bridge.new.$$"
  mv -f -- "$bin_dir/.kimchi-bridge.new.$$" "$bin_dir/kimchi-bridge"
elif [[ ! -e "$bin_dir/kimchi-bridge" ]]; then
  ln -s "$prefix/bin/kimchi-bridge" "$bin_dir/.kimchi-bridge.new.$$"
  mv -f -- "$bin_dir/.kimchi-bridge.new.$$" "$bin_dir/kimchi-bridge"
fi
# Desktop setup needs the bridge executable and service, but no plugin registration or activation.
if [[ "$action" == install-code ]]; then
  cp "$target/bootstrap.sh" "$prefix/install.sh" || fail 'Package missing bootstrap.sh: reinstall the plugins.'
  chmod 700 "$prefix/install.sh"
  exit 0
fi
registered=
for cli in "${clients[@]}"; do
  # A selected client that is not installed stays skipped; it was warned about above.
  [[ " ${present[*]} " == *" $cli "* ]] || continue
  if [[ "$cli" == omp ]]; then
    # omp has no plugin marketplace: the bridge copies the extension payload into omp's own
    # extensions directory, which owns the agent-dir resolution. The receipt names the
    # payload's wiring tag, so a release that changes it re-installs the extension.
    [[ -f "$script_root/markets/omp" ]] || fail 'Package missing its market receipts: reinstall the plugins.'
    market=$(cat "$script_root/markets/omp")
    receipt="$prefix/installed/omp"
    old=
    [[ ! -f "$receipt" ]] || old=$(cat "$receipt")
    if [[ "$old" == "$market" ]]; then
      printf '%s\n' 'omp extension already installed'
    else
      if output=$("$bin_dir/kimchi-bridge" omp-extension install "$target/plugins/$plugin/omp" 2>&1); then
        [[ -z "$output" ]] || printf '%s\n' "$output"
      else
        fail "kimchi-bridge omp-extension install failed: ${output:-unknown error}"
      fi
      printf '%s\n' "$market" > "$receipt.new"
      mv -- "$receipt.new" "$receipt"
      printf '%s\n' 'omp extension installed'
      registered=1
    fi
    continue
  fi
  [[ -f "$script_root/markets/$cli" ]] || fail 'Package missing its market receipts: reinstall the plugins.'
  market=$(cat "$script_root/markets/$cli")
  valid_market "$market" || fail 'Invalid package marketplace.'
  receipt="$prefix/installed/$cli"
  old=
  [[ ! -f "$receipt" ]] || old=$(market_of "$(cat "$receipt")")
  # The same wiring needs no new registration: the plugin already runs the current code.
  if [[ "$old" == "$market" ]]; then
    printf '%s plugin already registered\n' "$cli"
  else
    if ! "$cli" plugin --help >/dev/null 2>&1; then
      detail=$("$cli" plugin --help 2>&1 | head -3 | tr '\n' ' ' || true)
      fail "$cli does not support native plugins (preflight failed: ${detail:-unknown error}). Update the official CLI."
    fi
    # Finish an interrupted cleanup before accepting a third registration.
    if [[ -f "$receipt.cleanup" ]]; then remove_market "$cli" "$(cat "$receipt.cleanup")";rm -- "$receipt.cleanup";fi
    if [[ "$cli" == claude ]]; then
      if output=$(claude plugin marketplace add "$target" --scope user 2>&1); then printf '%s\n' "$output"; else fail "claude plugin marketplace add failed: ${output:-unknown error}"; fi
      if output=$(claude plugin install "$plugin@$market" --scope user 2>&1); then printf '%s\n' "$output"; else fail "claude plugin install failed: ${output:-unknown error}"; fi
    else
      if output=$(codex plugin marketplace add "$target" --json 2>&1); then printf '%s\n' "$output"; else fail "codex plugin marketplace add failed: ${output:-unknown error}"; fi
      if output=$(codex plugin add "$plugin@$market" --json 2>&1); then printf '%s\n' "$output"; else fail "codex plugin add failed: ${output:-unknown error}"; fi
    fi
    if [[ -n "$old" ]]; then printf '%s\n' "$old" > "$receipt.cleanup.new";mv -- "$receipt.cleanup.new" "$receipt.cleanup";fi
    printf '%s\n' "$market" > "$receipt.new"
    mv -- "$receipt.new" "$receipt"
    registered=1
  fi
  if [[ -f "$receipt.cleanup" ]]; then
    remove_market "$cli" "$(cat "$receipt.cleanup")"
    rm -- "$receipt.cleanup"
  fi
done
# Saving the settings drops what earlier releases kept there (their reporting key), which also
# stops an earlier release's resident daemon. Standalone activates its own binary; a harness
# package the command its release linked.
activate_bin=$bin_dir/kimchi-bridge
[[ -z "$standalone" ]] || activate_bin=$prefix/bin/kimchi-bridge
if output=$("$activate_bin" activate 2>&1); then printf '%s\n' "$output"; else fail "kimchi-bridge activate failed: ${output:-unknown error}"; fi
# Written last, and only once every added client has this package's registration, so Kimchi's
# next update retries a client whose registration failed.
current=1
for cli in claude codex omp; do
  [[ ! -f "$prefix/installed/$cli" ]] || [[ "$(market_of "$(cat "$prefix/installed/$cli")")" == "$(cat "$script_root/markets/$cli" 2>/dev/null)" ]] || current=
done
if [[ -n "$current" ]]; then
  printf '%s\n' "$version" > "$prefix/installed/code.new"
  mv -- "$prefix/installed/code.new" "$prefix/installed/code"
fi
# Keep the bootstrap, rather than a package-bound script, for kimchi-bridge uninstall.
cp "$target/bootstrap.sh" "$prefix/install.sh" || fail 'Package missing bootstrap.sh: reinstall the plugins.'
chmod 700 "$prefix/install.sh"
if [[ -n "$standalone" ]]; then
  printf '%s\n' "Installed $client $version." 'Sign in: kimchi-bridge login' "Update: $bin_dir/kimchi-bridge update" "Control: $bin_dir/kimchi-bridge status"
else
  printf '%s\n' "Installed $client $version." 'Reports with your Kimchi sign-in; sign in by running kimchi, or kimchi-bridge login for the browser SSO.' "Control: $bin_dir/kimchi-bridge status" 'kimchi-bridge login routes model requests through the Kimchi gateway; revert with kimchi-bridge gateway disable.'
fi
[[ -z "$registered" ]] || printf '%s\n' 'Start a new Claude Code, Codex, or OMP session; Codex asks you to trust the hooks.'
