#!/bin/sh
# pids 守护：回收泄漏的 Playwright MCP 实例，并在 pids 占用过高时用 Gotify 告警。
#
# issue #1：Playwright MCP 实例随会话累积不释放，长期运行会把容器 cgroup 的 pids 上限
# 打满，之后连 bash 都 spawn 不出来。判定与回收条件见 scripts/reap-playwright-mcp.mjs，
# 本脚本负责"定期跑一次回收 + 占用超阈值时推送告警"，由宿主 cron 定时调用。
#
# 用法：sh scripts/pids-guard.sh
# 环境变量：
#   GOTIFY_URL / GOTIFY_APP_TOKEN  告警用，缺省时只回收不推送
#   DSH_CONTAINER_NAME             可选，容器名，默认 dsh
#   DSH_PIDS_ALERT_PCT             可选，告警阈值百分比，默认 80
#   DSH_MCP_REAP_MIN_AGE           可选，只回收存活超过该秒数的实例，默认 86400（24 小时）
#   DSH_PIDS_STATE_DIR             可选，告警去重状态目录，默认 <仓库根>/.state
#   DOCKER_BIN                     可选，docker 可执行文件，默认 docker

set -eu

script_dir=$(cd -- "$(dirname -- "$0")" && pwd)
repo_dir=$(dirname -- "$script_dir")

# 从 .env 取需要的两项：按 key=value 解析，不执行文件内容，也兼容 CRLF 行尾。
dotenv() {
	[ -f "$repo_dir/.env" ] || return 0
	sed -n "s/^$1=//p" "$repo_dir/.env" | tail -n 1 | tr -d '\r'
}
GOTIFY_URL=${GOTIFY_URL:-$(dotenv GOTIFY_URL)}
GOTIFY_APP_TOKEN=${GOTIFY_APP_TOKEN:-$(dotenv GOTIFY_APP_TOKEN)}

container=${DSH_CONTAINER_NAME:-dsh}
alert_pct=${DSH_PIDS_ALERT_PCT:-80}
min_age=${DSH_MCP_REAP_MIN_AGE:-86400}
state_dir=${DSH_PIDS_STATE_DIR:-$repo_dir/.state}
: "${DOCKER_BIN:=docker}"

# 容器没跑就静默退出：没有可回收的对象，也不用告警。
running=$("$DOCKER_BIN" inspect --format '{{.State.Running}}' "$container" 2>/dev/null) || exit 0
[ "$running" = "true" ] || exit 0

# 读容器内某个 cgroup 文件的单行数值。
cgroup_read() {
	"$DOCKER_BIN" exec "$container" cat "$1" 2>/dev/null
}

before_cur=$(cgroup_read /sys/fs/cgroup/pids.current) || exit 0
max=$(cgroup_read /sys/fs/cgroup/pids.max) || exit 0
case "${before_cur}${max}" in
*[!0-9]*) exit 0 ;;
esac
[ "$max" -gt 0 ] || exit 0

reap_log=$("$DOCKER_BIN" exec -i -e DSH_MCP_REAP_APPLY=1 -e "DSH_MCP_REAP_MIN_AGE=$min_age" \
	"$container" node --input-type=module - <"$script_dir/reap-playwright-mcp.mjs" 2>&1) || true
reaped=$(printf '%s\n' "$reap_log" | sed -n 's/.*reaped=\([0-9]\{1,\}\).*/\1/p' | tail -n 1)
reaped=${reaped:-0}

after_cur=$(cgroup_read /sys/fs/cgroup/pids.current) || after_cur=$before_cur
case "$after_cur" in
"" | *[!0-9]*) after_cur=$before_cur ;;
esac
pct=$((after_cur * 100 / max))

echo "$(date '+%F %T') pids ${before_cur}->${after_cur}/${max} (${pct}%) reaped=${reaped} min-age=${min_age}s"

if [ "$pct" -lt "$alert_pct" ]; then
	exit 0
fi

if [ -z "${GOTIFY_URL:-}" ] || [ -z "${GOTIFY_APP_TOKEN:-}" ]; then
	echo "pids 占用 ${pct}% 超过阈值 ${alert_pct}%，但缺少 GOTIFY_URL / GOTIFY_APP_TOKEN，无法告警" >&2
	exit 0
fi

# 去重：一小时内、且比例没有比上次告警再涨 5 个点以上，就只写日志不重复推送。
state_file="$state_dir/last-pids-alert"
now=$(date +%s)
if [ -f "$state_file" ]; then
	read -r last_epoch last_pct <"$state_file" || true
	if [ $((now - ${last_epoch:-0})) -lt 3600 ] && [ "$pct" -le "$((${last_pct:-0} + 5))" ]; then
		exit 0
	fi
fi

curl -fsS --max-time 15 -X POST "${GOTIFY_URL%/}/message?token=${GOTIFY_APP_TOKEN}" \
	--form-string "title=DSH 容器 pids 占用过高" \
	--form-string "message=pids ${after_cur}/${max}（${pct}%），本次回收 ${reaped} 个泄漏的 Playwright MCP 实例" \
	--form-string "priority=8" >/dev/null

umask 077
mkdir -p "$state_dir"
printf '%s %s\n' "$now" "$pct" >"$state_file"
echo "$(date '+%F %T') 已推送 pids 告警（${pct}%）"
