package com.openforge.gateway.security;

import com.openforge.gateway.security.UserAccessClient.AccountAccessView;
import com.openforge.gateway.security.UserAccessClient.Decision;
import org.junit.jupiter.api.DisplayName;
import org.junit.jupiter.api.Test;
import reactor.core.publisher.Mono;
import reactor.test.StepVerifier;

import java.util.Date;
import java.util.List;
import java.util.Map;
import java.util.concurrent.atomic.AtomicInteger;

import static org.assertj.core.api.Assertions.assertThat;

/**
 * 账号可用性客户端（2026-11-29 五域审查 P1）：停用/停租户/改密旧令牌的判定、TTL 缓存、
 * 并发未命中单飞、失败不缓存且 fail-closed、关闭开关。回源以桩替换，缓存与单飞逻辑走真实代码。
 */
class UserAccessClientTest {

    private static final long NOW = 1_800_000_000_000L;

    /** 可编程回源桩：记录**订阅**次数（单飞丢弃的竞争失败者从不被订阅，故以订阅计回源），按需返回视图/错误/挂起 */
    private static class StubClient extends UserAccessClient {
        final AtomicInteger calls = new AtomicInteger();
        final java.util.concurrent.atomic.AtomicReference<Mono<AccountAccessView>> next =
                new java.util.concurrent.atomic.AtomicReference<>();

        StubClient(long ttlSeconds) {
            super("http://localhost:1", "test-internal-token", ttlSeconds);
        }

        void willReturn(AccountAccessView view) {
            next.set(Mono.just(view));
        }

        void willFail() {
            next.set(Mono.error(new IllegalStateException("auth down")));
        }

        @Override
        Mono<AccountAccessView> requestAuth(Long userId) {
            return next.get().doOnSubscribe(s -> calls.incrementAndGet());
        }
    }

    private static AccountAccessView active(Long passwordUpdatedAt) {
        return new AccountAccessView(7L, true, null, "NORMAL", passwordUpdatedAt);
    }

    private static Date issuedAt(long epochMillis) {
        return new Date(epochMillis);
    }

    @Test
    @DisplayName("在用账号：放行")
    void activeAccountIsAllowed() {
        StubClient client = new StubClient(60);
        client.willReturn(active(null));

        StepVerifier.create(client.check(7L, issuedAt(NOW)))
                .assertNext(d -> assertThat(d.allowed()).isTrue())
                .verifyComplete();
        assertThat(client.calls.get()).isEqualTo(1);
    }

    @Test
    @DisplayName("停用账号 / 停用租户 / 账号不存在：按令牌失效拒绝")
    void inactiveAccountIsRejected() {
        // 各场景用独立客户端：同一客户端的结果在 TTL 内会被缓存
        StubClient disabledClient = new StubClient(60);
        disabledClient.willReturn(new AccountAccessView(7L, false, 2003, null, null));
        Decision disabled = disabledClient.check(7L, issuedAt(NOW)).block();
        assertThat(disabled.allowed()).isFalse();
        assertThat(disabled.reason()).contains("账号已停用");

        StubClient tenantClient = new StubClient(60);
        tenantClient.willReturn(new AccountAccessView(7L, false, 2007, null, null));
        Decision tenant = tenantClient.check(7L, issuedAt(NOW)).block();
        assertThat(tenant.allowed()).isFalse();
        assertThat(tenant.reason()).contains("租户");

        StubClient missingClient = new StubClient(60);
        missingClient.willReturn(new AccountAccessView(7L, false, 2001, null, null));
        Decision missing = missingClient.check(7L, issuedAt(NOW)).block();
        assertThat(missing.allowed()).isFalse();
        assertThat(missing.reason()).contains("账号不存在");
    }

    @Test
    @DisplayName("改密吊销：签发早于改密时刻的令牌失效；同秒换发的新令牌与无改密记录的账号不受影响")
    void tokenIssuedBeforePasswordChangeIsRevoked() {
        assertThat(UserAccessClient.decide(active(NOW + 60_000), issuedAt(NOW)).allowed()).isFalse();
        assertThat(UserAccessClient.decide(active(NOW + 60_000), issuedAt(NOW)).reason()).contains("密码已变更");
        // 同秒：改密 1000.9s，新令牌 iat 取整后同为 1000s
        assertThat(UserAccessClient.decide(active(NOW + 900), issuedAt(NOW + 1000)).allowed()).isTrue();
        // 改密之后签发
        assertThat(UserAccessClient.decide(active(NOW), issuedAt(NOW + 60_000)).allowed()).isTrue();
        // 无改密记录（passwordUpdatedAt=null）
        assertThat(UserAccessClient.decide(active(null), issuedAt(NOW - 999_999_000L)).allowed()).isTrue();
    }

    @Test
    @DisplayName("TTL 内命中缓存不重复回源")
    void cachesWithinTtl() {
        StubClient client = new StubClient(60);
        client.willReturn(active(null));

        client.check(7L, issuedAt(NOW)).block();
        client.check(7L, issuedAt(NOW)).block();

        assertThat(client.calls.get()).isEqualTo(1);
    }

    @Test
    @DisplayName("回源失败：fail-closed 拒绝且标记为服务不可用（503 语义，非令牌失效），不缓存")
    void failureIsRejectedAndNotCached() {
        StubClient client = new StubClient(60);
        client.willFail();

        Decision first = client.check(7L, issuedAt(NOW)).block();
        assertThat(first.allowed()).isFalse();
        assertThat(first.reason()).contains("稍后重试");
        // 2026-11-30 子代理审查：auth 抖动不得把全部在线用户登出——unavailable 标记驱动 503 应答
        assertThat(first.unavailable()).isTrue();

        client.willReturn(active(null));
        assertThat(client.check(7L, issuedAt(NOW)).block().allowed()).isTrue();
        assertThat(client.calls.get()).isEqualTo(2);
    }

    @Test
    @DisplayName("并发未命中单飞：同一账号同时到达的多个请求只回源一次")
    void concurrentMissesShareSingleRequest() throws Exception {
        StubClient client = new StubClient(60);
        reactor.core.publisher.Sinks.One<AccountAccessView> sink = reactor.core.publisher.Sinks.one();
        client.next.set(sink.asMono());

        Mono<Decision> first = client.check(7L, issuedAt(NOW));
        Mono<Decision> second = client.check(7L, issuedAt(NOW));
        Mono<Decision> third = client.check(7L, issuedAt(NOW));
        java.util.List<Decision> results = new java.util.concurrent.CopyOnWriteArrayList<>();
        java.util.concurrent.CountDownLatch done = new java.util.concurrent.CountDownLatch(3);
        // 三路依次订阅：首路触发回源并挂起，后两路命中未完成的同一次回源（单飞）
        for (Mono<Decision> pending : List.of(first, second, third)) {
            pending.doFinally(signal -> done.countDown()).subscribe(results::add);
        }
        assertThat(client.calls.get()).isEqualTo(1);
        assertThat(results).isEmpty();

        // 三路均已进入等待后才放行回源结果
        sink.tryEmitValue(active(null));

        assertThat(done.await(5, java.util.concurrent.TimeUnit.SECONDS)).isTrue();
        assertThat(results).hasSize(3).allMatch(Decision::allowed);
        assertThat(client.calls.get()).isEqualTo(1);
    }

    @Test
    @DisplayName("TTL 配置为 0 = 关闭校验：恒放行且不回源")
    void disabledWhenTtlIsZero() {
        StubClient client = new StubClient(0);
        client.willReturn(new AccountAccessView(7L, false, 2003, null, null));

        assertThat(client.enabled()).isFalse();
        assertThat(client.check(7L, issuedAt(NOW)).block().allowed()).isTrue();
        assertThat(client.calls.get()).isZero();
    }

    @Test
    @DisplayName("响应解析：code 非 0 / 缺 active / 缺 userId 一律视为无效响应（上抛后 fail-closed）")
    void parseRejectsInvalidPayloads() {
        Map<String, Object> ok = Map.of("code", 0, "data",
                Map.of("userId", 7, "active", true, "userType", "NORMAL", "passwordUpdatedAt", NOW));
        AccountAccessView view = UserAccessClient.parse(ok);
        assertThat(view.userId()).isEqualTo(7L);
        assertThat(view.active()).isTrue();
        assertThat(view.passwordUpdatedAt()).isEqualTo(NOW);

        for (Map<String, Object> bad : List.<Map<String, Object>>of(
                Map.of("code", 2001, "data", Map.of()),
                Map.of("code", 0, "data", Map.of("userId", 7)),
                Map.of("code", 0, "data", Map.of("active", true)),
                Map.of("message", "oops"))) {
            org.assertj.core.api.Assertions.assertThatThrownBy(() -> UserAccessClient.parse(bad))
                    .isInstanceOf(IllegalStateException.class);
        }
        org.assertj.core.api.Assertions.assertThatThrownBy(() -> UserAccessClient.parse(null))
                .isInstanceOf(IllegalStateException.class);
    }
}
