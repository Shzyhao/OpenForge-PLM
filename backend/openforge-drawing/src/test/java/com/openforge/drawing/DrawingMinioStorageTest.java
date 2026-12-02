package com.openforge.drawing;

import com.openforge.drawing.storage.DrawingMinioStorage;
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

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

/**
 * MinIO 存储真实容器集成（v1.25 设计 §5；v1.42 补 drawing 域缺口，外部端点直连模式，
 * 与 DocMinioStorageTest 同构）：save→load→delete 往返 + listAllKeys 可见性（回收站 purge
 * 文件 GC 依赖该枚举）+ delete 后 load 抛异常。
 *
 * 外部模式与双门控语义见 DocMinioStorageTest 类注释（OPENFORGE_MINIO_IT=1 + 端点健康可达，
 * 默认连 dev compose extras 的 MinIO、桶不存在时自建并回收）。
 */
class DrawingMinioStorageTest {

    private static final String BUCKET = "openforge-drawing";
    private static DrawingMinioStorage storage;
    private static MinioClient admin;
    private static boolean bucketCreatedByTest;
    private static final java.util.List<String> testKeys = new java.util.ArrayList<>();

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
        storage = new DrawingMinioStorage(endpoint, accessKey, secretKey, BUCKET);
    }

    @AfterAll
    static void cleanup() throws Exception {
        // 兜底清理：用例中断时自建桶内可能残留对象——先删对象再删桶（桶非空 removeBucket 抛错且泄漏，
        // 下次重跑会被误判为预置桶永不回收——审查 P2）；预置桶（minio-init 建）不动
        if (admin != null) {
            if (!testKeys.isEmpty()) {
                admin.removeObjects(RemoveObjectsArgs.builder().bucket(BUCKET)
                        .objects(testKeys.stream().map(k -> new io.minio.messages.DeleteObject(k)).toList()).build())
                        .forEach(r -> { });
            }
            if (bucketCreatedByTest) {
                admin.removeBucket(RemoveBucketArgs.builder().bucket(BUCKET).build());
            }
        }
    }

    @Test
    @DisplayName("save→load→delete 往返 + listAllKeys 可见性（purge GC 依赖）+ delete 后 load 抛异常")
    void roundtripAndDelete() throws Exception {
        String key = storage.save("spec.dwg",
                new ByteArrayInputStream("minio-gc-test".getBytes(StandardCharsets.UTF_8)));
        testKeys.add(key);
        assertThat(key).startsWith("tenant/");
        try (InputStream in = storage.load(key)) {
            assertThat(new String(in.readAllBytes(), StandardCharsets.UTF_8)).isEqualTo("minio-gc-test");
        }
        assertThat(storage.listAllKeys()).contains(key);
        storage.delete(key);
        assertThat(storage.listAllKeys()).doesNotContain(key);
        assertThatThrownBy(() -> storage.load(key)).isInstanceOf(Exception.class);
    }
}
