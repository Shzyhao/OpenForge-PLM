#!/usr/bin/env bash
# OpenForge 统一验证入口（实纱沉淀：管道后 $? 是 tail 的退出码——假绿两轮；
# 验证命令一律重定向文件 + 独立捕获 EXIT，末尾汇总表，任一失败整体退出非 0）
#
# 用法：
#   ./scripts/verify-all.sh                # 默认 = backend + frontend
#   ./scripts/verify-all.sh --ai           # 追加 AI 网关 pytest
#   ./scripts/verify-all.sh --smoke        # 追加真栈 smoke(35) + authz-probe(21)，需 dev-up 已起栈
#   ./scripts/verify-all.sh --only smoke   # 只跑指定阶段：backend|frontend|ai|smoke（逗号分隔）
#   FORCE=1 ./scripts/verify-all.sh        # 栈运行中仍强制构建（默认拒绝——约定 #4：构建与服务绝不并行）
#
# 日志：logs/verify-<时间戳>/<stage>.log；失败阶段自动 tail 20 行。
set -u
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
usage() {
  cat <<'EOF'
OpenForge 统一验证入口
用法：
  ./scripts/verify-all.sh                # 默认 = backend + frontend
  ./scripts/verify-all.sh --ai           # 追加 AI 网关 pytest
  ./scripts/verify-all.sh --smoke        # 只跑真栈 smoke(35) + authz-probe(21)，需 dev-up 已起栈
  ./scripts/verify-all.sh --only smoke   # 只跑指定阶段：backend|frontend|ai|smoke（逗号分隔）
  FORCE=1 ./scripts/verify-all.sh        # 栈运行中仍强制构建（默认拒绝——约定 #4）
日志：logs/verify-<时间戳>/<stage>.log；失败阶段自动 tail 20 行。
EOF
}
STAMP="$(date +%Y%m%d-%H%M%S)"
LOG_DIR="$ROOT/logs/verify-$STAMP"
mkdir -p "$LOG_DIR"

WANT_BACKEND=1; WANT_FRONTEND=1; WANT_AI=0; WANT_SMOKE=0; ONLY=""
while [ $# -gt 0 ]; do
  case "$1" in
    --ai)    WANT_AI=1 ;;
    --smoke) WANT_SMOKE=1; WANT_BACKEND=0 ;;   # 冒烟要求栈已在跑，构建护栏必拒 backend——默认互斥
    --only)  [ $# -ge 2 ] || { echo "--only 需要值: backend|frontend|ai|smoke"; exit 2; }; ONLY="$2"; shift ;;
    -h|--help) usage; exit 0 ;;
    *) usage >&2; echo "未知参数: $1" >&2; exit 2 ;;
  esac
  shift
done
if [ -n "$ONLY" ]; then
  WANT_BACKEND=0; WANT_FRONTEND=0; WANT_AI=0; WANT_SMOKE=0
  IFS=',' read -ra _stages <<< "$ONLY"
  for s in "${_stages[@]}"; do
    case "$s" in
      backend)  WANT_BACKEND=1 ;;
      frontend) WANT_FRONTEND=1 ;;
      ai)       WANT_AI=1 ;;
      smoke)    WANT_SMOKE=1 ;;
      *) echo "未知阶段: $s"; exit 2 ;;
    esac
  done
fi

# 构建护栏（v1.20.0 实纱：栈在跑时重打包与运行中 JVM 争内存/击落在跑服务）
stack_running() {
  for p in 8080 8081 8082 8083 8084 8085 8086 8087 8088 8090 8094 8095; do
    if curl -s -m 1 "http://localhost:$p/actuator/health" 2>/dev/null | grep -q UP; then return 0; fi
  done
  return 1
}
if [ "$WANT_BACKEND" = 1 ] && [ "${FORCE:-0}" != 1 ] && stack_running; then
  echo "✗ 检测到运行中的服务栈（约定 #4 构建与服务不并行）。先 dev-down，或 FORCE=1 跳过此检查。"; exit 2
fi

declare -a NAMES=() RCS=() LOGS=()
run_stage() {
  local name="$1"; shift
  local log="$LOG_DIR/$name.log"
  echo "── [$name] 开始，日志 $log"
  "$@" > "$log" 2>&1
  local rc=$?
  NAMES+=("$name"); RCS+=("$rc"); LOGS+=("$log")
  if [ "$rc" = 0 ]; then echo "── [$name] ✓ 通过"; else echo "── [$name] ✗ 失败 (EXIT=$rc)"; tail -n 20 "$log"; fi
}

stage_backend() {
  (cd "$ROOT/backend" && mvn -B -ntp verify)
}
stage_frontend() {
  (cd "$ROOT/frontend" && npm run build && npm test)
}
stage_ai() {
  (cd "$ROOT/ai" && python -m pytest -q)
}
stage_smoke() {
  if ! curl -s -m 3 http://localhost:8080/actuator/health 2>/dev/null | grep -q UP; then
    echo "网关 :8080 未就绪——先 ./scripts/dev-up.sh（PROFILE=mono 省内存）再跑 --smoke" >&2
    return 3
  fi
  "$ROOT/scripts/smoke.sh" && "$ROOT/scripts/authz-probe.sh"
}

[ "$WANT_BACKEND" = 1 ]  && run_stage backend  stage_backend
[ "$WANT_FRONTEND" = 1 ] && run_stage frontend stage_frontend
[ "$WANT_AI" = 1 ]       && run_stage ai       stage_ai
[ "$WANT_SMOKE" = 1 ]    && run_stage smoke    stage_smoke

echo ""
echo "=== 验证汇总（日志目录 $LOG_DIR）==="
FAILED=0
for i in "${!NAMES[@]}"; do
  if [ "${RCS[$i]}" = 0 ]; then
    printf '  ✓ %-10s\n' "${NAMES[$i]}"
  else
    printf '  ✗ %-10s EXIT=%s  %s\n' "${NAMES[$i]}" "${RCS[$i]}" "${LOGS[$i]}"
    FAILED=1
  fi
done
[ "$FAILED" = 0 ] && echo "全部通过" || echo "存在失败阶段"
exit $FAILED
