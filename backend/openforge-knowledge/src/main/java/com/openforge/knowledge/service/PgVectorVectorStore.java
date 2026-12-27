package com.openforge.knowledge.service;

import com.openforge.common.api.BizException;
import com.openforge.common.api.ErrorCode;
import jakarta.annotation.PostConstruct;
import lombok.extern.slf4j.Slf4j;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.jdbc.core.ConnectionCallback;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Component;

import java.sql.SQLException;
import java.sql.Statement;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.UUID;

/**
 * pgvector 向量存储（M5 演进，架构文档 ADR-06）：SQL 级租户过滤（TopK 不被跨租户向量
 * 挤占）+ knowledge_item 行级拦截器双重隔离。余弦距离算子 &lt;=&gt;，HNSW 索引。
 * 维度（2026-12-27 晚批「按模型维度放开」）：不再定维到 256——列维度跟随实际写入 / 显式重建的向量长度；
 * 在线模型返回多少维就存多少维。向量比列长不会在普通写入 / 检索里自动改列（会清空所有租户的旧向量）：
 * 普通写入抛业务异常提示执行「重建索引」，检索返回空并记一条 warn；
 * 只有「重建索引」经 {@link #ensureDimension(int)} 显式触发改列——清空旧向量、改列、重建 HNSW（事务内完成）。
 * 向量比列短（离线词袋 256 维的降级片，或换更小的模型）：按列维度补零、不改列——余弦相似度不受零填充影响。
 * 维度超过 pgvector HNSW 上限（2000）时不建向量索引，顺序扫描照常可用。
 * 表与扩展程序化创建（@PostConstruct，不走 flyway——H2 测试不加载此 bean，
 * 且 vector 类型不可跨库移植）。生产也可由 DBA 预建。
 */
@Slf4j
@Component
@ConditionalOnProperty(name = "openforge.knowledge.vector-store", havingValue = "pgvector")
public class PgVectorVectorStore implements VectorStore {

    /** 建表时的初始维度（离线词袋的维度）；在线模型维度以写入 / 重建的向量长度为准，见 ensureDimension */
    static final int DEFAULT_DIM = 256;
    /** pgvector HNSW 索引支持的维度上限（0.8.x：超过 2000 维不让建 HNSW 索引） */
    static final int HNSW_MAX_DIM = 2000;

    private final JdbcTemplate jdbc;
    private volatile int columnDim = DEFAULT_DIM;
    private volatile int warnedMismatchDim = -1;

    public PgVectorVectorStore(JdbcTemplate jdbc) {
        this.jdbc = jdbc;
    }

    @PostConstruct
    void init() {
        jdbc.execute("CREATE EXTENSION IF NOT EXISTS vector");
        jdbc.execute("CREATE TABLE IF NOT EXISTS knowledge_embedding ("
                + "id BIGSERIAL PRIMARY KEY, "
                + "vector_id VARCHAR(64) NOT NULL, "
                + "tenant_id BIGINT NOT NULL, "
                + "embedding vector(" + DEFAULT_DIM + ") NOT NULL, "
                + "created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP, "
                + "CONSTRAINT uk_knowledge_embedding_vector UNIQUE (vector_id))");
        jdbc.execute("CREATE INDEX IF NOT EXISTS idx_knowledge_embedding_tenant ON knowledge_embedding (tenant_id)");
        Integer dim = jdbc.queryForObject(
                "SELECT atttypmod FROM pg_attribute WHERE attrelid = 'knowledge_embedding'::regclass "
                        + "AND attname = 'embedding' AND NOT attisdropped", Integer.class);
        if (dim != null && dim > 0) {
            columnDim = dim;
        }
        ensureVectorIndex();
    }

    /** HNSW 索引：维度超过 2000 时 pgvector 不让建——跳过（顺序扫描照常可用），不阻断写入与检索。 */
    private void ensureVectorIndex() {
        if (columnDim > HNSW_MAX_DIM) {
            log.warn("知识向量维度 {} 超过 pgvector HNSW 上限 {}，跳过 HNSW 索引（顺序扫描照常可用）", columnDim, HNSW_MAX_DIM);
            return;
        }
        try {
            jdbc.execute("CREATE INDEX IF NOT EXISTS idx_knowledge_embedding_hnsw ON knowledge_embedding "
                    + "USING hnsw (embedding vector_cosine_ops)");
        } catch (Exception e) {
            log.warn("知识向量 HNSW 索引创建失败（顺序扫描照常可用）: {}", e.getMessage());
        }
    }

    /**
     * 「重建索引」显式调用：模型维度比列大时清空旧向量、改列、重建索引（事务内：顺序 DROP INDEX → DELETE → ALTER，
     * 任一步失败整体回滚，不会把旧向量删了列却没改）。只往大的方向改——更短的向量由调用方按列补零。
     */
    @Override
    public synchronized void ensureDimension(int dim) {
        if (dim <= columnDim || dim <= 0) {
            return;
        }
        int old = columnDim;
        jdbc.execute((ConnectionCallback<Void>) con -> {
            boolean autoCommit = con.getAutoCommit();
            con.setAutoCommit(false);
            try (Statement st = con.createStatement()) {
                st.execute("DROP INDEX IF EXISTS idx_knowledge_embedding_hnsw");
                st.execute("DELETE FROM knowledge_embedding");
                st.execute("ALTER TABLE knowledge_embedding ALTER COLUMN embedding TYPE vector(" + dim + ")");
                con.commit();
            } catch (SQLException e) {
                try {
                    con.rollback();
                } catch (SQLException ignored) {
                    // 回滚失败也把原异常抛出去
                }
                throw e;
            } finally {
                try {
                    con.setAutoCommit(autoCommit);
                } catch (SQLException ignored) {
                    // 连接归还池前恢复自动提交；恢复失败不影响本次结果
                }
            }
            return null;
        });
        columnDim = dim;
        warnedMismatchDim = -1;
        log.warn("知识向量维度由 {} 改为 {}：旧向量与新模型不兼容已清空；本次重建索引会重建当前租户的条目，"
                + "其它租户的存量条目需要在各自租户下执行「重建索引」（或等周清扫补嵌）", old, dim);
        ensureVectorIndex();
    }

    @Override
    public String add(Long tenantId, float[] vector) {
        return add(tenantId, UUID.randomUUID().toString(), vector);
    }

    @Override
    public String add(Long tenantId, String vectorId, float[] vector) {
        if (vector.length > columnDim) {
            // 不在普通写入里自动改列（会清空所有租户的旧向量）：提示管理员走显式的「重建索引」
            throw new BizException(ErrorCode.INVALID_STATE_TRANSITION,
                    "向量维度不一致（模型 " + vector.length + " 维、存储 " + columnDim + " 维）：请先在知识库页执行「重建索引」");
        }
        jdbc.update("INSERT INTO knowledge_embedding (vector_id, tenant_id, embedding) VALUES (?, ?, ?::vector)",
                vectorId, tenantId, toVectorLiteral(vector, columnDim));
        return vectorId;
    }

    @Override
    public void remove(String vectorId) {
        if (vectorId != null) {
            jdbc.update("DELETE FROM knowledge_embedding WHERE vector_id = ?", vectorId);
        }
    }

    /** 基号是 UUID（十六进制 + 连字符），按前缀匹配不会误伤别的条目。 */
    @Override
    public int removeGroup(String baseId) {
        if (baseId == null) {
            return 0;
        }
        return jdbc.update("DELETE FROM knowledge_embedding WHERE vector_id = ? OR starts_with(vector_id, ?)",
                baseId, VectorIds.chunkPrefix(baseId));
    }

    @Override
    public List<Scored> search(Long tenantId, float[] query, int topK) {
        if (query.length > columnDim) {
            // 模型维度比列大：检索不能自动改列（一次普通查询会清空所有租户的向量）——返回空并提示去重建索引
            if (warnedMismatchDim != query.length) {
                warnedMismatchDim = query.length;
                log.warn("知识向量维度不一致（模型 {} 维、存储 {} 维）：检索返回空，请先在知识库页执行「重建索引」",
                        query.length, columnDim);
            }
            return List.of();
        }
        // 余弦距离 <=> → score = 1 - distance（与内存实现语义一致）；更短的查询向量（降级词袋 / 更小模型）按列补零
        String literal = toVectorLiteral(query, columnDim);
        List<Map<String, Object>> rows = jdbc.queryForList(
                "SELECT vector_id, 1 - (embedding <=> ?::vector) AS score "
                        + "FROM knowledge_embedding WHERE tenant_id = ? "
                        + "ORDER BY embedding <=> ?::vector LIMIT ?",
                literal, tenantId, literal, topK);
        List<Scored> scored = new ArrayList<>();
        for (Map<String, Object> row : rows) {
            double score = ((Number) row.get("score")).doubleValue();
            if (score > 0.01) {
                scored.add(new Scored(String.valueOf(row.get("vector_id")), score));
            }
        }
        return scored;
    }

    /** 按列维度输出（更短的词袋降级片 / 更小模型的向量补零；写入前已保证不比列更长）。 */
    private static String toVectorLiteral(float[] vector, int dim) {
        StringBuilder sb = new StringBuilder("[");
        for (int i = 0; i < dim; i++) {
            if (i > 0) {
                sb.append(',');
            }
            sb.append(i < vector.length ? vector[i] : 0f);
        }
        return sb.append(']').toString();
    }

    @Override
    public java.util.List<String> listAllIds() {
        return jdbc.queryForList("SELECT vector_id FROM knowledge_embedding", String.class);
    }

}
