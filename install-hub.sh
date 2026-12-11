#!/bin/sh
# RustProbe Hub installer.
#
# Verify the detached installer signature using the public key pinned in README.md.
# Run the verified installer with sudo sh install-hub.sh.
#
# Menu-driven with a terminal unless --yes is given. Without a terminal, the
# installer uses the supplied arguments and defaults.
set -eu
# Use only the system and standard local-admin command directories when running
# as root. `su` can preserve a caller-controlled PATH on some distributions.
PATH=/usr/sbin:/usr/bin:/sbin:/bin
export PATH
# A signal becomes an exit, so the EXIT traps that remove staged files run:
# dash runs none for a signal that kills it.
trap 'exit 1' HUP INT TERM

REPO="${RUSTPROBE_REPO:-${LEE_PROBE_REPO:-GSDPGIT/rustprobe}}"
SERVICE="monitor-hub"
UNIT="/etc/systemd/system/monitor-hub.service"
ROOT="/opt/monitor"
BIN="$ROOT/monitor-hub"
RELEASE_FILE="$ROOT/hub.release-version"
CHECKPOINT="$ROOT/.hub-rollback"
VERSION=""
BUNDLE=""
DATA="$ROOT/data"
USER_NAME="monitor"
PORT="28080"
PORT_SET=""
SITE=""
SITE_SET=""
YES=""
PURGE=""
ACTION=""

NL='
'
CR=$(printf '\r')
TAB=$(printf '\t')

# ---- ui ----
if [ -t 1 ] && [ -z "${NO_COLOR-}" ]; then
	B="$(printf '\033[1m')" D="$(printf '\033[2m')" N="$(printf '\033[0m')"
	G="$(printf '\033[32m')" R="$(printf '\033[31m')" Y="$(printf '\033[33m')"
else
	B="" D="" N="" G="" R="" Y=""
fi

rule() { printf '  %s────────────────────────────────────────────%s\n' "$D" "$N"; }

banner() {
	if [ -t 1 ]; then printf '\033[H\033[2J'; fi
	printf '\n  %sRustProbe Hub%s  %s·%s  安装器\n' "$B" "$N" "$D" "$N"
	rule
	printf '\n'
}

ok() { printf '  %s✓%s  %s    %s%s%s\n' "$G" "$N" "$1" "$D" "${2-}" "$N"; }
field() { printf '  %s%s%s    %s\n' "$D" "$1" "$N" "$2"; }
warn() { printf '  %s!%s  %s\n' "$Y" "$N" "$1"; }
die() { printf '  %s✗%s  %s\n' "$R" "$N" "$1" >&2; exit 1; }

ask() {
	if [ ! -t 0 ]; then printf '%s' "$2"; return; fi
	printf '  %s?%s  %s %s[%s]%s ' "$Y" "$N" "$1" "$D" "$2" "$N" >&2
	read -r reply || reply=""
	printf '%s' "${reply:-$2}"
}

confirm() {
	if [ -n "$YES" ]; then return 0; fi
	if [ ! -t 0 ]; then die "$1（非交互运行时加 --yes 确认）"; fi
	printf '  %s?%s  %s  %s[y/N]%s ' "$Y" "$N" "$1" "$D" "$N"
	read -r reply || reply=""
	case "$reply" in y | Y | yes) return 0 ;; *) printf '  已取消\n'; return 1 ;; esac
}

press() {
	if [ ! -t 0 ]; then return 0; fi
	printf '\n  %s回车返回菜单%s ' "$D" "$N"
	read -r _ || true
}

write_release_key() {
	printf '%s\n' '-----BEGIN PUBLIC KEY-----' \
		'MCowBQYDK2VwAyEAXAlwfRSPPOCakPe7Bf0ty/Usd4RwVf4veSz+FFfrG6U=' \
		'-----END PUBLIC KEY-----'
}

release_get() {
	curl -fsSL --proto '=https' --proto-redir '=https' --connect-timeout 15 --max-time 300 "$1" -o "$2"
}

valid_version() {
	printf '%s\n' "$1" | grep -Eq '^v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$'
}

lock_install() {
	for directory in /opt "$ROOT"; do
		[ ! -L "$directory" ] || die "安装目录不能是符号链接：$directory"
		[ -d "$directory" ] || install -d -m 0755 "$directory"
		[ "$(stat -c '%u' "$directory")" = 0 ] || die "安装目录必须由 root 拥有：$directory"
		mode="$(stat -c '%a' "$directory")"
		case "$mode" in *[2367]? | *[2367]) die "安装目录不能允许组或其他用户写入：$directory" ;; esac
	done
	[ ! -L "$ROOT/.hub-install.lock" ] &&
		{ [ ! -e "$ROOT/.hub-install.lock" ] || [ -f "$ROOT/.hub-install.lock" ]; } || die "安装锁路径不安全"
	exec 9>"$ROOT/.hub-install.lock"
	flock -n 9 || die "另一个 Hub 安装、恢复或卸载正在运行"
}

verify_release_file() {
	openssl pkeyutl -verify -rawin -pubin -inkey "$stage/release.pem" \
		-in "$1" -sigfile "$2" >/dev/null
}

check_release_hash() {
	expected="$(awk -v file="$1" '$2 == file { print $1 }' "$stage/sha256sums.txt")"
	actual="$(sha256sum "$stage/$1" | cut -d' ' -f1)"
	[ "$actual" = "$expected" ] || die "发行清单哈希校验失败：$1"
}

rollback_hub() {
	cleanup_result=$?
	trap - EXIT HUP INT TERM
	if [ -n "$swapped" ]; then
		if ! restore_hub "$stage/previous"; then
			warn "自动回滚失败，快照保留在 $stage/previous，检查 $SERVICE 后手动恢复"
			exit 1
		fi
	elif [ -n "$stopped" ] && [ -n "$was_active" ]; then
		if ! systemctl start "$SERVICE"; then
			warn "无法重新启动原服务，快照保留在 $stage/previous"
			exit 1
		fi
	fi
	if [ -d "$stage/older" ] && [ ! -e "$CHECKPOINT" ]; then
		mv "$stage/older" "$CHECKPOINT" || exit 1
	fi
	rm -rf "$stage"
	[ -z "$unit_new" ] || rm -f "$unit_new"
	exit "$cleanup_result"
}

restore_optional() {
	if [ -f "$1" ]; then
		rm -f "$2" && cp -p "$1" "$2"
	else
		rm -f "$2"
	fi
}

apply_hub_state() {
	snapshot="$1"
	for file in monitor.db monitor.db-wal monitor.db-shm monitor.db.key; do
		restore_optional "$snapshot/$file" "$DATA/$file" || return 1
	done
	restore_optional "$snapshot/monitor-hub" "$BIN" || return 1
	restore_optional "$snapshot/unit" "$UNIT" || return 1
	restore_optional "$snapshot/release-version" "$RELEASE_FILE" || return 1
	systemctl daemon-reload
}

restore_hub() {
	if [ -f "$UNIT" ]; then systemctl stop "$SERVICE" || return 1; fi
	if [ -n "$enabled" ]; then systemctl disable "$SERVICE" >/dev/null || return 1; fi
	apply_hub_state "$1" || return 1
	candidate_has_healthcheck=""
	if [ -n "$was_active" ]; then
		systemctl reset-failed "$SERVICE" 2>/dev/null || true
		systemctl start "$SERVICE" && wait_for_hub "$previous_port" || return 1
	fi
	warn "操作失败，已恢复原程序、服务定义和数据库文件"
}

setup_transaction() {
	stage="$(mktemp -d "$ROOT/.hub-install-XXXXXX")"
	unit_new="" swapped="" stopped="" was_active="" had_unit="" enabled=""
	previous_port="$(old_port)"
	trap 'rollback_hub' EXIT
}

save_current() {
	mkdir -m 0700 "$stage/previous"
	for original in "$BIN" "$UNIT" "$RELEASE_FILE"; do
		[ ! -L "$original" ] || die "安装文件不能是符号链接：$original"
		[ ! -e "$original" ] || [ -f "$original" ] || die "安装文件不是普通文件：$original"
	done
	if [ -f "$BIN" ]; then cp -p "$BIN" "$stage/previous/monitor-hub"; fi
	if [ -f "$UNIT" ]; then
		had_unit=1
		cp -p "$UNIT" "$stage/previous/unit"
	fi
	[ ! -f "$RELEASE_FILE" ] || cp -p "$RELEASE_FILE" "$stage/previous/release-version"
	if [ -n "$had_unit" ]; then
		old_state="$(systemctl show -p ActiveState --value "$SERVICE")"
		case "$old_state" in active | activating | reloading) was_active=1 ;; esac
		stopped=1
		systemctl stop "$SERVICE"
	fi
	for file in monitor.db monitor.db-wal monitor.db-shm monitor.db.key; do
		[ ! -L "$DATA/$file" ] || die "数据库路径不能是符号链接：$DATA/$file"
		[ ! -e "$DATA/$file" ] || [ -f "$DATA/$file" ] || die "数据库路径不是普通文件：$DATA/$file"
		[ ! -f "$DATA/$file" ] || cp -p "$DATA/$file" "$stage/previous/$file"
	done
}

wait_for_hub() {
	probe_port="${1:-$PORT}"
	attempt=0
	while [ "$attempt" -lt 20 ]; do
		if systemctl is-active --quiet "$SERVICE"; then
			probe="http://127.0.0.1:$probe_port"
			if [ -f "$RELEASE_FILE" ] || [ -n "${candidate_has_healthcheck:-}" ]; then
				status="$(curl --noproxy '*' -sS --max-time 2 -o /dev/null -w '%{http_code}' "$probe/healthz" 2>/dev/null)" || status=""
				[ "$status" != 204 ] || return 0
			elif curl --noproxy '*' -fsS --max-time 2 "$probe/api/me" >/dev/null 2>&1; then
				return 0
			fi
		fi
		attempt=$((attempt + 1))
		sleep 1
	done
	return 1
}

commit_transaction() {
	if [ -f "$stage/previous/monitor-hub" ] && [ -f "$stage/previous/unit" ]; then
		trap '' HUP INT TERM
		[ ! -e "$CHECKPOINT" ] || mv "$CHECKPOINT" "$stage/older"
		mv "$stage/previous" "$CHECKPOINT"
	fi
	swapped="" stopped=""
	trap - EXIT
	trap 'exit 1' HUP INT TERM
	rm -rf "$stage"
	exec 9>&-
}

rollback_installed() {
	confirm "回滚到上一份检查点？当前数据库会替换为该检查点的数据，当前版本会保留为新的回滚点" || return 0
	lock_install
	[ -d "$CHECKPOINT" ] && [ ! -L "$CHECKPOINT" ] && [ -f "$CHECKPOINT/monitor-hub" ] &&
		[ -f "$CHECKPOINT/unit" ] && [ -f "$CHECKPOINT/monitor.db" ] || die "没有可用的 Hub 回滚检查点"
	[ -d "$DATA" ] && [ ! -L "$DATA" ] || die "找不到安全的数据目录：$DATA"
	[ -f "$BIN" ] && [ -f "$UNIT" ] || die "未找到当前 Hub 安装"
	setup_transaction
	save_current
	swapped=1
	apply_hub_state "$CHECKPOINT"
	port="$(old_port)"
	check_port "$port"
	systemctl start "$SERVICE"
	wait_for_hub "$port" || die "回滚目标未就绪，正在恢复当前版本"
	commit_transaction
	ok "回滚完成" "服务已就绪，原版本保存在 $CHECKPOINT"
}

check_port() {
	case "$1" in "" | *[!0-9]*) die "端口必须是 1-65535 的整数：$1" ;; esac
	if ! { [ "$1" -ge 1 ] && [ "$1" -le 65535 ]; }; then
		die "端口必须是 1-65535 的整数：$1"
	fi
}

check_site() {
	# Check before stripping trailing slash so `--site " "` or `--site "/"` cannot slip through.
	case "$1" in
	*[[:space:][:cntrl:]]* | *" "* | *"$TAB"* | *"$NL"* | *"$CR"* | \
	*\'* | *\"* | *\$* | *\`* | *\;* | *\&* | *\|* | *\(* | *\)* | *\<* | *\>* | *\%* | *\?* | *\#* | *\\*)
		die "--site 不能包含空白、换行、引号或控制字符：$1"
		;;
	esac
	site_val="${1%/}"
	[ -n "$site_val" ] || return 0
	case "$site_val" in
	https://*) ;;
	*) die "--site 必须以 https:// 开头：$1" ;;
	esac
	rest="${site_val#https://}"
	case "$rest" in
	*/*) die "--site 后面不能带路径，只要 https://域名[:端口]：$1" ;;
	*@*) die "--site 里不能带用户名：$1" ;;
	"["*) die "--site 必须是域名，不能是 IP 地址：$1" ;;
	esac
	case "${rest%%:*}" in
	"" | localhost | *.localhost) die "--site 必须是一个域名：$1" ;;
	*[!0-9.]*) ;;
	*) die "--site 必须是域名而不是 IP 地址：$1" ;;
	esac
}

old_line() {
	sed -n '/^ExecStart=/{:a;/\\$/{N;s/\\\n[[:space:]]*/ /;ba;};s/^ExecStart=//p;}' "$UNIT" 2>/dev/null | tail -n 1
}

old_exec() {
	line="$(old_line)"
	case "$line" in *"--listen "*) printf '%s' "${line#*--listen }" ;; esac
}

old_arg() {
	name="$1"
	set -f
	# shellcheck disable=SC2046 # split into words, as systemd does
	set -- $(old_line)
	set +f
	while [ $# -ge 2 ]; do
		if [ "$1" = "$name" ]; then
			printf '%s' "$2"
			return 0
		fi
		shift
	done
}

dropped_args() {
	set -f
	# shellcheck disable=SC2046 # split into words, as systemd does
	set -- $(old_line)
	set +f
	[ $# -gt 0 ] || return 0
	shift
	out=""
	while [ $# -gt 0 ]; do
		if [ $# -ge 2 ] && { [ "$1" = --site ] ||
			{ [ "$1" = --listen ] && case "$2" in 127.0.0.1:*) true ;; *) false ;; esac; } ||
			{ [ "$1" = --db ] && [ "$2" = "$DATA/monitor.db" ]; }; }; then
			shift 2
		else
			out="$out $1"
			shift
		fi
	done
	printf '%s' "${out# }"
}

old_port() {
	listen="$(old_exec)"
	case "$listen" in
	*:[0-9]*) listen="${listen%% *}"; printf '%s' "${listen##*:}" ;;
	esac
}

# ---- install ----
install_hub() {
	case "$(uname -m)" in
	x86_64 | amd64) arch=x86_64 ;;
	aarch64 | arm64) arch=aarch64 ;;
	*) die "不支持的架构：$(uname -m)（发布的是 x86_64 与 aarch64）" ;;
	esac
	asset="monitor-hub-$arch-unknown-linux-musl"
	base="https://github.com/$REPO/releases/latest/download"
	lock_install
	ok "架构" "$arch"

	if [ -z "$PORT_SET" ]; then
		carried="$(old_port)"
		[ -z "$carried" ] || PORT="$carried"
	fi
	if [ -z "$SITE_SET" ]; then
		carried="$(old_exec)"
		case "$carried" in
		*--site\ *) SITE="${carried##*--site }"; SITE="${SITE%% *}" ;;
		esac
	fi
	check_port "$PORT"
	if [ -n "$SITE" ]; then
		check_site "$SITE"
		SITE="${SITE%/}"
	fi
	db="$(old_arg --db)"
	[ -z "$db" ] || [ "$db" = "$DATA/monitor.db" ] ||
		die "单元里的数据库是 $db，不是 $DATA/monitor.db：升级会换成一个空库。先停服务，把库连同 -wal、-shm 挪到 $DATA，再重跑"
	dropped="$(dropped_args)"
	[ -z "$dropped" ] ||
		warn "单元里的 $dropped 不会保留：升级按新版重写单元，只沿用端口和 --site。要长期改单元，用 systemctl edit $SERVICE"
	for dropin in "$UNIT.d"/*.conf; do
		if [ -f "$dropin" ] && grep -q '^ExecStart=' "$dropin"; then
			die "$dropin 覆盖了 ExecStart；请先迁移其设置再运行安装器，防止切换到不同的数据目录"
		fi
	done

	if command -v ss >/dev/null 2>&1; then
		holder="$(ss -ltnpH "sport = :$PORT" 2>/dev/null |
			sed -n 's/.*pid=\([0-9]*\).*/\1/p' | head -1)"
		if [ -n "$holder" ] &&
			[ "$holder" != "$(systemctl show -p MainPID --value "$SERVICE" 2>/dev/null)" ]; then
			die "端口 $PORT 已被其它程序占用，换一个：--port <n>"
		fi
	fi

	id -u "$USER_NAME" >/dev/null 2>&1 ||
		useradd --system --no-create-home --shell /usr/sbin/nologin "$USER_NAME" ||
		die "无法创建系统用户 $USER_NAME"

	[ ! -L "$DATA" ] || die "数据目录不能是符号链接：$DATA"
	install -d -m 0700 -o "$USER_NAME" "$DATA"

	first=""
	[ -f "$DATA/monitor.db" ] || first=1

	setup_transaction
	write_release_key >"$stage/release.pem"
	tag="$VERSION"
	if [ -n "$BUNDLE" ]; then
		for file in "$asset" sha256sums.txt sha256sums.txt.sig release-version.txt; do
			[ -f "$BUNDLE/$file" ] || die "发行目录缺少 $file"
			cp "$BUNDLE/$file" "$stage/$file"
		done
	else
		if [ -z "$tag" ]; then
			redirect="$(curl -fsSI --proto '=https' --max-time 30 -o /dev/null -w '%{redirect_url}' "$base/$asset")" ||
				die "查不到最新发布版，请检查 GitHub"
			tag="$(printf '%s\n' "$redirect" | sed -n 's#.*/download/\([^/]*\)/.*#\1#p')"
		fi
		valid_version "$tag" || die "查不到合法的稳定版标签"
		base="https://github.com/$REPO/releases/download/$tag"
		for file in "$asset" sha256sums.txt sha256sums.txt.sig release-version.txt; do
			release_get "$base/$file" "$stage/$file" || die "发行文件下载失败：$file"
		done
	fi

	verify_release_file "$stage/sha256sums.txt" "$stage/sha256sums.txt.sig" || die "发行清单签名无效"
	check_release_hash "$asset"
	check_release_hash release-version.txt
	signed_tag="$(cat "$stage/release-version.txt")"
	valid_version "$signed_tag" || die "已验签的发行版本格式无效"
	[ -z "$tag" ] || [ "$signed_tag" = "$tag" ] || die "已验签的发行版本与请求版本不符"
	tag="$signed_tag"
	ok "版本" "$tag"
	previous_release=$(cat "$RELEASE_FILE" 2>/dev/null || true)
	if [ -n "$previous_release" ] && ! awk -v new="$tag" -v old="$previous_release" 'BEGIN {
		split(substr(new, 2), a, "."); split(substr(old, 2), b, ".");
		for (i = 1; i <= 3; i++) {
			if ((a[i]+0) > (b[i]+0)) exit 0;
			if ((a[i]+0) < (b[i]+0)) exit 1;
		}
	}'; then
		die "拒绝从 $previous_release 降级到 $tag，请用 --rollback 恢复匹配的数据库"
	fi
	ok "校验" "签名、版本和 SHA-256 一致"

	args="--listen 127.0.0.1:$PORT --db $DATA/monitor.db"
	[ -z "$SITE" ] || args="$args --site $SITE"
	unit_new="$(mktemp "$UNIT.install-XXXXXX")"
	cat >"$unit_new" <<UNIT
[Unit]
Description=RustProbe Hub
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
ExecStart=$BIN $args
Restart=on-failure
RestartSec=5
User=$USER_NAME
WorkingDirectory=$ROOT
ReadWritePaths=$DATA
NoNewPrivileges=yes
RestrictSUIDSGID=yes
ProtectSystem=strict
ProtectHome=yes
PrivateTmp=yes
PrivateDevices=yes
RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX
ProtectKernelTunables=yes
ProtectKernelModules=yes
ProtectControlGroups=yes
LockPersonality=yes
UMask=0077
LimitNOFILE=65536
MemoryMax=256M

[Install]
WantedBy=multi-user.target
UNIT
	chmod 0644 "$unit_new"

	chmod 0755 "$stage/$asset"
	save_current
	swapped=1
	mv -f "$stage/$asset" "$BIN"
	mv -f "$unit_new" "$UNIT"

	pw=""
	if [ -f "$DATA/monitor.db.key" ]; then
		chown "$USER_NAME" "$DATA/monitor.db.key"
		chmod 0600 "$DATA/monitor.db.key"
	fi
	if [ -n "$first" ]; then
		install -m 0600 -o "$USER_NAME" /dev/null "$DATA/monitor.db"
		pw="$(new_password)"
		[ -n "$pw" ] || die "无法初始化管理员密码"
	fi

	systemctl daemon-reload
	systemctl restart "$SERVICE"
	candidate_has_healthcheck=1
	wait_for_hub "$PORT" || die "新版本未就绪。日志：journalctl -u $SERVICE -n 50"
	candidate_has_healthcheck=""
	if ! systemctl is-enabled --quiet "$SERVICE"; then
		enabled=1
		systemctl enable "$SERVICE" >/dev/null
	fi
	mv -f "$stage/release-version.txt" "$RELEASE_FILE"
	commit_transaction
	rm -f "$BIN.old"
	ok "服务" "已启动并开机自启"

	if [ -n "$first" ]; then done_title="安装完成"; else done_title="升级完成"; fi
	printf '\n  %s%s%s\n' "$B" "$done_title" "$N"
	rule
	printf '\n'
	field "面板" "${SITE:-http://127.0.0.1:$PORT}/admin"
	if [ -n "$first" ]; then
		if [ -n "$pw" ]; then
			field "密码" "$pw"
			field "    " "${D}记下来，登录后到「安全」里改掉${N}"
		else
			field "密码" "没取到，重跑安装器选「重置密码」"
		fi
	fi
	field "数据" "$DATA/monitor.db"
	field "服务" "systemctl status $SERVICE"
	field "日志" "journalctl -u $SERVICE -f"
	printf '\n'

	printf '  面板只监听 127.0.0.1:%s。公网访问前请在反向代理启用 TLS 并转发 WebSocket。\n' "$PORT"
	printf '  配置说明：https://github.com/%s#快速安装部署\n' "$REPO"
}

# ---- password ----
new_password() {
	command -v runuser >/dev/null 2>&1 || die "需要 runuser（装 util-linux）"
	output="$(runuser -u "$USER_NAME" -- "$BIN" --db "$DATA/monitor.db" --reset-password)" || return 1
	printf '%s\n' "$output" | sed -n 's/^Emergency password: //p'
}

reset_password() {
	if [ ! -f "$BIN" ] || [ ! -f "$DATA/monitor.db" ]; then
		die "这台机器上没有装 RustProbe Hub"
	fi
	confirm "重置面板密码？所有已登录的会话都会被登出" || return 0
	pw="$(new_password)"
	[ -n "$pw" ] || die "重置失败。上面提示 unknown argument 的话是 hub 版本太旧，先升级"
	field "密码" "$pw"
}

# ---- uninstall ----
uninstall_hub() {
	if [ ! -f "$BIN" ] && [ ! -f "$UNIT" ]; then
		if [ -n "$PURGE" ] && [ -e "$DATA" ]; then
			confirm "服务已经卸载了。删除 $DATA 下的数据库？不可撤销" || return 0
			rm -rf "$DATA" "$CHECKPOINT"
			rmdir "$ROOT" 2>/dev/null || true
			ok "数据" "已删除"
			return 0
		fi
		[ ! -e "$DATA" ] || die "服务已经卸载了，数据还留在 $DATA；要一并删掉就加 --purge"
		die "这台机器上没有装 RustProbe Hub"
	fi
	if [ -n "$PURGE" ]; then
		confirm "卸载 RustProbe Hub，并删除 $DATA 下的数据库？不可撤销" || return 0
	else
		confirm "卸载 RustProbe Hub？数据保留在 $DATA" || return 0
	fi
	if [ -f "$UNIT" ]; then
		systemctl stop "$SERVICE"
		if systemctl is-enabled --quiet "$SERVICE"; then systemctl disable "$SERVICE"; fi
	fi
	rm -f "$UNIT" "$BIN" "$BIN.old" "$RELEASE_FILE" "$UNIT".install-*
	systemctl daemon-reload
	ok "服务" "已移除"
	if [ -n "$PURGE" ]; then
		rm -rf "$DATA" "$CHECKPOINT"
		rmdir "$ROOT" 2>/dev/null || true
		ok "数据" "已删除"
	else
		field "数据" "保留在 $DATA，重新安装会直接接着用"
	fi
}

menu() {
	while :; do
		banner
		printf '    1  安装 / 升级\n'
		printf '    2  卸载\n'
		printf '    3  状态\n'
		printf '    4  日志\n'
		printf '    5  重置密码\n'
		printf '    6  回滚至上一检查点\n'
		printf '    q  退出\n\n'
		printf '  %s›%s ' "$B" "$N"
		read -r choice || exit 0
		printf '\n'
		case "$choice" in
		1)
			carried="$(old_port)"
			PORT="$(ask "监听端口" "${carried:-$PORT}")"
			check_port "$PORT"
			PORT_SET=1
			printf '\n'
			install_hub
			press
			;;
		2) (lock_install; uninstall_hub); press ;;
		3) systemctl status "$SERVICE" --no-pager || true; press ;;
		4) journalctl -u "$SERVICE" -f --no-pager ;;
		5) (lock_install; reset_password); press ;;
		6) rollback_installed; press ;;
		q | Q | exit | "") exit 0 ;;
		*) ;;
		esac
	done
}

usage() {
	cat <<TXT
RustProbe Hub 安装器

  sudo ./install-hub.sh                有终端时给菜单，否则按默认安装
  sudo ./install-hub.sh --port 8443    指定端口安装
  sudo ./install-hub.sh --version v5.2.1 --yes
                                       安装指定的签名版本
  sudo ./install-hub.sh --bundle DIR --yes
                                       从本地目录安装并验证发行签名
  sudo ./install-hub.sh --rollback --yes
                                       恢复上一版本及当时的数据库快照
  sudo ./install-hub.sh --uninstall    卸载，保留数据
  sudo ./install-hub.sh --purge        卸载并删除数据库
  sudo ./install-hub.sh --reset-password
                                       重置面板密码，登出所有会话

  --port <n>     本机监听端口，默认 $PORT
  --site <url>   一般不用填。面板拼安装命令用的是浏览器地址栏，配好反代
                 用域名访问就自动对了。三种情况要填：节点该连的域名和你
                 进面板的域名不是同一个；走 SSH 隧道进面板（地址栏是
                 127.0.0.1，节点连不上它）；反代不发 X-Forwarded-Proto
                 （那时会话 cookie 拿不到 Secure 标志）
  --yes, -y      跳过确认
  --help, -h     显示这段

hub 只监听 127.0.0.1，公网访问不到，需要自己配 nginx / caddy / CF 隧道把
域名指过来，详见 https://github.com/$REPO

重跑一次就是升级：校验通过后才替换二进制，起不来会自动回滚到上一版；
没写的参数沿用上次的，所以升级不会把端口和 --site 冲掉。
升级成功后保留一份原版本检查点，其中包括升级前的数据库和密钥。
二进制和数据都在 $ROOT 下（数据库和主题在 $DATA），卸载默认保留数据。
TXT
}

while [ $# -gt 0 ]; do
	case "$1" in
	--port) [ $# -ge 2 ] || die "--port 后面要跟端口号"; PORT="$2"; PORT_SET=1; shift 2 ;;
	--site) [ $# -ge 2 ] || die "--site 后面要跟地址"; SITE="$2"; SITE_SET=1; shift 2 ;;
	--version) [ $# -ge 2 ] && valid_version "$2" || die "--version 需要 vX.Y.Z 格式的版本"; VERSION="$2"; shift 2 ;;
	--bundle) [ $# -ge 2 ] && [ -d "$2" ] || die "--bundle 需要一个发行文件目录"; BUNDLE="$2"; shift 2 ;;
	--rollback) ACTION=rollback; shift ;;
	--uninstall) ACTION=uninstall; shift ;;
	--purge) ACTION=uninstall; PURGE=1; shift ;;
	--reset-password) ACTION=reset; shift ;;
	--yes | -y) YES=1; shift ;;
	-h | --help) usage; exit 0 ;;
	*) die "未知参数：$1（--help 看用法）" ;;
	esac
done

check_port "$PORT"
if [ -n "$SITE" ]; then
	check_site "$SITE"
	SITE="${SITE%/}"
fi
[ "$(id -u)" = 0 ] || die "需要 root：sudo sh $0"
command -v curl >/dev/null 2>&1 || die "需要 curl"
command -v sha256sum >/dev/null 2>&1 || die "需要 sha256sum（装 coreutils）"
command -v flock >/dev/null 2>&1 || die "需要 flock（装 util-linux）"

need_systemd() {
	[ ! -d /run/systemd/system ] || return 0
	! command -v systemctl >/dev/null 2>&1 || warn "systemd 装了但没在运行（WSL、容器里常见）"
	die "这个安装器只装 systemd 服务。手动运行：$BIN --listen 127.0.0.1:$PORT --db $DATA/monitor.db"
}

case "$ACTION" in
uninstall) need_systemd; banner; (lock_install; uninstall_hub) ;;
reset) banner; (lock_install; reset_password) ;;
rollback) need_systemd; banner; rollback_installed ;;
*)
	need_systemd
	command -v openssl >/dev/null 2>&1 || die "需要 OpenSSL 3 验证发行签名"
	if [ -t 0 ] && [ -z "$YES$VERSION$BUNDLE" ]; then
		menu
	else
		banner
		install_hub
	fi
	;;
esac
