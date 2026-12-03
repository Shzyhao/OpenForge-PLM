#!/usr/bin/env bash
# 契约快照抓取（v1.43 契约层回归扩面）：真栈登录后抓核心列表端点响应样本入库
# frontend/src/test/contract/，供 contract.test.ts 做「页面 mock 形状 ⊆ 真栈响应形状」对齐断言
# ——2026-11-24 审查 10 项高严重度契约缺陷的盲区即"页面 mock 自造形状 vs 真实形状"漂移。
#
# 前置：dev-up 已起栈（GW 可用，admin 密码可登录）；fixtures 入库后 git diff 审阅形状变化
# 并重跑受影响页面 vitest。刷新频率：涉及列表接口/页面前端改动的批次刷新一次即可。
# 用法：GW=http://localhost:8080 ./scripts/contract-snapshot.sh [admin密码]
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
GW="${GW:-http://localhost:8080}"
PASSWORD="${1:-${ADMIN_INITIAL_PASSWORD:-smoke-test-2026}}"
OUT="$ROOT/frontend/src/test/contract"
mkdir -p "$OUT"

LOGIN_BODY=$(python -c 'import json,sys;print(json.dumps({"username":"admin","password":sys.argv[1]}))' "$PASSWORD")
TOKEN=$(curl -s -m 5 -X POST "$GW/api/v1/auth/login" -H "Content-Type: application/json" -d "$LOGIN_BODY" \
  | python -c "import sys,json;print(json.load(sys.stdin).get('data',{}).get('accessToken',''))")
[ -n "$TOKEN" ] || { echo "✗ 登录失败（网关 $GW）"; exit 1; }

fetch() {  # fetch <名称> <路径>——临时文件原子写（-f 防 4xx/5xx 错误体截空入库），
  # 校验 code==0 且有样本行后剥顶层 traceId（易变值，防整行 diff 噪音）再入库
  local tmp; tmp="$(mktemp)"
  if ! curl -sf -m 8 "$GW$2" -H "Authorization: Bearer $TOKEN" > "$tmp"; then
    rm -f "$tmp"; echo "  ✗ $1 请求失败"; exit 1
  fi
  python - "$tmp" "$1" <<'PY'
import json, sys
path, name = sys.argv[1], sys.argv[2]
d = json.load(open(path, encoding='utf-8'))
assert d.get('code') == 0, f"{name}: code!=0 ({d.get('message')})"
rows = (d.get('data') or {}).get('list') if isinstance(d.get('data'), dict) else d.get('data')
assert rows, f"{name}: 无样本数据（先在栈里制造一条该域数据再抓）"
d.pop('traceId', None)
json.dump(d, open(path, 'w', encoding='utf-8'), ensure_ascii=False)
PY
  mv "$tmp" "$OUT/$1.json"
  echo "  ✓ $1.json"
}

fetch parts         "/api/v1/parts?page=1&pageSize=5"
fetch docs          "/api/v1/docs?page=1&pageSize=5"
fetch drawings      "/api/v1/drawings?page=1&pageSize=5"
fetch changes       "/api/v1/changes/requests?page=1&pageSize=5"
fetch tasks         "/api/v1/workflow/tasks/my"
fetch notifications "/api/v1/notifications?page=1&size=5"

echo "快照完成：$OUT（git diff 审阅形状变化，重跑受影响页面 vitest）"
