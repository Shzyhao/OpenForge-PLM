package com.openforge.connector.spi;

import org.junit.jupiter.api.DisplayName;
import org.junit.jupiter.api.Test;

import static org.assertj.core.api.Assertions.assertThat;

/** stripHostOverrideParams 单测（#152 绕过修复钉住）：主机覆盖参数剥离+其余参数保留。 */
class JdbcStripParamsTest {

    @Test
    @DisplayName("host/port/hostaddr 及 pgjdbc 原名大小写变体全部剥离")
    void stripHostParams() {
        assertThat(JdbcReadonlyConnector.stripHostOverrideParams(
                "?host=evil&port=5432&dbname=x")).isEqualTo("?dbname=x");
        assertThat(JdbcReadonlyConnector.stripHostOverrideParams(
                "?PGHOST=evil&PGPORT=5433&application_name=app")).isEqualTo("?application_name=app");
        assertThat(JdbcReadonlyConnector.stripHostOverrideParams(
                "?HostAddr=10.0.0.1&sslmode=require&dbname=x")).isEqualTo("?sslmode=require&dbname=x");
    }

    @Test
    @DisplayName("全剥离时去掉空 ?；无查询串原样")
    void edgeShapes() {
        assertThat(JdbcReadonlyConnector.stripHostOverrideParams("?host=evil")).isEqualTo("");
        assertThat(JdbcReadonlyConnector.stripHostOverrideParams("/mes")).isEqualTo("/mes");
        assertThat(JdbcReadonlyConnector.stripHostOverrideParams(
                "jdbc:postgresql://walled:5432/x?sslmode=verify-full&host=evil"))
                .isEqualTo("jdbc:postgresql://walled:5432/x?sslmode=verify-full");
    }
}
