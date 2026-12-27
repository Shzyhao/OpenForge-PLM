#!/usr/bin/env bash
# 契约快照抓取（v1.43 契约层回归扩面）：真栈登录后抓核心列表端点响应样本入库
# frontend/src/test/contract/，供 contract.test.ts 做「页面 mock 形状 ⊆ 真栈响应形状」对齐断言
# ——2026-11-24 审查 10 项高严重度契约缺陷的盲区即"页面 mock 自造形状 vs 真实形状"漂移。
# 2026-12-19 按页扩面：文档页补文件列表；集成页补连接器列表 / 详情 / 模板 / 执行日志 / 死信队列。
# 2026-12-21 再扩面：集成页的凭据库 / AI 模型、对象建模、流程定义、回收站（物料 / 文档 / 图纸 / 知识 / 项目五个域——BOM / 变更
# 两个域的样本要发布父件 / 走完审批才造得出，暂未钉）。样本同样自播种、只留样本行，开发库里的真实条目不进仓库：
# 凭据 / 模型 / 对象各一条 contract_sample（AI 模型建成即停用，不进 ai-gateway 路由；对象是不发布的草稿，不建表）、
# 流程一版 contract_sample_flow；回收站样本是「建一条再软删」，名称都带「契约样本」——它们是样本不是残留，别清出回收站。
# 2026-12-22 再扩面：项目页（项目列表 + 任务列表）、知识库页（条目列表 + 语义检索结果）、机构页（组织树）、
# 编号规则页（规则列表 + 计数器水位 + 取号预览）。样本：项目「契约样本项目」及其一条任务、知识条目「契约样本知识」、
# 根组织 contract_sample_org、编号规则 contract_sample_rule（常量 + 5 位流水、不重置——计数器只有一行，水位与预览不随日期变；
# 编号规则没有删除接口，它会一直留着）。
# 2026-12-25 再扩面：安全日志页（登录日志 + 操作审计）、模块管理页（模块注册表全量视图）。登录日志样本是一次「不存在的
# 账号登录失败」（固定用户名 contract_sample_login：不计失败次数、不会触发锁定，库里已有就不重复造）；审计日志样本取模块 doc
# 首次注册那一行（MODULE_REGISTER——模块第一次注册时写、行会一直留着，不用造）；模块注册表只留 connector 一行，心跳时刻入库时冻结。
# 2026-12-26 再扩面：界面设计器页（对象详情 + 列表布局 + 表单布局）。布局样本是给样本对象 contract_sample 设计并保存的
# 两个布局（标签 / 列宽 / 跨列各带一个，每次抓取都按同一份设计重存）。
# 2026-12-26（用户拍板项落地批）再扩面：项目编辑、知识编辑、知识上传、布局「恢复默认」四个写端点的响应（都是单对象响应）。
# 它们的样本是现成的：样本项目 / 样本知识按原值重写一遍（PUT 是整体覆盖，同值重写不改内容）；上传样本每抓一次新建一条、
# 抓完立刻软删并彻底删除（不留残留）；布局恢复默认抓的是样本对象的列表布局——抓完把样本设计重新存回去。
# 2026-12-27 再扩面：任务编辑端点的响应（单对象）。样本是现成的样本任务：按固定值重写一遍（标题不变、执行人留空、
# 截止日期给一个定值——任务列表快照里的截止日期因此是定值）。
#
# 会往目标栈写数据（仅限要抓的那几个域，幂等、先查后建）：建连接器 contract_sample（草稿，不发布——发布了也不会跑）、
# 对它试运行一次落一条执行日志、建文档「契约样本文档」并上传一个文件、上面 2026-12-21 / 2026-12-22 两批样本、
# 2026-12-25 的一次失败登录（登录日志样本）、2026-12-26 给样本对象存的两个布局，以及同日用户拍板项落地批的
# 样本项目 / 样本知识同值重写、一条上传后即清掉的样本知识、样本对象列表布局的恢复默认与重存，以及 2026-12-27 起的样本任务按固定值重写。所以只对回环地址的栈执行；
# 确实要对别的地址跑时 ALLOW_REMOTE=1——死信快照取的是栈里真实的一行（入参 / 失败原因会进仓库）。
# 知识样本建的时候会算一次向量，软删后向量表里那一行留着；回收站样本每个域首次创建消耗一个编号；编号规则样本首次创建后取一个号（落计数器）。
#
# 刷新 diff：有样本的域（文档、连接器与 2026-12-21 起新增的各域）只留样本行，库内其它数据增减不影响；其余域仍是首页原样，
# 死信取最新一条——内容随环境变，这几份每次刷新都会有 diff，看形状别看值。
# 死信取库里最新的一条（任何状态），没法同步造：库里一条都没有时保留旧快照并提示。
# 模块注册表的心跳时刻（heartbeatAt）每 30 秒一跳，入库时冻结成固定值。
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
SAMPLE_FLOW = "contract_sample_flow"
KNOWN = {"parts", "docs", "doc_files", "drawings", "changes", "tasks", "notifications",
         "connectors", "connector_detail", "connector_exec_logs", "connector_presets", "connector_dlq",
         "credentials", "ai_providers", "meta_objects", "workflow_defs",
         "recycle_parts", "recycle_docs", "recycle_drawings", "recycle_knowledge", "recycle_projects",
         "projects", "project_tasks", "knowledge", "knowledge_search", "orgs",
         "number_rules", "number_counters", "number_preview",
         "login_logs", "audit_logs", "modules_admin",
         "meta_object", "meta_layout_list", "meta_layout_form",
         "project_update", "knowledge_update", "knowledge_upload", "layout_reset", "project_task_update"}
HINTS = {"connector_dlq": "库里有任何状态的死信即可——跑一遍 e2e「骨架20」，或建一个定时触发、出站地址不可达的连接器发布后等约 35 秒",
         "knowledge_search": "检索的是样本条目正文里的独有词，样本必在结果里——不在多半是内存向量库重启过、样本的向量没了："
                             "把「契约样本知识」软删并彻底删除后重跑，脚本会重建"}
# 直连，不走系统 / 环境变量里的代理（本脚本只对回环地址执行；开了系统代理的机器上走代理会连不上本机栈）
OPENER = urllib.request.build_opener(urllib.request.ProxyHandler({}))

only_set = set(only.split())
unknown = sorted(only_set - KNOWN)
if unknown:
    sys.exit("✗ ONLY 里有未知的快照名：%s（可用：%s）" % ("、".join(unknown), " ".join(sorted(KNOWN))))
host = (urllib.parse.urlparse(gw).hostname or "").lower()
if host not in ("localhost", "127.0.0.1", "::1") and os.environ.get("ALLOW_REMOTE", "") != "1":
    sys.exit("✗ 拒绝对非本机栈执行（GW=%s）：本脚本会建样本数据（连接器 / 文档 / 凭据 / AI 模型 / 对象 / 流程 / 回收站样本，"
             "以及项目 / 知识条目 / 组织 / 编号规则样本、样本对象的两个布局）、上传文件、制造一次失败登录（登录日志样本）；"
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
        rows = data.get("list") if data.get("list") is not None else data.get("items")   # 对象建模的分页壳是 items
        hit = next((r for r in rows or [] if pred(r)), None)
        if hit or page * data["pageSize"] >= data["total"]:
            return hit
        page += 1


def fetch(name, path, keep=None, keep_old_on_empty=False, freeze=None, method="GET", req=None, raw=None, content_type=None,
          real=None):
    """抓一个端点入库。path 带 {page} 时翻页找样本（页大小以服务端返回为准），翻完为止。
    keep：None=整份；'object'=单对象响应；'k=v'=只留 k 等于 v 的行（分页壳同步改写）。
    keep_old_on_empty：库里没有样本行、而旧快照已在库时保留旧快照并提示（不算失败）。
    freeze：{字段: 固定值}——心跳时刻这类每次抓取都在变的值，入库时冻结成固定值（只钉形状不钉值，防整行 diff 噪音）。
    method / req / raw / content_type：抓写端点的响应（2026-12-26 起：编辑 / 上传 / 恢复默认），含义同 call()；
    写端点都是单对象响应，配 keep='object'。real：传一个 dict 进来时，冻结之前把首行的真实值拷进去
    （冻结只该影响入库的文件——抓完要按真实 id 清理样本时用它，别拿返回值里的冻结值去删）。
    校验 code==0 且有样本行后剥顶层 traceId（易变值，防整行 diff 噪音），临时文件原子写。"""
    if not wanted(name):
        print("  - %s（ONLY 之外，保留旧快照）" % name)
        return None
    page = 1
    while True:
        body = ok(call(method, path.replace("{page}", str(page)), token, req, raw, content_type), name)
        if body is None:
            return None
        data = body.get("data")
        # 分页壳：多数域是 {list, total, page, pageSize}，对象建模是 {items, total, page, pageSize}
        list_key = next((k for k in ("list", "items")
                         if isinstance(data, dict) and isinstance(data.get(k), list)), None)
        paged = list_key is not None
        if keep == "object":
            rows = [data] if isinstance(data, dict) and data else None
        else:
            rows = data.get(list_key) if paged else data
            if keep:
                key, value = keep.split("=", 1)
                rows = [r for r in rows or [] if str(r.get(key)) == value]   # 按字符串比：id 这类数值列也能过滤
        if rows or "{page}" not in path or not paged or data["page"] * data["pageSize"] >= data["total"]:
            break
        page += 1
    if paged and keep and keep != "object":
        data[list_key], data["total"] = rows, len(rows)
    elif isinstance(data, list) and data is not rows:
        data[:] = rows   # 不分页的数组响应（待办 / 回收列表 / 流程定义）：原地换成过滤后的行，写盘的才是样本
    if not rows:
        if keep_old_on_empty and os.path.exists(os.path.join(out_dir, name + ".json")):
            print("  - %s：库里没有样本行，保留旧快照（要有：%s）" % (name, HINTS.get(name, "")))
            return None
        failures.append(name)
        print("  ✗ %s 无样本数据（%s）" % (name, HINTS.get(name, "先在栈里制造一条该域数据再抓")))
        return None
    if real is not None and rows and isinstance(rows[0], dict):
        real.update(rows[0])
    for r in rows:
        for k, v in (freeze or {}).items():
            if isinstance(r, dict) and k in r:
                r[k] = v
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

# —— 2026-12-21 扩面的样本（同样只播本次要抓的域）——
# 凭据库：占位值不是任何真实凭据；列表接口不回显密文
if wanted("credentials") and not find_row("/api/v1/connector-credentials", lambda r: r.get("credCode") == SAMPLE_CODE, "凭据库") \
        and "凭据库" not in failures:
    if payload(call("POST", "/api/v1/connector-credentials", token, {
            "credCode": SAMPLE_CODE, "credName": "契约样本凭据", "authType": "API_KEY_HEADER",
            "secret": "contract-sample-placeholder", "extra": '{"headerName":"X-Contract-Sample"}'}), "创建样本凭据"):
        print("  + 已播种样本凭据 %s" % SAMPLE_CODE)

# AI 模型：建成即停用——启用的供应商会进 ai-gateway 的路由，样本地址没人监听
if wanted("ai_providers") and not find_row("/api/v1/ai-providers", lambda r: r.get("providerCode") == SAMPLE_CODE, "AI 模型列表") \
        and "AI 模型列表" not in failures:
    created = payload(call("POST", "/api/v1/ai-providers", token, {
        "providerCode": SAMPLE_CODE, "providerName": "契约样本模型（停用）", "baseUrl": "http://127.0.0.1:9/v1",
        "apiKey": "contract-sample-placeholder", "model": "contract-sample-model", "enabled": 0, "priority": 999}),
        "创建样本 AI 模型")
    if created:
        ok(call("PUT", "/api/v1/ai-providers/%d" % created["id"], token, {"enabled": 0}), "停用样本 AI 模型")
        print("  + 已播种样本 AI 模型 %s（已停用）" % SAMPLE_CODE)

# 对象建模：不发布的草稿（发布才会建表），只占一行元数据。2026-12-26 起界面设计器的三个域（详情 + 两个布局）也拿它当样本
meta_obj_id = None
if any(wanted(n) for n in ("meta_objects", "meta_object", "meta_layout_list", "meta_layout_form", "layout_reset")) \
        and "对象列表" not in failures:
    row = find_row("/api/v1/meta/objects", lambda r: r.get("objectKey") == SAMPLE_CODE, "对象列表")
    if row:
        meta_obj_id = row["id"]
    elif "对象列表" not in failures:   # 列表没查成（上面已记未完成）就别建：库里可能已经有
        created = payload(call("POST", "/api/v1/meta/objects", token, {
            "objectKey": SAMPLE_CODE, "displayName": "契约样本对象",
            "fields": [{"fieldKey": "name", "displayName": "名称", "fieldType": "STRING", "required": True,
                        "maxLength": 64, "refObject": None, "refField": None}]}), "创建样本对象")
        if created:
            meta_obj_id = created["id"]
            print("  + 已播种样本对象 %s（草稿，不发布）" % SAMPLE_CODE)
# 布局样本：给样本对象设计两个布局（列表布局带标签 / 列宽，表单布局带跨列）。只播本次要抓的那一类；每次抓取都按同一份
# 设计重存——PUT 本身是 upsert，样本对象是脚本自有的：有人在设计器里改过它，重抓时也会纠回来
if meta_obj_id:
    for layout_type, sample_fields in (("LIST", [{"fieldKey": "name", "visible": True, "label": "样本名称", "width": 160}]),
                                       ("FORM", [{"fieldKey": "name", "visible": True, "colSpan": 2}])):
        # layout_reset 抓的是列表布局的恢复默认：抓之前得先有一份设计，所以它也要播列表布局
        if not (wanted("meta_layout_%s" % layout_type.lower()) or (layout_type == "LIST" and wanted("layout_reset"))):
            continue
        if ok(call("PUT", "/api/v1/meta/objects/%d/layouts/%s" % (meta_obj_id, layout_type), token, {"fields": sample_fields}),
               "设计样本%s布局" % layout_type):
            print("  + 已给样本对象 %s 存了 %s 布局（%s）" % (SAMPLE_CODE, layout_type, "标签 / 列宽" if layout_type == "LIST" else "跨列"))

# 流程定义：固定一版的最简流程（审批人填平台角色 ADMINS）。e2e 的固定流程键逐轮加版本，不能当样本
if wanted("workflow_defs") and "流程定义列表" not in failures:
    defs = payload(call("GET", "/api/v1/workflow/defs", token), "流程定义列表")
    if defs is not None and not any(d.get("defKey") == SAMPLE_FLOW for d in defs):
        payload(call("POST", "/api/v1/workflow/defs", token, {
            "defKey": SAMPLE_FLOW, "name": "契约样本流程", "definition": json.dumps({
                "nodes": [{"id": "start", "type": "START"},
                          {"id": "a1", "type": "APPROVAL", "name": "审批",
                           "assignee": {"type": "ROLE", "value": "ADMINS"}},
                          {"id": "end", "type": "END"}],
                "edges": [{"from": "start", "to": "a1"}, {"from": "a1", "to": "end"}]}, ensure_ascii=False)}),
            "部署样本流程")
        if "部署样本流程" not in failures:
            print("  + 已播种样本流程 %s（一版）" % SAMPLE_FLOW)

# 回收站：样本是「建一条再软删」，库里已有同名样本就不重复造
RECYCLE_SAMPLES = [
    # 快照名 / 所在域的基础路径（列表 = 基础 + /recycle，软删 = DELETE 基础 /{id}）/ 新建路径 / 列表里认样本的字段 / 域名
    ("recycle_parts", "/api/v1/parts", "/api/v1/parts", "name", "物料"),
    ("recycle_docs", "/api/v1/docs", "/api/v1/docs", "title", "文档"),
    ("recycle_drawings", "/api/v1/drawings", "/api/v1/drawings", "title", "图纸"),
    # 知识条目的新建在 /items 下，列表 / 软删不在
    ("recycle_knowledge", "/api/v1/knowledge", "/api/v1/knowledge/items", "title", "知识"),
    ("recycle_projects", "/api/v1/projects", "/api/v1/projects", "name", "项目"),
]


def first_category_id():
    """物料建样本要挂在某个分类下：取分类树里遇到的第一个。"""
    stack = list(payload(call("GET", "/api/v1/part-categories/tree", token), "物料分类树") or [])
    while stack:
        node = stack.pop(0)
        if node.get("id") is not None:
            return node["id"]
        stack.extend(node.get("children") or [])
    return None


for name, base, create_path, key, label in RECYCLE_SAMPLES:
    if not wanted(name):
        continue
    sample_name = "契约样本%s（回收站）" % label
    rows = payload(call("GET", base + "/recycle", token), label + "回收列表")
    if rows is None or any(r.get(key) == sample_name for r in rows):
        continue
    if name == "recycle_parts":
        category = first_category_id()
        if category is None:
            failures.append(name)
            print("  ✗ %s 库里没有物料分类，建不了样本" % name)
            continue
        body = {"name": sample_name, "type": "MADE", "categoryId": category, "unit": "个"}
    elif name == "recycle_docs":
        body = {"title": sample_name, "docType": "GENERAL"}
    elif name == "recycle_knowledge":
        body = {"title": sample_name, "content": "契约快照样本"}
    else:
        body = {key: sample_name}
    created = payload(call("POST", create_path, token, body), "创建样本" + label)
    if created:
        ok(call("DELETE", "%s/%d" % (base, created["id"]), token), "软删样本" + label)
        print("  + 已播种回收站样本：%s（id=%s）" % (label, created["id"]))

# —— 2026-12-22 扩面的样本：项目页 / 知识库页 / 机构页 / 编号规则页的读取面（同样只播本次要抓的域）——
# 项目：一条进行中的项目，任务列表的样本挂在它下面（不结项——任务只在页面上打开项目时看得到）
SAMPLE_PROJECT = "契约样本项目"
SAMPLE_TASK = "契约样本任务"
project_id = None
if any(wanted(n) for n in ("projects", "project_tasks", "project_update", "project_task_update")):
    row = find_row("/api/v1/projects", lambda r: r.get("name") == SAMPLE_PROJECT, "项目列表")
    if row:
        project_id = row["id"]
    elif "项目列表" not in failures:
        created = payload(call("POST", "/api/v1/projects", token, {
            "name": SAMPLE_PROJECT, "description": "契约形状快照样本（scripts/contract-snapshot.sh 自播种；勿删）"}), "创建样本项目")
        if created:
            project_id = created["id"]
            print("  + 已播种样本项目「%s」（id=%s）" % (SAMPLE_PROJECT, project_id))
if project_id and any(wanted(n) for n in ("project_tasks", "project_task_update")):
    sample_tasks = payload(call("GET", "/api/v1/projects/%d/tasks" % project_id, token), "样本项目的任务列表")
    if sample_tasks is not None and not any(t.get("title") == SAMPLE_TASK for t in sample_tasks):
        ok(call("POST", "/api/v1/projects/%d/tasks" % project_id, token, {"title": SAMPLE_TASK}), "创建样本任务")

# 知识条目：正文第二行重复一个只出现在这里的词，检索快照按它查——样本在结果里必排前几
SAMPLE_KB_TITLE = "契约样本知识"
SAMPLE_KB_TOKEN = "contractsamplekb"
if any(wanted(n) for n in ("knowledge", "knowledge_search", "knowledge_update")) and \
        not find_row("/api/v1/knowledge/items", lambda r: r.get("title") == SAMPLE_KB_TITLE, "知识条目列表") \
        and "知识条目列表" not in failures:
    if payload(call("POST", "/api/v1/knowledge/items", token, {
            "title": SAMPLE_KB_TITLE, "content": "契约快照样本\n" + " ".join([SAMPLE_KB_TOKEN] * 6),
            "tags": "契约样本"}), "创建样本知识条目"):
        print("  + 已播种样本知识条目「%s」" % SAMPLE_KB_TITLE)

# 机构：一个没有子组织、没有成员的根组织（成员列表的样本要留一个常驻账号，不造——那一面的形状没钉）
SAMPLE_ORG = "contract_sample_org"
if wanted("orgs"):
    tree = payload(call("GET", "/api/v1/orgs/tree", token), "组织树")
    if tree is not None and not any(o.get("orgCode") == SAMPLE_ORG for o in tree):
        ok(call("POST", "/api/v1/orgs", token, {"orgCode": SAMPLE_ORG, "orgName": "契约样本组织"}), "创建样本组织")
        if "创建样本组织" not in failures:
            print("  + 已播种样本根组织 %s" % SAMPLE_ORG)

# 编号规则：常量 + 5 位流水、不重置（没有删除接口，会一直留着）；规则建好后取一个号，计数器水位表才有一行（周期为空，之后不变）。
# 三个域任一在抓都取：只抓预览时不取，抓到的是 SAMPLE-00001，与全量跑的 SAMPLE-00002 对不上
SAMPLE_RULE = "contract_sample_rule"
if any(wanted(n) for n in ("number_rules", "number_counters", "number_preview")):
    rules = payload(call("GET", "/api/v1/numbers/rules", token), "编号规则列表")
    if rules is not None and not any(r.get("ruleKey") == SAMPLE_RULE for r in rules):
        payload(call("POST", "/api/v1/numbers/rules", token, {
            "ruleKey": SAMPLE_RULE, "ruleName": "契约样本编号规则",
            "segments": [{"type": "CONST", "value": "SAMPLE-"}, {"type": "SEQ", "length": 5}],
            "resetPolicy": "NONE"}), "创建样本编号规则")
        if "创建样本编号规则" not in failures:
            print("  + 已播种样本编号规则 %s" % SAMPLE_RULE)
    if rules is not None and "创建样本编号规则" not in failures:
        counters = payload(call("GET", "/api/v1/numbers/counters", token), "编号计数器")
        if counters is not None and not any(c.get("ruleKey") == SAMPLE_RULE for c in counters):
            ok(call("POST", "/api/v1/numbers/next/" + SAMPLE_RULE, token), "样本规则取一个号（落计数器）")

# —— 2026-12-25 扩面的样本：安全日志页 / 模块管理页的读取面 ——
# 登录日志样本是一次「不存在的账号登录失败」：固定用户名，不计失败次数、不会触发锁定；库里已有就不重复造。
# 审计日志的样本取模块 doc 首次注册那一行（MODULE_REGISTER）——模块第一次注册时写、行会一直留着，不用造；模块注册表也没有样本可造
SAMPLE_LOGIN = "contract_sample_login"
if wanted("login_logs"):
    logs = payload(call("GET", "/api/v1/security/login-logs?page=1&pageSize=50&username=" + SAMPLE_LOGIN, token), "登录日志")
    if logs is not None and not logs["list"]:
        call("POST", "/api/v1/auth/login", body={"username": SAMPLE_LOGIN, "password": "contract-sample-wrong-password"})
        print("  + 已播种登录日志样本（%s 的一次失败登录）" % SAMPLE_LOGIN)



def multipart(fields, file_field, filename, content):
    """上传端点的请求体：普通字段 + 一个文本文件。→ (字节串, Content-Type)"""
    boundary = "----contractsampleboundary"
    parts = []
    for k, v in fields.items():
        parts.append(("--%s\r\nContent-Disposition: form-data; name=\"%s\"\r\n\r\n%s\r\n" % (boundary, k, v)).encode("utf-8"))
    parts.append(("--%s\r\nContent-Disposition: form-data; name=\"%s\"; filename=\"%s\"\r\n"
                  "Content-Type: text/markdown\r\n\r\n" % (boundary, file_field, filename)).encode("utf-8"))
    parts.append(content.encode("utf-8"))
    parts.append(("\r\n--%s--\r\n" % boundary).encode("utf-8"))
    return b"".join(parts), "multipart/form-data; boundary=%s" % boundary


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
# —— 2026-12-21 扩面：都只留样本行（样本见上面的自播种）——
fetch("credentials", "/api/v1/connector-credentials?page={page}&pageSize=50", "credCode=" + SAMPLE_CODE)
fetch("ai_providers", "/api/v1/ai-providers?page={page}&pageSize=50", "providerCode=" + SAMPLE_CODE)
fetch("meta_objects", "/api/v1/meta/objects?page={page}&pageSize=50", "objectKey=" + SAMPLE_CODE)
if meta_obj_id:
    # 界面设计器页（2026-12-26）：对象详情（字段的显示名从这里取）与两个布局（单对象响应，整份入库；objectId 随环境变，比形状时剔掉）
    fetch("meta_object", "/api/v1/meta/objects/%d" % meta_obj_id, "object")
    fetch("meta_layout_list", "/api/v1/meta/objects/%d/layouts/LIST" % meta_obj_id, "object")
    # 恢复默认（2026-12-26 起有接口）：响应 = 删掉设计制品后返回的默认布局。抓完把样本设计存回去，样本对象的状态不变
    if wanted("layout_reset"):
        fetch("layout_reset", "/api/v1/meta/objects/%d/layouts/LIST" % meta_obj_id, "object", method="DELETE")
        ok(call("PUT", "/api/v1/meta/objects/%d/layouts/LIST" % meta_obj_id, token,
                {"fields": [{"fieldKey": "name", "visible": True, "label": "样本名称", "width": 160}]}), "重存样本 LIST 布局")
    fetch("meta_layout_form", "/api/v1/meta/objects/%d/layouts/FORM" % meta_obj_id, "object")
fetch("workflow_defs", "/api/v1/workflow/defs", "defKey=" + SAMPLE_FLOW)
for _name, _base, _create_path, _key, _label in RECYCLE_SAMPLES:
    fetch(_name, _base + "/recycle", "%s=契约样本%s（回收站）" % (_key, _label))
# —— 2026-12-22 扩面：项目页 / 知识库页 / 机构页 / 编号规则页，都只留样本行（样本见上面的自播种）——
if project_id:
    # 项目编辑（2026-12-26）：样本项目按原值重写一遍（名称 / 描述 / 负责人不动，计划起止给一对固定日期——列表快照里
    # 的计划区间因此是定值）。只抓 project_update 时项目列表可能还没播：上面按域找 / 建样本时已带上它
    if wanted("project_update"):
        current = find_row("/api/v1/projects", lambda r: r.get("id") == project_id, "项目列表")
        if current:
            fetch("project_update", "/api/v1/projects/%d" % project_id, "object", method="PUT", req={
                "name": SAMPLE_PROJECT, "description": current.get("description"), "ownerId": current.get("ownerId"),
                "plannedStart": "2026-01-01", "plannedEnd": "2026-12-31"})
    fetch("projects", "/api/v1/projects?page={page}&pageSize=50", "name=" + SAMPLE_PROJECT)
    # 任务编辑（2026-12-27）：样本任务按固定值重写一遍（标题不变、执行人留空、截止日期给定值）。抓任务列表的两个域都先重写——
    # 只抓 project_tasks 时也重写（响应不落盘）：列表快照里的截止日期才不随「样本任务是哪一轮建的、之前抓没抓过编辑域」变
    if any(wanted(n) for n in ("project_tasks", "project_task_update")):
        sample_task = next((t for t in (payload(call("GET", "/api/v1/projects/%d/tasks" % project_id, token),
                                               "样本项目的任务列表") or []) if t.get("title") == SAMPLE_TASK), None)
        task_body = {"title": SAMPLE_TASK, "assigneeId": None, "dueDate": "2026-12-31"}
        if sample_task is None:
            failures.append("project_task_update" if wanted("project_task_update") else "project_tasks")
            print("  ✗ 样本项目的任务列表里没有样本任务「%s」" % SAMPLE_TASK)
        elif wanted("project_task_update"):
            fetch("project_task_update", "/api/v1/projects/tasks/%d" % sample_task["id"], "object", method="PUT", req=task_body)
        else:
            ok(call("PUT", "/api/v1/projects/tasks/%d" % sample_task["id"], token, task_body), "重写样本任务")
    fetch("project_tasks", "/api/v1/projects/%d/tasks" % project_id, "title=" + SAMPLE_TASK)
# 向量 id 也冻结：下面的 knowledge_update 域每次抓取都重写样本条目，标题 / 正文一旦与播种时不同向量就换 id，
# 先抓的列表域会跟着出 diff（独立审查指出）。只钉形状不钉值
fetch("knowledge", "/api/v1/knowledge/items?page={page}&pageSize=50", "title=" + SAMPLE_KB_TITLE,
      freeze={"vectorId": "<向量 id，入库时冻结>"})
fetch("knowledge_search", "/api/v1/knowledge/search?q=%s&topK=5" % SAMPLE_KB_TOKEN, "title=" + SAMPLE_KB_TITLE,
      keep_old_on_empty=True)
# 知识编辑 / 上传（2026-12-26）：编辑按原值重写样本条目（正文 / 标签同播种时）；上传每抓一次新建一条，抓完立刻清掉
if wanted("knowledge_update"):
    kb_row = find_row("/api/v1/knowledge/items", lambda r: r.get("title") == SAMPLE_KB_TITLE, "知识条目列表")
    if kb_row:
        fetch("knowledge_update", "/api/v1/knowledge/items/%d" % kb_row["id"], "object", method="PUT", req={
            "title": SAMPLE_KB_TITLE, "content": "契约快照样本\n" + " ".join([SAMPLE_KB_TOKEN] * 6), "tags": "契约样本"},
            freeze={"vectorId": "<向量 id，入库时冻结>"})
if wanted("knowledge_upload"):
    raw, ctype = multipart({"title": "契约样本知识（上传）", "tags": "契约样本"}, "file", "contract_sample.md",
                           "契约快照样本\n" + " ".join([SAMPLE_KB_TOKEN] * 6))
    # 每次抓取都新建一条：id 自增、向量 id 每次都是新的——入库时冻结（id 用真实数据够不到的整数占位，保住「整数」的形状）
    uploaded_real = {}
    fetch("knowledge_upload", "/api/v1/knowledge/items/upload", "object", method="POST", raw=raw, content_type=ctype,
          freeze={"id": 1000000000, "vectorId": "<向量 id，入库时冻结>"}, real=uploaded_real)
    if uploaded_real.get("id") is not None:
        uploaded_id = uploaded_real["id"]
        ok(call("DELETE", "/api/v1/knowledge/%d" % uploaded_id, token), "软删上传样本")
        ok(call("POST", "/api/v1/knowledge/%d/purge" % uploaded_id, token), "彻底删除上传样本")
fetch("orgs", "/api/v1/orgs/tree", "orgCode=" + SAMPLE_ORG)
fetch("number_rules", "/api/v1/numbers/rules", "ruleKey=" + SAMPLE_RULE)
fetch("number_counters", "/api/v1/numbers/counters", "ruleKey=" + SAMPLE_RULE)
# 取号预览是纯字符串响应（页面原样显示在信息框里），没有字段可钉：整份入库，值 = 上面的水位 + 1
fetch("number_preview", "/api/v1/numbers/preview/" + SAMPLE_RULE)
# —— 2026-12-25 扩面：安全日志页（登录日志 + 操作审计）、模块管理页（模块注册表）——
fetch("login_logs", "/api/v1/security/login-logs?page={page}&pageSize=50", "username=" + SAMPLE_LOGIN)
fetch("audit_logs", "/api/v1/security/audit-logs?page={page}&pageSize=200&action=MODULE_REGISTER", "targetId=doc")
# 模块注册表只留 connector 一行；心跳每 30 秒一跳，入库时冻结（否则每次抓取这份都有 diff）
fetch("modules_admin", "/api/v1/modules/admin", "moduleKey=connector",
      freeze={"heartbeatAt": "<心跳时刻，入库时冻结>"})

if failures:
    sys.exit("✗ 快照未全部完成（%s）；其余已入库，git diff 审阅形状变化" % "、".join(failures))
print("快照完成：%s（git diff 审阅形状变化，重跑受影响页面 vitest）" % out_dir)
PY
