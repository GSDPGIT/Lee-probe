#!/bin/sh
# RustProbe Agent installer
# Installs monitor-agent as a systemd, OpenRC, OpenWrt procd, macOS launchd,
# or FreeBSD rc.d service.
# Use the panel's signed installation command, or verify the script separately.
#   sudo sh install.sh --server URL --token TOKEN [options]
#   sudo sh install.sh --server URL --register KEY [options]
#   sudo sh install.sh --upgrade
#   sudo sh install.sh --uninstall
set -eu
# Use only the system and standard local-admin command directories when running
# as root. `su` can preserve a caller-controlled PATH on some distributions.
PATH=/usr/sbin:/usr/bin:/sbin:/bin
export PATH

REPO="${RUSTPROBE_REPO:-${LEE_PROBE_REPO:-GSDPGIT/rustprobe}}"
# Binary and token in one directory, giving a node a single path to inspect and
# a single path to remove.
ROOT="/opt/monitor"
BIN="$ROOT/monitor-agent"
ENV_FILE="$ROOT/agent.env"
STATE_DIR="$ROOT/state"
RELEASE_FILE="$ROOT/agent.release-version"
UNIT_FILE="/etc/systemd/system/monitor-agent.service"
RC_FILE="/etc/init.d/monitor-agent"
PLIST_FILE="/Library/LaunchDaemons/com.leeprobe.agent.plist"
BSD_RC_FILE="/usr/local/etc/rc.d/monitor_agent"
LOG_FILE="/var/log/monitor-agent.log"
SERVER=""
TOKEN=""
REGISTER=""
NAME=""
IFACE=""
IFACE_SET=""
INTERVAL=""
INSECURE=""
INSECURE_SET=""
ALLOW_PRIVATE_PING=""
NO_CBOR=""
ADMIN_PUBKEY=""
ADMIN_PUBKEY_SET=""
UNINSTALL=""
UPGRADE=""
BINARY=""
BUNDLE=""
OPENSSL_BIN="openssl"
OPENSSL_SET=""
CURL_BIN="curl"
CURL_SET=""

NL='
'
CR=$(printf '\r')
TAB=$(printf '\t')

check_token() {
	case "$1" in
	"" | *"$NL"* | *"$CR"* | *[!A-Za-z0-9._~+/=-]*)
		echo "invalid token: must be non-empty and contain only [A-Za-z0-9._~+/-=]" >&2
		exit 2
		;;
	esac
}

check_server() {
	case "$1" in
	"" | *[[:space:][:cntrl:]]* | *" "* | *"$TAB"* | *"$NL"* | *"$CR"* | \
	*\'* | *\"* | *\$* | *\`* | *\;* | *\&* | *\|* | *\(* | *\)* | *\<* | *\>* )
		echo "invalid server URL: must not contain whitespace, quotes, or shell metacharacters" >&2
		exit 2
		;;
	esac
}

check_iface() {
	[ -n "$1" ] || return 0
	case ",$1," in
	*[!A-Za-z0-9._,-]* | *,-,* | *,--*)
		echo "--iface takes full interface names separated by commas, each optionally led by -, not: $1" >&2
		exit 2
		;;
	esac
}

check_pubkey() {
	[ -n "$1" ] || return 0
	case "$1" in
	*"$NL"* | *"$CR"* | *[!A-Za-z0-9+/=_-]*)
		echo "--admin-pubkey must be a 64-char hex or Base64URL Ed25519 public key" >&2
		exit 2
		;;
	esac
}

xml_escape() {
	printf '%s' "$1" | sed -e 's/&/\&amp;/g' -e 's/</\&lt;/g' -e 's/>/\&gt;/g' -e 's/"/\&quot;/g' -e "s/'/\&apos;/g"
}

usage() {
	cat <<'USAGE'
Install:   install.sh --server URL (--token TOKEN | --register KEY) [options]
Upgrade:   install.sh --upgrade [options]
Uninstall: install.sh --uninstall

  --bundle DIR  Import and verify a directory of official agent release assets
  --binary FILE Import a locally trusted agent binary (including source builds)
  --openssl FILE  Use this absolute OpenSSL 3 executable for release verification
  --curl FILE  Use this absolute curl executable for downloads and registration
  --interval N  Reporting interval in seconds (1-3600)
  --iface LIST  comma-separated interfaces
  --name NAME   Node name for new registration
  --secure      clear a previously saved insecure transport setting
  --admin-pubkey ''  clear the optional local remote-operations trust pin
USAGE
}

while [ $# -gt 0 ]; do
	case "$1" in
	--server | --token | --register | --name | --iface | --interval | --binary | --bundle | --admin-pubkey | --openssl | --curl)
		[ $# -ge 2 ] || { echo "$1 needs a value" >&2; exit 2; } ;;
	esac
	case "$1" in
	--server) SERVER="$2"; shift 2 ;;
	--token) TOKEN="$2"; check_token "$TOKEN"; shift 2 ;;
	--register) REGISTER="$2"; shift 2 ;;
	--name) NAME="$2"; shift 2 ;;
	--iface) IFACE="$2"; IFACE_SET=1; shift 2 ;;
	--interval) INTERVAL="$2"; shift 2 ;;
	--binary) BINARY="$2"; shift 2 ;;
	--bundle) BUNDLE="$2"; shift 2 ;;
	--openssl) OPENSSL_BIN="$2"; OPENSSL_SET=1; shift 2 ;;
	--curl) CURL_BIN="$2"; CURL_SET=1; shift 2 ;;
	-h | --help) usage; exit 0 ;;
	--admin-pubkey) ADMIN_PUBKEY="$2"; ADMIN_PUBKEY_SET=1; shift 2 ;;
	--insecure) INSECURE=1; INSECURE_SET=1; shift ;;
	--secure) INSECURE=""; INSECURE_SET=1; shift ;;
	--allow-private-ping) ALLOW_PRIVATE_PING=1; shift ;;
	--no-cbor) NO_CBOR=1; shift ;;
	--uninstall) UNINSTALL=1; shift ;;
	--upgrade) UPGRADE=1; shift ;;
	*) echo "unknown option: $1" >&2; exit 2 ;;
	esac
done

if [ -n "$OPENSSL_SET" ]; then
	case "$OPENSSL_BIN" in /*) ;; *) echo "--openssl must be an absolute executable path" >&2; exit 2 ;; esac
	if [ ! -f "$OPENSSL_BIN" ] || [ ! -x "$OPENSSL_BIN" ]; then
		echo "--openssl is not an executable file: $OPENSSL_BIN" >&2
		exit 2
	fi
fi
if [ -n "$CURL_SET" ]; then
	case "$CURL_BIN" in /*) ;; *) echo "--curl must be an absolute executable path" >&2; exit 2 ;; esac
	if [ ! -f "$CURL_BIN" ] || [ ! -x "$CURL_BIN" ]; then
		echo "--curl is not an executable file: $CURL_BIN" >&2
		exit 2
	fi
fi

[ "$(id -u)" = 0 ] || { echo "run as root" >&2; exit 1; }
for directory in "${ROOT%/*}" "$ROOT"; do
	[ ! -L "$directory" ] || { echo "installation path must not be a symbolic link: $directory" >&2; exit 1; }
	[ -e "$directory" ] || continue
	[ -d "$directory" ] || { echo "installation path is not a directory: $directory" >&2; exit 1; }
	owner=$(stat -c '%u' "$directory" 2>/dev/null || stat -f '%u' "$directory")
	mode=$(stat -c '%a' "$directory" 2>/dev/null || stat -f '%Lp' "$directory")
	[ "$owner" = 0 ] || { echo "installation path must be owned by root: $directory" >&2; exit 1; }
	case "$mode" in
	*[2367]? | *[2367]) echo "installation path must exclude group and other writers: $directory" >&2; exit 1 ;;
	esac
done
mkdir -p "$ROOT"
STAGE="" SERVICE_NEW="" mkdir_lock=""
INSTALL_LOCK="$ROOT/.agent-install.lock"
if command -v flock >/dev/null 2>&1; then
	lockfile="$INSTALL_LOCK.fd"
	[ ! -L "$lockfile" ] && { [ ! -e "$lockfile" ] || [ -f "$lockfile" ]; } ||
		{ echo "unsafe agent lock file" >&2; exit 1; }
	exec 9>"$lockfile"
	flock -n 9 || { echo "another agent installation is running" >&2; exit 1; }
	[ ! -e "$INSTALL_LOCK" ] || { echo "inspect the earlier installer lock at $INSTALL_LOCK" >&2; exit 1; }
else
	mkdir "$INSTALL_LOCK" 2>/dev/null || { echo "another agent install is running; if it was killed, inspect $INSTALL_LOCK" >&2; exit 1; }
	mkdir_lock=1
fi

unlock_install() {
	if [ -n "$mkdir_lock" ]; then rmdir "$INSTALL_LOCK"; fi
}

trap '[ -z "$SERVICE_NEW" ] || rm -f "$SERVICE_NEW"; [ -z "$STAGE" ] || rm -rf "$STAGE"; unlock_install' EXIT
trap 'exit 1' HUP INT TERM
for file in "$BIN" "$ENV_FILE" "$RELEASE_FILE"; do
	if [ -L "$file" ] || { [ -e "$file" ] && [ ! -f "$file" ]; }; then
		echo "existing agent installation file must be a regular file: $file" >&2
		exit 1
	fi
	[ -f "$file" ] || continue
	owner=$(stat -c '%u' "$file" 2>/dev/null || stat -f '%u' "$file")
	mode=$(stat -c '%a' "$file" 2>/dev/null || stat -f '%Lp' "$file")
	[ "$owner" = 0 ] || { echo "existing agent installation file must be owned by root: $file" >&2; exit 1; }
	case "$mode" in
	*[2367]? | *[2367]) echo "existing agent installation file must exclude group and other writers: $file" >&2; exit 1 ;;
	esac
done

# Removes exactly what an install writes and nothing else, across all supported
# OS service managers. Each step tolerates failure.
if [ -n "$UNINSTALL" ]; then
	if [ -f "$PLIST_FILE" ]; then
		launchctl bootout system "$PLIST_FILE" 2>/dev/null || launchctl unload "$PLIST_FILE" 2>/dev/null || true
	fi
	if [ -x "$BSD_RC_FILE" ]; then
		service monitor_agent stop 2>/dev/null || "$BSD_RC_FILE" onestop 2>/dev/null || true
		sysrc -x monitor_agent_enable >/dev/null 2>&1 || true
	fi
	if [ -f /etc/rc.common ] && [ -x "$RC_FILE" ]; then
		"$RC_FILE" stop 2>/dev/null || true
		"$RC_FILE" disable 2>/dev/null || true
	fi
	rc-service monitor-agent stop 2>/dev/null || true
	rc-update del monitor-agent default >/dev/null 2>&1 || true
	systemctl disable --now monitor-agent 2>/dev/null || true
	rm -f "$UNIT_FILE" "$RC_FILE" "$PLIST_FILE" "$BSD_RC_FILE" \
		"$LOG_FILE" "$LOG_FILE.1" /var/run/monitor_agent.pid \
		"$BIN" "$BIN.old" "$ENV_FILE" "$RELEASE_FILE" \
		"$UNIT_FILE".install-* "$RC_FILE".install-* "$PLIST_FILE".install-* "$BSD_RC_FILE".install-*
	systemctl daemon-reload 2>/dev/null || true
	echo "monitor-agent uninstalled"
	exit 0
fi

# Reinstalls the binary with what this machine already holds.
if [ -n "$UPGRADE" ]; then
	[ -z "$TOKEN$REGISTER" ] ||
		{ echo "--upgrade takes no --token or --register; it reuses what this machine holds" >&2; exit 2; }
	TOKEN=$(sed -n 's/^MONITOR_TOKEN=//p' "$ENV_FILE" 2>/dev/null | tail -n 1)
	[ -n "$SERVER" ] || SERVER=$(sed -n 's/^MONITOR_SERVER=//p' "$ENV_FILE" 2>/dev/null | tail -n 1)
	if [ -z "$TOKEN" ] || [ -z "$SERVER" ]; then
		echo "no agent is installed here: $ENV_FILE holds no token and hub address." >&2
		echo "install it with the command from the panel instead" >&2
		exit 2
	fi
	check_token "$TOKEN"
fi

if [ -z "$SERVER" ] || { [ -z "$TOKEN" ] && [ -z "$REGISTER" ]; }; then
	usage >&2
	exit 2
fi

check_server "$SERVER"
[ -z "$TOKEN" ] || check_token "$TOKEN"
if [ -n "$REGISTER" ]; then
	case "$REGISTER" in
	*[[:space:][:cntrl:]]* | *" "* | *"$TAB"* | *"$NL"* | *"$CR"* | *\'* | *\"*)
		echo "invalid register key: must not contain whitespace, quotes, or control characters" >&2
		exit 2
		;;
	esac
fi

[ -z "$BINARY" ] || [ -f "$BINARY" ] || { echo "--binary: no file at $BINARY" >&2; exit 2; }
[ -z "$BUNDLE" ] || [ -d "$BUNDLE" ] || { echo "--bundle: no directory at $BUNDLE" >&2; exit 2; }
[ -z "$BINARY" ] || [ -z "$BUNDLE" ] || { echo "choose one of --bundle or --binary" >&2; exit 2; }
[ -z "$NAME" ] || [ -z "$TOKEN" ] ||
	{ echo "--name applies only with --register; rename an existing node in the panel" >&2; exit 2; }

if [ -z "$INTERVAL" ]; then
	INTERVAL=$(sed -n 's/^MONITOR_INTERVAL=//p' "$ENV_FILE" 2>/dev/null | tail -n 1)
	if [ -z "$INTERVAL" ]; then
		INTERVAL=$(cat "$UNIT_FILE" "$RC_FILE" "$BSD_RC_FILE" 2>/dev/null | sed -n \
			-e 's/^ExecStart=.* --interval \([0-9][0-9]*\).*/\1/p' \
			-e 's/^command_args="--interval \([0-9][0-9]*\).*/\1/p' \
			-e 's/.*--interval \([0-9][0-9]*\).*/\1/p' | tail -n 1)
	fi
	if [ -n "$INTERVAL" ]; then echo "keeping --interval $INTERVAL from the previous install"; else INTERVAL=1; fi
fi
case "$INTERVAL" in "" | *[!0-9]*) echo "interval must be an integer from 1 to 3600" >&2; exit 2 ;; esac
if ! { [ "$INTERVAL" -ge 1 ] && [ "$INTERVAL" -le 3600 ]; }; then
	echo "interval must be from 1 to 3600" >&2
	exit 2
fi

if [ -z "$IFACE_SET" ]; then
	IFACE=$(sed -n 's/^MONITOR_IFACE=//p' "$ENV_FILE" 2>/dev/null | tail -n 1)
	check_iface "$IFACE"
	[ -z "$IFACE" ] || echo "keeping --iface $IFACE from the previous install"
else
	check_iface "$IFACE"
fi

if [ -z "$ALLOW_PRIVATE_PING" ]; then
	PREV_PRIV=$(sed -n 's/^MONITOR_ALLOW_PRIVATE_PING=//p' "$ENV_FILE" 2>/dev/null | tail -n 1)
	if [ "$PREV_PRIV" = "1" ]; then
		ALLOW_PRIVATE_PING=1
		echo "keeping --allow-private-ping from the previous install"
	fi
fi

if [ -z "$NO_CBOR" ]; then
	PREV_CBOR=$(sed -n 's/^MONITOR_CBOR=//p' "$ENV_FILE" 2>/dev/null | tail -n 1)
	case "$PREV_CBOR" in
	0 | false | FALSE | no | NO | off | OFF)
		NO_CBOR=1
		echo "keeping --no-cbor from the previous install"
		;;
	esac
fi

if [ -z "$ADMIN_PUBKEY_SET" ]; then
	ADMIN_PUBKEY=$(sed -n 's/^MONITOR_ADMIN_PUBKEY=//p' "$ENV_FILE" 2>/dev/null | tail -n 1)
	check_pubkey "$ADMIN_PUBKEY"
	[ -z "$ADMIN_PUBKEY" ] || echo "keeping --admin-pubkey from the previous install"
else
	check_pubkey "$ADMIN_PUBKEY"
fi

if [ -z "$INSECURE_SET" ] && [ -n "$UPGRADE" ]; then
	discover_insecure=$(sed -n 's/^MONITOR_INSECURE=//p' "$ENV_FILE" 2>/dev/null | tail -n 1)
	[ "$discover_insecure" != 1 ] || INSECURE=1
fi

OPS_RESTART_ALLOWLIST=$(sed -n 's/^MONITOR_OPS_RESTART_ALLOWLIST=//p' "$ENV_FILE" 2>/dev/null | tail -n 1)
case "$OPS_RESTART_ALLOWLIST" in
"") ;;
*[[:cntrl:]]* | *"$NL"* | *"$CR"*)
	echo "invalid MONITOR_OPS_RESTART_ALLOWLIST in $ENV_FILE: must not contain control characters" >&2
	exit 2
	;;
esac
PATH_CONFIG=$(sed -n 's/^MONITOR_PATH_CONFIG=//p' "$ENV_FILE" 2>/dev/null | tail -n 1)
case "$PATH_CONFIG" in
"") ;;
*[[:cntrl:]]* | *"$NL"* | *"$CR"*)
	echo "invalid MONITOR_PATH_CONFIG in $ENV_FILE: must not contain control characters" >&2
	exit 2
	;;
esac

if [ -n "$INSECURE" ]; then SCHEME=http; else SCHEME=https; fi
lower_scheme() { printf '%s://%s' "$(printf '%s' "${1%%://*}" | tr '[:upper:]' '[:lower:]')" "${1#*://}"; }
case "$SERVER" in
*://*) SERVER=$(lower_scheme "$SERVER") ;;
*) SERVER="$SCHEME://$SERVER" ;;
esac
check_server "$SERVER"

HOST="${SERVER#*://}"
HOST="${HOST%%/*}"
case "$HOST" in
*@*) echo "server URL must not contain '@': the host is whatever follows it" >&2; exit 2 ;;
esac
case "$HOST" in
"["*) HOST="${HOST#\[}"; HOST="${HOST%%]*}" ;;
*) HOST="${HOST%%:*}" ;;
esac
case "$HOST" in
localhost | ::1) LOCAL=1 ;;
*[!0-9.]* | *.*.*.*.*) LOCAL="" ;;
127.[0-9]*.[0-9]*.[0-9]*) LOCAL=1 ;;
*) LOCAL="" ;;
esac
case "$SERVER" in
https://*) ;;
http://*)
	if [ -z "$LOCAL" ]; then
		[ -n "$INSECURE" ] || {
			echo "refusing plaintext http:// to a remote hub; use https://, or --insecure if it has no TLS" >&2
			exit 2
		}
		echo "warning: --insecure over plain HTTP to $SERVER" >&2
		echo "         the token and every report travel in the clear" >&2
		[ -n "$BINARY" ] || echo "         and the binary installed below is fetched over the same unverified channel" >&2
	fi
	;;
*)
	echo "server URL must start with https:// or http://, not: $SERVER" >&2
	exit 2
	;;
esac

OS_KERNEL=$(uname -s)
case "$OS_KERNEL" in
Darwin)
	INIT=launchd
	;;
FreeBSD)
	INIT=freebsd_rc
	;;
Linux)
	if [ -d /run/systemd/system ]; then
		INIT=systemd
	elif [ -e /run/openrc/softlevel ] && command -v rc-update >/dev/null 2>&1; then
		INIT=openrc
	elif [ -f /etc/rc.common ] && [ -x /sbin/procd ]; then
		INIT=procd
	else
		echo "this installer needs systemd, OpenRC, or OpenWrt procd running as the init system" >&2
		if command -v systemctl >/dev/null 2>&1 || command -v rc-update >/dev/null 2>&1; then
			echo "one is installed but did not boot this machine, as in WSL or a container" >&2
		fi
		exit 1
	fi
	;;
*)
	echo "unsupported operating system: $OS_KERNEL" >&2
	exit 1
	;;
esac

add_user() {
	if [ "$OS_KERNEL" = "FreeBSD" ] && command -v pw >/dev/null 2>&1; then
		pw useradd monitor-agent -d /nonexistent -s /usr/sbin/nologin -c "RustProbe Agent"
	elif command -v useradd >/dev/null 2>&1; then
		useradd --system --no-create-home --shell /usr/sbin/nologin monitor-agent
	elif command -v adduser >/dev/null 2>&1; then
		adduser -S -D -H -s /sbin/nologin monitor-agent
	else
		return 1
	fi
}

HAVE_USER=""
if [ "$INIT" = launchd ]; then
	# macOS LaunchDaemons run under root/system context with 0600 plist permissions.
	HAVE_USER=""
elif id -u monitor-agent >/dev/null 2>&1 || add_user; then
	HAVE_USER=1
elif [ "$INIT" != procd ] && [ "$INIT" != freebsd_rc ]; then
	echo "cannot create the system user monitor-agent" >&2
	exit 1
fi

case "$(uname -m)" in
x86_64 | amd64) ARCH=x86_64 ;;
aarch64 | arm64) ARCH=aarch64 ;;
armv7l | armv7) [ "$OS_KERNEL" = Linux ] || exit 2; ARCH=armv7 ;;
*) echo "unsupported architecture: $(uname -m)" >&2; exit 1 ;;
esac

case "$OS_KERNEL" in
Darwin)
	URL="${SERVER%/}/agent/darwin-$ARCH"
	GH_ASSET="monitor-agent-$ARCH-apple-darwin"
	;;
FreeBSD)
	[ -n "$BINARY" ] || { echo "FreeBSD requires an operator-built agent supplied with --binary FILE" >&2; exit 2; }
	;;
*)
	URL="${SERVER%/}/agent/$ARCH"
	case "$ARCH" in
	armv7) GH_ASSET="monitor-agent-armv7-unknown-linux-musleabihf" ;;
	*) GH_ASSET="monitor-agent-$ARCH-unknown-linux-musl" ;;
	esac
	;;
esac
GH_FALLBACK_URL="https://github.com/$REPO/releases/latest/download/${GH_ASSET-}"

STAGE=$(mktemp -d "$ROOT/.install-XXXXXX")
TMP="$STAGE/monitor-agent"

decode_header() {
	encoded=$(awk -v key="$1:" 'tolower($1) == key { print $2 }' "$STAGE/download.headers" | tail -n 1 | tr -d '\r')
	[ -n "$encoded" ] || { echo "hub omitted $1; upgrade the hub first" >&2; exit 1; }
	printf '%s' "$encoded" | "$OPENSSL_BIN" base64 -d -A >"$2"
}

verify_agent_release() {
	for pair in "monitor-agent binary.sig" "agent.release agent.release.sig"; do
		"$OPENSSL_BIN" pkeyutl -verify -rawin -pubin -inkey "$STAGE/release.pem" \
			-in "$STAGE/${pair% *}" -sigfile "$STAGE/${pair#* }" >/dev/null ||
			{ echo "agent release signature is invalid or OpenSSL 3 is unavailable" >&2; exit 1; }
	done
	version=$(sed -n '1p' "$STAGE/agent.release")
	printf '%s\n' "$version" | grep -Eq '^v[0-9]+\.[0-9]+\.[0-9]+$' || exit 1
	digest=$("$OPENSSL_BIN" dgst -sha256 "$TMP" | awk '{ print $NF }')
	[ "$(sed -n '2p' "$STAGE/agent.release")" = "$digest  $GH_ASSET" ] ||
		{ echo "signed release does not match this agent binary or platform" >&2; exit 1; }
	previous=$(cat "$RELEASE_FILE" 2>/dev/null || true)
	if [ -n "$previous" ] && ! awk -v new="$version" -v old="$previous" 'BEGIN {
		split(substr(new, 2), a, "."); split(substr(old, 2), b, ".");
		for (i = 1; i <= 3; i++) {
			if ((a[i]+0) > (b[i]+0)) exit 0;
			if ((a[i]+0) < (b[i]+0)) exit 1;
		}
	}'; then
		echo "refusing to replace $previous with older release $version" >&2; exit 1
	fi
	install -m 0644 /dev/null "$STAGE/version"
	printf '%s\n' "$version" >"$STAGE/version"
}

if [ -n "$BINARY" ]; then
	echo "installing $BINARY instead of downloading"
	cp "$BINARY" "$TMP"
else
	if [ -z "$BUNDLE" ]; then
		command -v "$CURL_BIN" >/dev/null 2>&1 || {
			echo "curl is required to download the agent; on FreeBSD pass --curl /usr/local/bin/curl" >&2
			exit 1
		}
	fi
	command -v "$OPENSSL_BIN" >/dev/null 2>&1 || { echo "OpenSSL 3 is required to verify release signatures" >&2; exit 1; }
	OPENSSL_VERSION=$("$OPENSSL_BIN" version 2>/dev/null || true)
	case "$OPENSSL_VERSION" in
		"OpenSSL "[3-9].* | "OpenSSL "[1-9][0-9].*) ;;
		*) echo "OpenSSL 3+ is required to verify release signatures; use --openssl with its absolute path" >&2; exit 1 ;;
	esac
	transport='=https'
	case "$SERVER" in http://*) transport='=http,https' ;; esac
	printf '%s\n' '-----BEGIN PUBLIC KEY-----' \
		'MCowBQYDK2VwAyEAXAlwfRSPPOCakPe7Bf0ty/Usd4RwVf4veSz+FFfrG6U=' \
		'-----END PUBLIC KEY-----' >"$STAGE/release.pem"
	if [ -n "$BUNDLE" ]; then
		for pair in "$GH_ASSET monitor-agent" "$GH_ASSET.sig binary.sig" "$GH_ASSET.release agent.release" "$GH_ASSET.release.sig agent.release.sig"; do
			cp "$BUNDLE/${pair% *}" "$STAGE/${pair#* }" ||
				{ echo "missing signed agent asset: ${pair% *}" >&2; exit 1; }
		done
	else
		echo "downloading monitor-agent ($OS_KERNEL/$ARCH)"
		TRIES=0
		while :; do
			RC=0 WHY=""
			OUT=$("$CURL_BIN" -sSL --proto "$transport" --proto-redir '=https' --max-time 300 \
				-D "$STAGE/download.headers" -w '%{http_code} %{size_download}' "$URL" -o "$TMP") || RC=$?
			CODE=${OUT% *} GOT=${OUT#* }
			case "$RC:$CODE:$GOT" in
			0:503:*) WHY="the hub is busy relaying to other machines" ;;
			16:*:0 | 18:*:0 | 35:*:0 | 52:*:0 | 55:*:0 | 56:*:0 | 92:*:0) WHY="the connection to the hub was cut" ;;
			*) break ;;
			esac
			[ "$TRIES" -lt 5 ] || break
			TRIES=$((TRIES + 1))
			echo "$WHY; retrying in 5 seconds"
			sleep 5
		done
		# Older hubs may not relay every published platform.
		if [ "$CODE" = "404" ]; then
			echo "hub does not host $OS_KERNEL binary; fetching $GH_ASSET from GitHub releases"
			RC=0
			OUT=$("$CURL_BIN" -sSL --proto '=https' --proto-redir '=https' --max-time 300 \
				-w '%{http_code} %{size_download}' "$GH_FALLBACK_URL" -o "$TMP") || RC=$?
			CODE=${OUT% *}
			if [ "$RC" = 0 ] && [ "$CODE" = 200 ]; then
				for pair in "sig binary.sig" "release agent.release" "release.sig agent.release.sig"; do
					"$CURL_BIN" -fsSL --proto '=https' --proto-redir '=https' --max-time 30 \
						"$GH_FALLBACK_URL.${pair% *}" -o "$STAGE/${pair#* }" || exit 1
				done
			fi
		elif [ "$RC" = 0 ] && [ "$CODE" = 200 ]; then
			decode_header x-lee-probe-signature "$STAGE/binary.sig"
			decode_header x-lee-probe-release "$STAGE/agent.release"
			decode_header x-lee-probe-release-signature "$STAGE/agent.release.sig"
		fi
		if [ "$RC" != 0 ]; then
			case "$RC:$CODE:${WHY:+cut}" in
			*:cut | 16:200: | 18:200: | 28:200: | 56:200: | 92:200:)
				echo "the link did not carry the download; upload $GH_ASSET from https://github.com/$REPO/releases/latest to this machine and rerun with --binary FILE" >&2 ;;
			esac
			exit 1
		fi
		[ "$CODE" = 200 ] ||
			{ printf 'download failed (HTTP %s): %s\n' "$CODE" "$(head -n 1 "$TMP" | cut -c1-500)" >&2; exit 1; }
	fi
	verify_agent_release
fi

if [ "$OS_KERNEL" = "Darwin" ]; then
	MAGIC_HEX=""
	if command -v od >/dev/null 2>&1; then
		MAGIC_HEX=$(od -An -tx1 -N4 "$TMP" | tr -d '[:space:]' | tr '[:upper:]' '[:lower:]')
	fi
	CPU_HEX=$(od -An -tx1 -j4 -N4 "$TMP" | tr -d '[:space:]' | tr '[:upper:]' '[:lower:]')
	case "$ARCH:$MAGIC_HEX:$CPU_HEX" in
	x86_64:cffaedfe:07000001 | aarch64:cffaedfe:0c000001) ;;
	*)
		echo "${BINARY:-the download} is not a macOS Mach-O executable" >&2
		exit 1
		;;
	esac
else
	[ "$(head -c 4 "$TMP")" = "$(printf '\177ELF')" ] ||
		{ echo "${BINARY:-the download} is not an ELF executable: $(head -n 1 "$TMP" | tr -cd '[:print:]' | cut -c1-200)" >&2; exit 1; }

	if command -v od >/dev/null 2>&1; then
		EMACH=$(od -An -tx1 -j18 -N2 "$TMP" | tr -d '[:space:]')
	elif command -v hexdump >/dev/null 2>&1; then
		EMACH=$(hexdump -v -s 18 -n 2 -e '2/1 "%02x"' "$TMP")
	else
		EMACH=""
	fi
	if [ -n "$EMACH" ]; then
		case "$ARCH:$EMACH" in
		x86_64:3e00 | aarch64:b700 | armv7:2800) ;;
		*) echo "${BINARY:-the download} is not built for $ARCH; use $GH_ASSET" >&2; exit 1 ;;
		esac
	fi
fi

chmod 0755 "$TMP"

if [ -z "$TOKEN" ]; then
	command -v "$CURL_BIN" >/dev/null 2>&1 || {
		echo "curl is required for registration; on FreeBSD pass --curl /usr/local/bin/curl" >&2
		exit 1
	}
	HELD=""
	CACHED=$(sed -n 's/^MONITOR_SERVER=//p' "$ENV_FILE" 2>/dev/null | tail -n 1 || true)
	if [ -n "$CACHED" ] && [ "$(lower_scheme "${CACHED%/}")" = "${SERVER%/}" ]; then
		RAW_HELD=$(sed -n 's/^MONITOR_TOKEN=//p' "$ENV_FILE" 2>/dev/null | tail -n 1 || true)
		case "$RAW_HELD" in
		"" | *"$NL"* | *"$CR"* | *[!A-Za-z0-9._~+/=-]*) HELD="" ;;
		*) HELD="$RAW_HELD" ;;
		esac
	fi
	echo "registering ${NAME:-this machine} with the hub"
	REPLY=$(printf '%s' "$NAME" | "$CURL_BIN" -sS --max-time 30 -w '\n%{http_code}' -H "Authorization: Bearer $REGISTER" \
		-H "X-Node-Token: $HELD" --data-binary @- "${SERVER%/}/api/agent/register") || exit 1
	CODE=$(printf '%s\n' "$REPLY" | tail -n 1)
	TOKEN=$(printf '%s\n' "$REPLY" | sed '$d')
	if [ "$CODE" != 200 ]; then
		printf 'registration failed (HTTP %s): %s\n' "$CODE" "$(printf '%s\n' "$TOKEN" | head -n 1 | cut -c1-500)" >&2
		[ -z "$HELD" ] || echo "if this machine's node was deleted or its token reissued, the token it holds no longer counts." >&2
		exit 1
	fi
	check_token "$TOKEN"
	if [ "$TOKEN" = "$HELD" ]; then
		echo "this machine is already registered; keeping its token and the name the panel shows"
	elif [ -n "$HELD" ]; then
		echo "the token this machine held no longer opens a node; registered as a new node."
		echo "if that token was reissued rather than its node deleted, delete the old node in the panel."
	fi
fi

(
	install -m 0600 /dev/null "$STAGE/agent.env"
	cat >"$STAGE/agent.env" <<ENV
MONITOR_SERVER=$SERVER
MONITOR_TOKEN=$TOKEN
MONITOR_INTERVAL=$INTERVAL
MONITOR_OPS_STATE_DIR=$STATE_DIR
ENV
	[ -z "$IFACE" ] || printf 'MONITOR_IFACE=%s\n' "$IFACE" >>"$STAGE/agent.env"
	[ -z "$INSECURE" ] || printf 'MONITOR_INSECURE=1\n' >>"$STAGE/agent.env"
	[ -z "$ALLOW_PRIVATE_PING" ] || printf 'MONITOR_ALLOW_PRIVATE_PING=1\n' >>"$STAGE/agent.env"
	[ -z "$NO_CBOR" ] || printf 'MONITOR_CBOR=0\n' >>"$STAGE/agent.env"
	[ -z "$ADMIN_PUBKEY" ] || printf 'MONITOR_ADMIN_PUBKEY=%s\n' "$ADMIN_PUBKEY" >>"$STAGE/agent.env"
	[ -z "$OPS_RESTART_ALLOWLIST" ] || printf 'MONITOR_OPS_RESTART_ALLOWLIST=%s\n' "$OPS_RESTART_ALLOWLIST" >>"$STAGE/agent.env"
	[ -z "$PATH_CONFIG" ] || printf 'MONITOR_PATH_CONFIG=%s\n' "$PATH_CONFIG" >>"$STAGE/agent.env"
)

if [ "$INIT" = launchd ]; then
	mkdir -p /Library/LaunchDaemons
	SERVICE_FILE="$PLIST_FILE"
	SERVICE_NEW=$(mktemp "$PLIST_FILE.install-XXXXXX")
	XML_ENV_FILE=$(xml_escape "$ENV_FILE")
	cat >"$SERVICE_NEW" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>Label</key>
	<string>com.leeprobe.agent</string>
	<key>ProgramArguments</key>
	<array>
		<string>$BIN</string>
		<string>--env-file</string>
		<string>$XML_ENV_FILE</string>
	</array>
	<key>RunAtLoad</key>
	<true/>
	<key>KeepAlive</key>
	<true/>
	<key>ThrottleInterval</key>
	<integer>5</integer>
	<key>StandardOutPath</key>
	<string>$LOG_FILE</string>
	<key>StandardErrorPath</key>
	<string>$LOG_FILE</string>
</dict>
</plist>
PLIST
	chown root:wheel "$SERVICE_NEW" 2>/dev/null || true
	chmod 0600 "$SERVICE_NEW"
elif [ "$INIT" = freebsd_rc ]; then
	mkdir -p /usr/local/etc/rc.d
	SERVICE_FILE="$BSD_RC_FILE"
	SERVICE_NEW=$(mktemp "$BSD_RC_FILE.install-XXXXXX")
	BSD_USER_OPT=""
	if [ -n "$HAVE_USER" ]; then
		BSD_USER_OPT="-u monitor-agent "
	fi
	cat >"$SERVICE_NEW" <<BSDRC
#!/bin/sh
# PROVIDE: monitor_agent
# REQUIRE: LOGIN NETWORKING
# KEYWORD: shutdown

. /etc/rc.subr

name="monitor_agent"
rcvar="monitor_agent_enable"
pidfile="/var/run/\${name}.pid"
procname="$BIN"
command="/usr/sbin/daemon"
command_args="-f -r -P \${pidfile} -o $LOG_FILE ${BSD_USER_OPT}$BIN --interval $INTERVAL${INSECURE:+ --insecure}${ALLOW_PRIVATE_PING:+ --allow-private-ping}"
start_precmd="\${name}_prestart"

monitor_agent_prestart() {
	install -m 0600 ${HAVE_USER:+-o monitor-agent }/dev/null "$LOG_FILE" 2>/dev/null || true
	if [ -f "$ENV_FILE" ]; then
		while IFS='=' read -r k v || [ -n "\$k" ]; do
			case "\$k" in
			MONITOR_SERVER | MONITOR_TOKEN | MONITOR_IFACE | MONITOR_ALLOW_PRIVATE_PING | MONITOR_ADMIN_PUBKEY | MONITOR_CBOR | MONITOR_OPS_STATE_DIR | MONITOR_OPS_RESTART_ALLOWLIST | MONITOR_PATH_CONFIG)
				v=\$(sed -n "s/^\$k=//p" "$ENV_FILE" | tail -n 1)
				export "\$k=\$v"
				;;
			esac
		done <"$ENV_FILE"
	fi
}

load_rc_config \$name
: \${monitor_agent_enable:="NO"}
run_rc_command "\$1"
BSDRC
elif [ "$INIT" = openrc ]; then
	SERVICE_FILE="$RC_FILE"
	SERVICE_NEW=$(mktemp "$RC_FILE.install-XXXXXX")
	cat >"$SERVICE_NEW" <<RC
#!/sbin/openrc-run
description="RustProbe Agent"
command="$BIN"
command_args="--interval $INTERVAL${INSECURE:+ --insecure}${ALLOW_PRIVATE_PING:+ --allow-private-ping}"
supervisor="supervise-daemon"
command_user="monitor-agent"
respawn_delay=5
output_log="$LOG_FILE"
error_log="$LOG_FILE"

depend() {
	need net
}

# Rotate the log file if it exceeds 5 MiB so small embedded disks cannot fill,
# and export only known environment keys without sourcing $ENV_FILE as shell.
start_pre() {
	if [ -f "$LOG_FILE" ]; then
		log_size=\$(wc -c <"$LOG_FILE" 2>/dev/null | tr -d '[:space:]')
		case "\$log_size" in
		'' | *[!0-9]*) log_size=0 ;;
		esac
		if [ "\$log_size" -gt 5242880 ]; then
			mv -f "$LOG_FILE" "$LOG_FILE.1"
		fi
	fi
	checkpath --file --owner monitor-agent --mode 0600 "$LOG_FILE"
	if [ -f "$ENV_FILE" ]; then
		while IFS='=' read -r k v || [ -n "\$k" ]; do
			case "\$k" in
			MONITOR_SERVER | MONITOR_TOKEN | MONITOR_IFACE | MONITOR_ALLOW_PRIVATE_PING | MONITOR_ADMIN_PUBKEY | MONITOR_CBOR | MONITOR_OPS_STATE_DIR | MONITOR_OPS_RESTART_ALLOWLIST | MONITOR_PATH_CONFIG)
				v=\$(sed -n "s/^\$k=//p" "$ENV_FILE" | tail -n 1)
				export "\$k=\$v"
				;;
			esac
		done <"$ENV_FILE"
	fi
}
RC
elif [ "$INIT" = procd ]; then
	SERVICE_FILE="$RC_FILE"
	SERVICE_NEW=$(mktemp "$RC_FILE.install-XXXXXX")
	PROCD_USER_LINE=""
	if [ -n "$HAVE_USER" ]; then
		PROCD_USER_LINE="	procd_set_param user monitor-agent"
	fi
	cat >"$SERVICE_NEW" <<PROCD
#!/bin/sh /etc/rc.common

START=99
STOP=10
USE_PROCD=1

start_service() {
	procd_open_instance
	procd_set_param command "$BIN" --interval $INTERVAL${INSECURE:+ --insecure}${ALLOW_PRIVATE_PING:+ --allow-private-ping}
	if [ -f "$ENV_FILE" ]; then
		while IFS='=' read -r k v || [ -n "\$k" ]; do
			case "\$k" in
			MONITOR_SERVER | MONITOR_TOKEN | MONITOR_IFACE | MONITOR_ALLOW_PRIVATE_PING | MONITOR_ADMIN_PUBKEY | MONITOR_CBOR | MONITOR_OPS_STATE_DIR | MONITOR_OPS_RESTART_ALLOWLIST | MONITOR_PATH_CONFIG)
				v=\$(sed -n "s/^\$k=//p" "$ENV_FILE" | tail -n 1)
				procd_append_param env "\$k=\$v"
				;;
			esac
		done <"$ENV_FILE"
	fi
$PROCD_USER_LINE
	procd_set_param respawn "\${respawn_threshold:-3600}" "\${respawn_timeout:-5}" "\${respawn_retry:-0}"
	procd_set_param stdout 1
	procd_set_param stderr 1
	procd_close_instance
}
PROCD
else
	SERVICE_FILE="$UNIT_FILE"
	SERVICE_NEW=$(mktemp "$UNIT_FILE.install-XXXXXX")
	cat >"$SERVICE_NEW" <<UNIT
[Unit]
Description=RustProbe Agent
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
EnvironmentFile=$ENV_FILE
ExecStart=$BIN --interval $INTERVAL${INSECURE:+ --insecure}${ALLOW_PRIVATE_PING:+ --allow-private-ping}
Restart=always
RestartSec=5
User=monitor-agent
NoNewPrivileges=yes
RestrictSUIDSGID=yes
ProtectSystem=strict
ReadWritePaths=$STATE_DIR
ProtectHome=read-only
ProtectKernelTunables=yes
ProtectKernelModules=yes
ProtectControlGroups=yes
LockPersonality=yes
PrivateTmp=yes
PrivateDevices=yes
RestrictAddressFamilies=AF_INET AF_INET6 AF_NETLINK AF_UNIX
MemoryMax=64M

[Install]
WantedBy=multi-user.target
UNIT
	chmod 0644 "$SERVICE_NEW"
fi

stop_agent() {
	case "$INIT" in
	launchd)
		launchctl bootout system/com.leeprobe.agent 2>/dev/null ||
			launchctl unload "$PLIST_FILE" 2>/dev/null ||
			! launchctl print system/com.leeprobe.agent >/dev/null 2>&1
		;;
	freebsd_rc) service monitor_agent onestop ;;
	openrc) rc-service monitor-agent stop ;;
	procd) "$RC_FILE" stop ;;
	systemd) systemctl stop monitor-agent ;;
	esac
}

start_agent() {
	case "$INIT" in
	launchd) launchctl bootstrap system "$PLIST_FILE" 2>/dev/null || launchctl load -w "$PLIST_FILE" ;;
	freebsd_rc) service monitor_agent onestart ;;
	openrc) rc-service monitor-agent start ;;
	procd) "$RC_FILE" start ;;
	systemd) systemctl start monitor-agent ;;
	esac
}

agent_running() {
	case "$INIT" in
	launchd) launchctl print system/com.leeprobe.agent 2>/dev/null | grep -q 'state = running' ;;
	freebsd_rc) service monitor_agent onestatus >/dev/null 2>&1 ;;
	openrc) rc-service monitor-agent status >/dev/null 2>&1 ;;
	procd) "$RC_FILE" running >/dev/null 2>&1 ;;
	systemd) systemctl is-active --quiet monitor-agent ;;
	esac
}

enable_agent() {
	case "$INIT" in
	launchd) : ;;
	freebsd_rc)
		if command -v sysrc >/dev/null 2>&1; then
			sysrc monitor_agent_enable=YES >/dev/null
		else
			echo "sysrc is required to enable monitor_agent at boot" >&2
			return 1
		fi
		;;
	openrc) rc-update add monitor-agent default >/dev/null ;;
	procd) "$RC_FILE" enable ;;
	systemd) systemctl enable monitor-agent >/dev/null ;;
	esac
}

restore_file() {
	if [ -f "$1" ]; then
		cp -p "$1" "$2"
	else
		rm -f "$2"
	fi
}

restore_agent() {
	if [ "$INIT" = systemd ] && [ -f "$SERVICE_FILE" ]; then
		stop_agent || return 1
	elif agent_running; then
		stop_agent || return 1
	fi
	restore_file "$STAGE/previous/binary" "$BIN" &&
		restore_file "$STAGE/previous/env" "$ENV_FILE" &&
		restore_file "$STAGE/previous/version" "$RELEASE_FILE" &&
		restore_file "$STAGE/previous/service" "$SERVICE_FILE" || return 1
	[ "$INIT" != systemd ] || systemctl daemon-reload || return 1
	if [ -n "$was_running" ]; then
		if [ "$INIT" = systemd ]; then systemctl reset-failed monitor-agent 2>/dev/null || true; fi
		start_agent || return 1
	fi
	echo "restored previous agent binary, configuration, and service definition" >&2
}

finish_install() {
	failure=$?
	trap - EXIT HUP INT TERM
	if [ -n "$swapped" ] && ! restore_agent; then
		echo "automatic rollback failed; previous files remain in $STAGE/previous" >&2
		unlock_install
		exit 1
	fi
	[ -z "$SERVICE_NEW" ] || rm -f "$SERVICE_NEW"
	rm -rf "$STAGE"
	unlock_install
	exit "$failure"
}

was_running="" swapped=""
trap 'finish_install' EXIT
mkdir "$STAGE/previous"
[ ! -f "$BIN" ] || cp -p "$BIN" "$STAGE/previous/binary"
[ ! -f "$ENV_FILE" ] || cp -p "$ENV_FILE" "$STAGE/previous/env"
[ ! -f "$RELEASE_FILE" ] || cp -p "$RELEASE_FILE" "$STAGE/previous/version"
[ ! -f "$SERVICE_FILE" ] || cp -p "$SERVICE_FILE" "$STAGE/previous/service"
if [ -L "$STATE_DIR" ] || { [ -e "$STATE_DIR" ] && [ ! -d "$STATE_DIR" ]; }; then
	echo "agent state path must be a directory" >&2
	exit 1
fi
mkdir -p "$STATE_DIR"
chmod 0700 "$STATE_DIR"
if [ -n "$HAVE_USER" ]; then chown monitor-agent "$STATE_DIR"; fi

if [ "$INIT" = systemd ] && [ -f "$SERVICE_FILE" ]; then
	old_state="$(systemctl show -p ActiveState --value monitor-agent)"
	case "$old_state" in active | activating | reloading) was_running=1 ;; esac
	stop_agent
elif agent_running; then
	was_running=1
	stop_agent
fi
swapped=1
mv -f "$TMP" "$BIN"
mv -f "$STAGE/agent.env" "$ENV_FILE"
[ ! -f "$STAGE/version" ] || mv -f "$STAGE/version" "$RELEASE_FILE"
case "$INIT" in freebsd_rc | openrc | procd) chmod 0755 "$SERVICE_NEW" ;; esac
mv -f "$SERVICE_NEW" "$SERVICE_FILE"
if [ "$INIT" = launchd ]; then
	touch "$LOG_FILE"
	chmod 0600 "$LOG_FILE"
fi
[ "$INIT" != systemd ] || systemctl daemon-reload
rm -f "$STATE_DIR/ready.pid"
start_agent

attempt=0
while :; do
	ready_pid=""
	if [ -f "$STATE_DIR/ready.pid" ] && [ ! -L "$STATE_DIR/ready.pid" ]; then
		ready_pid=$(head -c 24 "$STATE_DIR/ready.pid" 2>/dev/null || true)
	fi
	case "$ready_pid" in
	'' | *[!0-9]*) ;;
	*)
		main_pid="$ready_pid"
		if [ "$INIT" = systemd ]; then
			main_pid=$(systemctl show -p MainPID --value monitor-agent)
		fi
		if [ "$ready_pid" = "$main_pid" ] && [ "$ready_pid" -gt 1 ] &&
			agent_running && kill -0 "$ready_pid" 2>/dev/null; then
			break
		fi
		;;
	esac
	attempt=$((attempt + 1))
	if [ "$attempt" -ge 45 ]; then
		echo "new agent did not reach authenticated Hub readiness within 45 seconds" >&2
		exit 1
	fi
	sleep 1
done
enable_agent
swapped=""
rm -f "$BIN.old"
echo "monitor-agent installed, running, and connected to the Hub"
