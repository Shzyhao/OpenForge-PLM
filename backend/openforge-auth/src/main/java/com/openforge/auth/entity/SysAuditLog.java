package com.openforge.auth.entity;

import com.baomidou.mybatisplus.annotation.IdType;
import com.baomidou.mybatisplus.annotation.TableId;
import com.baomidou.mybatisplus.annotation.TableName;
import lombok.Data;

import java.time.LocalDateTime;

@Data
@TableName("sys_audit_log")
public class SysAuditLog {

    @TableId(type = IdType.AUTO)
    private Long id;

    private Long operatorId;

    /** 操作人的用户名 / 显示名：查询时按 operatorId 批量补全，不落库；用户已删除或不存在时为 null。 */
    @com.baomidou.mybatisplus.annotation.TableField(exist = false)
    private String operatorName;

    @com.baomidou.mybatisplus.annotation.TableField(exist = false)
    private String operatorDisplayName;

    /** USER_CREATE/USER_DISABLE/USER_RESET_PASSWORD/ROLE_ASSIGN/PERM_BIND/... */
    private String action;

    private String targetType;

    private String targetId;

    private String detail;

    private LocalDateTime createdAt;
}
