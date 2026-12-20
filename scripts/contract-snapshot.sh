#!/usr/bin/env bash
# 契约快照抓取（v1.43 契约层回归扩面）：真栈登录后抓核心列表端点响应样本入库
# frontend/src/test/contract/，供 contract.test.ts 做「页面 mock 形状 ⊆ 真栈响应形状」对齐断言
# ——2026-11-24 审查 10 项高严重度契约缺陷的盲区即"页面 mock 自造形状 vs 真实形状"漂移。
# 2026-12-19 按页扩面：文档页补文件列表；集成页补连接器列表 / 详情 / 模板 / 执行日志 / 死信队列。
#
# 会往目标栈写数据（仅限要抓的那几个域，幂等）：建连接器 contract_sample（草稿，不发布——发布了也不会跑）、
# 对它试运行一次落一条执行日志、建文档「契约样本文档」（没有才建）并上传一个文件。所以只对回环地址的栈执行；
# 确实要对别的地址跑时 ALLOW_REMOTE=1——死信快照取的是栈里真实的一行（入参 / 失败原因会进仓库）。
#
# 刷新 diff：有样本的域（文档、连接器）翻页只留样本行，库内其它数据增减不影响；其余域仍是首页原样，
# 死信取最新一条——内容随环境变，这几份每次刷新都会有 diff，看形状别看值。
# 死信取库里最新的一条（任何状态），没法同步造：库里一条都没有时保留旧快照并提示。
#
# 前置：dev-up 已起栈（GW 可用，admin 密码可登录）；fixtures 入库后 git diff 审阅形状变化
# 并重跑受影响页面 vitest。刷新频率：涉及列表接口/页面前端改动的批次刷新一次即可。
# 用法：GW=http://localhost:8080 ./scripts/contract-snapshot.sh [admin密码]
#       ONLY="connectors connector_detail" 同上——只抓指定的快照（空格分隔），其余保留库内旧快照；名字写错直接报错
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
GW="${GW:-http://localhost:8080}"
PASSWORD="${1:-${ADMIN_INITIAL_PASSWORD:-smoke-test-2026}}"
ONLY="${ONLY:-}"

python - "$ROOT" "$GW" "$PASSWORD" "$ONLY" <<'PY'
import http.client, json, os, sys, urllib.error, urllib.parse, urllib.request

root, gw, password, only = sys.argv[1:5]
sys.stdout.reconfigure(encoding="utf-8")
out_dir = os.path.join(root, "frontend", "src", "test", "contract")
os.makedirs(out_dir, exist_ok=True)
failures = []
SAMPLE_CODE = "contract_sample"
SAMPLE_DOC = "契约样本文档"
KNOWN = {"parts", "docs", "doc_files", "drawings", "changes", "tasks", "notifications",
         "connectors", "connector_detail", "connector_exec_logs", "connector_presets", "connector_dlq"}
HINTS = {"connector_dlq": "库里有任何状态的死信即可——跑一遍 e2e「骨架20」，或建一个定时触发、出站地址不可达的连接器发布后等约 35 秒"}
# 直连，不走系统 / 环境变量里的代理（本脚本只对回环地址执行；开了系统代理的机器上走代理会连不上本机栈）
OPENER = urllib.request.build_opener(urllib.request.ProxyHandler({}))

only_set = set(only.split())
unknown = sorted(only_set - KNOWN)
if unknown:
    sys.exit("✗ ONLY 里有未知的快照名：%s（可用：%s）" % ("、".join(unknown), " ".join(sorted(KNOWN))))
host = (urllib.parse.urlparse(gw).hostname or "").lower()
if host not in ("localhost", "127.0.0.1", "::1") and os.environ.get("ALLOW_REMOTE", "") != "1":
    sys.exit("✗ 拒绝对非本机栈执行（GW=%s）：本脚本会建连接器 / 文档并上传文件；"
             "确实要对别的地址跑时带 ALLOW_REMOTE=1" % gw)


def call(method, path, token=None, body=None, raw=None, content_type=None):
    """→ (HTTP 状态码, 响应 JSON)。HTTP ≥ 400 时响应体能解析就原样返回；连不上 / 超时 / 响应不是 JSON
    一律包成 {"code": -1, "message": …}，不抛异常——单项失败不中断其余快照。"""
    data, headers = None, {}
    if body is not None:
        data = json.dumps(body).encode("utf-8")
        headers["Content-Type"] = "application/json"
    if raw is not None:
        data = raw
        headers["Content-Type"] = content_type
    if token:
        headers["Authorization"] = "Bearer " + token
    req = urllib.request.Request(gw + path, data=data, method=method, headers=headers)
    try:
        with OPENER.open(req, timeout=10) as resp:
            status, text = resp.status, resp.read().decode("utf-8")
    except urllib.error.HTTPError as e:
        status, text = e.code, e.read().decode("utf-8", "replace")
    except (urllib.error.URLError, OSError, http.client.HTTPException) as e:
        return 0, {"code": -1, "message": "请求失败：%s" % (getattr(e, "reason", None) or e)}
    try:
        return status, json.loads(text)
    except ValueError:
        return status, {"code": -1, "message": "响应不是 JSON：%s" % text[:200]}


def ok(resp, what):
    """健康响应（HTTP 200 且 code==0）→ 响应体；否则记一笔未完成，返回 None（不中断其余快照）。"""
    status, body = resp
    if status == 200 and isinstance(body, dict) and body.get("code") == 0:
        return body
    failures.append(what)
    print("  ✗ %s：HTTP %s code=%s msg=%s" % (
        what, status, body.get("code"), body.get("message")))
    return None


def payload(resp, what):
    """ok() 的响应体里取 data。"""
    body = ok(resp, what)
    return None if body is None else body.get("data")


def wanted(name):
    return not only_set or name in only_set


def find_row(path, pred, what):
    """分页找第一条满足 pred 的行（页大小以服务端实际返回为准）；找不到返回 None。"""
    sep = "&" if "?" in path else "?"
    page = 1
    while True:
        data = payload(call("GET", "%s%spage=%d&pageSize=200" % (path, sep, page), token), what)
        if data is None:
            return None
        hit = next((r for r in data["list"] if pred(r)), None)
        if hit or page * data["pageSize"] >= data["total"]:
            return hit
        page += 1


def fetch(name, path, keep=None, keep_old_on_empty=False):
    """抓一个端点入库。path 带 {page} 时翻页找样本（页大小以服务端返回为准），翻完为止。
    keep：None=整份；'object'=单对象响应；'k=v'=只留 k 等于 v 的行（分页壳同步改写）。
    keep_old_on_empty：库里没有样本行、而旧快照已在库时保留旧快照并提示（不算失败）。
    校验 code==0 且有样本行后剥顶层 traceId（易变值，防整行 diff 噪音），临时文件原子写。"""
    if not wanted(name):
        print("  - %s（ONLY 之外，保留旧快照）" % name)
        return None
    page = 1
    while True:
        body = ok(call("GET", path.replace("{page}", str(page)), token), name)
        if body is None:
            return None
        data = body.get("data")
        paged = isinstance(data, dict) and "list" in data
        if keep == "object":
            rows = [data] if isinstance(data, dict) and data else None
        else:
            rows = data.get("list") if paged else data
            if keep:
                key, value = keep.split("=", 1)
                rows = [r for r in rows or [] if r.get(key) == value]
        if rows or "{page}" not in path or not paged or data["page"] * data["pageSize"] >= data["total"]:
            break
        page += 1
    if paged and keep and keep != "object":
        data["list"], data["total"] = rows, len(rows)
    if not rows:
        if keep_old_on_empty and os.path.exists(os.path.join(out_dir, name + ".json")):
            print("  - %s：库里没有样本行，保留旧快照（要有：%s）" % (name, HINTS.get(name, "")))
            return None
        failures.append(name)
        print("  ✗ %s 无样本数据（%s）" % (name, HINTS.get(name, "先在栈里制造一条该域数据再抓")))
        return None
    body.pop("traceId", None)
    tmp = os.path.join(out_dir, name + ".json.tmp")
    with open(tmp, "w", encoding="utf-8", newline="\n") as f:
        json.dump(body, f, ensure_ascii=False)
    os.replace(tmp, os.path.join(out_dir, name + ".json"))
    print("  ✓ %s.json" % name)
    return body


data = payload(call("POST", "/api/v1/auth/login", body={"username": "admin", "password": password}),
               "登录（网关 %s）" % gw) or {}
token = data.get("accessToken") or data.get("token")
if not token:
    sys.exit(1)

# —— 样本自播种（只播本次要抓的域）——
conn_id = None
if any(wanted(n) for n in ("connectors", "connector_detail", "connector_exec_logs")):
    row = find_row("/api/v1/connectors", lambda r: r.get("connCode") == SAMPLE_CODE, "连接器列表")
    if row:
        conn_id = row["id"]
    elif "连接器列表" not in failures:
        created = payload(call("POST", "/api/v1/connectors", token, {
            "connCode": SAMPLE_CODE, "connName": "契约样本连接器", "connType": "HTTP_REST",
            "description": "契约形状快照样本（scripts/contract-snapshot.sh 自播种；勿删、勿发布）",
            "spec": {"schemaVersion": 1, "method": "GET", "url": "http://127.0.0.1:9/contract-sample"},
            # 带上触发配置是为了让摘要 / 详情的形状覆盖 trigger 字段；cron 定在 1 月 1 日 04:00，发布了也不会跑
            "triggerType": "CRON", "trigger": {"cron": "0 0 4 1 1 *"}}), "创建样本连接器")
        if created:
            conn_id = created["id"]
            print("  + 已播种样本连接器 %s（id=%s，草稿）" % (SAMPLE_CODE, conn_id))
if conn_id and wanted("connector_exec_logs"):
    # 出站地址是没人监听的 127.0.0.1:9：白名单没放行时落 BLOCKED，放行时落 FAILED（连接被拒）——都是执行日志样本，且不会打到任何真实目标
    logs = payload(call("GET", "/api/v1/connectors/%d/exec-logs?page=1&pageSize=1" % conn_id, token), "样本执行日志")
    if logs is not None and not logs["list"]:
        ok(call("POST", "/api/v1/connectors/%d/test" % conn_id, token, {"params": {}}), "样本连接器试运行")

doc_id = None
if any(wanted(n) for n in ("docs", "doc_files")):
    row = find_row("/api/v1/docs", lambda r: r.get("title") == SAMPLE_DOC, "文档列表")
    if row:
        doc_id = row["id"]
    elif "文档列表" not in failures:
        created = payload(call("POST", "/api/v1/docs", token, {"title": SAMPLE_DOC, "docType": "GENERAL"}), "创建样本文档")
        if created:
            doc_id = created["id"]
            print("  + 已播种样本文档「%s」（id=%s）" % (SAMPLE_DOC, doc_id))
    if doc_id and wanted("doc_files"):
        files = payload(call("GET", "/api/v1/docs/%d/files" % doc_id, token), "文档文件列表")
        if files is not None and not files:
            boundary = "----openforge-contract-snapshot"
            head = ('--%s\r\nContent-Disposition: form-data; name="file"; filename="contract-sample.txt"\r\n'
                    'Content-Type: text/plain; charset=utf-8\r\n\r\n' % boundary).encode("utf-8")
            raw = head + "契约样本文件（形状快照用）\n".encode("utf-8") + ("\r\n--%s--\r\n" % boundary).encode("utf-8")
            ok(call("POST", "/api/v1/docs/%d/files" % doc_id, token, raw=raw,
                    content_type="multipart/form-data; boundary=" + boundary), "上传样本文件")

# —— 抓取（留样本行的域：path 带 {page} + keep）——
fetch("parts", "/api/v1/parts?page=1&pageSize=5")
fetch("docs", "/api/v1/docs?page={page}&pageSize=200", "title=" + SAMPLE_DOC)
if doc_id:
    fetch("doc_files", "/api/v1/docs/%d/files" % doc_id)
fetch("drawings", "/api/v1/drawings?page=1&pageSize=5")
fetch("changes", "/api/v1/changes/requests?page=1&pageSize=5")
fetch("tasks", "/api/v1/workflow/tasks/my")
fetch("notifications", "/api/v1/notifications?page=1&size=5")
fetch("connectors", "/api/v1/connectors?page={page}&pageSize=200", "connCode=" + SAMPLE_CODE)
if conn_id:
    fetch("connector_detail", "/api/v1/connectors/%d" % conn_id, "object")
    fetch("connector_exec_logs", "/api/v1/connectors/%d/exec-logs?page=1&pageSize=1" % conn_id)
fetch("connector_presets", "/api/v1/connectors/presets")
# 死信没法同步造：取库里最新的一条（任何状态，形状相同）；库里一条都没有时保留旧快照
fetch("connector_dlq", "/api/v1/connectors/dlq?page=1&pageSize=1", keep_old_on_empty=True)

if failures:
    sys.exit("✗ 快照未全部完成（%s）；其余已入库，git diff 审阅形状变化" % "、".join(failures))
print("快照完成：%s（git diff 审阅形状变化，重跑受影响页面 vitest）" % out_dir)
PY
