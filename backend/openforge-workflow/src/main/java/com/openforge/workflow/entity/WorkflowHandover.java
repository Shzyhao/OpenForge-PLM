package com.openforge.workflow.entity;

import com.baomidou.mybatisplus.annotation.IdType;
import com.baomidou.mybatisplus.annotation.TableId;
import com.baomidou.mybatisplus.annotation.TableName;
import lombok.Data;

import java.time.LocalDateTime;

/**
 * 审批交接关系（V7）：谁的审批现在由谁接。停用时可选指定交接人，之后可对已停用的用户补指定 / 更换；
 * 用户重新启用时撤销。from_user_id 全局唯一（一个用户至多一条在用的交接）。
 */
@Data
@TableName("workflow_handover")
public class WorkflowHandover {

    @TableId(type = IdType.AUTO)
    private Long id;

    private Long tenantId;

    /** 交出去的人（已停用的账号） */
    private Long fromUserId;

    /** 交接人（须为在用账号） */
    private Long toUserId;

    private String reason;

    private Long createdBy;

    private LocalDateTime createdAt;
}
