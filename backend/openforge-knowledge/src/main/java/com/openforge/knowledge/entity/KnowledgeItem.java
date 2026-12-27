package com.openforge.knowledge.entity;

import com.baomidou.mybatisplus.annotation.IdType;
import com.baomidou.mybatisplus.annotation.TableId;
import com.baomidou.mybatisplus.annotation.TableName;
import lombok.Data;

import java.time.LocalDateTime;

/** 知识条目（开发文档 7.5）。 */
@Data
@TableName("knowledge_item")
public class KnowledgeItem {

    @TableId(type = IdType.AUTO)
    private Long id;

    private String title;

    private String content;

    private String summary;

    /** MANUAL/CHANGE_CASE/DOC */
    private String sourceType;

    private String sourceRef;

    /** 逗号分隔标签 */
    private String tags;

    private java.math.BigDecimal qualityScore;

    private Integer usageCount;

    private String status;

    /** 向量存储键 */
    private String vectorId;

    private Long tenantId;

    private Long createdBy;

    private LocalDateTime createdAt;

    /** 软删标记（v1.25 回收站；@TableLogic 使业务查询自动过滤） */
    @com.baomidou.mybatisplus.annotation.TableLogic
    private Integer deleted;

    /**
     * 向量是不是降级来的（在线模式下调模型失败、退回词袋——这样的条目语义检索基本命不中）。
     * 只在新建 / 编辑 / 上传的响应里按需带 true：不落库，其余响应里不带这个键（契约形状不变）。
     */
    @com.baomidou.mybatisplus.annotation.TableField(exist = false)
    @com.fasterxml.jackson.annotation.JsonInclude(com.fasterxml.jackson.annotation.JsonInclude.Include.NON_NULL)
    private Boolean embeddingDegraded;

    /**
     * 正文超出分片上限、后面的部分没进语义索引（2026-12-27 分片）。只在新建 / 编辑 / 上传的响应里按需带 true：不落库，
     * 其余响应里不带这个键（契约形状不变）。带 true 时同时给出建了索引的片数与本来该有的片数。
     */
    @com.baomidou.mybatisplus.annotation.TableField(exist = false)
    @com.fasterxml.jackson.annotation.JsonInclude(com.fasterxml.jackson.annotation.JsonInclude.Include.NON_NULL)
    private Boolean embeddingTruncated;

    @com.baomidou.mybatisplus.annotation.TableField(exist = false)
    @com.fasterxml.jackson.annotation.JsonInclude(com.fasterxml.jackson.annotation.JsonInclude.Include.NON_NULL)
    private Integer embeddingIndexedChunks;

    @com.baomidou.mybatisplus.annotation.TableField(exist = false)
    @com.fasterxml.jackson.annotation.JsonInclude(com.fasterxml.jackson.annotation.JsonInclude.Include.NON_NULL)
    private Integer embeddingTotalChunks;
}
