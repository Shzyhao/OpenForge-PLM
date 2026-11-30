package com.openforge.connector.spi;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.openforge.common.api.BizException;
import com.openforge.connector.security.EgressGuard;
import com.openforge.connector.spec.JdbcReadonlySpec;
import org.junit.jupiter.api.DisplayName;
import org.junit.jupiter.api.Test;

import java.util.List;
import java.util.Map;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.doThrow;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

/** 复核①（2026-11-28）：JDBC 连接器此前完全绕过出站白名单——现在 jdbcUrl 目标走 EgressGuard.checkHost。 */
class JdbcReadonlyConnectorTest {

    private JdbcReadonlySpec spec(String url) {
        return new JdbcReadonlySpec(1, url, "readonly_user", null,
                List.of(), "SELECT 1", Map.of(), 200, 1000);
    }

    @Test
    @DisplayName("jdbcTarget 解析：缺省端口按方言/显式端口/库段截断")
    void jdbcTargetParsing() {
        assertThat(JdbcReadonlyConnector.jdbcTarget("jdbc:postgresql://db.host/mydb"))
                .isEqualTo(new JdbcReadonlyConnector.JdbcTarget("db.host", 5432));
        assertThat(JdbcReadonlyConnector.jdbcTarget("jdbc:mysql://db.host:3307/mydb"))
                .isEqualTo(new JdbcReadonlyConnector.JdbcTarget("db.host", 3307));
        assertThat(JdbcReadonlyConnector.jdbcTarget("jdbc:postgresql://localhost/mydb"))
                .isEqualTo(new JdbcReadonlyConnector.JdbcTarget("localhost", 5432));
    }

    @Test
    @DisplayName("白名单外目标：guard 拒绝直接上抛（不伪装成查询失败、不建连接池）")
    void egressGuardRejectsBeforeConnection() {
        @SuppressWarnings("unchecked")
        EgressGuard guard = mock(EgressGuard.class);
        doThrow(new BizException(com.openforge.common.api.ErrorCode.FORBIDDEN, "目标不在出站白名单"))
                .when(guard).checkHost("db.host", 5432);
        JdbcReadonlyConnector connector = new JdbcReadonlyConnector(new ObjectMapper(), guard);

        ConnectorExecution execution = mock(ConnectorExecution.class);
        when(execution.jdbcSpec()).thenReturn(spec("jdbc:postgresql://db.host/mydb"));
        when(execution.credential()).thenReturn(new ResolvedCredential("BASIC", "pw", null));

        assertThatThrownBy(() -> connector.execute(execution))
                .isInstanceOf(BizException.class)
                .hasMessageContaining("不在出站白名单");
        verify(guard).checkHost("db.host", 5432);
    }

    @Test
    @DisplayName("白名单内目标：guard 放行后因无真实数据库走连接失败 fail 路径")
    void egressGuardPassThenConnectFailsGracefully() {
        @SuppressWarnings("unchecked")
        EgressGuard guard = mock(EgressGuard.class);
        JdbcReadonlyConnector connector = new JdbcReadonlyConnector(new ObjectMapper(), guard);

        ConnectorExecution execution = mock(ConnectorExecution.class);
        when(execution.jdbcSpec()).thenReturn(spec("jdbc:postgresql://localhost:1/mydb"));
        when(execution.credential()).thenReturn(new ResolvedCredential("BASIC", "pw", null));
        when(execution.params()).thenReturn(Map.of());

        var result = connector.execute(execution);
        assertThat(result.success()).isFalse();   // 连接失败（端口 1 不可达），但 guard 已放行
        verify(guard).checkHost("localhost", 1);
    }

    @Test
    @DisplayName("连接地址固定（2026-11-29）：主机位替换为校验过的解析地址并显式写出端口，驱动不再二次解析")
    void pinnedUrlReplacesHostWithValidatedAddress() throws Exception {
        java.net.InetAddress v4 = java.net.InetAddress.getByName("203.0.113.7");
        java.net.InetAddress v6 = java.net.InetAddress.getByName("2001:db8::1");

        String url = "jdbc:postgresql://db.example.com:5432/MyDB?user=App&sslmode=prefer";
        assertThat(JdbcReadonlyConnector.pinnedUrl(url,
                JdbcReadonlyConnector.jdbcTarget(url), new java.net.InetAddress[]{v4, v6}))
                .isEqualTo("jdbc:postgresql://203.0.113.7:5432/MyDB?user=App&sslmode=prefer");
        // 库名与参数原样保留（大小写敏感），仅主机位被替换
        assertThat(JdbcReadonlyConnector.pinnedUrl("jdbc:mysql://DB.example.com/report",
                JdbcReadonlyConnector.jdbcTarget("jdbc:mysql://DB.example.com/report"),
                new java.net.InetAddress[]{v6}))
                .isEqualTo("jdbc:mysql://[2001:db8:0:0:0:0:0:1]:3306/report");
        // 无库名只有查询串：主机位在 ? 前截止
        assertThat(JdbcReadonlyConnector.pinnedUrl("jdbc:postgresql://db.example.com?user=x",
                JdbcReadonlyConnector.jdbcTarget("jdbc:postgresql://db.example.com?user=x"), new java.net.InetAddress[]{v4}))
                .isEqualTo("jdbc:postgresql://203.0.113.7:5432?user=x");
    }

    @Test
    @DisplayName("固定连接的豁免：驱动自带证书主机名校验的配置与无解析结果时保持原 URL")
    void pinnedUrlExemptions() throws Exception {
        java.net.InetAddress v4 = java.net.InetAddress.getByName("203.0.113.7");
        String verifyFull = "jdbc:postgresql://db.example.com/app?sslmode=verify-full";
        assertThat(JdbcReadonlyConnector.pinnedUrl(verifyFull,
                JdbcReadonlyConnector.jdbcTarget(verifyFull), new java.net.InetAddress[]{v4}))
                .isEqualTo(verifyFull);
        String mySqlIdentity = "jdbc:mysql://db.example.com/app?sslMode=VERIFY_IDENTITY";
        assertThat(JdbcReadonlyConnector.pinnedUrl(mySqlIdentity,
                JdbcReadonlyConnector.jdbcTarget(mySqlIdentity), new java.net.InetAddress[]{v4}))
                .isEqualTo(mySqlIdentity);
        String plain = "jdbc:postgresql://db.example.com/app";
        assertThat(JdbcReadonlyConnector.pinnedUrl(plain,
                JdbcReadonlyConnector.jdbcTarget(plain), null)).isEqualTo(plain);
        assertThat(JdbcReadonlyConnector.pinnedUrl(plain,
                JdbcReadonlyConnector.jdbcTarget(plain), new java.net.InetAddress[0])).isEqualTo(plain);
    }

    @Test
    @DisplayName("豁免不可被无关参数值绕过（2026-11-30 子代理审查）：仅 sslmode/sslMode 参数值精确判定")
    void pinnedUrlExemptionIsParamValueExact() throws Exception {
        java.net.InetAddress v4 = java.net.InetAddress.getByName("203.0.113.7");
        // 无关参数值恰好含豁免子串：不得触发豁免（原 contains 实现会被绕过）
        String tricky = "jdbc:postgresql://db.example.com/app?ApplicationName=verify-full";
        assertThat(JdbcReadonlyConnector.pinnedUrl(tricky,
                JdbcReadonlyConnector.jdbcTarget(tricky), new java.net.InetAddress[]{v4}))
                .isEqualTo("jdbc:postgresql://203.0.113.7:5432/app?ApplicationName=verify-full");
        // sslmode=verify-ca（校验 CA 链但不校验主机名）：不豁免，仍固定
        String verifyCa = "jdbc:postgresql://db.example.com/app?sslmode=verify-ca";
        assertThat(JdbcReadonlyConnector.pinnedUrl(verifyCa,
                JdbcReadonlyConnector.jdbcTarget(verifyCa), new java.net.InetAddress[]{v4}))
                .isEqualTo("jdbc:postgresql://203.0.113.7:5432/app?sslmode=verify-ca");
    }
}
