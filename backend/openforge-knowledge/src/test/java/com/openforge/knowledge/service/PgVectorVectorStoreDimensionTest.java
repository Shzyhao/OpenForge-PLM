package com.openforge.knowledge.service;

import com.openforge.common.api.BizException;
import org.junit.jupiter.api.AfterAll;
import org.junit.jupiter.api.Assumptions;
import org.junit.jupiter.api.BeforeAll;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.DisplayName;
import org.junit.jupiter.api.Test;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DriverManagerDataSource;
import org.testcontainers.containers.PostgreSQLContainer;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

/**
 * pgvector 按模型维度放开（2026-12-27 晚批 + 独立审查处置）：
 * - 列维度跟随显式重建时的向量长度（ensureDimension，事务内删旧改列）；普通写入 / 检索不会自动改列（会清空所有租户的旧向量）——
 *   写入更大的向量抛业务异常提示先「重建索引」、检索更大的查询向量返回空且不改列；
 * - 更短的向量（离线词袋 256 维的降级片 / 换更小模型）按列维度补零、不改列；
 * - 重启后从已有宽列读回维度（init 读 pg_attribute.atttypmod）；
 * - 维度超过 pgvector HNSW 上限 2000：跳过 HNSW 索引，写入与检索照常。
 * 直接用 Testcontainers 起一个真 PG（pgvector/pgvector:pg16），不走 Spring 上下文。
 */
class PgVectorVectorStoreDimensionTest {

    private static PostgreSQLContainer<?> pg;
    private static JdbcTemplate jdbc;

    @BeforeAll
    static void startPgIfDockerAvailable() {
        boolean docker;
        try {
            docker = org.testcontainers.DockerClientFactory.instance().isDockerAvailable();
        } catch (Exception e) {
            docker = false;
        }
        Assumptions.assumeTrue(docker, "Docker 不可用，跳过 pgvector 维度测试");
        pg = new PostgreSQLContainer<>("pgvector/pgvector:pg16");
        pg.start();
        jdbc = new JdbcTemplate(new DriverManagerDataSource(pg.getJdbcUrl(), pg.getUsername(), pg.getPassword()));
    }

    @AfterAll
    static void stopPg() {
        if (pg != null) {
            pg.stop();
        }
    }

    private PgVectorVectorStore store;

    @BeforeEach
    void freshStore() {
        // 每个用例从空表开始（表在 init 里按 256 维建）
        jdbc.execute("DROP TABLE IF EXISTS knowledge_embedding");
        store = new PgVectorVectorStore(jdbc);
        store.init();
    }

    private int columnDim() {
        return jdbc.queryForObject("SELECT atttypmod FROM pg_attribute WHERE attrelid = 'knowledge_embedding'::regclass "
                + "AND attname = 'embedding' AND NOT attisdropped", Integer.class);
    }

    private static float[] unit(int dim, int idx) {
        float[] v = new float[dim];
        v[idx] = 1f;
        return v;
    }

    @Test
    @DisplayName("普通写入更大的向量不自动改列：抛业务异常提示重建索引，列与旧向量都不动；检索更大的查询向量返回空、也不改列")
    void ordinaryAddAndSearchDoNotMigrateColumn() {
        store.add(1L, "v-256", unit(256, 0));
        assertThat(columnDim()).isEqualTo(256);

        // 普通写入 384 维：抛 3007 提示去重建索引——列与旧向量原样（不清表）
        assertThatThrownBy(() -> store.add(1L, "v-384", unit(384, 1)))
                .isInstanceOf(BizException.class)
                .hasMessageContaining("重建索引");
        assertThat(columnDim()).isEqualTo(256);
        assertThat(store.listAllIds()).containsExactly("v-256");

        // 检索的查询向量 384 维：返回空并告警，不改列、不清旧向量
        assertThat(store.search(1L, unit(384, 1), 5)).isEmpty();
        assertThat(columnDim()).isEqualTo(256);
        assertThat(store.listAllIds()).containsExactly("v-256");
        assertThat(store.search(1L, unit(256, 0), 5)).extracting(VectorStore.Scored::vectorId).containsExactly("v-256");
    }

    @Test
    @DisplayName("显式重建才改列（ensureDimension）：清空旧向量、列放大到新维度、重建索引；只升不降")
    void ensureDimensionIsExplicitAndOnlyGrows() {
        store.add(1L, "v-256", unit(256, 0));
        store.ensureDimension(384);
        assertThat(columnDim()).isEqualTo(384);
        assertThat(store.listAllIds()).isEmpty();

        store.add(1L, "v-384", unit(384, 1));
        assertThat(store.search(1L, unit(384, 1), 5)).extracting(VectorStore.Scored::vectorId).containsExactly("v-384");

        // 只升不降：更小的维度不改列
        store.ensureDimension(128);
        assertThat(columnDim()).isEqualTo(384);
        assertThat(store.listAllIds()).containsExactly("v-384");
    }

    @Test
    @DisplayName("降级词袋片（256 维）写进 384 维的列：按列维度补零、不触发改列、不报错；更短的查询向量同样补零、不缩列")
    void shorterBagOfWordsVectorIsPaddedToColumnDimension() {
        store.ensureDimension(384);
        store.add(1L, "model", unit(384, 2));
        assertThat(columnDim()).isEqualTo(384);

        store.add(1L, "bow", EmbeddingClient.bagOfWords("轴承安装"));
        assertThat(columnDim()).isEqualTo(384);
        assertThat(store.listAllIds()).containsExactlyInAnyOrder("model", "bow");
        // 更短的查询向量（降级词袋 / 更小模型）：不缩列、不报错
        store.search(1L, unit(256, 2), 5);
        assertThat(columnDim()).isEqualTo(384);
        assertThat(store.search(1L, unit(384, 2), 5)).extracting(VectorStore.Scored::vectorId).contains("model");
    }

    @Test
    @DisplayName("重启后从已有宽列读回维度：新实例 init 不会把列当回 256（不丢已有向量、检索照常）")
    void initReadsExistingWideColumnDimension() {
        store.ensureDimension(384);
        store.add(1L, "v-384", unit(384, 1));

        PgVectorVectorStore restarted = new PgVectorVectorStore(jdbc);
        restarted.init();
        assertThat(columnDim()).isEqualTo(384);
        // 读回失败（当回 256）时 384 维查询会返回空——这里应直接命中已有向量
        assertThat(restarted.search(1L, unit(384, 1), 5)).extracting(VectorStore.Scored::vectorId).containsExactly("v-384");
    }

    @Test
    @DisplayName("维度超过 HNSW 上限 2000（2048）：跳过 HNSW 索引、不报错；写入与检索照常")
    void hugeDimensionSkipsHnswIndex() {
        store.ensureDimension(2048);
        assertThat(columnDim()).isEqualTo(2048);
        store.add(2L, "v-2048", unit(2048, 5));
        assertThat(store.search(2L, unit(2048, 5), 5)).extracting(VectorStore.Scored::vectorId).containsExactly("v-2048");
        Integer hnsw = jdbc.queryForObject("SELECT count(*) FROM pg_indexes WHERE tablename = 'knowledge_embedding' "
                + "AND indexname = 'idx_knowledge_embedding_hnsw'", Integer.class);
        assertThat(hnsw).isZero();
    }
}
