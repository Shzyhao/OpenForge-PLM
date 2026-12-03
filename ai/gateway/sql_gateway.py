"""SQL 安全网关（架构文档 4.7.2 五层校验的 M4 实现：语法/语句类型/表白名单/危险函数/LIMIT）。

纯函数实现，不依赖数据库连接——执行层由调用方按只读数据源执行。
"""
from typing import Tuple

import sqlglot
from sqlglot import exp

DANGEROUS_FUNCTIONS = {
    "pg_sleep", "pg_read_file", "pg_read_binary_file", "pg_ls_dir", "pg_stat_file",
    "dblink", "dblink_exec", "lo_import", "lo_export", "copy", "pg_terminate_backend",
    "set_config", "pg_advisory_lock", "pg_advisory_xact_lock",
}

# 写类语句节点（全树遍历命中即拒——#156 绕过实纱：仅判顶层 Select 会被 CTE 同名绕过）
WRITE_STATEMENT_TYPES = (
    exp.Delete, exp.Insert, exp.Update, exp.Merge, exp.Create, exp.Drop,
    exp.Alter, exp.TruncateTable, exp.Command, exp.Grant, exp.Revoke,
)


def validate_sql(sql: str, allowed_tables: set, max_limit: int = 200) -> Tuple[bool, str, str]:
    """校验并规范化只读 SQL。

    返回 (allowed, final_sql_or_reason, reason)
    - allowed=True 时 final_sql 为规范化后语句（强制 LIMIT）
    - allowed=False 时 final_sql 为原始语句，reason 为拒绝原因
    """
    try:
        statements = sqlglot.parse(sql, read="postgres")
    except sqlglot.errors.ParseError as e:
        return False, sql, f"SQL 语法错误: {e}"

    if len(statements) != 1 or statements[0] is None:
        return False, sql, "仅允许单条 SQL 语句"
    stmt = statements[0]

    # 语句类型：顶层 SELECT 或 UNION（单条语句；写操作由下方全树遍历兜底——
    # #156 绕过实纱：WITH part AS (DELETE ...) SELECT 解析为 exp.Select 顶层，仅判顶层即被 CTE 同名绕过）
    if not isinstance(stmt, (exp.Select, exp.Union)):
        return False, sql, f"仅允许 SELECT 查询，检测到: {type(stmt).__name__}"

    # 写操作全树拒绝（含 CTE 体/子查询/UNION 分支）：任何写类语句节点即拒
    for node in stmt.walk():
        if isinstance(node, WRITE_STATEMENT_TYPES):
            return False, sql, f"仅允许 SELECT 查询，检测到写操作: {type(node).__name__}"

    # 锁定读拒绝（FOR UPDATE / FOR SHARE）
    if any(True for _ in stmt.find_all(exp.Lock)):
        return False, sql, "不允许 FOR UPDATE / FOR SHARE 锁定读"

    # SELECT INTO 拒绝（写类语句的另一形态：新建表落数据）
    if any(sel.args.get("into") for sel in stmt.find_all(exp.Select)):
        return False, sql, "不允许 SELECT INTO"

    # 表白名单：schema 限定表一律拒（白名单按裸表名=public），裸表名归一化小写比对
    qualified = [t.sql() for t in stmt.find_all(exp.Table) if t.db]
    if qualified:
        return False, sql, f"不允许 schema 限定表: {', '.join(sorted(qualified))}"
    tables = {t.name.lower() for t in stmt.find_all(exp.Table)}
    blocked = tables - {a.lower() for a in allowed_tables}
    if blocked:
        return False, sql, f"表不在白名单中: {', '.join(sorted(blocked))}"

    # 危险函数黑名单（#156：dblink_exec 与 dblink 同级）
    called = {f.sql_name().lower() if hasattr(f, 'sql_name') else str(f.name).lower()
              for f in stmt.find_all(exp.Func)}
    anon = {str(f.this).lower() for f in stmt.find_all(exp.Anonymous)}
    hit = (called | anon) & DANGEROUS_FUNCTIONS
    if hit:
        return False, sql, f"禁止调用函数: {', '.join(sorted(hit))}"

    # LIMIT 强制与上限改写（#156：非字面量/表达式 LIMIT 原放行——现一律截断到上限；
    # UNION 顶层 limit 同样生效）
    final = stmt
    current_limit = stmt.args.get("limit")
    value = None
    if current_limit is not None:
        try:
            value = int(current_limit.expression.this)
        except (AttributeError, ValueError, TypeError):
            value = None
    if value is None or value <= 0 or value > max_limit:
        final = stmt.limit(max_limit)

    return True, final.sql(dialect="postgres"), "ok"
