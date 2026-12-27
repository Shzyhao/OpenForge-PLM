package com.openforge.project;

import com.openforge.common.api.BizException;
import com.openforge.project.client.NumberClient;
import com.openforge.project.entity.Project;
import com.openforge.project.entity.ProjectTask;
import com.openforge.project.service.ProjectService;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.DisplayName;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.test.mock.mockito.MockBean;

import java.util.concurrent.atomic.AtomicLong;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.Mockito.when;

/** 项目域集成：建项目取号、任务状态机 TODO→DOING→DONE、结项约束。 */
@SpringBootTest
class ProjectIntegrationTest {

    @Autowired
    private ProjectService projectService;

    @MockBean
    private NumberClient numberClient;

    private static final AtomicLong seq = new AtomicLong(100);

    @BeforeEach
    void stubNumbers() {
        when(numberClient.next("project")).thenAnswer(i -> "PRJ" + String.format("%010d", seq.incrementAndGet()));
    }

    @Test
    @DisplayName("建项目自动取号，任务状态机推进与统计正确，结项后不可重复结项")
    void projectLifecycle() {
        Project project = projectService.create("新型密封件研发", "耐温260℃新配方", 7L, null, null, 1L);
        assertThat(project.getProjectNumber()).startsWith("PRJ");
        assertThat(project.getStatus()).isEqualTo("ACTIVE");

        ProjectTask t1 = projectService.addTask(project.getId(), "材料选型", 7L, null);
        ProjectTask t2 = projectService.addTask(project.getId(), "样件试制", 8L, null);
        projectService.addTask(project.getId(), "可靠性验证", 9L, null);

        // 非法流转拒绝
        assertThatThrownBy(() -> projectService.moveTask(t1.getId(), "DONE"))
                .isInstanceOf(BizException.class);

        projectService.moveTask(t1.getId(), "DOING");
        projectService.moveTask(t1.getId(), "DONE");
        projectService.moveTask(t2.getId(), "DOING");

        assertThat(projectService.taskStats(project.getId()))
                .containsEntry("DONE", 1L)
                .containsEntry("DOING", 1L)
                .containsEntry("TODO", 1L);

        // 结项与重复结项
        assertThat(projectService.close(project.getId()).getStatus()).isEqualTo("CLOSED");
        assertThatThrownBy(() -> projectService.close(project.getId()))
                .isInstanceOf(BizException.class);
    }

    @Test
    @DisplayName("编辑：进行中的项目可改名称 / 描述 / 负责人 / 计划起止，没传的可选字段清空；编号、状态、创建人不变；已结项项目拒绝")
    void updateActiveProject() {
        Project project = projectService.create("编辑前名称", "编辑前描述", 7L, null, null, 1L);
        String number = project.getProjectNumber();

        Project updated = projectService.update(project.getId(), "编辑后名称", "编辑后描述", 8L,
                java.time.LocalDate.of(2026, 1, 1), java.time.LocalDate.of(2026, 12, 31));
        assertThat(updated.getName()).isEqualTo("编辑后名称");
        assertThat(updated.getDescription()).isEqualTo("编辑后描述");
        assertThat(updated.getOwnerId()).isEqualTo(8L);
        assertThat(updated.getPlannedStart()).isEqualTo(java.time.LocalDate.of(2026, 1, 1));
        assertThat(updated.getPlannedEnd()).isEqualTo(java.time.LocalDate.of(2026, 12, 31));
        // 不在表单里的列不动
        assertThat(updated.getProjectNumber()).isEqualTo(number);
        assertThat(updated.getStatus()).isEqualTo("ACTIVE");
        assertThat(updated.getCreatedBy()).isEqualTo(1L);

        // 整体覆盖：没传的可选字段清空（名称仍必填）
        Project cleared = projectService.update(project.getId(), "编辑后名称", null, null, null, null);
        assertThat(cleared.getDescription()).isNull();
        assertThat(cleared.getOwnerId()).isNull();
        assertThat(cleared.getPlannedStart()).isNull();
        assertThat(cleared.getPlannedEnd()).isNull();

        // 计划结束早于开始：入口拒绝（新建与编辑同一口径）
        assertThatThrownBy(() -> projectService.update(project.getId(), "编辑后名称", null, null,
                java.time.LocalDate.of(2026, 12, 31), java.time.LocalDate.of(2026, 1, 1)))
                .isInstanceOf(BizException.class)
                .hasMessageContaining("计划结束日期不能早于开始日期");
        assertThatThrownBy(() -> projectService.create("起止倒挂", null, null,
                java.time.LocalDate.of(2026, 12, 31), java.time.LocalDate.of(2026, 1, 1), 1L))
                .isInstanceOf(BizException.class)
                .hasMessageContaining("计划结束日期不能早于开始日期");

        // 已结项项目不能编辑；不存在的项目报不存在
        projectService.close(project.getId());
        assertThatThrownBy(() -> projectService.update(project.getId(), "再改一次", null, null, null, null))
                .isInstanceOf(BizException.class)
                .hasMessageContaining("已结项项目不能编辑");
        assertThatThrownBy(() -> projectService.update(999999999L, "不存在", null, null, null, null))
                .isInstanceOf(BizException.class)
                .hasMessageContaining("项目不存在");
    }

    @Test
    @DisplayName("复核②：已结项项目不能添加任务（INVALID_STATE_TRANSITION）")
    void addTaskRejectedOnClosedProject() {
        Project project = projectService.create("复核项目", "已结项加任务拒绝", 7L, null, null, 1L);
        projectService.close(project.getId());
        assertThatThrownBy(() -> projectService.addTask(project.getId(), "迟到的任务", 7L, null))
                .isInstanceOf(BizException.class)
                .hasMessageContaining("已结项项目不能添加任务");
    }

    @Test
    @DisplayName("任务编辑 / 删除：标题 / 执行人 / 截止日期整体覆盖、状态不动（进行中的任务也能改）；删除直接删行；已结项项目的任务两者都拒；不存在的任务报不存在")
    void taskEditAndDelete() {
        Project project = projectService.create("任务编辑删除", null, 7L, null, null, 1L);
        ProjectTask todo = projectService.addTask(project.getId(), "材料选型", 7L, null);
        ProjectTask doing = projectService.addTask(project.getId(), "样件试制", null, null);
        projectService.moveTask(doing.getId(), "DOING");

        ProjectTask updated = projectService.updateTask(todo.getId(), "材料选型（更新）", 8L, java.time.LocalDate.of(2026, 12, 31));
        assertThat(updated.getTitle()).isEqualTo("材料选型（更新）");
        assertThat(updated.getAssigneeId()).isEqualTo(8L);
        assertThat(updated.getDueDate()).isEqualTo(java.time.LocalDate.of(2026, 12, 31));
        assertThat(updated.getStatus()).isEqualTo("TODO");

        // 整体覆盖：没传的可选字段清空；进行中的任务照样能改，状态不变
        ProjectTask cleared = projectService.updateTask(doing.getId(), "样件试制", null, null);
        assertThat(cleared.getAssigneeId()).isNull();
        assertThat(cleared.getDueDate()).isNull();
        assertThat(cleared.getStatus()).isEqualTo("DOING");

        assertThat(projectService.deleteTask(todo.getId())).isEqualTo(1);
        assertThat(projectService.tasks(project.getId())).extracting(ProjectTask::getTitle).containsExactly("样件试制");
        assertThatThrownBy(() -> projectService.deleteTask(todo.getId()))
                .isInstanceOf(BizException.class)
                .hasMessageContaining("任务不存在");

        // 已结项项目：任务不能改、不能删（与加任务同一口径）
        projectService.close(project.getId());
        assertThatThrownBy(() -> projectService.updateTask(doing.getId(), "结项后改", null, null))
                .isInstanceOf(BizException.class)
                .hasMessageContaining("已结项项目不能编辑任务");
        assertThatThrownBy(() -> projectService.deleteTask(doing.getId()))
                .isInstanceOf(BizException.class)
                .hasMessageContaining("已结项项目不能删除任务");
        assertThat(projectService.tasks(project.getId())).extracting(ProjectTask::getTitle).containsExactly("样件试制");
    }
}
