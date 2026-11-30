package com.openforge.auth.service;

import org.junit.jupiter.api.DisplayName;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.jdbc.core.JdbcTemplate;

import java.time.LocalDateTime;
import java.util.ArrayList;
import java.util.List;

import static org.assertj.core.api.Assertions.assertThat;

/**
 * 事件双表保留期清理（H2）。consumed 表主键为 (event_id, consumer) 复合键、无 id 列——
 * 2026-11-29 子代理审查实锤：原实现按 id 选删，任务每晚报错且该表从未被清理。
 */
@SpringBootTest
class EventRetentionJobTest {

    @Autowired
    private JdbcTemplate jdbc;

    @Autowired
    private EventRetentionJob job;

    private void insertOutbox(String eventId, LocalDateTime createdAt, LocalDateTime sentAt) {
        jdbc.update("INSERT INTO sys_event_outbox (event_id, topic, tag, payload, producer, created_at, sent_at) "
                + "VALUES (?, ?, ?, ?, ?, ?, ?)", eventId, "t", "tag", "{}", "test", createdAt, sentAt);
    }

    private void insertConsumed(String eventId, String consumer, LocalDateTime consumedAt) {
        jdbc.update("INSERT INTO sys_event_consumed (event_id, consumer, consumed_at) VALUES (?, ?, ?)",
                eventId, consumer, consumedAt);
    }

    private boolean consumedExists(String eventId, String consumer) {
        Long n = jdbc.queryForObject("SELECT COUNT(*) FROM sys_event_consumed WHERE event_id = ? AND consumer = ?",
                Long.class, eventId, consumer);
        return n != null && n > 0;
    }

    private boolean outboxExists(String eventId) {
        Long n = jdbc.queryForObject("SELECT COUNT(*) FROM sys_event_outbox WHERE event_id = ?",
                Long.class, eventId);
        return n != null && n > 0;
    }

    @Test
    @DisplayName("默认保留期：consumed 超期行按复合键删除、近期行保留；outbox 仅删已发送超期行")
    void cleanupRemovesExpiredRowsOfBothTables() {
        LocalDateTime old = LocalDateTime.now().minusDays(60);
        LocalDateTime recent = LocalDateTime.now().minusDays(1);
        insertConsumed("ret-old", "consumer-a", old);
        insertConsumed("ret-recent", "consumer-a", recent);
        insertOutbox("ret-old-sent", old, old);
        insertOutbox("ret-old-unsent", old, null);
        insertOutbox("ret-recent", recent, recent);

        job.cleanup();

        assertThat(consumedExists("ret-old", "consumer-a")).isFalse();
        assertThat(consumedExists("ret-recent", "consumer-a")).isTrue();
        assertThat(outboxExists("ret-old-sent")).isFalse();
        assertThat(outboxExists("ret-old-unsent")).isTrue();
        assertThat(outboxExists("ret-recent")).isTrue();
    }

    @Test
    @DisplayName("超期行超过单批（500）时循环删净：1200 行跨三批")
    void cleanupLoopsAcrossBatches() {
        LocalDateTime old = LocalDateTime.now().minusDays(60);
        List<Object[]> args = new ArrayList<>();
        for (int i = 0; i < 1200; i++) {
            args.add(new Object[]{"ret-batch-" + i, "consumer-b", old});
        }
        jdbc.batchUpdate("INSERT INTO sys_event_consumed (event_id, consumer, consumed_at) VALUES (?, ?, ?)", args);

        job.cleanup();

        Long left = jdbc.queryForObject(
                "SELECT COUNT(*) FROM sys_event_consumed WHERE consumer = 'consumer-b'", Long.class);
        assertThat(left).isZero();
    }

    @Test
    @DisplayName("保留天数 0 = 关闭：超期行不被删除")
    void disabledWhenRetentionDaysZero() {
        insertConsumed("ret-zero", "consumer-c", LocalDateTime.now().minusDays(60));

        new EventRetentionJob(jdbc, 0).cleanup();

        assertThat(consumedExists("ret-zero", "consumer-c")).isTrue();
        jdbc.update("DELETE FROM sys_event_consumed WHERE event_id = 'ret-zero' AND consumer = 'consumer-c'");
    }
}
