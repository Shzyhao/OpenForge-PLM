package com.openforge.common.sql;

import java.util.Objects;

/**
 * 列表关键字搜索的 LIKE 转义：让用户输入按字面匹配（框架的 like(column, keyword) 不替你转义）。
 * 凭据编码里常带下划线（cred_erp_main），不转义时「_」是「任意一个字符」、搜索结果偏宽，
 * 「%」更是命中整张表。各业务域带关键字搜索的列表接口共用（凭据 / AI 供应商、知识库、用户、登录与审计日志、
 * 变更、文档、图纸、物料，以及动态数据手拼 JDBC 的 like 筛选）。
 * 转义符用反斜杠——PostgreSQL 的 LIKE 默认转义符（本项目的数据库；测试用的 H2 开着 PostgreSQL
 * 兼容模式，默认值相同），不必再写 ESCAPE 子句。
 *
 * <p>放在 {@code sql} 包而不是 {@code data} 包：仓库的 .gitignore 有 {@code data/} 规则（按目录名匹配），
 * 放进 data 包的源码会被静默忽略，{@code git status} 里都看不到。
 */
public final class LikeEscape {

    private LikeEscape() {
    }

    /**
     * 给关键字里的转义符本身与两个通配符（% 任意串、_ 任意一个字符）各加一层转义。
     *
     * @param keyword 已去掉首尾空白的关键字；空串原样返回
     * @return 可直接交给 LIKE 的关键字（两侧的 % 由调用方或框架拼）
     * @throws NullPointerException keyword 为 null（调用方先判空）
     */
    public static String escape(String keyword) {
        Objects.requireNonNull(keyword, "keyword");
        StringBuilder out = new StringBuilder(keyword.length() + 8);
        for (int i = 0; i < keyword.length(); i++) {
            char ch = keyword.charAt(i);
            if (ch == '\\' || ch == '%' || ch == '_') {
                out.append('\\');
            }
            out.append(ch);
        }
        return out.toString();
    }
}
