package com.openforge.connector.spi;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.openforge.connector.spec.JdbcReadonlySpec;
import lombok.extern.slf4j.Slf4j;
import org.springframework.stereotype.Component;

import com.zaxxer.hikari.HikariConfig;
import com.zaxxer.hikari.HikariDataSource;

import java.sql.Connection;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.sql.ResultSetMetaData;
import java.sql.Timestamp;
import java.time.LocalDateTime;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * JDBC 只读连接器（集成编排器 MVP 设计 §5）：
 * - 每数据源配置（url+user+密码摘要）一个小连接池（max=2，空闲即回收），LRU 上界 50 个池；
 * - 连接层 Connection#setReadOnly(true) + 只读账号为真正防线（静态校验只是第一层）；
 * - 命名参数 :name → PreparedStatement 位置绑定（禁止拼接）；
 * - setMaxRows(maxRows+1) 检测截断，setQueryTimeout 按 spec 超时。
 * 密码不进池 key 明文：仅参与摘要（SHA-256）。
 */
@Slf4j
@Component
public class JdbcReadonlyConnector implements ConnectorSpi {

    private static final Pattern PARAM = Pattern.compile("(?<![:\\w]):([a-zA-Z_][a-zA-Z0-9_]*)");
    private static final int MAX_POOLS = 50;

    private final ObjectMapper objectMapper;
    private final LinkedHashMap<String, HikariDataSource> pools =
            new LinkedHashMap<>(16, 0.75f, true) {
                @Override
                protected boolean removeEldestEntry(Map.Entry<String, HikariDataSource> eldest) {
                    if (size() > MAX_POOLS) {
                        eldest.getValue().close();
                        log.info("JDBC 连接池 LRU 驱逐（>{}）", MAX_POOLS);
                        return true;
                    }
                    return false;
                }
            };

    private final com.openforge.connector.security.EgressGuard egressGuard;

    public JdbcReadonlyConnector(ObjectMapper objectMapper,
                                 com.openforge.connector.security.EgressGuard egressGuard) {
        this.objectMapper = objectMapper;
        this.egressGuard = egressGuard;
    }

    @Override
    public String type() {
        return "JDBC_READONLY";
    }

    @Override
    public ConnectorResult execute(ConnectorExecution execution) {
        JdbcReadonlySpec spec = execution.jdbcSpec();
        ResolvedCredential credential = execution.credential();
        if (credential == null || credential.secret() == null) {
            return ConnectorResult.fail(null, "JDBC_PASSWORD 凭据缺失");
        }
        // 出站防护（2026-11-28 复核①实锤：JDBC 连接此前完全绕过出站白名单——白名单只挂在 HTTP 客户端
        // 的 DNS 解析器上，任意内网数据库可探测）。按 jdbcUrl 解析 host:port 后走与 HTTP 同一校验；
        // checkHost 抛 BizException 直接上抛（白名单违规不应伪装成"查询失败"）。
        JdbcTarget target = jdbcTarget(spec.jdbcUrl());
        egressGuard.checkHost(target.host(), target.port());
        // 连接固定到校验过的解析结果（2026-11-29 五域审查：校验与驱动连接分两次解析，DNS 重绑定可让
        // 二者落到不同地址——HTTP 路径以注入解析器消除了该窗口，JDBC 驱动无法注入，改为把 URL 的主机位
        // 替换为已校验地址；驱动自带证书主机名校验的配置保持主机名连接）
        String connectUrl = pinnedUrl(spec.jdbcUrl(), target, egressGuard.resolveValidated(target.host()));
        String sql = spec.sqlTemplate();
        Set<String> paramOrder = new LinkedHashSet<>();
        Matcher m = PARAM.matcher(sql);
        while (m.find()) {
            paramOrder.add(m.group(1));
        }
        String positionalSql = PARAM.matcher(sql).replaceAll("?");

        long start = System.currentTimeMillis();
        try {
            // 建池纳入 try（2026-11-28 测试揭示：fail-fast 初始化失败此前会裸 500——错误应承接为 fail）
            HikariDataSource pool = poolOf(connectUrl, spec.username(), spec.timeoutMs(), credential.secret());
            try (Connection connection = pool.getConnection()) {
            connection.setReadOnly(true);
            try (PreparedStatement statement = connection.prepareStatement(positionalSql)) {
                int index = 1;
                for (String name : paramOrder) {
                    Object value = execution.params() == null ? null : execution.params().get(name);
                    statement.setObject(index++, value);
                }
                statement.setMaxRows(spec.maxRows() + 1); // 多取一行检测截断
                statement.setQueryTimeout(Math.max(1, spec.timeoutMs() / 1000));
                try (ResultSet resultSet = statement.executeQuery()) {
                    List<Map<String, Object>> rows = readRows(resultSet, spec.maxRows());
                    boolean truncated = false;
                    if (rows.size() > spec.maxRows()) {
                        rows = rows.subList(0, spec.maxRows());
                        truncated = true;
                    }
                    String body = objectMapper.writeValueAsString(Map.of(
                            "rows", rows, "count", rows.size(), "truncated", truncated));
                    return new ConnectorResult(true, null, rows.size(), body, truncated, null);
                }
            }
            }
        } catch (Exception e) {
            return ConnectorResult.fail(null, "查询失败: " + sanitize(e.getMessage(), credential.secret())
                    + " (" + (System.currentTimeMillis() - start) + "ms)");
        }
    }

    /** JDBC 目标（批三后续·复核①）：从 jdbcUrl 解析 host:port（缺省端口按方言 5432/3306）。 */
    record JdbcTarget(String host, int port) {
    }

    static JdbcTarget jdbcTarget(String jdbcUrl) {
        String rest = jdbcUrl == null ? "" : jdbcUrl;
        boolean mysql = rest.startsWith("jdbc:mysql://");
        for (String prefix : new String[]{"jdbc:postgresql://", "jdbc:mysql://"}) {
            if (rest.startsWith(prefix)) {
                rest = rest.substring(prefix.length());
                break;
            }
        }
        int slash = rest.indexOf('/');
        String hostPort = slash >= 0 ? rest.substring(0, slash) : rest;
        int colon = hostPort.indexOf(':');
        if (colon >= 0) {
            return new JdbcTarget(hostPort.substring(0, colon),
                    Integer.parseInt(hostPort.substring(colon + 1)));
        }
        return new JdbcTarget(hostPort, mysql ? 3306 : 5432);
    }

    private List<Map<String, Object>> readRows(ResultSet resultSet, int limit) throws Exception {
        ResultSetMetaData meta = resultSet.getMetaData();
        int columnCount = meta.getColumnCount();
        List<Map<String, Object>> rows = new ArrayList<>();
        while (resultSet.next() && rows.size() <= limit) {
            Map<String, Object> row = new LinkedHashMap<>();
            for (int i = 1; i <= columnCount; i++) {
                row.put(meta.getColumnLabel(i).toLowerCase(), normalize(resultSet.getObject(i)));
            }
            rows.add(row);
        }
        return rows;
    }

    /** JDBC 专有类型转为可序列化类型（时间戳 → LocalDateTime；布尔保持）。 */
    private Object normalize(Object value) {
        if (value instanceof java.sql.Timestamp timestamp) {
            return timestamp.toLocalDateTime();
        }
        if (value instanceof java.sql.Date date) {
            return date.toLocalDate();
        }
        if (value instanceof java.sql.Time time) {
            return time.toLocalTime();
        }
        return value;
    }

    private synchronized HikariDataSource poolOf(String jdbcUrl, String username, int timeoutMs, String password) {
        // 池 key 只含密码摘要，不含明文；凭据轮换自然生成新池，旧池经 LRU 驱逐关闭
        String key = Integer.toHexString((jdbcUrl + "|" + username + "|"
                + java.util.Arrays.hashCode(password.toCharArray())).hashCode());
        HikariDataSource pool = pools.get(key);
        if (pool == null || pool.isClosed()) {
            HikariConfig config = new HikariConfig();
            config.setJdbcUrl(jdbcUrl);
            config.setUsername(username);
            config.setPassword(password);
            config.setMaximumPoolSize(2);
            config.setMinimumIdle(0);
            config.setIdleTimeout(30_000);
            config.setConnectionTimeout(timeoutMs);
            config.setPoolName("conn-" + key);
            config.setReadOnly(true);
            pool = new HikariDataSource(config);
            pools.put(key, pool);
        }
        return pool;
    }

    /**
     * 把 jdbcUrl 的主机位替换为已校验的解析地址（端口显式写出）。
     * 驱动自带证书主机名校验的配置保持原 URL：这类连接由驱动校验证书主机名，重绑定到别的服务器
     * 会被证书校验拦下，且换成 IP 反而会导致校验失败。豁免按 sslmode/sslMode **参数值**精确匹配
     * （2026-11-30 子代理审查：原整条 URL 子串 contains 可被任意参数值如 ApplicationName=verify-full 绕过）。
     * validated 为空（无法得到解析结果）时同样保持原 URL——不放大为新的失败面，白名单校验已在前面完成。
     */
    static String pinnedUrl(String jdbcUrl, JdbcTarget target, java.net.InetAddress[] validated) {
        if (validated == null || validated.length == 0 || jdbcUrl == null) {
            return jdbcUrl;
        }
        if (hostnameVerifying(jdbcUrl)) {
            // 驱动自带证书主机名校验：保持主机名连接，但主机覆盖类参数仍剥离
            // （verify-full 校验的是解析后主机，host 参数覆盖后攻击者可用自有证书过验——#152）
            return stripHostOverrideParams(jdbcUrl);
        }
        // 同名多地址时优先 IPv4（如 localhost 同时解析到 ::1 与 127.0.0.1，多数数据库默认只监听 IPv4）
        java.net.InetAddress pinned = validated[0];
        for (java.net.InetAddress candidate : validated) {
            if (candidate instanceof java.net.Inet4Address) {
                pinned = candidate;
                break;
            }
        }
        String literal = pinned instanceof java.net.Inet6Address
                ? "[" + pinned.getHostAddress() + "]" : pinned.getHostAddress();
        int hostStart = jdbcUrl.indexOf("//") + 2;
        int hostEnd = jdbcUrl.length();
        int slash = jdbcUrl.indexOf('/', hostStart);
        if (slash >= 0) {
            hostEnd = Math.min(hostEnd, slash);
        }
        int query = jdbcUrl.indexOf('?', hostStart);
        if (query >= 0) {
            hostEnd = Math.min(hostEnd, query);
        }
        return jdbcUrl.substring(0, hostStart) + literal + ":" + target.port()
                + stripHostOverrideParams(jdbcUrl.substring(hostEnd));
    }

    /**
     * 剥离查询串中可覆盖连接主机/端口/套接字的参数（#152 绕过修复）：pgjdbc 把 `host`/`port`/
     * `hostaddr` 译为 PGHOST/PGPORT/PGHOSTADDR **覆盖 authority**，MySQL Connector/J 的
     * host/port 同理——白名单校验的是 authority 主机，保留这些参数即绕过校验与私网拒绝。
     * 剥离按大小写不敏感键匹配，其余参数原样保留。
     */
    private static final java.util.Set<String> HOST_OVERRIDE_PARAMS = java.util.Set.of(
            "host", "port", "hostaddr", "socket", "socketfactory",
            // pgjdbc 42.7.4 按 "PGHOST"/"PGPORT"/"PGHOSTADDR" 原名取值（大小写敏感）——
            // 键统一小写比对后需补其小写形式，否则 ?PGHOST=evil 绕过（审查 P1 实纱）
            "pghost", "pgport", "pghostaddr");

    static String stripHostOverrideParams(String queryOrTail) {
        int query = queryOrTail.indexOf('?');
        if (query < 0) {
            return queryOrTail;   // 无查询串（含路径/尾部），原样
        }
        String head = queryOrTail.substring(0, query);
        String queryPart = queryOrTail.substring(query + 1);
        StringBuilder kept = new StringBuilder();
        for (String pair : queryPart.split("&")) {
            if (pair.isBlank()) {
                continue;
            }
            int eq = pair.indexOf('=');
            String key = (eq >= 0 ? pair.substring(0, eq) : pair).trim().toLowerCase(java.util.Locale.ROOT);
            if (HOST_OVERRIDE_PARAMS.contains(key)) {
                continue;   // 主机覆盖类参数一律剥离
            }
            if (kept.length() > 0) {
                kept.append('&');
            }
            kept.append(pair);
        }
        if (kept.length() == 0) {
            return head;   // 全部参数被剥离时去掉空 ?
        }
        return head + "?" + kept;
    }

    /** 是否配置了驱动级证书主机名校验：解析 sslmode/sslMode（大小写不敏感）参数值判断。 */
    private static boolean hostnameVerifying(String jdbcUrl) {
        Matcher m = java.util.regex.Pattern.compile("[?&]ssl(?i:mode)?=([^&]*)").matcher(jdbcUrl);
        while (m.find()) {
            String value = m.group(1).toLowerCase(java.util.Locale.ROOT);
            if (value.equals("verify-full") || value.equals("verifyidentity") || value.equals("verify_identity")) {
                return true;
            }
        }
        return false;
    }

    private String sanitize(String message, String secret) {
        if (message == null) {
            return "unknown";
        }
        if (secret != null && !secret.isEmpty() && message.contains(secret)) {
            return message.replace(secret, "***");
        }
        return message;
    }
}
