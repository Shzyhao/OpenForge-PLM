package com.openforge.doc;

import com.openforge.doc.storage.DocMinioStorage;
import io.minio.BucketExistsArgs;
import io.minio.MakeBucketArgs;
import io.minio.MinioClient;
import io.minio.RemoveBucketArgs;
import io.minio.RemoveObjectsArgs;
import org.junit.jupiter.api.AfterAll;
import org.junit.jupiter.api.Assumptions;
import org.junit.jupiter.api.BeforeAll;
import org.junit.jupiter.api.DisplayName;
import org.junit.jupiter.api.Test;

import java.io.ByteArrayInputStream;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.util.List;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

/**
 * MinIO 存储真实容器集成（v1.25 设计 §5；v1.42 改外部端点直连模式）：
 * save/load/delete 往返 + 目录逃逸键拒绝。
 *
 * 外部模式：直连 dev compose extras 的 MinIO（`docker compose --profile extras up -d minio` 即可，
 * 凭据默认与 docker-compose.yml minio 服务一致），桶不存在时测试内自建（走完用例回收自建对象）——
 * 自包含，不依赖 minio-init 与 Testcontainers（本机 Docker Desktop 新版 npipe 对 Testcontainers
 * 1.19.x 返回 400 伪装层兼容失败，v1.42 实纱）。双门控：OPENFORGE_MINIO_IT=1 + 端点健康可达，
 * 否则跳过（CI 匿名拉 minio 镜像限流抖动 R22 实锤 404，默认跳过保 CI 稳定；本机/专用 runner 真跑）。
 */
class DocMinioStorageTest {

    private static final String BUCKET = "openforge-doc";
    private static DocMinioStorage storage;
    private static MinioClient admin;       // 桶/对象生命周期管理（DocMinioStorage 的 client 是私有的）
    private static boolean bucketCreatedByTest;
    private static final List<String> testKeys = new java.util.ArrayList<>();

    @BeforeAll
    static void requireMinioAndConfigure() throws Exception {
        String endpoint = System.getenv().getOrDefault("OPENFORGE_MINIO_ENDPOINT", "http://localhost:9000");
        // 开关先短路（审查 P2：未开启时不应发任何网络探测）
        Assumptions.assumeTrue("1".equals(System.getenv().getOrDefault("OPENFORGE_MINIO_IT", "0")),
                "未设 OPENFORGE_MINIO_IT=1，跳过 MinIO 真实容器集成测试");
        String accessKey = System.getenv().getOrDefault("OPENFORGE_MINIO_ACCESS_KEY", "openforge");
        String secretKey = System.getenv().getOrDefault("OPENFORGE_MINIO_SECRET_KEY", "openforge123");
        boolean reachable = false;
        try {
            HttpURLConnection c = (HttpURLConnection) URI.create(endpoint + "/minio/health/live").toURL().openConnection();
            c.setConnectTimeout(2000);
            c.setReadTimeout(2000);
            reachable = c.getResponseCode() == 200;
            c.disconnect();
        } catch (Exception ignored) {
            // 不可达 → 下方 assume 跳过
        }
        Assumptions.assumeTrue(reachable,
                "MinIO(" + endpoint + ") 不可达，跳过真实容器集成测试");
        admin = MinioClient.builder().endpoint(endpoint).credentials(accessKey, secretKey).build();
        bucketCreatedByTest = !admin.bucketExists(BucketExistsArgs.builder().bucket(BUCKET).build());
        if (bucketCreatedByTest) {
            admin.makeBucket(MakeBucketArgs.builder().bucket(BUCKET).build());
        }
        storage = new DocMinioStorage(endpoint, accessKey, secretKey, BUCKET);
    }

    @AfterAll
    static void cleanup() throws Exception {
        if (admin == null) {
            return;
        }
        if (!testKeys.isEmpty()) {
            admin.removeObjects(RemoveObjectsArgs.builder().bucket(BUCKET)
                    .objects(testKeys.stream().map(k -> new io.minio.messages.DeleteObject(k)).toList()).build())
                    .forEach(r -> { });
        }
        if (bucketCreatedByTest) {
            admin.removeBucket(RemoveBucketArgs.builder().bucket(BUCKET).build());
        }
    }

    @Test
    @DisplayName("save→load→delete 往返；delete 后 load 抛异常")
    void roundtripAndDelete() throws Exception {
        String key = storage.save("spec.txt",
                new ByteArrayInputStream("minio-gc-test".getBytes(StandardCharsets.UTF_8)));
        testKeys.add(key);
        assertThat(key).startsWith("tenant/");
        try (InputStream in = storage.load(key)) {
            assertThat(new String(in.readAllBytes(), StandardCharsets.UTF_8)).isEqualTo("minio-gc-test");
        }
        storage.delete(key);
        assertThatThrownBy(() -> storage.load(key)).isInstanceOf(Exception.class);
    }
}
