package com.openforge.workflow.service;

import com.openforge.common.event.EventPublisher;
import com.openforge.workflow.client.WorkflowNotifyClient;
import com.openforge.workflow.entity.WorkflowInstance;
import com.openforge.workflow.entity.WorkflowTask;
import lombok.RequiredArgsConstructor;
import org.springframework.stereotype.Component;

import java.util.Map;

/**
 * 任务事件投递（B2 事件清单：notify 消费组 v1.23 落地）：task.created / task.completed。
 * 总线关闭时回退 auth 站内信 HTTP 通道——回退调用经 AfterCommit 挪出事务（v1.27 P1#2）：
 * 下游假死时不拖住 DB 连接与回滚窗口。引擎推进与审批交接共用。
 */
@Component
@RequiredArgsConstructor
public class TaskEventPublisher {

    private final EventPublisher eventPublisher;
    private final WorkflowNotifyClient notifyClient;

    public void publish(String eventType, WorkflowInstance instance, String nodeName, WorkflowTask task) {
        Map<String, Object> payload = Map.of(
                "instanceId", instance.getId(), "bizType", instance.getBizType() == null ? "" : instance.getBizType(),
                "bizId", instance.getBizId() == null ? 0 : instance.getBizId(),
                "nodeId", task.getNodeId() == null ? "" : task.getNodeId(),
                "nodeName", nodeName == null ? "" : nodeName,
                "assigneeId", task.getAssigneeId() == null ? 0 : task.getAssigneeId(),
                "candidateRole", task.getCandidateRole() == null ? "" : task.getCandidateRole(),
                "initiatorId", instance.getInitiatorId() == null ? 0 : instance.getInitiatorId(),
                "action", task.getAction() == null ? "" : task.getAction());
        if (!eventPublisher.publish("openforge-task", eventType, payload)) {
            // 回退 HTTP 挪出事务：act / 回退 / 交接路径都在事务内，提交后再投递
            com.openforge.common.event.AfterCommit.run(() -> notifyClient.deliver(eventType, payload));
        }
    }
}
