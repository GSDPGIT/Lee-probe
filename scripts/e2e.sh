#!/bin/sh
# Runs one hub binary against one agent binary on loopback: a node is created
# through the panel API, the agent reports into it, and public, admin and scoped
# views are checked. Needs curl and jq.
#   scripts/e2e.sh <monitor-hub> <monitor-agent>
# In the RustProbe monorepo (GSDPGIT/rustprobe), CI builds both workspace
# binaries (`monitor-hub` and `monitor-agent`) and verifies their live RPC and
# HTTP data contract end-to-end.
set -eu

HUB=$1
AGENT=$2
URL=http://127.0.0.1:${E2E_PORT:-9951}
PANEL_HOST=hub.example.com
PANEL_ORIGIN=https://$PANEL_HOST
DIR=$(mktemp -d)
HUB_PID=""
AGENT_PID=""

logs() {
	for log in hub agent; do
		if [ -f "$DIR/$log.log" ]; then
			echo "--- $log.log" >&2
			sed 's/\(Emergency password: \).*/\1[redacted]/' "$DIR/$log.log" >&2
		fi
	done
}

# Both logs follow any failure, including a curl or jq that `set -e` stops on.
cleanup() {
	status=$?
	[ -z "$HUB_PID" ] || kill "$HUB_PID" 2>/dev/null || true
	[ -z "$AGENT_PID" ] || kill "$AGENT_PID" 2>/dev/null || true
	[ "$status" -eq 0 ] || logs
	rm -rf "$DIR"
}
trap cleanup EXIT

fail() {
	echo "e2e: $*" >&2
	exit 1
}

# Retries a command every half second for up to 30 seconds.
wait_for() {
	what=$1
	shift
	i=0
	until "$@" >/dev/null 2>&1; do
		i=$((i + 1))
		[ "$i" -le 60 ] || fail "timed out waiting for $what"
		sleep 0.5
	done
}

reported() {
	curl -fs "$URL/api/nodes" | jq -e '.nodes[0] | .online and .metrics != null'
}

panel() {
	curl -fsS -H "Host: $PANEL_HOST" -H "Origin: $PANEL_ORIGIN" -H 'Sec-Fetch-Site: same-origin' "$@"
}

sign_in() {
	login_body=$(jq -nc --arg user "$1" --arg password "$2" '{username:$user,password:$password}')
	login_headers=$(panel -D - -o /dev/null -H 'content-type: application/json' -d "$login_body" "$URL/api/auth/login") || return 1
	printf '%s\n' "$login_headers" | tr -d '\r' | sed -n 's/^[Ss]et-[Cc]ookie: \(monitor_session=[^;]*\).*/\1/p'
}

agent_ready() {
	[ -f "$DIR/agent-state/ready.pid" ] && [ "$(cat "$DIR/agent-state/ready.pid")" = "$AGENT_PID" ]
}

"$HUB" --listen "${URL#http://}" --site "$PANEL_ORIGIN" --db "$DIR/hub.db" --themes "$DIR/themes" >"$DIR/hub.log" 2>&1 &
HUB_PID=$!
wait_for "the hub to be ready" "$HUB" --healthcheck --listen "${URL#http://}"
PASSWORD=$(sed -n 's/.*Emergency password: //p' "$DIR/hub.log")
[ -n "$PASSWORD" ] || fail "the hub printed no password"

COOKIE=$(sign_in admin "$PASSWORD")
[ -n "$COOKIE" ] || fail "sign-in returned no session cookie"

# Simulate the HTTP hop from an HTTPS reverse proxy to the loopback Hub.
panel -o /dev/null -H "Cookie: $COOKIE" -H 'content-type: application/json' \
	-d '{"name":"e2e","remark":"e2e-remark","group":"e2e-east"}' "$URL/api/nodes" ||
	fail "creating a node was refused"
# The token is read on its own, as the install dialog does: the node list
# carries strings agents report and must not carry it beside them.
ID=$(panel -H "Cookie: $COOKIE" "$URL/api/nodes" | jq -r '.nodes[0].id // empty')
TOKEN=$(panel -H "Cookie: $COOKIE" "$URL/api/nodes/$ID/token" | jq -r '.token // empty')
[ -n "$TOKEN" ] || fail "the panel shows no token for the new node"
[ -f "$DIR/hub.db.key" ] || fail "the hub did not create a master .key file beside hub.db"

mkdir -m 0700 "$DIR/agent-state"
cat >"$DIR/agent.env" <<EOF
MONITOR_SERVER=$URL
MONITOR_TOKEN=$TOKEN
MONITOR_INTERVAL=1
MONITOR_ALLOW_PRIVATE_PING=1
MONITOR_OPS_STATE_DIR=$DIR/agent-state
EOF

"$AGENT" --env-file "$DIR/agent.env" >"$DIR/agent.log" 2>&1 &
AGENT_PID=$!
wait_for "the node to report" reported
wait_for "the agent to write its authenticated readiness marker" agent_ready
# The panel's frame is cached for up to 1.9 s, and nothing an agent does renews
# it, so the one read above for the node's id may still predate the connection.
sleep 2

PUBLIC=$(curl -fsS "$URL/api/nodes")
ADMIN=$(panel -H "Cookie: $COOKIE" "$URL/api/nodes")

# The public check below would pass on a node that has no private fields at
# all, so the panel's view must carry them first.
echo "$ADMIN" | jq -e '.nodes[0] | .remark == "e2e-remark" and (.hostname // "") != "" and (.ip // "") != ""' \
	>/dev/null || fail "the panel's view lacks the private fields"
echo "$ADMIN" | jq -e --arg t "$TOKEN" 'any(.. | strings; contains($t)) | not' >/dev/null ||
	fail "the node list carries the token beside what agents report"

# No address, hostname, note or token reaches a visitor, neither under its own
# key nor as a value anywhere else in the response.
LEAKED=$(jq -nc --argjson a "$ADMIN" --argjson p "$PUBLIC" --arg t "$TOKEN" '
	[$p.nodes[0] | keys[] | select(IN("ip", "ipv4", "ipv6", "ipv4_pin", "ipv6_pin", "ipv4_auto", "ipv6_auto", "addresses", "hostname",
		"remark", "token"))]
	+ ([$p | .. | strings] as $shown
		| [($a.nodes[0] | .ip, .ipv4, .ipv6, .hostname, .remark), $t | select(. != "" and IN($shown[]))])')
[ "$LEAKED" = "[]" ] || fail "the public view discloses private fields or values"

# Official themes drop a node from the page when any of these core metrics is
# not a non-negative number.
BAD=$(echo "$PUBLIC" | jq -c '.nodes[0].metrics as $m
	| ["uptime", "cpu", "mem_total", "mem_used", "swap_total", "swap_used", "disk_total", "disk_used",
		"net_rx", "net_tx", "total_rx", "total_tx", "month_rx", "month_tx", "tcp", "udp", "procs"]
	| map(select(($m[.] | type) != "number" or $m[.] < 0))')
[ "$BAD" = "[]" ] || fail "the public metrics lack numeric $BAD: $PUBLIC"

# Sent once per connection, and stored silently empty when a name changes.
BAD=$(echo "$PUBLIC" | jq -c '.nodes[0] | {os, arch, cpu_cores, mem_total, agent_version}
	| to_entries | map(select(.value == "" or .value == 0 or .value == null) | .key)')
[ "$BAD" = "[]" ] || fail "the node's facts lack $BAD: $PUBLIC"

# The hub's own contract check; its warning is the only trace of a field the
# agent no longer sends that the views above do not carry, such as boot_id.
if grep -q 'reports without' "$DIR/hub.log"; then
	fail "the hub finds fields missing from the agent's reports"
fi

# v4.0 E2E checks: Prometheus `/api/metrics`, `/api/v1/fleet`, and sanitized `/s/<slug>` status page.
API_KEY=$(panel -H "Cookie: $COOKIE" \
	-H 'content-type: application/json' -d '{"name":"e2e-prom","scopes":"metrics,read"}' "$URL/api/api-keys" |
	jq -r '.key // empty')
[ -n "$API_KEY" ] || fail "creating a scoped API key returned no key"
METRICS_TXT=$(curl -fsS -H "Authorization: Bearer $API_KEY" "$URL/api/metrics")
printf '%s\n' "$METRICS_TXT" | grep -q 'rustprobe_node_online' ||
	fail "/api/metrics missing rustprobe_node_online: $METRICS_TXT"
METRICS_ALIAS=$(curl -fsS -H "Authorization: Bearer $API_KEY" "$URL/metrics")
printf '%s\n' "$METRICS_ALIAS" | grep -q 'rustprobe_hub_info' ||
	fail "/metrics alias missing rustprobe_hub_info: $METRICS_ALIAS"
FLEET_JSON=$(curl -fsS -H "Authorization: Bearer $API_KEY" "$URL/api/v1/fleet")
echo "$FLEET_JSON" | jq -e '.summary.total == 1 and .summary.online == 1' >/dev/null ||
	fail "/api/v1/fleet summary mismatch: $FLEET_JSON"

panel -o /dev/null -H "Cookie: $COOKIE" \
	-H 'content-type: application/json' \
	-d "{\"slug\":\"e2e-status\",\"title\":\"E2E Cloud\",\"node_ids\":[$ID],\"show_hardware\":false,\"show_matrix\":true}" \
	"$URL/api/admin/status-pages" || fail "creating status page failed"
SP_JSON=$(curl -fsS "$URL/api/status-pages/e2e-status")
echo "$SP_JSON" | jq -e '.page.title == "E2E Cloud" and (.nodes[0].cpu_name // "") == "" and (.domain_watches | type == "array")' >/dev/null ||
	fail "status page failed to strip hardware fields or include domain_watches: $SP_JSON"
curl -fsS "$URL/api/status-pages/e2e-status/rss.xml" | grep -q '<rss' ||
	fail "status page RSS feed invalid"

# v5.0 E2E checks: PWA manifest, VAPID public key, Push Monitor check-in, and GitOps YAML export.
curl -fsS "$URL/manifest.webmanifest" | jq -e '.display == "standalone"' >/dev/null ||
	fail "PWA manifest invalid"
curl -fsS "$URL/api/webpush/vapid-public-key" | jq -e '(.public_key // "") != ""' >/dev/null ||
	fail "VAPID public key missing"
PUSH_TOKEN=$(panel -H "Cookie: $COOKIE" \
	-H 'content-type: application/json' -d '{"name":"e2e-cron","interval_secs":300,"grace_secs":60}' \
	"$URL/api/push-monitors" | jq -r '.token // empty')
[ -n "$PUSH_TOKEN" ] || fail "creating push monitor returned no token"
curl -fsS "$URL/api/push/$PUSH_TOKEN?status=ok&ping=42&msg=ok" | jq -e '.ok == true' >/dev/null ||
	fail "external push monitor check-in failed"
panel -H "Cookie: $COOKIE" "$URL/api/admin/gitops/export?format=yaml" | grep -q 'push_monitors:' ||
	fail "GitOps YAML export missing push_monitors"

panel -o /dev/null -H "Cookie: $COOKIE" -H 'content-type: application/json' \
	-d '{"name":"e2e-private","group":"e2e-west","public":false}' "$URL/api/nodes" ||
	fail "creating the private node was refused"
for role in operator viewer; do
	group=e2e-east
	[ "$role" != viewer ] || group=e2e-west
	username=e2e-$role
	role_password=$(od -An -N24 -tx1 /dev/urandom | tr -d ' \n')
	body=$(jq -nc --arg user "$username" --arg password "$role_password" --arg role "$role" --arg group "$group" \
		'{username:$user,password:$password,role:$role,allowed_groups:$group}')
	panel -o /dev/null -H "Cookie: $COOKIE" -H 'content-type: application/json' -d "$body" "$URL/api/users" ||
		fail "creating the $role account was refused"
	role_cookie=$(sign_in "$username" "$role_password")
	[ -n "$role_cookie" ] || fail "the $role sign-in returned no session cookie"
	panel -H "Cookie: $role_cookie" "$URL/api/me" |
		jq -e --arg role "$role" --arg user "$username" --arg group "$group" \
			'.authed and .role == $role and .username == $user and .allowed_groups == [$group]' >/dev/null ||
		fail "the $role session has the wrong scope"
	panel -H "Cookie: $role_cookie" "$URL/api/nodes" |
		jq -e --arg group "$group" '[.nodes[].group] == [$group]' >/dev/null ||
		fail "the $role view did not return its assigned node group"
done

echo "e2e: $("$HUB" --help | head -1) with agent $(echo "$PUBLIC" | jq -r '.nodes[0].agent_version'): ok"
