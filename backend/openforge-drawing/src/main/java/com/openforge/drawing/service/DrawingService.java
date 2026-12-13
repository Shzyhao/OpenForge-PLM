package com.openforge.drawing.service;

import com.baomidou.mybatisplus.core.conditions.query.LambdaQueryWrapper;
import com.baomidou.mybatisplus.extension.plugins.pagination.Page;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.openforge.common.api.BizException;
import com.openforge.common.api.ErrorCode;
import com.openforge.common.event.EventPublisher;
import com.openforge.common.sql.LikeEscape;
import com.openforge.common.tenant.TenantContext;
import com.openforge.drawing.client.NumberClient;
import com.openforge.drawing.dto.PageResponse;
import com.openforge.drawing.entity.DrawingFile;
import com.openforge.drawing.entity.DrawingInfo;
import com.openforge.drawing.entity.DrawingPart;
import com.openforge.drawing.entity.DrawingVersion;
import com.openforge.drawing.mapper.DrawingFileMapper;
import com.openforge.drawing.mapper.DrawingInfoMapper;
import com.openforge.drawing.mapper.DrawingPartMapper;
import com.openforge.drawing.mapper.DrawingVersionMapper;
import com.openforge.drawing.storage.StorageClient;
import lombok.RequiredArgsConstructor;
import lombok.extern.slf4j.Slf4j;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

import java.io.InputStream;
import java.security.MessageDigest;
import java.util.ArrayList;
import java.util.HexFormat;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;

/**
 * 图纸管理（v1.20.0）：档案、文件（主文件/预览副本/附件）、检入检出、生命周期状态机、
 * 发布快照、物料关联。状态机：DRAFT →(submit)→ REVIEWING →(approve)→ RELEASED →(obsolete)→
 * OBSOLETE，REVIEWING 可驳回回 DRAFT；升版 revise 仅 RELEASED 发起（major+1 深拷贝回 DRAFT，
 * 对齐 BOM revise 先例）。发布/作废 afterCommit 发 drawing.released / drawing.obsolete
 * （topic openforge-drawing）——失败由 EventPublisher 落 outbox/熔断，不阻断业务。
 */
@Slf4j
@Service
@RequiredArgsConstructor
public class DrawingService {

    static final String NUMBER_RULE_KEY = "drawing";
    static final String TOPIC = "openforge-drawing";
    private static final Set<String> FILE_KINDS = Set.of("MAIN", "PREVIEW", "ATTACHMENT");
    private static final Set<String> LINK_ROLES = Set.of("PART_DRAWING", "ASSEMBLY", "REFERENCE");

    private final DrawingInfoMapper drawingMapper;
    private final DrawingFileMapper fileMapper;
    private final DrawingVersionMapper versionMapper;
    private final DrawingPartMapper partMapper;
    private final NumberClient numberClient;
    private final StorageClient storageClient;
    private final EventPublisher eventPublisher;
    private final ObjectMapper objectMapper;
    private final com.openforge.drawing.client.AuthAuditClient auditClient;
    private final com.openforge.drawing.client.ChangeNotifyClient changeNotifier;
    private final com.openforge.drawing.mapper.DrawingRecycleMapper recycleMapper;
    private final com.openforge.drawing.client.DrawingWorkflowClient workflowClient;
    /** 审签接流程引擎（v1.25 §6）：默认关（轻量直批语义不变）；开启后 submit 启流程、查询惰性回流终态 */
    @org.springframework.beans.factory.annotation.Value("${openforge.drawing.workflow-review:false}")
    private boolean workflowReview;

    /** 上传大小上限（原始配置串，如 100MB）：与 multipart 配置同源——服务层自带上限，不依赖容器层拦截 */
    @org.springframework.beans.factory.annotation.Value("${spring.servlet.multipart.max-file-size:100MB}")
    private String maxUploadSize;

    /** 审签开关读取（批三-B：前端据此隐藏「直接发布」，走评审流办理）。 */
    public boolean workflowReviewEnabled() {
        return workflowReview;
    }
    private final com.openforge.drawing.client.DrawingNotifyClient notifyClient;
    /** 自代理（v1.31 P1-3）：syncWorkflowReview 调 approve/reject 须经代理走事务——
     * 原 this 直调使 @Transactional 失效（RELEASED 提交后快照失败不可恢复、无事务路径 ECO 通知双触发） */
    @org.springframework.beans.factory.annotation.Autowired
    @org.springframework.context.annotation.Lazy
    private DrawingService self;

    // ===== 档案 =====

    @Transactional
    public DrawingInfo create(String title, Long operatorId) {
        DrawingInfo drawing = new DrawingInfo();
        drawing.setDrawingNumber(numberClient.next(NUMBER_RULE_KEY));
        drawing.setTitle(title);
        drawing.setVersionMajor("A");
        drawing.setVersionMinor(0);
        drawing.setLifecycleState("DRAFT");
        drawing.setTenantId(TenantContext.getTenantId());
        drawing.setCreatedBy(operatorId);
        drawing.setDeleted(0);
        drawingMapper.insert(drawing);
        auditClient.record(operatorId, "DRW_CREATE", "DRAWING", drawing.getDrawingNumber(), drawing.getTitle());
        return drawing;
    }

    public DrawingInfo detail(Long id) {
        DrawingInfo drawing = requireDrawing(id);
        syncWorkflowReview(drawing); // 审签流程终态惰性回流（flag-off 时直穿）
        return requireDrawing(id);   // 回流后重读终态
    }

    public PageResponse<DrawingInfo> page(long page, long pageSize, String title, String state, Long partId) {
        List<Long> drawingIds = null;
        if (partId != null) {
            drawingIds = partMapper.selectList(new LambdaQueryWrapper<DrawingPart>()
                            .eq(DrawingPart::getPartId, partId))
                    .stream().map(DrawingPart::getDrawingId).toList();
            if (drawingIds.isEmpty()) {
                return new PageResponse<>(List.of(), 0, page, pageSize);
            }
        }
        LambdaQueryWrapper<DrawingInfo> wrapper = new LambdaQueryWrapper<DrawingInfo>().orderByDesc(DrawingInfo::getId);
        if (title != null && !title.isBlank()) {
            // 关键字里的 % 与 _ 按字面匹配
            wrapper.like(DrawingInfo::getTitle, LikeEscape.escape(title.trim()));
        }
        if (state != null && !state.isBlank()) {
            wrapper.eq(DrawingInfo::getLifecycleState, state);
        }
        if (drawingIds != null) {
            wrapper.in(DrawingInfo::getId, drawingIds);
        }
        Page<DrawingInfo> result = drawingMapper.selectPage(Page.of(page, Math.min(pageSize, 200)), wrapper);
        return new PageResponse<>(result.getRecords(), result.getTotal(), result.getCurrent(), result.getSize());
    }

    /** 逻辑删除（仅 DRAFT——进入评审/发布后走 obsolete 终态追溯）。 */
    @Transactional
    public void delete(Long id) {
        delete(id, null);
    }

    @Transactional
    public void delete(Long id, Long operatorId) {
        DrawingInfo drawing = requireDrawing(id);
        if (!"DRAFT".equals(drawing.getLifecycleState())) {
            throw new BizException(ErrorCode.INVALID_STATE_TRANSITION,
                    "仅草稿可删除，已进入流程的图纸请走作废");
        }
        // 带状态条件的删除：读到 DRAFT 之后被并发提交/发布的图纸不得被删（原 deleteById 无条件）
        int removed = drawingMapper.delete(new LambdaQueryWrapper<DrawingInfo>()
                .eq(DrawingInfo::getId, id)
                .eq(DrawingInfo::getLifecycleState, "DRAFT"));
        if (removed == 0) {
            throw new BizException(ErrorCode.INVALID_STATE_TRANSITION, "图纸状态已被并发变更，请刷新后重试");
        }
        auditClient.record(operatorId, "DRW_DELETE", "DRAWING", drawing.getDrawingNumber(), drawing.getTitle());
    }

    // ===== 回收站（v1.23）=====

    /** 软删图纸列表（回收站）。 */
    public List<DrawingInfo> trashed() {
        return recycleMapper.trashedDrawings();
    }

    /** 恢复软删图纸：图号被在册记录占用时明确报错；审计与删除对称（DRW_RESTORE）。 */
    @Transactional
    public DrawingInfo restore(Long id, Long operatorId) {
        DrawingInfo drawing = recycleMapper.trashedDrawing(id);
        if (drawing == null) {
            throw new BizException(ErrorCode.RESOURCE_NOT_FOUND, "回收站中不存在该图纸");
        }
        if (recycleMapper.liveCountByNumber(drawing.getDrawingNumber()) > 0) {
            throw new BizException(ErrorCode.INVALID_STATE_TRANSITION,
                    "恢复失败：图号 " + drawing.getDrawingNumber() + " 已被其他在册图纸占用");
        }
        if (recycleMapper.restoreDrawing(id) != 1) {
            throw new BizException(ErrorCode.RESOURCE_NOT_FOUND, "回收站中不存在该图纸");
        }
        auditClient.record(operatorId, "DRW_RESTORE", "DRAWING", drawing.getDrawingNumber(), drawing.getTitle());
        return drawing;
    }

    /**
     * 彻底删除（不可逆，v1.24）：行级 file/version/part-link/drawing GC；文件字节经 StorageClient.delete
     * 逐个 GC（best-effort，失败仅告警——MinIO 接线后同接口承接）；审计与删除对称（DRW_PURGE）。
     * 文件 GC 推迟到事务提交之后（2026-11-29 五域审查实锤：原先删文件后删行，并发 restore 抢占时
     * 行删除落空、事务回滚，物理文件却已被不可逆删除）。图纸域的 restore 同样无行锁，存在该窗口。
     */
    @Transactional
    public DrawingInfo purge(Long id, Long operatorId) {
        DrawingInfo drawing = recycleMapper.trashedDrawing(id);
        if (drawing == null) {
            throw new BizException(ErrorCode.RESOURCE_NOT_FOUND, "回收站中不存在该图纸");
        }
        List<String> storageKeys = recycleMapper.fileKeysOf(id);
        recycleMapper.deleteFilesByDrawing(id);
        recycleMapper.deleteVersionsByDrawing(id);
        recycleMapper.deletePartLinksByDrawing(id);
        if (recycleMapper.purgeDrawing(id) != 1) {
            throw new BizException(ErrorCode.RESOURCE_NOT_FOUND, "回收站中不存在该图纸");
        }
        com.openforge.common.event.AfterCommit.run(() -> storageKeys.forEach(key -> {
            try {
                storageClient.delete(key);
            } catch (Exception e) {
                log.warn("图纸文件 GC 失败（孤儿由周清扫对账）: key={} — {}", key, e.getMessage());
            }
        }));
        auditClient.record(operatorId, "DRW_PURGE", "DRAWING", drawing.getDrawingNumber(), drawing.getTitle());
        return drawing;
    }

    // ===== 文件 =====

    /** 上传（仅 DRAFT；同 kind 的 PREVIEW 可重复上传替换语义由前端管理——文件仅追加）。
     * v1.31 P1-10 去 @Transactional：文件 IO（readAllBytes+落盘/MinIO put）不占 DB 连接——
     * 事务内上传全程占用连接，mono 单池 8 下大文件可耗尽；行插入 autocommit 失败留孤儿文件
     * 由周清扫兜底（对齐 DocService.uploadFile 既有模式）。 */
    public DrawingFile uploadFile(Long id, String fileName, InputStream content, String kind) throws Exception {
        DrawingInfo drawing = requireDrawing(id);
        requireDraft(drawing, "上传文件");
        // 文件名长度在源头收口（R11）：DB file_name varchar(255)，超长此前落 5000+ERROR 堆栈（输入错误族）
        if (fileName != null && fileName.length() > 255) {
            throw new BizException(ErrorCode.INVALID_ARGUMENT, "文件名过长（上限 255 字符）");
        }
        String normalizedKind = kind == null || kind.isBlank() ? "ATTACHMENT" : kind.trim();
        if (!FILE_KINDS.contains(normalizedKind)) {
            throw new BizException(ErrorCode.INVALID_ARGUMENT, "文件类型须为 MAIN/PREVIEW/ATTACHMENT");
        }
        // 有界读取（2026-11-29 五域审查：原 readAllBytes 在服务层无任何上限，超限请求体被整体读入堆后才失败）——
        // 最多读到上限 +1 字节即可判定超限
        int cap = (int) Math.min(maxUploadBytes(), Integer.MAX_VALUE - 1L);
        byte[] bytes = content.readNBytes(cap + 1);
        if (bytes.length > cap) {
            throw new BizException(ErrorCode.INVALID_ARGUMENT, "文件过大（上限 " + maxUploadSize.trim() + "）");
        }
        DrawingFile file = new DrawingFile();
        file.setDrawingId(id);
        file.setFileName(fileName == null ? "unnamed" : fileName);
        file.setStorageKey(storageClient.save(fileName, new java.io.ByteArrayInputStream(bytes)));
        file.setFileSize((long) bytes.length);
        file.setSha256(sha256(bytes));
        file.setKind(normalizedKind);
        file.setTenantId(TenantContext.getTenantId());
        fileMapper.insert(file);
        return file;
    }

    public List<DrawingFile> files(Long id) {
        requireDrawing(id);
        return fileMapper.selectList(new LambdaQueryWrapper<DrawingFile>()
                .eq(DrawingFile::getDrawingId, id).orderByAsc(DrawingFile::getId));
    }

    /** 下载/预览源：校验归属后流式读出（租户隔离由拦截器保证 file 行可见性）。 */
    public DownloadPayload download(Long id, Long fileId) {
        requireDrawing(id);
        DrawingFile file = fileMapper.selectById(fileId);
        if (file == null || !file.getDrawingId().equals(id)) {
            throw new BizException(ErrorCode.RESOURCE_NOT_FOUND, "文件不存在或不属于该图纸");
        }
        try {
            return new DownloadPayload(file, storageClient.load(file.getStorageKey()));
        } catch (BizException e) {
            throw e;
        } catch (Exception e) {
            log.error("图纸文件读取失败 fileId={}", fileId, e);
            throw new BizException(ErrorCode.INTERNAL_ERROR, "文件读取失败");
        }
    }

    public record DownloadPayload(DrawingFile file, InputStream stream) {
    }

    // ===== 检入检出与生命周期 =====

    @Transactional
    public DrawingInfo checkOut(Long id, Long operatorId) {
        DrawingInfo drawing = requireDrawing(id);
        requireDraft(drawing, "检出");
        if (drawing.getCheckedOutBy() != null) {
            throw new BizException(ErrorCode.INVALID_STATE_TRANSITION, "图纸已被检出");
        }
        // 抢占式条件更新（v1.31 P0-4）：读到空的窗口内并发检出只有一人成功（原 check-then-act 使独占锁失效）
        int taken = drawingMapper.update(null, new com.baomidou.mybatisplus.core.conditions.update.LambdaUpdateWrapper<DrawingInfo>()
                .eq(DrawingInfo::getId, id)
                .isNull(DrawingInfo::getCheckedOutBy)
                .set(DrawingInfo::getCheckedOutBy, operatorId)
                .set(DrawingInfo::getCheckedOutAt, java.time.LocalDateTime.now()));
        if (taken == 0) {
            throw new BizException(ErrorCode.INVALID_STATE_TRANSITION, "图纸已被检出");
        }
        drawing.setCheckedOutBy(operatorId);
        drawing.setCheckedOutAt(java.time.LocalDateTime.now());
        return drawing;
    }

    /** 检入：小版本 +1，解锁。 */
    @Transactional
    public DrawingInfo checkIn(Long id, Long operatorId) {
        DrawingInfo drawing = requireDrawing(id);
        requireDraft(drawing, "检入");
        if (!operatorId.equals(drawing.getCheckedOutBy())) {
            throw new BizException(ErrorCode.INVALID_STATE_TRANSITION, "仅检出人可检入");
        }
        // SQL 级自增条件更新（v1.31 P1-5）：并发双检入的小版本各 +1 不丢——原内存 +1 后整行回写丢递增
        int bumped = drawingMapper.update(null, new com.baomidou.mybatisplus.core.conditions.update.LambdaUpdateWrapper<DrawingInfo>()
                .eq(DrawingInfo::getId, id)
                .eq(DrawingInfo::getCheckedOutBy, operatorId)
                .setSql("version_minor = version_minor + 1")
                .set(DrawingInfo::getCheckedOutBy, null)
                .set(DrawingInfo::getCheckedOutAt, null));
        if (bumped == 0) {
            throw new BizException(ErrorCode.INVALID_STATE_TRANSITION, "检入失败：检出状态已被并发变更，请刷新");
        }
        drawing.setVersionMinor(drawing.getVersionMinor() + 1);
        drawing.setCheckedOutBy(null);
        drawing.setCheckedOutAt(null);
        return drawing;
    }

    @Transactional
    public DrawingInfo submit(Long id, Long operatorId) {
        DrawingInfo drawing = requireDrawing(id);
        requireDraft(drawing, "提交评审");
        if (drawing.getCheckedOutBy() != null) {
            throw new BizException(ErrorCode.INVALID_STATE_TRANSITION, "检出中的图纸不能提交，请先检入");
        }
        boolean hasMain = !fileMapper.selectList(new LambdaQueryWrapper<DrawingFile>()
                .eq(DrawingFile::getDrawingId, id).eq(DrawingFile::getKind, "MAIN")).isEmpty();
        if (!hasMain) {
            throw new BizException(ErrorCode.INVALID_ARGUMENT, "提交评审前须上传主文件（MAIN）");
        }
        // CAS 流转（2026-11-29 五域审查：批二只给 approve 加了条件更新，submit/reject/obsolete/revise
        // 仍是整行无条件回写——审签开启时双击提交会起两个流程实例；并发检出也会被提交越过）
        int claimed = drawingMapper.update(null, new com.baomidou.mybatisplus.core.conditions.update.LambdaUpdateWrapper<DrawingInfo>()
                .eq(DrawingInfo::getId, id)
                .eq(DrawingInfo::getLifecycleState, "DRAFT")
                .isNull(DrawingInfo::getCheckedOutBy)
                .set(DrawingInfo::getLifecycleState, "REVIEWING"));
        if (claimed == 0) {
            throw new BizException(ErrorCode.INVALID_STATE_TRANSITION, "图纸状态已被并发变更，请刷新后重试");
        }
        drawing.setLifecycleState("REVIEWING");
        if (workflowReview) {
            workflowClient.startReview("drawing-review", id, operatorId);
        }
        return drawing;
    }

    @Transactional
    public DrawingInfo approve(Long id, Long operatorId) {
        DrawingInfo drawing = requireDrawing(id);
        if (!"REVIEWING".equals(drawing.getLifecycleState())) {
            throw new BizException(ErrorCode.INVALID_STATE_TRANSITION, "仅评审中的图纸可发布");
        }
        // CAS 流转（2026-11-28 审查实锤：原 updateById 无条件更新——双击并发双快照双事件；
        // 条件更新 affected=0 即并发被抢占，配合 drw_drawing_version (drawing_id,version) 唯一索引兜底）
        int claimed = drawingMapper.update(null, new com.baomidou.mybatisplus.core.conditions.update.LambdaUpdateWrapper<DrawingInfo>()
                .eq(DrawingInfo::getId, id)
                .eq(DrawingInfo::getLifecycleState, "REVIEWING")
                .set(DrawingInfo::getLifecycleState, "RELEASED"));
        if (claimed == 0) {
            throw new BizException(ErrorCode.INVALID_STATE_TRANSITION, "图纸已被并发发布，请刷新查看");
        }
        drawing.setLifecycleState("RELEASED");
        saveSnapshot(drawing, operatorId);
        auditClient.record(operatorId, "DRW_PUBLISH", "DRAWING", drawing.getDrawingNumber(),
                "发布版本 " + drawing.version());
        // 关联物料随事件下发（v1.22 ECO 联动）：change 侧消费后自动创建联动变更单
        List<Map<String, Object>> linkedParts = partMapper.selectList(new LambdaQueryWrapper<DrawingPart>()
                        .eq(DrawingPart::getDrawingId, id).orderByAsc(DrawingPart::getId))
                .stream().map(l -> Map.<String, Object>of(
                        "partId", l.getPartId(), "partNumber", l.getPartNumber(), "role", l.getRole()))
                .toList();
        Map<String, Object> payload = Map.of(
                "drawingId", drawing.getId(),
                "drawingNumber", drawing.getDrawingNumber(),
                "title", drawing.getTitle() == null ? "" : drawing.getTitle(),
                "version", drawing.version(),
                "linkedParts", linkedParts);
        // 回退复合：ECO 联动（change）+ 站内信订阅通知（auth），均 best-effort（v1.24）
        boolean viaBus = publishAfterCommit("drawing.released", payload,
                p -> {
                    changeNotifier.notifyDrawingReleased(p);
                    notifyClient.deliver("drawing.released", p);
                });
        if (!viaBus && !linkedParts.isEmpty()) {
            changeNotifier.notifyDrawingReleased(payload);
        }
        return drawing;
    }

    @Transactional
    public DrawingInfo reject(Long id) {
        return reject(id, null);
    }

    /** 驳回（审签流程终态回流由系统发起，operatorId=0）。条件更新：与 approve 并发时只有一方成立——
     *  原整行回写会用驳回读到的旧快照把"已发布并发事件"的图纸写回 DRAFT。 */
    @Transactional
    public DrawingInfo reject(Long id, Long operatorId) {
        DrawingInfo drawing = requireDrawing(id);
        if (!"REVIEWING".equals(drawing.getLifecycleState())) {
            throw new BizException(ErrorCode.INVALID_STATE_TRANSITION, "仅评审中的图纸可驳回");
        }
        int claimed = drawingMapper.update(null, new com.baomidou.mybatisplus.core.conditions.update.LambdaUpdateWrapper<DrawingInfo>()
                .eq(DrawingInfo::getId, id)
                .eq(DrawingInfo::getLifecycleState, "REVIEWING")
                .set(DrawingInfo::getLifecycleState, "DRAFT"));
        if (claimed == 0) {
            throw new BizException(ErrorCode.INVALID_STATE_TRANSITION, "图纸已被并发发布，请刷新查看");
        }
        drawing.setLifecycleState("DRAFT");
        auditClient.record(operatorId, "DRW_REJECT", "DRAWING", drawing.getDrawingNumber(), "驳回 " + drawing.version());
        return drawing;
    }

    @Transactional
    public DrawingInfo obsolete(Long id) {
        return obsolete(id, null);
    }

    /** 作废：条件更新（与 revise 并发时只有一方成立，不再互相覆盖）。 */
    @Transactional
    public DrawingInfo obsolete(Long id, Long operatorId) {
        DrawingInfo drawing = requireDrawing(id);
        if (!"RELEASED".equals(drawing.getLifecycleState())) {
            throw new BizException(ErrorCode.INVALID_STATE_TRANSITION, "仅已发布图纸可作废");
        }
        int claimed = drawingMapper.update(null, new com.baomidou.mybatisplus.core.conditions.update.LambdaUpdateWrapper<DrawingInfo>()
                .eq(DrawingInfo::getId, id)
                .eq(DrawingInfo::getLifecycleState, "RELEASED")
                .set(DrawingInfo::getLifecycleState, "OBSOLETE"));
        if (claimed == 0) {
            throw new BizException(ErrorCode.INVALID_STATE_TRANSITION, "图纸已被并发变更，请刷新查看");
        }
        drawing.setLifecycleState("OBSOLETE");
        auditClient.record(operatorId, "DRW_OBSOLETE", "DRAWING", drawing.getDrawingNumber(), "作废");
        publishAfterCommit("drawing.obsolete", Map.of(
                "drawingId", drawing.getId(),
                "drawingNumber", drawing.getDrawingNumber(),
                "version", drawing.version()),
                p -> notifyClient.deliver("drawing.obsolete", p));
        return drawing;
    }

    @Transactional
    public DrawingInfo revise(Long id) {
        return revise(id, null);
    }

    /** 升版（仅 RELEASED 发起）：大版本 +1、小版本归零、回 DRAFT；文件随档案延续。条件更新防并发双升版。 */
    @Transactional
    public DrawingInfo revise(Long id, Long operatorId) {
        DrawingInfo drawing = requireDrawing(id);
        if (!"RELEASED".equals(drawing.getLifecycleState())) {
            throw new BizException(ErrorCode.INVALID_STATE_TRANSITION, "仅已发布图纸可升版");
        }
        char major = drawing.getVersionMajor().charAt(0);
        if (major >= 'Z') {
            throw new BizException(ErrorCode.INVALID_ARGUMENT, "大版本已至上限 Z，请归档重建");
        }
        String nextMajor = String.valueOf((char) (major + 1));
        int claimed = drawingMapper.update(null, new com.baomidou.mybatisplus.core.conditions.update.LambdaUpdateWrapper<DrawingInfo>()
                .eq(DrawingInfo::getId, id)
                .eq(DrawingInfo::getLifecycleState, "RELEASED")
                .set(DrawingInfo::getVersionMajor, nextMajor)
                .set(DrawingInfo::getVersionMinor, 0)
                .set(DrawingInfo::getLifecycleState, "DRAFT"));
        if (claimed == 0) {
            throw new BizException(ErrorCode.INVALID_STATE_TRANSITION, "图纸已被并发变更，请刷新查看");
        }
        drawing.setVersionMajor(nextMajor);
        drawing.setVersionMinor(0);
        drawing.setLifecycleState("DRAFT");
        auditClient.record(operatorId, "DRW_REVISE", "DRAWING", drawing.getDrawingNumber(),
                "升版 " + drawing.version());
        return drawing;
    }

    // ===== 物料关联 =====

    /** partNumber 由前端自物料选择器带入（服务端不做跨域存在性校验——编码为冗余快照，物料删档不影响追溯）。 */
    @Transactional
    public DrawingPart linkPart(Long id, Long partId, String partNumber, String role) {
        DrawingInfo drawing = requireDrawing(id);
        String normalizedRole = role == null || role.isBlank() ? "PART_DRAWING" : role.trim();
        if (!LINK_ROLES.contains(normalizedRole)) {
            throw new BizException(ErrorCode.INVALID_ARGUMENT, "关联角色须为 PART_DRAWING/ASSEMBLY/REFERENCE");
        }
        Long existed = partMapper.selectCount(new LambdaQueryWrapper<DrawingPart>()
                .eq(DrawingPart::getDrawingId, id).eq(DrawingPart::getPartId, partId));
        if (existed > 0) {
            throw new BizException(ErrorCode.INVALID_ARGUMENT, "该物料已关联此图纸");
        }
        DrawingPart link = new DrawingPart();
        link.setDrawingId(id);
        link.setPartId(partId);
        link.setPartNumber(partNumber);
        link.setRole(normalizedRole);
        link.setTenantId(TenantContext.getTenantId());
        partMapper.insert(link);
        log.debug("图纸关联物料 drawing={} part={} role={}", drawing.getDrawingNumber(), partNumber, normalizedRole);
        return link;
    }

    @Transactional
    public void unlinkPart(Long id, Long partId) {
        requireDrawing(id);
        partMapper.delete(new LambdaQueryWrapper<DrawingPart>()
                .eq(DrawingPart::getDrawingId, id).eq(DrawingPart::getPartId, partId));
    }

    public List<DrawingPart> parts(Long id) {
        requireDrawing(id);
        return partMapper.selectList(new LambdaQueryWrapper<DrawingPart>()
                .eq(DrawingPart::getDrawingId, id).orderByAsc(DrawingPart::getId));
    }

    public List<DrawingVersion> versions(Long id) {
        requireDrawing(id);
        return versionMapper.selectList(new LambdaQueryWrapper<DrawingVersion>()
                .eq(DrawingVersion::getDrawingId, id).orderByDesc(DrawingVersion::getId));
    }

    /** 按物料反查图纸（含图纸主档摘要，供物料详情侧跳转）。 */
    public List<Map<String, Object>> byPart(Long partId) {
        List<DrawingPart> links = partMapper.selectList(new LambdaQueryWrapper<DrawingPart>()
                .eq(DrawingPart::getPartId, partId).orderByAsc(DrawingPart::getId));
        List<Map<String, Object>> out = new ArrayList<>();
        for (DrawingPart link : links) {
            DrawingInfo drawing = drawingMapper.selectById(link.getDrawingId());
            if (drawing == null) {
                continue; // 图纸已删（关联残留防御）
            }
            Map<String, Object> row = new LinkedHashMap<>();
            row.put("drawingId", drawing.getId());
            row.put("drawingNumber", drawing.getDrawingNumber());
            row.put("title", drawing.getTitle());
            row.put("version", drawing.version());
            row.put("lifecycleState", drawing.getLifecycleState());
            row.put("role", link.getRole());
            out.add(row);
        }
        return out;
    }

    // ===== 内部 =====

    /** multipart 上限配置串（Spring DataSize 写法：100MB / 512KB / 纯数字为字节）转字节数；
     *  无法解析或非正值（如误配 -1）时回退 100MB——不放大为上传全拒（2026-11-30 子代理审查）。 */
    long maxUploadBytes() {
        try {
            long bytes = org.springframework.util.unit.DataSize.parse(maxUploadSize.trim().toUpperCase()).toBytes();
            return bytes > 0 ? bytes : 100L * 1024 * 1024;
        } catch (Exception e) {
            return 100L * 1024 * 1024;
        }
    }

    private DrawingInfo requireDrawing(Long id) {
        DrawingInfo drawing = drawingMapper.selectById(id);
        if (drawing == null) {
            throw new BizException(ErrorCode.RESOURCE_NOT_FOUND, "图纸不存在");
        }
        return drawing;
    }

    /** 审签流程终态惰性回流（v1.25 §6，ECR 同款拉模型）：REVIEWING 且 flag-on 时查实例——
     *  COMPLETED→发布（系统操作者），REJECTED→打回 DRAFT；流程服务不可用静默跳过（保持轻量态）。 */
    private void syncWorkflowReview(DrawingInfo drawing) {
        if (!workflowReview || drawing == null || !"REVIEWING".equals(drawing.getLifecycleState())) {
            return;
        }
        com.openforge.drawing.client.DrawingWorkflowClient.InstanceView inst = workflowClient.findByBiz(drawing.getId());
        if (inst == null) {
            return;
        }
        if ("COMPLETED".equals(inst.state()) || "REJECTED".equals(inst.state())) {
            // CAS 抢占（v1.31 P0-5）：值不变条件更新，并发 detail 双回流只一人执行；
            // 占位不改状态故幂等——抢占者中途失败后仍 REVIEWING，下次可再回流
            int claimed = drawingMapper.update(null,
                    new com.baomidou.mybatisplus.core.conditions.update.LambdaUpdateWrapper<DrawingInfo>()
                            .eq(DrawingInfo::getId, drawing.getId())
                            .eq(DrawingInfo::getLifecycleState, "REVIEWING")
                            .set(DrawingInfo::getLifecycleState, "REVIEWING"));
            if (claimed == 0) {
                return;
            }
        }
        if ("COMPLETED".equals(inst.state())) {
            self.approve(drawing.getId(), 0L);
        } else if ("REJECTED".equals(inst.state())) {
            self.reject(drawing.getId(), 0L);
        }
    }

    private void requireDraft(DrawingInfo drawing, String action) {
        if (!"DRAFT".equals(drawing.getLifecycleState())) {
            throw new BizException(ErrorCode.INVALID_STATE_TRANSITION,
                    "仅草稿状态可" + action + "（当前 " + drawing.getLifecycleState() + "）");
        }
    }

    private void saveSnapshot(DrawingInfo drawing, Long operatorId) {
        try {
            Map<String, Object> snapshot = new LinkedHashMap<>();
            snapshot.put("drawingNumber", drawing.getDrawingNumber());
            snapshot.put("title", drawing.getTitle());
            snapshot.put("versionMajor", drawing.getVersionMajor());
            snapshot.put("versionMinor", drawing.getVersionMinor());
            snapshot.put("files", files(drawing.getId()).stream().map(f -> Map.of(
                    "fileName", f.getFileName(), "kind", f.getKind(),
                    "fileSize", f.getFileSize(), "sha256", f.getSha256())).toList());
            DrawingVersion version = new DrawingVersion();
            version.setDrawingId(drawing.getId());
            version.setVersion(drawing.version());
            version.setSnapshot(objectMapper.writeValueAsString(snapshot));
            version.setState("RELEASED");
            version.setReleasedBy(operatorId);
            version.setTenantId(TenantContext.getTenantId());
            versionMapper.insert(version);
        } catch (Exception e) {
            log.error("图纸版本快照失败 drawingId={}", drawing.getId(), e);
            throw new BizException(ErrorCode.INTERNAL_ERROR, "版本快照失败");
        }
    }

    /**
     * 事务提交后发事件；返回 false 表示总线关闭（v1.22 ECO 联动回退语义）：
     * 有事务时回退在 afterCommit 内执行（此时必为 false——enabled=false publish 恒 false），
     * 无事务时由调用方按返回值回退。
     */
    private boolean publishAfterCommit(String event, Map<String, Object> payload,
                                       java.util.function.Consumer<Map<String, Object>> fallback) {
        if (org.springframework.transaction.support.TransactionSynchronizationManager.isSynchronizationActive()) {
            org.springframework.transaction.support.TransactionSynchronizationManager.registerSynchronization(
                    new org.springframework.transaction.support.TransactionSynchronization() {
                        @Override
                        public void afterCommit() {
                            if (!eventPublisher.publish(TOPIC, event, payload)) {
                                fallback.accept(payload);
                            }
                        }
                    });
            return true;
        }
        boolean sent = eventPublisher.publish(TOPIC, event, payload);
        if (!sent) {
            fallback.accept(payload);
        }
        return sent;
    }

    private String sha256(byte[] bytes) {
        try {
            return HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(bytes));
        } catch (Exception e) {
            throw new BizException(ErrorCode.INTERNAL_ERROR, "摘要计算失败");
        }
    }
}
