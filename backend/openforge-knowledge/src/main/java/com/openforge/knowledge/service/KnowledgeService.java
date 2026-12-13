package com.openforge.knowledge.service;

import com.baomidou.mybatisplus.core.conditions.query.LambdaQueryWrapper;
import com.baomidou.mybatisplus.extension.plugins.pagination.Page;
import com.openforge.common.api.BizException;
import com.openforge.common.api.ErrorCode;
import com.openforge.common.sql.LikeEscape;
import com.openforge.knowledge.dto.PageResponse;
import com.openforge.knowledge.dto.SearchHit;
import com.openforge.knowledge.entity.KnowledgeFeedback;
import com.openforge.knowledge.entity.KnowledgeItem;
import com.openforge.knowledge.mapper.KnowledgeFeedbackMapper;
import com.openforge.knowledge.mapper.KnowledgeItemMapper;
import lombok.RequiredArgsConstructor;
import lombok.extern.slf4j.Slf4j;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

import java.math.BigDecimal;
import java.util.ArrayList;
import java.util.List;

/** 知识库（开发文档 7.5 M5 子集）：条目 + 向量检索 + 反馈驱动的质量分闭环。 */
@Slf4j
@Service
@RequiredArgsConstructor
public class KnowledgeService {

    private final KnowledgeItemMapper itemMapper;
    private final KnowledgeFeedbackMapper feedbackMapper;
    private final EmbeddingClient embeddingClient;
    private final VectorStore vectorStore;
    private final com.openforge.knowledge.mapper.KnowledgeRecycleMapper recycleMapper;

    // ===== 回收站（v1.25 §4）=====

    /** 软删知识条目（向量保留——恢复后仍可检索；purge 时才移除）。 */
    @Transactional
    public void deleteItem(Long id) {
        KnowledgeItem item = itemMapper.selectById(id);
        if (item == null || item.getDeleted() == 1) {
            throw new com.openforge.common.api.BizException(com.openforge.common.api.ErrorCode.RESOURCE_NOT_FOUND, "知识条目不存在");
        }
        itemMapper.deleteById(id);
    }

    public List<KnowledgeItem> trashed() {
        return recycleMapper.trashedItems();
    }

    @Transactional
    public KnowledgeItem restoreItem(Long id) {
        KnowledgeItem item = recycleMapper.trashedItem(id);
        if (item == null) {
            throw new com.openforge.common.api.BizException(com.openforge.common.api.ErrorCode.RESOURCE_NOT_FOUND, "回收站中不存在该知识条目");
        }
        if (recycleMapper.restoreItem(id) != 1) {
            throw new com.openforge.common.api.BizException(com.openforge.common.api.ErrorCode.RESOURCE_NOT_FOUND, "回收站中不存在该知识条目");
        }
        return item;
    }

    /** 彻底删除（不可逆）：反馈行 GC + 向量移除（best-effort，失败不阻断行删除）。
     *  向量移除推迟到事务提交之后（2026-11-29 五域审查实锤：原先删向量后删行——并发 restore 抢先时
     *  条件删除落空、事务回滚，向量却已被移除，恢复后的条目再也检索不到）。 */
    @Transactional
    public KnowledgeItem purgeItem(Long id) {
        KnowledgeItem item = recycleMapper.trashedItem(id);
        if (item == null) {
            throw new com.openforge.common.api.BizException(com.openforge.common.api.ErrorCode.RESOURCE_NOT_FOUND, "回收站中不存在该知识条目");
        }
        recycleMapper.deleteFeedbackByItem(id);
        if (recycleMapper.purgeItem(id) != 1) {
            throw new com.openforge.common.api.BizException(com.openforge.common.api.ErrorCode.RESOURCE_NOT_FOUND, "回收站中不存在该知识条目");
        }
        if (item.getVectorId() != null) {
            String vectorId = item.getVectorId();
            com.openforge.common.event.AfterCommit.run(() -> {
                try {
                    vectorStore.remove(vectorId);
                } catch (Exception e) {
                    org.slf4j.LoggerFactory.getLogger(KnowledgeService.class)
                            .warn("知识向量移除失败（孤儿由周清扫回收）: vectorId={} — {}", vectorId, e.getMessage());
                }
            });
        }
        return item;
    }

    public KnowledgeItem create(String title, String content, String tags,
                                String sourceType, String sourceRef, Long operatorId) {
        KnowledgeItem item = new KnowledgeItem();
        item.setTitle(title);
        item.setContent(content);
        item.setSummary(summarize(content));
        item.setTags(tags);
        item.setSourceType(sourceType == null ? "MANUAL" : sourceType);
        item.setSourceRef(sourceRef);
        item.setQualityScore(BigDecimal.valueOf(60));
        item.setUsageCount(0);
        item.setStatus("PUBLISHED");
        item.setTenantId(com.openforge.common.tenant.TenantContext.getTenantId());
        item.setCreatedBy(operatorId);
        item.setVectorId(vectorStore.add(
                com.openforge.common.tenant.TenantContext.getTenantId(),
                embeddingClient.embed(title + "\n" + content)));
        itemMapper.insert(item);
        return item;
    }

    public PageResponse<KnowledgeItem> page(long page, long pageSize, String keyword) {
        LambdaQueryWrapper<KnowledgeItem> wrapper = new LambdaQueryWrapper<KnowledgeItem>()
                .orderByDesc(KnowledgeItem::getId);
        if (keyword != null && !keyword.isBlank()) {
            // 通配符按字面匹配（LikeEscape）：不转义时「_」「%」被当作通配符，搜索结果偏宽甚至命中整表。
            // 两个 LIKE 成组，写法与连接器的凭据 / 供应商列表一致（不成组时框架也会给整段加括号，软删行不会漏出）
            String kw = LikeEscape.escape(keyword.trim());
            wrapper.and(w -> w.like(KnowledgeItem::getTitle, kw).or().like(KnowledgeItem::getContent, kw));
        }
        Page<KnowledgeItem> result = itemMapper.selectPage(Page.of(page, Math.min(pageSize, 100)), wrapper);
        return new PageResponse<>(result.getRecords(), result.getTotal(), result.getCurrent(), result.getSize());
    }

    /** 语义检索：向量 TopK（离线为词袋哈希降级，仍可测管道）。 */
    public List<SearchHit> search(String query, int topK) {
        List<VectorStore.Scored> scored = vectorStore.search(
                com.openforge.common.tenant.TenantContext.getTenantId(),
                embeddingClient.embed(query), Math.min(Math.max(topK, 1), 20));
        List<SearchHit> hits = new ArrayList<>();
        for (InMemoryVectorStore.Scored s : scored) {
            KnowledgeItem item = itemMapper.selectOne(new LambdaQueryWrapper<KnowledgeItem>()
                    .eq(KnowledgeItem::getVectorId, s.vectorId())
                    .eq(KnowledgeItem::getStatus, "PUBLISHED"));
            if (item != null) {
                hits.add(new SearchHit(item.getId(), item.getTitle(), item.getSummary(), s.score()));
            }
        }
        return hits;
    }

    /** 反馈闭环（开发文档 7.5 自适应）：ADOPT 提升 usage 与质量分，DISMISS 扣分。 */
    public void feedback(String queryText, Long itemId, String action, Long userId) {
        // 先判空再 contains：List.of 不可变列表 contains(null) 抛 NPE（T12-1 扫描实锤：缺字段落 5000）
        if (action == null || !List.of("CLICK", "DISMISS", "ADOPT", "RATE").contains(action)) {
            throw new BizException(ErrorCode.INVALID_ARGUMENT, "未知反馈类型: " + action);
        }
        KnowledgeFeedback fb = new KnowledgeFeedback();
        fb.setQueryText(queryText == null ? "" : queryText.substring(0, Math.min(queryText.length(), 500)));
        fb.setItemId(itemId);
        fb.setAction(action);
        fb.setUserId(userId);
        feedbackMapper.insert(fb);

        if (itemId == null) {
            return;
        }
        KnowledgeItem item = itemMapper.selectById(itemId);
        if (item == null) {
            return;
        }
        int delta = switch (action) {
            case "ADOPT" -> 2;
            case "CLICK" -> 1;
            case "DISMISS" -> -5;
            default -> 0;
        };
        // SQL 级自增（v1.33 复盘 P2 修复）：原内存读改写整行回写——两个 ADOPT 并发各读 60 都写 62，丢一次加分。
        // quality 用 LEAST/GREATEST 在 SQL 侧夹取 [0,100]，与原语义等价；usage 仅正反馈递增。
        itemMapper.update(null, new com.baomidou.mybatisplus.core.conditions.update.LambdaUpdateWrapper<KnowledgeItem>()
                .eq(KnowledgeItem::getId, itemId)
                .setSql(delta > 0
                        ? "usage_count = usage_count + 1, "
                          + "quality_score = LEAST(100, GREATEST(0, quality_score + (" + delta + ")))"
                        : "quality_score = LEAST(100, GREATEST(0, quality_score + (" + delta + ")))"));
        log.debug("knowledge feedback: item={} action={} delta={}", itemId, action, delta);
    }

    /** 摘要：M5 本地截断；LLM 摘要随 M6 接入（架构文档 4.1 知识自动摘要）。 */
    private String summarize(String content) {
        if (content == null || content.isBlank()) {
            return "";
        }
        String firstLine = content.lines().filter(l -> !l.isBlank()).findFirst().orElse("");
        return firstLine.length() > 120 ? firstLine.substring(0, 120) + "…" : firstLine;
    }
}
