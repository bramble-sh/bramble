#!/usr/bin/env bash
# Runs the macOS release jobs on this Mac, each in a throwaway clone of the base VM that image.sh
# builds (docs/ci-releases.md, "Our own macOS runners"). Each slot loops: clone the base, register a
# just-in-time runner, start it in the clone so it takes exactly one job, then delete the clone.
#
#   host.sh token      store the GitHub token in the login keychain: fine-grained, owner bramble-sh,
#                      no repository access, Organization permissions > Self-hosted runners:
#                      Read and write, and nothing else
#   host.sh install    copy this script out of the checkout and run it at login (launchd)
#   host.sh uninstall
#   host.sh run        what launchd runs; logs go to ~/Library/Logs/bramble-macos-runner.log
#
# VMs use Softnet, so they reach the internet and this Mac's VM gateway, never the local network.
# Softnet needs root. Give it a root-owned setuid copy outside Homebrew, whose folders this account
# can write (so a sudoers line for Homebrew's softnet would hand that account root):
#   sudo install -d -o root -g wheel -m 755 /usr/local/bin
#   sudo install -o root -g wheel -m 4755 /opt/homebrew/opt/softnet/bin/softnet /usr/local/bin/softnet
set -euo pipefail

ORG=bramble-sh
GROUP=macos-release
LABEL=bramble-macos
BASE="${BRAMBLE_RUNNER_BASE:-bramble-macos-base}"
SLOTS="${BRAMBLE_RUNNER_SLOTS:-2}" # Apple allows two macOS VMs at once
CPUS="${BRAMBLE_RUNNER_CPUS:-5}"
MEMORY="${BRAMBLE_RUNNER_MEMORY:-12288}"
KEY="$HOME/.ssh/bramble-runner"
KNOWN="$HOME/.ssh/bramble-runner-known_hosts"
SERVICE=sh.bramble.macos-runner
STATE="$HOME/Library/Application Support/bramble-macos-runner"
PLIST="$HOME/Library/LaunchAgents/$SERVICE.plist"
LOG="$HOME/Library/Logs/bramble-macos-runner.log"

die() { echo "host.sh: $*" >&2; exit 1; }
log() { printf '%s %s\n' "$(date -u +%FT%TZ)" "$*"; }
token() { security find-generic-password -s "$SERVICE" -a github -w; }
api() { GH_TOKEN="$(token)" gh api "$@"; }
ssh_vm() { ssh -i "$KEY" -o IdentitiesOnly=yes -o UserKnownHostsFile="$KNOWN" -o StrictHostKeyChecking=yes \
	-o ConnectTimeout=5 -o ServerAliveInterval=30 -o ServerAliveCountMax=10 "admin@$1" "${@:2}"; }

# One job, start to finish. The clone is deleted by the caller whatever happens here.
one() {
	local slot=$1 vm=$2 group ip out id rc=0
	group="$(api "orgs/$ORG/actions/runner-groups" --jq ".runner_groups[] | select(.name == \"$GROUP\") | .id")"
	[ -n "$group" ] || { log "slot $slot: no runner group $GROUP"; return 1; }

	tart clone "$BASE" "$vm"
	tart set "$vm" --cpu "$CPUS" --memory "$MEMORY" --random-mac --random-serial
	tart run --no-graphics --no-audio --no-clipboard --net-softnet "$vm" >>"$LOG" 2>&1 &
	ip="$(tart ip --wait 180 "$vm")" || { log "slot $slot: $vm never got an address"; return 1; }
	for _ in $(seq 60); do ssh_vm "$ip" true 2>/dev/null && break; sleep 2; done
	ssh_vm "$ip" true || { log "slot $slot: $vm never answered SSH"; return 1; }

	out="$(api -X POST "orgs/$ORG/actions/runners/generate-jitconfig" \
		-f name="$vm-$(date -u +%Y%m%d%H%M%S)" -F runner_group_id="$group" -f "labels[]=$LABEL")"
	# Piped, never a here-string: bash writes those to a temp file, and $out holds the runner config.
	id="$(printf '%s' "$out" | jq -r .runner.id)"
	log "slot $slot: $vm ($ip) is runner $id, image $(shasum -a 256 "$STATE/image.txt" | cut -c1-12), waiting for a job"
	printf '%s' "$out" | jq -r .encoded_jit_config | ssh_vm "$ip" ./actions-runner/start.sh >>"$LOG" 2>&1 || rc=$?
	log "slot $slot: runner $id finished (exit $rc)"
	api -X DELETE "orgs/$ORG/actions/runners/$id" >/dev/null 2>&1 || true
	return "$rc"
}

slot() {
	local n=$1 vm="bramble-runner-$1" fails=0
	while :; do
		if one "$n" "$vm"; then fails=0; else fails=$((fails + 1)); fi
		tart stop "$vm" --timeout 10 >/dev/null 2>&1 || true
		tart delete "$vm" >/dev/null 2>&1 || true
		# A broken image or a GitHub outage shouldn't spin: back off up to five minutes.
		[ "$fails" -eq 0 ] || sleep $((fails < 10 ? fails * 30 : 300))
	done
}

run() {
	[ -f "$KEY" ] && [ -f "$KNOWN" ] && [ -f "$STATE/image.txt" ] || die "no base image yet: run image.sh"
	token >/dev/null 2>&1 || die "no token: run host.sh token"
	for tool in tart jq gh; do command -v "$tool" >/dev/null || die "needs $tool on PATH"; done
	[ "$(command -v softnet)" = /usr/local/bin/softnet ] && [ -u /usr/local/bin/softnet ] ||
		die "no setuid softnet in /usr/local/bin (see the top of this script)"

	# Leftovers from a crash or a reboot: clones, and runners registered but never started.
	for vm in $(tart list --quiet | grep '^bramble-runner-' || true); do
		tart stop "$vm" --timeout 10 >/dev/null 2>&1 || true
		tart delete "$vm"
	done
	for id in $(api "orgs/$ORG/actions/runners?per_page=100" \
		--jq '.runners[] | select((.name | startswith("bramble-runner-")) and .status == "offline") | .id'); do
		api -X DELETE "orgs/$ORG/actions/runners/$id" >/dev/null || true
	done

	log "starting $SLOTS slots on $BASE: $(tr '\n' ' ' <"$STATE/image.txt")"
	trap 'log "stopping"; kill 0' TERM INT
	for n in $(seq "$SLOTS"); do slot "$n" & done
	wait
}

install() {
	mkdir -p "$STATE" "$(dirname "$PLIST")"
	# launchd runs a copy, so switching branches in a checkout never changes what runs here.
	cp "$0" "$STATE/host.sh"
	chmod 755 "$STATE/host.sh"
	cat >"$PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>Label</key><string>$SERVICE</string>
	<key>ProgramArguments</key><array><string>$STATE/host.sh</string><string>run</string></array>
	<key>EnvironmentVariables</key><dict><key>PATH</key><string>/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin</string></dict>
	<key>RunAtLoad</key><true/>
	<key>KeepAlive</key><true/>
	<key>ThrottleInterval</key><integer>60</integer>
	<key>StandardOutPath</key><string>$LOG</string>
	<key>StandardErrorPath</key><string>$LOG</string>
</dict>
</plist>
EOF
	launchctl bootout "gui/$(id -u)/$SERVICE" 2>/dev/null || true
	launchctl bootstrap "gui/$(id -u)" "$PLIST"
	echo "Running. Log: $LOG"
}

case "${1:-}" in
token)
	security add-generic-password -U -s "$SERVICE" -a github -w
	api "orgs/$ORG/actions/runner-groups" --jq '.runner_groups[].name' >/dev/null && echo "The token works."
	;;
install) install ;;
uninstall)
	launchctl bootout "gui/$(id -u)/$SERVICE" 2>/dev/null || true
	rm -f "$PLIST"
	echo "Stopped. Clones left behind are deleted the next time it runs."
	;;
run) run ;;
*) sed -n '2,14p' "$0"; exit 2 ;;
esac
