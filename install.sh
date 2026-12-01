#!/bin/sh
# Installs monitor-agent as a systemd, OpenRC, or OpenWrt procd service.
#   curl -fsSL https://hub.example.com/install.sh | sh -s -- --server URL --token TOKEN [options]
#   curl -fsSL https://hub.example.com/install.sh | sh -s -- --server URL --register KEY [options]
#   curl -fsSL https://hub.example.com/install.sh | sh -s -- --upgrade
#   curl -fsSL https://hub.example.com/install.sh | sh -s -- --uninstall
set -eu
# useradd and rc-update reside in sbin, which a root shell entered through `su`
# without `-` lacks on Debian: su keeps the caller's PATH unless ALWAYS_SET_PATH
# is set, and Debian does not set it.
PATH="$PATH:/usr/sbin:/sbin"

REPO="${LEE_PROBE_REPO:-GSDPGIT/Lee-probe}"
# Binary and token in one directory, the same one the hub uses, giving a node a
# single path to inspect and a single path to remove.
ROOT="/opt/monitor"
BIN="$ROOT/monitor-agent"
ENV_FILE="$ROOT/agent.env"
UNIT_FILE="/etc/systemd/system/monitor-agent.service"
RC_FILE="/etc/init.d/monitor-agent"
LOG_FILE="/var/log/monitor-agent.log"
SERVER=""
TOKEN=""
REGISTER=""
NAME=""
IFACE=""
IFACE_SET=""
INTERVAL=""
INSECURE=""
ALLOW_PRIVATE_PING=""
UNINSTALL=""
UPGRADE=""
BINARY=""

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
	*\'* | *\"* | *\$* | *\`* | *\;* | *\&* | *\|* | *\(* | *\)* | *\<* | *\>*)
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

while [ $# -gt 0 ]; do
	# A flag with no argument: under set -u, `$2` aborts with the shell's own
	# message rather than the usage below, and `shift 2` cannot proceed.
	case "$1" in
	--server | --token | --register | --name | --iface | --interval | --binary)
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
	--insecure) INSECURE=1; shift ;;
	--allow-private-ping) ALLOW_PRIVATE_PING=1; shift ;;
	--uninstall) UNINSTALL=1; shift ;;
	--upgrade) UPGRADE=1; shift ;;
	*) echo "unknown option: $1" >&2; exit 2 ;;
	esac
done

[ "$(id -u)" = 0 ] || { echo "run as root" >&2; exit 1; }

# Removes exactly what an install writes and nothing else, across all supported
# init systems: the one present now need not be the one the install found, and
# systemctl fails outright where systemd is not PID 1 (WSL, containers) although
# the install left its files there. Each step therefore tolerates failure.
if [ -n "$UNINSTALL" ]; then
	if [ -f /etc/rc.common ] && [ -x "$RC_FILE" ]; then
		"$RC_FILE" stop 2>/dev/null || true
		"$RC_FILE" disable 2>/dev/null || true
	fi
	rc-service monitor-agent stop 2>/dev/null || true
	rc-update del monitor-agent default >/dev/null 2>&1 || true
	systemctl disable --now monitor-agent 2>/dev/null || true
	rm -f "$UNIT_FILE" "$RC_FILE" "$LOG_FILE" "$LOG_FILE.1" "$BIN" "$BIN.old" "$ENV_FILE" \
		"$UNIT_FILE".install-* "$RC_FILE".install-*
	rm -rf "$ROOT"/.install-*
	systemctl daemon-reload 2>/dev/null || true
	userdel monitor-agent 2>/dev/null || deluser monitor-agent 2>/dev/null || true
	rmdir "$ROOT" 2>/dev/null || true
	echo "monitor-agent uninstalled"
	exit 0
fi

# Reinstalls the binary with what this machine already holds.
if [ -n "$UPGRADE" ]; then
	[ -z "$TOKEN$REGISTER" ] ||
		{ echo "--upgrade takes no --token or --register; it reuses what this machine holds" >&2; exit 2; }
	TOKEN=$(sed -n 's/^MONITOR_TOKEN=//p' "$ENV_FILE" 2>/dev/null | tail -n 1)
	[ -n "$SERVER" ] || SERVER=$(sed -n 's/^MONITOR_SERVER=//p' "$ENV_FILE" 2>/dev/null | tail -n 1)
	[ -n "$TOKEN" ] && [ -n "$SERVER" ] || {
		echo "no agent is installed here: $ENV_FILE holds no token and hub address." >&2
		echo "install it with the command from the panel instead" >&2
		exit 2
	}
	check_token "$TOKEN"
fi

[ -n "$SERVER" ] && { [ -n "$TOKEN" ] || [ -n "$REGISTER" ]; } || {
	echo "usage: install.sh --server URL (--token TOKEN | --register KEY) [--interval SECONDS] [--iface LIST] [--binary FILE] [--insecure] [--allow-private-ping]" >&2
	echo "       install.sh --upgrade [--iface LIST] [--interval SECONDS] [--binary FILE] [--allow-private-ping]" >&2
	echo "       install.sh --uninstall" >&2
	echo "--name NAME names the node --register creates, which is otherwise named after its id. < > \" ' are dropped from it; the panel renames a node freely" >&2
	echo "--binary FILE installs an agent already placed on this machine instead of downloading it from the hub" >&2
	exit 2
}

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
[ -z "$NAME" ] || [ -z "$TOKEN" ] ||
	{ echo "--name applies only with --register; rename an existing node in the panel" >&2; exit 2; }

if [ -z "$INTERVAL" ]; then
	INTERVAL=$(cat "$UNIT_FILE" "$RC_FILE" 2>/dev/null | sed -n \
		-e 's/^ExecStart=.* --interval \([0-9][0-9]*\).*/\1/p' \
		-e 's/^command_args="--interval \([0-9][0-9]*\).*/\1/p' \
		-e 's/.*procd_set_param command .* --interval \([0-9][0-9]*\).*/\1/p' | tail -n 1)
	if [ -n "$INTERVAL" ]; then echo "keeping --interval $INTERVAL from the previous install"; else INTERVAL=1; fi
fi
case "$INTERVAL" in "" | *[!0-9]*) echo "interval must be an integer from 1 to 3600" >&2; exit 2 ;; esac
[ "$INTERVAL" -ge 1 ] && [ "$INTERVAL" -le 3600 ] || { echo "interval must be from 1 to 3600" >&2; exit 2; }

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

# Alpine ships BusyBox adduser rather than useradd; OpenWrt firmware typically
# ships neither and runs procd daemons directly unless a system user exists.
add_user() {
	if command -v useradd >/dev/null 2>&1; then
		useradd --system --no-create-home --shell /usr/sbin/nologin monitor-agent
	elif command -v adduser >/dev/null 2>&1; then
		adduser -S -D -H -s /sbin/nologin monitor-agent
	else
		return 1
	fi
}

HAVE_USER=""
if id -u monitor-agent >/dev/null 2>&1 || add_user; then
	HAVE_USER=1
elif [ "$INIT" != procd ]; then
	echo "cannot create the system user monitor-agent" >&2
	exit 1
fi

case "$(uname -m)" in
x86_64 | amd64) ARCH=x86_64 ;;
aarch64 | arm64) ARCH=aarch64 ;;
*) echo "unsupported architecture: $(uname -m)" >&2; exit 1 ;;
esac

URL="${SERVER%/}/agent/$ARCH"

mkdir -p "$ROOT"
chmod 0755 "$ROOT"
find "$ROOT" -maxdepth 1 -name '.install-*' -mmin +1440 -exec rm -rf {} \; 2>/dev/null || true
find /etc/systemd/system /etc/init.d -maxdepth 1 -name 'monitor-agent*.install-*' -mmin +1440 \
	-exec rm -f {} \; 2>/dev/null || true
STAGE="" SERVICE_NEW=""
trap '[ -z "$SERVICE_NEW" ] || rm -f "$SERVICE_NEW"; [ -z "$STAGE" ] || rm -rf "$STAGE"; rmdir "$ROOT" 2>/dev/null || true' EXIT
trap 'exit 1' HUP INT TERM
STAGE=$(mktemp -d "$ROOT/.install-XXXXXX")
TMP="$STAGE/monitor-agent"

if [ -n "$BINARY" ]; then
	echo "installing $BINARY instead of downloading"
	cp "$BINARY" "$TMP"
else
	echo "downloading monitor-agent ($ARCH)"
	TRIES=0
	while :; do
		RC=0 WHY=""
		OUT=$(curl -sSL --max-time 300 -w '%{http_code} %{size_download}' "$URL" -o "$TMP") || RC=$?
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
	if [ "$RC" != 0 ]; then
		case "$RC:$CODE:${WHY:+cut}" in
		*:cut | 16:200: | 18:200: | 28:200: | 56:200: | 92:200:)
			echo "the link to the hub did not carry the download; upload monitor-agent-$ARCH-unknown-linux-musl from https://github.com/$REPO/releases/latest to this machine and rerun with --binary FILE" >&2 ;;
		esac
		exit 1
	fi
	[ "$CODE" = 200 ] ||
		{ printf 'download failed (HTTP %s): %s\n' "$CODE" "$(head -n 1 "$TMP" | cut -c1-500)" >&2; exit 1; }
fi

[ "$(head -c 4 "$TMP")" = "$(printf '\177ELF')" ] ||
	{ echo "${BINARY:-the download} is not a Linux executable: $(head -n 1 "$TMP" | tr -cd '[:print:]' | cut -c1-200)" >&2; exit 1; }

if command -v od >/dev/null 2>&1; then
	EMACH=$(od -An -tu2 -j18 -N2 "$TMP" | tr -d ' ')
elif command -v hexdump >/dev/null 2>&1; then
	EMACH=$(hexdump -v -s 18 -n 2 -e '1/2 "%u"' "$TMP" | tr -d ' ')
else
	EMACH=""
fi
if [ -n "$EMACH" ]; then
	case "$ARCH:$EMACH" in
	x86_64:62 | aarch64:183) ;;
	*) echo "${BINARY:-the download} is not built for $ARCH; use monitor-agent-$ARCH-unknown-linux-musl" >&2; exit 1 ;;
	esac
fi

if [ -f "$BIN" ] && [ ! -f "$BIN.old" ]; then
	ln "$BIN" "$STAGE/old" 2>/dev/null || cp "$BIN" "$STAGE/old"
fi
chmod 0755 "$TMP"

if [ -z "$TOKEN" ]; then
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
	REPLY=$(printf '%s' "$NAME" | curl -sS --max-time 30 -w '\n%{http_code}' -H "Authorization: Bearer $REGISTER" \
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
	umask 077
	cat >"$STAGE/agent.env" <<ENV
MONITOR_SERVER=$SERVER
MONITOR_TOKEN=$TOKEN
ENV
	[ -z "$IFACE" ] || printf 'MONITOR_IFACE=%s\n' "$IFACE" >>"$STAGE/agent.env"
	[ -z "$ALLOW_PRIVATE_PING" ] || printf 'MONITOR_ALLOW_PRIVATE_PING=1\n' >>"$STAGE/agent.env"
)

if [ "$INIT" = openrc ]; then
	SERVICE_FILE="$RC_FILE"
	SERVICE_NEW=$(mktemp "$RC_FILE.install-XXXXXX")
	cat >"$SERVICE_NEW" <<RC
#!/sbin/openrc-run
description="monitor agent"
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
			MONITOR_SERVER | MONITOR_TOKEN | MONITOR_IFACE | MONITOR_ALLOW_PRIVATE_PING)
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
			MONITOR_SERVER | MONITOR_TOKEN | MONITOR_IFACE | MONITOR_ALLOW_PRIVATE_PING)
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
Description=monitor agent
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

trap '' HUP INT QUIT TERM TSTP PIPE
set +e
if [ "$INIT" = openrc ]; then
	rc-service monitor-agent stop 2>/dev/null || true
elif [ "$INIT" = procd ]; then
	[ ! -x "$RC_FILE" ] || "$RC_FILE" stop 2>/dev/null || true
else
	systemctl stop monitor-agent 2>/dev/null || true
	id -u monitor-agent >/dev/null 2>&1 || add_user || {
		systemctl start monitor-agent 2>/dev/null || true
		echo "cannot create the system user monitor-agent" >&2
		exit 1
	}
fi

not_started() {
	if [ -f "$BIN.old" ]; then
		mv -f "$BIN.old" "$BIN"
		if [ "$INIT" = openrc ]; then
			rc-service monitor-agent restart >/dev/null 2>&1
		elif [ "$INIT" = procd ]; then
			"$RC_FILE" restart >/dev/null 2>&1
		else
			systemctl restart monitor-agent
		fi
		echo "monitor-agent did not start; see: $1" >&2
		echo "the previous monitor-agent binary is back in place and was restarted" >&2
	else
		echo "monitor-agent did not start; see: $1" >&2
	fi
	exit 1
}

if ! { { [ ! -f "$STAGE/old" ] || mv -f "$STAGE/old" "$BIN.old"; } &&
	mv -f "$STAGE/monitor-agent" "$BIN" &&
	mv -f "$STAGE/agent.env" "$ENV_FILE" &&
	mv -f "$SERVICE_NEW" "$SERVICE_FILE"; }; then
	echo "the new files could not be renamed into place" >&2
	not_started "the message above"
fi

if [ "$INIT" = openrc ]; then
	chmod 0755 "$RC_FILE"
	rc-update add monitor-agent default >/dev/null
	rc-service monitor-agent restart
	sleep 3
	pidof monitor-agent >/dev/null || not_started "$LOG_FILE"
	rm -f "$BIN.old"
	echo "monitor-agent installed; follow it with: tail -f $LOG_FILE"
	exit 0
fi

if [ "$INIT" = procd ]; then
	chmod 0755 "$RC_FILE"
	"$RC_FILE" enable
	"$RC_FILE" restart
	sleep 3
	pidof monitor-agent >/dev/null || not_started "logread -e monitor-agent"
	rm -f "$BIN.old"
	echo "monitor-agent installed; follow it with: logread -f -e monitor-agent"
	exit 0
fi

systemctl daemon-reload
systemctl enable monitor-agent >/dev/null
systemctl restart monitor-agent
sleep 3
systemctl is-active --quiet monitor-agent || not_started "journalctl -u monitor-agent -n 20"
rm -f "$BIN.old"
echo "monitor-agent installed; follow it with: journalctl -u monitor-agent -f"
