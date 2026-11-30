package com.openforge.gateway.security;

import io.netty.channel.ChannelOption;
import lombok.extern.slf4j.Slf4j;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.core.ParameterizedTypeReference;
import org.springframework.http.client.reactive.ReactorClientHttpConnector;
import org.springframework.stereotype.Component;
import org.springframework.web.reactive.function.client.WebClient;
import reactor.core.publisher.Mono;
import reactor.netty.http.client.HttpClient;

import java.time.Duration;
import java.util.Date;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.atomic.AtomicReference;

/**
 * 账号可用性客户端（2026-11-29 五域审查 P1）：网关此前只验 JWT 签名与过期——停用用户/停用租户后，
 * 已签发的令牌在 TTL（默认 120 分钟）内仍可访问全部端点（含我的待办 act、通知、委托等未加权限注解的接口），
 * 重置/修改密码后旧令牌同样有效。
 *
 * 每个带令牌的请求按 userId 查 auth /api/v1/internal/users/{id}/access：
 * - 账号或租户已停用 → 令牌失效（最长延迟 = 缓存 TTL，默认 10s）；
 * - 令牌签发时刻早于最近一次改密时刻 → 令牌已吊销（管理员重置、本人改密后其他设备的旧会话一并失效）。
 *
 * 性能画像：缓存命中零额外开销；未命中每用户每次 TTL 回源一次，并发未命中单飞合并为一次调用；
 * 缓存有上界。TTL 配置为 0/负值 = 关闭校验（退回纯验签行为）。
 * auth 不可达时 fail-closed（与业务服务权限查询口径一致：认证服务不可用即无法确认身份）。
 */
@Slf4j
@Component
public class UserAccessClient {

    /** 账号可用性视图（与 auth 的 AccountAccessView 结构对应） */
    public record AccountAccessView(Long userId, boolean active, Integer disabledCode, String userType,
                                    Long passwordUpdatedAt) {
    }

    /** 请求路径判定：allowed=false 时 reason 为应答文案、unavailable=true 表示 auth 不可达（503 语义，
     *  非令牌失效——不触发前端登出）。 */
    public record Decision(boolean allowed, String reason, boolean unavailable) {
        static final Decision ALLOW = new Decision(true, null, false);

        static Decision reject(String reason) {
            return new Decision(false, reason, false);
        }

        static Decision unavailable(String reason) {
            return new Decision(false, reason, true);
        }
    }

    private record CachedEntry(AccountAccessView view, long expiresAt) {
    }

    private static final ParameterizedTypeReference<Map<String, Object>> RESPONSE_TYPE =
            new ParameterizedTypeReference<>() {
            };
    private static final int MAX_CACHE_ENTRIES = 4096;
    /** auth 的 ErrorCode：2001 未认证（账号不存在）/ 2007 租户已停用 */
    private static final int CODE_UNAUTHORIZED = 2001;
    private static final int CODE_TENANT_DISABLED = 2007;
    private static final String FALLBACK_REASON = "账号状态校验失败，请稍后重试";

    private final WebClient webClient;
    private final long cacheTtlMillis;
    private final Map<Long, CachedEntry> cache = new ConcurrentHashMap<>();
    private final Map<Long, Mono<AccountAccessView>> inFlight = new ConcurrentHashMap<>();

    public UserAccessClient(
            @Value("${openforge.module.auth-base-url:http://localhost:8081}") String authBaseUrl,
            @Value("${openforge.module.internal-token:openforge-internal-dev-token}") String internalToken,
            @Value("${openforge.security.account-check-ttl-seconds:10}") long cacheTtlSeconds) {
        this.cacheTtlMillis = cacheTtlSeconds * 1000;
        if (!enabled()) {
            this.webClient = null;
            return;
        }
        // 与 ModuleRouteRefresher 同口径的连接超时（3s）；本调用在请求关键路径上，读超时取更紧的 5s
        HttpClient httpClient = HttpClient.create()
                .option(ChannelOption.CONNECT_TIMEOUT_MILLIS, 3000)
                .responseTimeout(Duration.ofSeconds(5));
        this.webClient = WebClient.builder()
                .clientConnector(new ReactorClientHttpConnector(httpClient))
                .baseUrl(authBaseUrl)
                .defaultHeader("X-Internal-Token", internalToken)
                .build();
    }

    public boolean enabled() {
        return cacheTtlMillis > 0;
    }

    /** 判定令牌是否仍可用。关闭校验时恒放行。 */
    public Mono<Decision> check(Long userId, Date issuedAt) {
        if (!enabled() || userId == null) {
            return Mono.just(Decision.ALLOW);
        }
        return fetch(userId)
                .map(view -> decide(view, issuedAt))
                .onErrorResume(e -> {
                    log.warn("account access check failed, reject closed: userId={} {}", userId, e.toString());
                    // fail-closed 拒绝，但按"服务不可用"（503）而非"令牌失效"（401）应答——
                    // auth 抖动不应把全部在线用户登出（2026-11-30 子代理审查实锤）
                    return Mono.just(Decision.unavailable(FALLBACK_REASON));
                });
    }

    static Decision decide(AccountAccessView view, Date issuedAt) {
        if (!view.active()) {
            Integer code = view.disabledCode();
            String reason = code != null && code == CODE_TENANT_DISABLED
                    ? "所属租户已停用，令牌已失效"
                    : code != null && code == CODE_UNAUTHORIZED
                            ? "账号不存在，令牌已失效"
                            : "账号已停用，令牌已失效";
            return Decision.reject(reason);
        }
        if (issuedAt != null && view.passwordUpdatedAt() != null
                && issuedAt.getTime() < floorToSeconds(view.passwordUpdatedAt())) {
            return Decision.reject("密码已变更，请重新登录");
        }
        return Decision.ALLOW;
    }

    /** 改密时刻下取整到秒再比较：同一秒内改密后换发的新令牌（iat 同秒）不受影响。 */
    private static long floorToSeconds(long epochMillis) {
        return epochMillis - epochMillis % 1000;
    }

    private Mono<AccountAccessView> fetch(Long userId) {
        CachedEntry hit = cache.get(userId);
        if (hit != null && hit.expiresAt() > System.currentTimeMillis()) {
            return Mono.just(hit.view());
        }
        AtomicReference<Mono<AccountAccessView>> ref = new AtomicReference<>();
        Mono<AccountAccessView> created = load(userId)
                .doFinally(signal -> inFlight.remove(userId, ref.get()))
                .cache();
        ref.set(created);
        Mono<AccountAccessView> racing = inFlight.putIfAbsent(userId, created);
        return racing != null ? racing : created;
    }

    private Mono<AccountAccessView> load(Long userId) {
        return requestAuth(userId).doOnNext(view -> remember(userId, view));
    }

    /** 回源 auth（包私有：测试以此替换为桩，缓存与单飞逻辑保持真实）。 */
    Mono<AccountAccessView> requestAuth(Long userId) {
        return webClient.get()
                .uri("/api/v1/internal/users/{userId}/access", userId)
                .retrieve()
                .bodyToMono(RESPONSE_TYPE)
                .map(UserAccessClient::parse);
    }

    static AccountAccessView parse(Map<String, Object> response) {
        if (response == null || !(response.get("code") instanceof Number code) || code.intValue() != 0
                || !(response.get("data") instanceof Map<?, ?> data)) {
            throw new IllegalStateException("account access response invalid");
        }
        if (!(data.get("active") instanceof Boolean active) || !(data.get("userId") instanceof Number userId)) {
            throw new IllegalStateException("account access view incomplete");
        }
        Object disabledCode = data.get("disabledCode");
        Object passwordUpdatedAt = data.get("passwordUpdatedAt");
        return new AccountAccessView(
                userId.longValue(),
                active,
                disabledCode instanceof Number n ? n.intValue() : null,
                data.get("userType") instanceof String s ? s : null,
                passwordUpdatedAt instanceof Number n ? n.longValue() : null);
    }

    private void remember(Long userId, AccountAccessView view) {
        if (cache.size() >= MAX_CACHE_ENTRIES) {
            long now = System.currentTimeMillis();
            // 触顶先清过期；仍超限（全为热条目）才全清——避免多线程触顶时自造回源风暴
            cache.values().removeIf(e -> e.expiresAt() <= now);
            if (cache.size() >= MAX_CACHE_ENTRIES) {
                cache.clear();
            }
        }
        cache.put(userId, new CachedEntry(view, System.currentTimeMillis() + cacheTtlMillis));
    }
}
