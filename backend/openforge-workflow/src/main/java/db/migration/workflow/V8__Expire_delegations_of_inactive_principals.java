package db.migration.workflow;

import org.flywaydb.core.api.migration.BaseJavaMigration;
import org.flywaydb.core.api.migration.Context;

import java.sql.ResultSet;
import java.sql.Statement;

/**
 * 「停用 / 删除即令委托规则失效」（2026-12-20）上线之前，已经停用、已删除的账号留下的生效规则一并失效。
 * 写成 Java 而不是 SQL：要跨模块引用 sys_user，而流程模块自己的测试库（H2）里没有这张表——两张表都在时才执行
 * （mono 全新建库时各模块的迁移先后不定，先于 auth 跑到这里时库里还没有用户，跳过是对的）。
 */
public class V8__Expire_delegations_of_inactive_principals extends BaseJavaMigration {

    @Override
    public void migrate(Context context) throws Exception {
        try (Statement statement = context.getConnection().createStatement()) {
            try (ResultSet tables = statement.executeQuery(
                    "select 1 from information_schema.tables"
                            + " where table_schema = current_schema() and table_name = 'sys_user'")) {
                if (!tables.next()) {
                    return;
                }
            }
            statement.executeUpdate("update workflow_delegate d set enabled = 0 from sys_user u"
                    + " where u.id = d.principal_id and d.enabled = 1"
                    + " and (u.status <> 'ACTIVE' or u.deleted = 1)");
        }
    }
}
