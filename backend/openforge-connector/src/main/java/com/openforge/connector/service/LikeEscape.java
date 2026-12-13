package com.openforge.connector.service;

/**
 * 列表关键字搜索的 LIKE 转义：让用户输入按字面匹配。凭据编码里常带下划线（cred_erp_main），
 * 不转义时「_」是「任意一个字符」、搜索结果偏宽，「%」更是命中整张表。
 * 转义符用反斜杠——PostgreSQL 的 LIKE 默认转义符（本项目的数据库；测试用的 H2 开着 PostgreSQL
 * 兼容模式，默认值相同），不必再写 ESCAPE 子句。
 */
final class LikeEscape {

    private LikeEscape() {
    }

    /** 给关键字里的转义符本身与两个通配符（% 任意串、_ 任意一个字符）各加一层转义。 */
    static String escape(String keyword) {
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
