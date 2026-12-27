package com.openforge.knowledge.service;

import java.util.List;

/**
 * 向量存储接口（M5 演进：pgvector 切换，架构文档 ADR-06）。
 * 租户感知：add/search 均携带 tenantId——pgvector 实现在 SQL 级过滤（TopK 不被跨租户
 * 向量挤占），叠加 knowledge_item 行级租户拦截器双重隔离（画像 §5 自检项）。
 * 一条知识条目的向量成组（2026-12-27 分片起，见 VectorIds）：条目行记基号，各片的向量 id 是「基号#序号」；
 * 移除整组用 removeGroup，检索结果由 KnowledgeService 按基号归并到条目。
 */
public interface VectorStore {

    /** 写入向量，返回 vectorId（与 knowledge_item.vector_id 关联）。 */
    String add(Long tenantId, float[] vector);

    /** 写入向量并指定 id（分片向量的 id 带序号，要能按条目的基号整组管理）。 */
    String add(Long tenantId, String vectorId, float[] vector);

    /** 删除向量（knowledge_item 删除/重嵌时调用；id 不存在时静默）。 */
    void remove(String vectorId);

    /**
     * 删除一个条目的整组向量：基号本身与以「基号#」开头的分片（分片之前建的单向量条目只有基号自己）。
     * 返回删掉的向量数。
     */
    int removeGroup(String baseId);

    /** 余弦相似 TopK（输入向量已归一化，score ∈ [0,2]）。 */
    List<Scored> search(Long tenantId, float[] query, int topK);
    /** 列举全部向量 id（孤儿对账用，v1.27 P2#10；不支持时抛 UnsupportedOperationException，调用方跳过）。 */
    default java.util.List<String> listAllIds() {
        throw new UnsupportedOperationException("列举未实现");
    }


    record Scored(String vectorId, double score) {
    }
}
