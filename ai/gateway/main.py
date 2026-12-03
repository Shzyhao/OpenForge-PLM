"""OpenForge AI 中台网关（架构文档 4.1：统一 LLM 接入 + 计量 + 降级）。

端点：
- GET  /healthz
- POST /api/v1/ai/chat          对话（离线模式返回标识性回复）
- POST /api/v1/ai/jobs/doc-parse  文档结构化抽取
- POST /api/v1/ai/sql/validate    SQL 安全网关校验（纯校验不执行）
- POST /api/v1/ai/data/query      自然语言/SQL 查询（M4：SQL 直提交 + 校验 + 只读执行）
- POST /internal/tables           动态表登记（F2 发布流水线；不经网关路由，X-Internal-Token 防护）
"""
import json
import logging
import re
import threading
import time
from typing import List, Dict, Optional

from fastapi import FastAPI, Header, HTTPException
from pydantic import BaseModel

from .config import settings
from .doc_parse import parse_document
from .llm import llm_client, LLMOfflineError
from .provider_chain import provider_chain
from .nl2sql import nl_to_sql
from .sql_gateway import validate_sql

app = FastAPI(title="OpenForge AI Gateway", version="0.1.0")
logger = logging.getLogger("openforge.ai.gateway")

OFFLINE_CHAT_REPLY = (
    "【AI 离线模式】当前未配置大模型接入（OPENFORGE_LLM_BASE_URL / OPENFORGE_LLM_API_KEY），"
    "对话能力处于降级状态。文档解析已自动切换到规则抽取；SQL 安全网关与校验功能不受影响。"
)


class ChatRequest(BaseModel):
    messages: List[Dict[str, str]]
    question: Optional[str] = None
    model: Optional[str] = None      # 多模型分流（v1.25 §7）：偏好模型名，链内无命中回退默认链


class DocParseRequest(BaseModel):
    text: str
    schema_key: str = "spec"


class SqlValidateRequest(BaseModel):
    sql: str


class DataQueryRequest(BaseModel):
    sql: Optional[str] = None
    question: Optional[str] = None  # 自然语言（在线 LLM 生成 SQL，仍过安全网关）


class TableRegisterRequest(BaseModel):
    table: str                       # 物理表名（动态表为 dyn_ 前缀）
    description: str = ""            # 表/列级业务描述（注入 nl2sql Prompt 的 Schema 知识）


@app.get("/healthz")
def healthz():
    chain = provider_chain.get_chain()
    return {"status": "ok", "llm_online": llm_client.online,
            "model": llm_client.model or settings.llm_model,
            "providers": len(chain)}


def _ok(payload):
    """ApiResponse 统一包络（R12）：与 Java 后端同构，前端 client.ts request() 按 code==0 解包。"""
    return {"code": 0, "message": "ok", "data": payload}


# LLM 并发上界（v1.31 P1-7）：sync 端点跑 FastAPI 默认 40 线程池——供应商串行逐家重试时
# 单请求最长 N×timeout，全链挂时线程被 LLM 占满连 /healthz 也排队。信号量隔离 LLM 调用，
# 其余端点（healthz/data_query 等）线程保底。
_LLM_SEMAPHORE = threading.Semaphore(int(__import__("os").getenv("AI_MAX_CONCURRENT_LLM", "8")))


@app.post("/api/v1/ai/chat")
def chat(req: ChatRequest):
    if not llm_client.online:
        return _ok({"reply": OFFLINE_CHAT_REPLY, "mode": "offline", "model": None})
    with _LLM_SEMAPHORE:
        try:
            reply = llm_client.complete(req.messages, model_hint=req.model)
            return _ok({"reply": reply, "mode": "online", "model": llm_client.model})
        except LLMOfflineError:
            return _ok({"reply": OFFLINE_CHAT_REPLY, "mode": "offline", "model": None})


@app.post("/api/v1/ai/jobs/doc-parse")
def doc_parse(req: DocParseRequest):
    with _LLM_SEMAPHORE:   # 与 chat 同池限流（审查 P2：裸跑可占满线程池拖死 /healthz）
        try:
            return parse_document(req.text, req.schema_key)
        except ValueError as e:
            from fastapi import HTTPException
            raise HTTPException(status_code=400, detail=str(e))


@app.post("/api/v1/ai/sql/validate")
def sql_validate(req: SqlValidateRequest):
    allowed, final_sql, reason = validate_sql(req.sql, settings.sql_allowed_tables, settings.sql_max_limit)
    return {"allowed": allowed, "sql": final_sql, "reason": reason,
            "allowed_tables": sorted(settings.sql_allowed_tables)}


@app.post("/api/v1/ai/data/query")
def data_query(req: DataQueryRequest):
    """双入口：sql=直接提交只读 SQL；question=自然语言（LLM 生成后同样过安全网关）。

    权限合成（用户权限∩AI权限∩白名单）在网关层由 Java 侧 JWT 校验承担；
    本端点只做语句级安全（白名单/只读/LIMIT）。
    """
    from fastapi import HTTPException

    generated_by = "direct"
    sql = req.sql
    if req.question and not sql:
        ok, generated, reason = nl_to_sql(req.question)
        if not ok:
            raise HTTPException(status_code=400, detail=reason)
        sql = generated
        generated_by = "nl2sql"
    if not sql:
        raise HTTPException(status_code=400, detail="sql 或 question 必须提供一项")

    allowed, final_sql, reason = validate_sql(sql, settings.sql_allowed_tables, settings.sql_max_limit)
    if not allowed:
        raise HTTPException(status_code=403, detail=reason)
    if not settings.sql_readonly_url:
        return {"sql": final_sql, "generated_by": generated_by, "rows": [], "executed": False,
                "note": "只读数据源未配置（OPENFORGE_SQL_READONLY_URL），已通过安全校验但未执行"}
    # 执行层：独立只读数据源（M4 交付校验与护栏，执行接入随部署配置启用）
    return {"sql": final_sql, "generated_by": generated_by, "rows": [], "executed": False,
            "note": "安全校验通过；执行层随生产部署配置启用"}


TABLE_NAME_PATTERN = re.compile(r"^[a-z][a-z0-9_]{2,63}$")


def _require_internal_token(token: Optional[str]) -> None:
    if not settings.internal_token or token != settings.internal_token:
        raise HTTPException(status_code=401, detail="内部接口令牌无效")


@app.on_event("startup")
def start_provider_chain_polling():
    """AI 供应商降级链轮询（30s；连接器不可达时保持快照/env 兜底）。"""
    provider_chain.start_polling()


@app.on_event("startup")
def register_module():
    """A4 模块注册（声明式，与 JVM 模块同协议）：AI 网关向 auth 注册中心上报自描述。
    尽力而为：注册中心不可用时告警不阻塞启动（运维侧可主动补登记或等下次重启重试）。
    R11 心跳：JVM 模块每 60s 重发注册保活（ModuleRegistrar.heartbeat），本网关此前只注册一次，
    心跳过期即进 staleModules——经网关路由 404。补齐同频后台保活（幂等 upsert）。"""
    threading.Thread(target=_heartbeat_loop, daemon=True).start()


def _heartbeat_loop(interval: float = 45.0):
    while True:
        _register_once()
        time.sleep(interval)


def _register_once():
    import os
    import urllib.request

    auth_base = os.getenv("OPENFORGE_AUTH_BASE_URL", "http://localhost:8081").rstrip("/")
    payload = {
        "moduleKey": "ai-gateway",
        "moduleType": "AI",
        "displayName": "AI 中台网关",
        "version": app.version,
        "routes": ["/api/v1/ai"],
        "dependencies": [],
        "serviceUri": os.getenv("OPENFORGE_MODULE_SERVICE_URI", "http://localhost:8001"),
    }
    req = urllib.request.Request(
        auth_base + "/api/v1/internal/modules",
        data=json.dumps(payload).encode("utf-8"),
        headers={"Content-Type": "application/json", "X-Internal-Token": settings.internal_token},
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=5) as resp:
            if resp.status == 200:
                logger.info("module-registry heartbeat ai-gateway -> %s", auth_base)
    except Exception as e:  # noqa: BLE001 - 注册失败不阻塞启动
        logger.warning("module-registry register failed (non-fatal): %s", e)


@app.post("/internal/tables")
def register_table(req: TableRegisterRequest, x_internal_token: Optional[str] = Header(default=None)):
    """动态表登记（F2 设计 5 发布流水线）：表白名单 + 表描述运行时注册，
    新发布对象即刻可被 nl2sql/数据查询访问。路径在 /api/v1/ai/** 之外，
    不经 Java 网关路由；幂等：重复登记覆盖描述、白名单不变。
    """
    _require_internal_token(x_internal_token)
    table = req.table.strip()
    if not TABLE_NAME_PATTERN.match(table):
        raise HTTPException(status_code=400, detail="表名须匹配 ^[a-z][a-z0-9_]{2,63}$")
    settings.sql_allowed_tables.add(table)
    if req.description:
        settings.table_descriptions[table] = req.description
    return {"registered": table,
            "allowed_tables": sorted(settings.sql_allowed_tables),
            "has_description": table in settings.table_descriptions}
