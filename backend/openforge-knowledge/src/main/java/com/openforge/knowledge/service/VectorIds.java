package com.openforge.knowledge.service;

/**
 * 向量 id 的约定（2026-12-27 分片起）：一条知识条目的向量成组——条目行（knowledge_item.vector_id）记的是基号（UUID），
 * 每个分片的向量 id 是「基号#序号」。本批之前建的条目只有一个向量，id 就是基号本身（没有序号后缀），照样认得。
 * 清扫、成组移除、检索归并都按这个约定把向量 id 归到条目上——别在别处手拼这个格式。
 */
public final class VectorIds {

    private static final String SEPARATOR = "#";

    private VectorIds() {
    }

    /** 第 index 片的向量 id。 */
    public static String chunk(String baseId, int index) {
        return baseId + SEPARATOR + index;
    }

    /** 向量 id 所属条目的基号。 */
    public static String base(String vectorId) {
        int i = vectorId.indexOf(SEPARATOR);
        return i < 0 ? vectorId : vectorId.substring(0, i);
    }

    /** 分片 id 的前缀（含分隔符）：按前缀成组删除时用。 */
    public static String chunkPrefix(String baseId) {
        return baseId + SEPARATOR;
    }
}
