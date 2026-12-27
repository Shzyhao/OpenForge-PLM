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
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.stream.Collectors;

/** 知识库（开发文档 7.5 M5 子集）：条目 + 向量检索 + 反馈驱动的质量分闭环。 */
@Slf4j
@Service
@RequiredArgsConstructor
public class KnowledgeService {

    private final KnowledgeItemMapper itemMapper;
    private final KnowledgeFeedbackMapper feedbackMapper;
    private final EmbeddingClient embeddingClient;
    private final VectorStore vectorStore;
    private final KnowledgeIndexer indexer;
    private final com.openforge.knowledge.mapper.KnowledgeRecycleMapper recycleMapper;

    /** 「重建全部索引」的在途守卫（单实例内存态：knowledge 服务不水平扩缩） */
    private final java.util.concurrent.atomic.AtomicBoolean reindexing = new java.util.concurrent.atomic.AtomicBoolean(false);

    /** 重建索引的进度 / 结果（异步执行；页面轮询 GET /api/v1/knowledge/reindex 直到 running=false）。
     *  total 开始时读到的条目数；processed 已处理条数；rebuilt 成功；degraded / truncated 其中降级 / 截断的；failed 失败 / 被并发改掉的。 */
    public record ReindexStatus(boolean running, int total, int processed, int rebuilt, int degraded, int truncated, int failed) {
    }

    private final java.util.concurrent.atomic.AtomicReference<ReindexStatus> reindexStatus =
            new java.util.concurrent.atomic.AtomicReference<>(new ReindexStatus(false, 0, 0, 0, 0, 0, 0));

    /**
     * 开始重建当前租户全部未删除知识条目的语义索引（2026-12-27 晚批，异步）：分片之前建的整段单向量条目、换过模型维度后清空的条目、
     * 以及模型 / 分片配置变了之后想让存量跟上，都走这里。立即返回初始状态（running=true），后台线程逐条重建；
     * 回写 vector_id 时按旧值做条件更新（期间被编辑 / 删除的条目跳过，新的一组向量移除、不留孤儿）；
     * 回收站里的条目不重建（恢复后若缺向量由周清扫补嵌）。在途时再发起抛 1000。
     */
    public ReindexStatus startReindex() {
        if (!reindexing.compareAndSet(false, true)) {
            throw new BizException(ErrorCode.INVALID_ARGUMENT, "索引重建正在进行中，请稍后再试");
        }
        long tenantId = com.openforge.common.tenant.TenantContext.getTenantId();
        ReindexStatus initial = new ReindexStatus(true, 0, 0, 0, 0, 0, 0);
        reindexStatus.set(initial);
        Thread worker = new Thread(() -> runReindex(tenantId), "knowledge-reindex");
        worker.setDaemon(true);
        try {
            worker.start();
        } catch (RuntimeException e) {
            reindexing.set(false);
            reindexStatus.set(new ReindexStatus(false, 0, 0, 0, 0, 0, 0));
            throw e;
        }
        return initial;
    }

    /** 重建索引的当前状态（刚启动时 total=0；结束后 running=false 并保留最后一次计数）。 */
    public ReindexStatus reindexStatus() {
        return reindexStatus.get();
    }

    private void runReindex(long tenantId) {
        int total = 0;
        int processed = 0;
        int rebuilt = 0;
        int degraded = 0;
        int truncated = 0;
        int failed = 0;
        com.openforge.common.tenant.TenantContext.setTenantId(tenantId);
        try {
            List<KnowledgeItem> items = itemMapper.selectList(new LambdaQueryWrapper<KnowledgeItem>()
                    .select(KnowledgeItem::getId, KnowledgeItem::getTitle, KnowledgeItem::getContent, KnowledgeItem::getVectorId)
                    .orderByAsc(KnowledgeItem::getId));
            total = items.size();
            reindexStatus.set(new ReindexStatus(true, total, 0, 0, 0, 0, 0));
            for (KnowledgeItem item : items) {
                try {
                    // allowDimensionChange=true：换过更大的模型时由这里显式改列（清空旧向量后本流程重建）
                    KnowledgeIndexer.Indexed indexed = indexer.index(tenantId, item.getTitle(), item.getContent(), true);
                    String oldVectorId = item.getVectorId();
                    com.baomidou.mybatisplus.core.conditions.update.LambdaUpdateWrapper<KnowledgeItem> update =
                            new com.baomidou.mybatisplus.core.conditions.update.LambdaUpdateWrapper<KnowledgeItem>()
                                    .eq(KnowledgeItem::getId, item.getId())
                                    .set(KnowledgeItem::getVectorId, indexed.baseId());
                    if (oldVectorId == null) {
                        update.isNull(KnowledgeItem::getVectorId);
                    } else {
                        update.eq(KnowledgeItem::getVectorId, oldVectorId);
                    }
                    if (itemMapper.update(null, update) == 0) {
                        // 重建期间条目被编辑 / 删除（vector_id 已变）：新的一组向量不留在库里，等下一次重建或编辑
                        safeRemoveGroup(indexed.baseId());
                        failed++;
                    } else {
                        if (oldVectorId != null && !oldVectorId.equals(indexed.baseId())) {
                            safeRemoveGroup(oldVectorId);
                        }
                        rebuilt++;
                        if (indexed.degraded()) {
                            degraded++;
                        }
                        if (indexed.truncated()) {
                            truncated++;
                        }
                    }
                } catch (Exception e) {
                    failed++;
                    log.warn("知识索引重建失败: itemId={} — {}", item.getId(), e.getMessage());
                }
                processed++;
                reindexStatus.set(new ReindexStatus(true, total, processed, rebuilt, degraded, truncated, failed));
            }
        } catch (Exception e) {
            log.warn("知识索引重建异常中止: tenant={} — {}", tenantId, e.getMessage());
        } finally {
            com.openforge.common.tenant.TenantContext.clear();
            reindexStatus.set(new ReindexStatus(false, total, processed, rebuilt, degraded, truncated, failed));
            reindexing.set(false);
            log.info("知识索引重建结束: tenant={} total={} processed={} rebuilt={} degraded={} truncated={} failed={}",
                    tenantId, total, processed, rebuilt, degraded, truncated, failed);
        }
    }

    private void safeRemoveGroup(String baseId) {
        try {
            vectorStore.removeGroup(baseId);
        } catch (Exception e) {
            log.warn("知识旧向量移除失败（孤儿由周清扫回收）: vectorId={} — {}", baseId, e.getMessage());
        }
    }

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
                    // 条目的向量成组（基号 + 各分片）：整组一起移除
                    vectorStore.removeGroup(vectorId);
                } catch (Exception e) {
                    org.slf4j.LoggerFactory.getLogger(KnowledgeService.class)
                            .warn("知识向量移除失败（孤儿由周清扫回收）: vectorId={} — {}", vectorId, e.getMessage());
                }
            });
        }
        return item;
    }

    /** 响应里按需带上分片索引的结果（都不落库；没发生的情形不带这个键，契约形状不变）。 */
    private static void reportIndexing(KnowledgeItem item, KnowledgeIndexer.Indexed indexed) {
        if (indexed.degraded()) {
            // 响应里带 true（其余情形不带这个键）：页面据此提示「这条语义检索可能命不中」，不再只有日志里一条 warn
            item.setEmbeddingDegraded(Boolean.TRUE);
        }
        if (indexed.truncated()) {
            // 正文超出分片上限：后面的部分没进语义索引，页面据此提示
            item.setEmbeddingTruncated(Boolean.TRUE);
            item.setEmbeddingIndexedChunks(indexed.indexedChunks());
            item.setEmbeddingTotalChunks(indexed.totalChunks());
        }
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
        Long tenantId = com.openforge.common.tenant.TenantContext.getTenantId();
        // 正文按片算向量（见 KnowledgeIndexer）：条目行记基号
        KnowledgeIndexer.Indexed indexed = indexer.index(tenantId, title, content);
        item.setVectorId(indexed.baseId());
        reportIndexing(item, indexed);
        itemMapper.insert(item);
        return item;
    }

    /**
     * 编辑条目（标题 / 正文 / 标签），整体覆盖式提交（表单每次发全量字段）：没传的标签清空。来源、质量分、引用数不动。
     * 与 create() 同一个口径，不包事务：算向量可能是在线调用（读超时 30 秒），不能占着数据库连接——先算向量再落库。
     * 标题与正文都没变（只改标签）时向量原样保留；变了才重算，旧向量等落库之后再移除
     * （移除早了而落库失败，条目还指着已删掉的向量，从此检索不到；移除失败由周清扫回收）。
     */
    public KnowledgeItem updateItem(Long id, String title, String content, String tags) {
        KnowledgeItem item = itemMapper.selectById(id);
        if (item == null) {
            throw new BizException(ErrorCode.RESOURCE_NOT_FOUND, "知识条目不存在");
        }
        Long tenantId = com.openforge.common.tenant.TenantContext.getTenantId();
        String oldVectorId = item.getVectorId();
        String newVectorId = oldVectorId;
        boolean textChanged = !java.util.Objects.equals(item.getTitle(), title)
                || !java.util.Objects.equals(item.getContent(), content);
        KnowledgeIndexer.Indexed indexed = null;
        if (textChanged || oldVectorId == null) {
            indexed = indexer.index(tenantId, title, content);
            newVectorId = indexed.baseId();
        }
        int updated = itemMapper.update(null, new com.baomidou.mybatisplus.core.conditions.update.LambdaUpdateWrapper<KnowledgeItem>()
                .eq(KnowledgeItem::getId, id)
                .set(KnowledgeItem::getTitle, title)
                .set(KnowledgeItem::getContent, content)
                .set(KnowledgeItem::getSummary, summarize(content))
                .set(KnowledgeItem::getTags, tags)
                .set(KnowledgeItem::getVectorId, newVectorId));
        if (updated == 0) {
            throw new BizException(ErrorCode.RESOURCE_NOT_FOUND, "知识条目不存在");
        }
        if (oldVectorId != null && !oldVectorId.equals(newVectorId)) {
            String removed = oldVectorId;
            com.openforge.common.event.AfterCommit.run(() -> {
                try {
                    // 旧向量成组（基号 + 各分片）：整组一起移除
                    vectorStore.removeGroup(removed);
                } catch (Exception e) {
                    log.warn("知识旧向量移除失败（孤儿由周清扫回收）: vectorId={} — {}", removed, e.getMessage());
                }
            });
        }
        KnowledgeItem saved = itemMapper.selectById(id);
        if (saved != null && indexed != null) {
            reportIndexing(saved, indexed);
        }
        return saved;
    }

    /** 上传支持的扩展名：都是 UTF-8 文本，正文就是文件内容。 */
    private static final java.util.Set<String> UPLOAD_EXTENSIONS = java.util.Set.of("txt", "md", "markdown", "csv", "json", "log");
    /** 文本知识的单文件上限：管的是请求体大小与建索引的耗时。超长正文按片建索引，超过分片上限的部分不进语义索引（见 KnowledgeIndexer）。 */
    public static final int MAX_UPLOAD_BYTES = 1024 * 1024;

    /**
     * 上传文本文件建条目：只收 UTF-8 文本（txt / md / csv / json / log），正文就是文件内容、来源标记为 UPLOAD，
     * 标题默认取文件名（去掉扩展名）。PDF / Word 等二进制文档没有解析管线，入口明确拒绝。
     */
    public KnowledgeItem createFromUpload(String filename, byte[] bytes, String title, String tags, Long operatorId) {
        if (bytes == null || bytes.length == 0) {
            throw new BizException(ErrorCode.INVALID_ARGUMENT, "上传文件为空");
        }
        if (bytes.length > MAX_UPLOAD_BYTES) {
            throw new BizException(ErrorCode.INVALID_ARGUMENT,
                    "文件超过上限 " + (MAX_UPLOAD_BYTES / 1024) + " KB");
        }
        String name = filename == null ? "" : filename.trim();
        int dot = name.lastIndexOf('.');
        String ext = dot < 0 ? "" : name.substring(dot + 1).toLowerCase(java.util.Locale.ROOT);
        if (!UPLOAD_EXTENSIONS.contains(ext)) {
            throw new BizException(ErrorCode.INVALID_ARGUMENT,
                    "只支持文本文件（" + String.join(" / ", UPLOAD_EXTENSIONS) + "），收到：" + (ext.isEmpty() ? "无扩展名" : ext));
        }
        String text = decodeUtf8(bytes);
        if (text.indexOf('\0') >= 0) {
            throw new BizException(ErrorCode.INVALID_ARGUMENT, "文件不是文本文件");
        }
        if (text.isBlank()) {
            throw new BizException(ErrorCode.INVALID_ARGUMENT, "文件内容为空");
        }
        String baseName = dot <= 0 ? "" : name.substring(0, dot).trim();
        String finalTitle = title == null || title.isBlank() ? baseName : title.trim();
        if (finalTitle.isBlank()) {
            finalTitle = "上传的知识文档";
        }
        if (finalTitle.length() > 255) {
            throw new BizException(ErrorCode.INVALID_ARGUMENT, "标题超过 255 字符（文件名太长，请填写标题）");
        }
        return create(finalTitle, text, tags, "UPLOAD",
                name.length() > 255 ? name.substring(name.length() - 255) : name, operatorId);
    }

    /** 严格按 UTF-8 解码：遇到非法字节序列即拒绝（二进制文件、GBK 编码的文本都在这里被拦下），去掉开头的 BOM。 */
    private static String decodeUtf8(byte[] bytes) {
        try {
            String text = java.nio.charset.StandardCharsets.UTF_8.newDecoder()
                    .onMalformedInput(java.nio.charset.CodingErrorAction.REPORT)
                    .onUnmappableCharacter(java.nio.charset.CodingErrorAction.REPORT)
                    .decode(java.nio.ByteBuffer.wrap(bytes)).toString();
            return text.startsWith("\uFEFF") ? text.substring(1) : text;
        } catch (java.nio.charset.CharacterCodingException e) {
            throw new BizException(ErrorCode.INVALID_ARGUMENT,
                    "文件不是 UTF-8 编码的文本（请另存为 UTF-8；PDF / Word 等二进制文档请先转成文本）");
        }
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

    /** 检索候选的上限：同一条目的多片把候选占满时一轮一轮往大取（查询向量只算一次），到这里为止 */
    static final int MAX_SEARCH_CANDIDATES = 200;

    /** 语义检索：向量 TopK（离线为词袋哈希降级，仍可测管道）。
     *  一条条目的向量是成组的（基号 + 各分片）：多取一些候选、按基号归并到条目（每条只留得分最高的那一片），凑满 topK 条。
     *  一条长文档的几十片可能把候选占满、归并后凑不满 topK 条（2026-12-27 独立审查）：候选翻倍再取一轮，
     *  直到凑满 / 候选到了上限 / 存储里就只有这么多向量。 */
    public List<SearchHit> search(String query, int topK) {
        int limit = Math.min(Math.max(topK, 1), 20);
        Long tenantId = com.openforge.common.tenant.TenantContext.getTenantId();
        float[] queryVector = embeddingClient.embed(query);
        for (int want = Math.min(limit * 4, MAX_SEARCH_CANDIDATES); ; want = Math.min(want * 2, MAX_SEARCH_CANDIDATES)) {
            List<VectorStore.Scored> scored = vectorStore.search(tenantId, queryVector, want);
            List<SearchHit> hits = mergeByItem(scored, limit);
            if (hits.size() >= limit || scored.size() < want || want >= MAX_SEARCH_CANDIDATES) {
                return hits;
            }
        }
    }

    /** 候选按基号归并到条目（每条只留得分最高的那一片，得分高的在前），最多取 limit 条；非发布态的条目不计。 */
    private List<SearchHit> mergeByItem(List<VectorStore.Scored> scored, int limit) {
        List<String> baseIds = scored.stream().map(s -> VectorIds.base(s.vectorId())).distinct().toList();
        if (baseIds.isEmpty()) {
            return List.of();
        }
        // 分片之前建的条目基号就是它自己的向量 id：同一个查询照样认得
        Map<String, KnowledgeItem> items = itemMapper.selectList(new LambdaQueryWrapper<KnowledgeItem>()
                        .eq(KnowledgeItem::getStatus, "PUBLISHED").in(KnowledgeItem::getVectorId, baseIds))
                .stream().collect(Collectors.toMap(KnowledgeItem::getVectorId, item -> item, (a, b) -> a));
        List<SearchHit> hits = new ArrayList<>();
        Set<Long> seen = new HashSet<>();
        for (VectorStore.Scored s : scored) {
            KnowledgeItem item = items.get(VectorIds.base(s.vectorId()));
            if (item == null || !seen.add(item.getId())) {
                continue;
            }
            hits.add(new SearchHit(item.getId(), item.getTitle(), item.getSummary(), s.score()));
            if (hits.size() >= limit) {
                break;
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
