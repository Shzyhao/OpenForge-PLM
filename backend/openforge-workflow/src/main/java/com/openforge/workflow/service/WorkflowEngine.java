package com.openforge.workflow.service;

import com.baomidou.mybatisplus.core.conditions.query.LambdaQueryWrapper;
import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.openforge.common.api.BizException;
import com.openforge.common.api.ErrorCode;
import com.openforge.security.PermissionQueryClient;
import com.openforge.security.PrincipalQueryClient;
import com.openforge.security.PrincipalResolution;
import com.openforge.common.spel.ExpressionEvaluator;
import com.openforge.workflow.engine.ProcessDefinition;
import com.openforge.workflow.entity.WorkflowDef;
import com.openforge.workflow.entity.WorkflowDelegate;
import com.openforge.workflow.entity.WorkflowInstance;
import com.openforge.workflow.entity.WorkflowTask;
import com.openforge.workflow.mapper.WorkflowDefMapper;
import com.openforge.workflow.mapper.WorkflowInstanceMapper;
import com.openforge.workflow.mapper.WorkflowTaskMapper;
import lombok.RequiredArgsConstructor;
import lombok.extern.slf4j.Slf4j;
import org.springframework.stereotype.Service;
import org.springframework.transaction.support.TransactionTemplate;

import java.time.LocalDateTime;
import java.util.ArrayList;
import java.util.Collection;
import java.util.Collections;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;

/**
 * 流程引擎内核（开发文档第 6 章）：
 * 部署（版本化）→ 启动（定义快照）→ 自动推进（START/CONDITION/END）→ 审批节点生成任务 → 办理推进。
 * M3-1 为顺序/条件/审批；会签、加签、并行网关随 M3-2 迭代。
 */
@Slf4j
@Service
@RequiredArgsConstructor
public class WorkflowEngine {

    private final WorkflowDefMapper defMapper;
    private final WorkflowInstanceMapper instanceMapper;
    private final WorkflowTaskMapper taskMapper;
    private final ExpressionEvaluator evaluator;
    private final PermissionQueryClient permissionQueryClient;
    private final PrincipalQueryClient principalQueryClient;
    private final TransactionTemplate transactionTemplate;
    private final ObjectMapper objectMapper;
    private final DelegateService delegateService;
    private final HandoverService handoverService;
    private final TaskEventPublisher taskEvents;

    /** 提交人回避（批三-B，默认关）：开启后发起人不能办理自己发起实例的审批任务。 */
    @org.springframework.beans.factory.annotation.Value("${openforge.workflow.submitter-recusal:false}")
    private boolean submitterRecusal;

    /** 审批人目录单次解析的上限，与 auth 内部接口请求体上的 @Size 一致（超限整次拒绝）。 */
    private static final int DIRECTORY_ROLE_BATCH = 200;
    private static final int DIRECTORY_USER_BATCH = 1000;

    // ===== 定义 =====

    /**
     * 部署即新版本。不包事务：审批人校验要查 auth（HTTP），事务内不发回环——事务一进方法就占着连接，
     * mono 形态下内部请求再要一个，连接池吃紧时会互相等；而落库只有一条 insert，取最大版本那一步
     * 本来也没有加锁保护。校验与落库之间没有别的写入，被拒不落库。
     */
    public WorkflowDef deploy(String defKey, String name, String definitionJson, Long operatorId) {
        ProcessDefinition definition = parse(definitionJson);
        definition.validate();
        checkApprovers(definition.nodes(), ErrorCode.INVALID_ARGUMENT, "审批人校验未通过：");
        Integer maxVersion = defMapper.selectList(new LambdaQueryWrapper<WorkflowDef>()
                        .eq(WorkflowDef::getDefKey, defKey)
                        .orderByDesc(WorkflowDef::getVersion).last("LIMIT 1"))
                .stream().findFirst().map(WorkflowDef::getVersion).orElse(0);
        WorkflowDef def = new WorkflowDef();
        def.setDefKey(defKey);
        def.setName(name);
        def.setVersion(maxVersion + 1);
        def.setStatus("PUBLISHED");
        def.setDefinition(definitionJson);
        def.setTenantId(com.openforge.common.tenant.TenantContext.getTenantId());
        def.setCreatedBy(operatorId);
        defMapper.insert(def);
        return def;
    }

    /** 审批节点上的一处审批人引用：校验时要带着节点回去报错。 */
    private record RoleRef(ProcessDefinition.NodeDef node, String code) {
    }

    private record UserRef(ProcessDefinition.NodeDef node, long userId) {
    }

    /**
     * 审批节点上的审批人引用现在还有人能办吗。设计器里用户 id 与角色编码都是手填的，此前写错照样部署成功，要到实例
     * 走进该节点才暴露：角色任务落进没人可认领的候选组，用户任务落到不存在 / 已停用的账号上，实例挂死在节点。
     * 口径与运行期一致——角色任务靠「用户的角色编码里含这个编码」才可认领（停用的角色编码不再下发），
     * 用户任务按 assignee_id 命中（账号或租户停用后登不进来）。
     * 这套核对有三处用到：部署前对定义里的全部审批节点（见 deploy）；发起实例 / 办理通过之前，对引擎马上要给它建任务的那一个
     * 节点（见 start / precheckNext）——审批人在定义发布之后失效（角色停用、账号删除）时在途实例同样会挂死，
     * 所以每次推进之前按目录的当下再查一次；定义体检对每个流程键最新一版的全部审批节点查一遍，只列问题不拦（见 defHealth）。
     * 存在且启用、只是暂时没有成员的角色照常放行。
     * 逐节点收集，一次报全，免得改一处部署一次才发现下一处。
     * 不认委托（用户 2026-12-20 定）：账号停用 / 删除就意味着进不来系统，审批人失效要走交接，生效的委托不作为兜底。
     * 已指定交接人的，运行期那一次按交接人查（待办也是派给交接人的）；部署校验与定义体检看的是定义里填的那个人，不跟着换。
     */
    private void checkApprovers(Collection<ProcessDefinition.NodeDef> approvalNodes, ErrorCode errorCode, String prefix) {
        checkApprovers(approvalNodes, errorCode, prefix, false);
    }

    /** @param followHandover 运行期预检传 true：审批人已交接的按交接人查；部署校验与定义体检传 false */
    private void checkApprovers(Collection<ProcessDefinition.NodeDef> approvalNodes, ErrorCode errorCode, String prefix,
                                boolean followHandover) {
        List<String> problems = approverProblems(approvalNodes, followHandover);
        if (!problems.isEmpty()) {
            throw new BizException(errorCode, prefix + String.join("；", problems));
        }
    }

    /** 一批审批节点按同一口径查一遍，返回全部问题（去重与顺序同 report）；没有问题返回空表。 */
    private List<String> approverProblems(Collection<ProcessDefinition.NodeDef> approvalNodes, boolean followHandover) {
        ApproverRefs refs = new ApproverRefs();
        collectApprovers(approvalNodes, followHandover, refs);
        boolean askDirectory = !refs.roleRefs().isEmpty() || !refs.userRefs().isEmpty();
        return judgeApprovers(refs, askDirectory
                ? resolveApprovers(refs.roleRefs().keySet(), refs.userRefs().keySet()) : null);
    }

    /**
     * 收集审批节点上的审批人引用：本地就能判定的问题（缺审批人 / 空值 / 格式）当场记下，要问目录的分组待查。
     * 问题按「节点 + 问题」去重（同一节点里重复填的同一个 id 只报一次），不同节点各报各的——同名节点也不合并。
     */
    private void collectApprovers(Collection<ProcessDefinition.NodeDef> approvalNodes, boolean followHandover,
                                  ApproverRefs refs) {
        for (ProcessDefinition.NodeDef node : approvalNodes) {
            if (!"APPROVAL".equals(node.type())) {
                continue;
            }
            if (node.assignee() == null) {
                // 部署路径走不到这里（validate() 先报）；运行期拿到的可能是校验上线之前发布的旧定义——
                // 不拦的话 createTasks 直接空指针 500
                report(refs.problems(), node, "缺少审批人");
                continue;
            }
            ProcessDefinition.AssigneeDef assignee = node.assignee();
            switch (assignee.type() == null ? "" : assignee.type()) {
                case "ROLE" -> {
                    // 运行期原样落 candidate_role：空编码没有哪个用户能认领
                    if (assignee.value() == null || assignee.value().isBlank()) {
                        report(refs.problems(), node, "角色编码不能为空");
                    } else {
                        refs.roleRefs().computeIfAbsent(assignee.value(), k -> new ArrayList<>()).add(new RoleRef(node, assignee.value()));
                    }
                }
                case "USER", "USERS" -> {
                    // 运行期是 Long.valueOf 原值：带空格或非数字要到启动实例时才炸（NumberFormatException → 500）
                    List<String> values = "USER".equals(assignee.type())
                            ? Collections.singletonList(assignee.value()) : assignee.values();
                    for (String value : values) {
                        if (value == null || value.isBlank()) {
                            report(refs.problems(), node, "用户 id 不能为空");
                            continue;
                        }
                        Long userId = parseUserId(value);
                        if (userId == null) {
                            report(refs.problems(), node, "用户 id 须为数字: \"" + value + "\"");
                        } else {
                            Long owner = followHandover ? handoverService.ownerOf(userId) : userId;
                            refs.userRefs().computeIfAbsent(owner, k -> new ArrayList<>()).add(new UserRef(node, owner));
                        }
                    }
                }
                default -> report(refs.problems(), node, "未知审批人类型: " + assignee.type());
            }
        }
    }

    /** 收集结果：本地已判定的问题，加上要问目录的角色编码 / 用户 id（各带着出现它们的节点）。 */
    private record ApproverRefs(Map<String, String> problems, Map<String, List<RoleRef>> roleRefs,
                                Map<Long, List<UserRef>> userRefs) {
        ApproverRefs() {
            this(new LinkedHashMap<>(), new LinkedHashMap<>(), new LinkedHashMap<>());
        }
    }

    /** 目录的一次解析结果：哪些角色存在且启用、哪些用户存在且在用。 */
    private record ResolvedApprovers(Map<String, Boolean> enabledByRole,
                                     Map<Long, PrincipalResolution.ResolvedUser> userById) {
    }

    /** 问一次目录（HTTP，须在事务外）：没解析到的即不存在。 */
    private ResolvedApprovers resolveApprovers(Set<String> roleCodes, Set<Long> userIds) {
        PrincipalResolution resolved = principalQueryClient.resolve(roleCodes, userIds);
        Map<String, Boolean> enabledByRole = new HashMap<>();
        Map<Long, PrincipalResolution.ResolvedUser> userById = new HashMap<>();
        if (resolved != null && resolved.roles() != null) {
            resolved.roles().forEach(r -> enabledByRole.put(r.roleCode(), r.enabled()));
        }
        if (resolved != null && resolved.users() != null) {
            resolved.users().forEach(u -> userById.put(u.userId(), u));
        }
        return new ResolvedApprovers(enabledByRole, userById);
    }

    /**
     * 定义体检用的目录查询：全部定义合计引用的审批人可能超过目录单次解析的上限（角色 200 / 用户 1000，见 auth 的
     * ResolvePrincipalsRequest——超限整次拒绝），按上限分批查再合并；两样都装得下时仍只问一次。
     * 每一批里没有的那一样传空集（部署校验对「只有角色审批人」的定义本来就这么调）。
     */
    private ResolvedApprovers resolveApproversInBatches(Set<String> roleCodes, Set<Long> userIds) {
        List<Set<String>> roleBatches = batches(roleCodes, DIRECTORY_ROLE_BATCH);
        List<Set<Long>> userBatches = batches(userIds, DIRECTORY_USER_BATCH);
        Map<String, Boolean> enabledByRole = new HashMap<>();
        Map<Long, PrincipalResolution.ResolvedUser> userById = new HashMap<>();
        for (int i = 0; i < Math.max(roleBatches.size(), userBatches.size()); i++) {
            ResolvedApprovers part = resolveApprovers(
                    i < roleBatches.size() ? roleBatches.get(i) : Collections.emptySet(),
                    i < userBatches.size() ? userBatches.get(i) : Collections.emptySet());
            enabledByRole.putAll(part.enabledByRole());
            userById.putAll(part.userById());
        }
        return new ResolvedApprovers(enabledByRole, userById);
    }

    /** 按给定大小切块，保持原迭代顺序。 */
    private static <T> List<Set<T>> batches(Collection<T> items, int size) {
        List<T> all = new ArrayList<>(items);
        List<Set<T>> out = new ArrayList<>();
        for (int i = 0; i < all.size(); i += size) {
            out.add(new LinkedHashSet<>(all.subList(i, Math.min(all.size(), i + size))));
        }
        return out;
    }

    /** 按目录的解析结果逐节点判定，返回全部问题；resolved 为 null 表示没有要问目录的引用。 */
    private List<String> judgeApprovers(ApproverRefs refs, ResolvedApprovers resolved) {
        if (resolved != null) {
            refs.roleRefs().forEach((code, list) -> {
                // 没解析到即不存在；解析到但已停用的角色同样没人能认领
                if (!resolved.enabledByRole().containsKey(code)) {
                    list.forEach(r -> report(refs.problems(), r.node(), "角色不存在: " + code));
                } else if (!Boolean.TRUE.equals(resolved.enabledByRole().get(code))) {
                    list.forEach(r -> report(refs.problems(), r.node(), "角色已停用: " + code));
                }
            });
            refs.userRefs().forEach((userId, list) -> {
                PrincipalResolution.ResolvedUser user = resolved.userById().get(userId);
                if (user == null) {
                    list.forEach(r -> report(refs.problems(), r.node(), "用户不存在: " + userId));
                } else if (!user.active()) {
                    boolean tenantDisabled = Integer.valueOf(ErrorCode.TENANT_DISABLED.getCode()).equals(user.disabledCode());
                    list.forEach(r -> report(refs.problems(), r.node(),
                            (tenantDisabled ? "所属租户已停用: 用户 " : "账号已停用: 用户 ") + userId));
                }
            });
        }
        return List.copyOf(refs.problems().values());
    }

    private void report(Map<String, String> problems, ProcessDefinition.NodeDef node, String problem) {
        problems.putIfAbsent(node.id() + "\u0000" + problem, describe(node) + problem);
    }

    private String describe(ProcessDefinition.NodeDef node) {
        return "节点「" + (node.name() == null || node.name().isBlank() ? node.id() : node.name()) + "」";
    }

    private Long parseUserId(String value) {
        try {
            return Long.valueOf(value);
        } catch (NumberFormatException e) {
            return null;
        }
    }

    public WorkflowDef latestDef(String defKey) {
        return defMapper.selectList(new LambdaQueryWrapper<WorkflowDef>()
                        .eq(WorkflowDef::getDefKey, defKey)
                        .eq(WorkflowDef::getStatus, "PUBLISHED")
                        .orderByDesc(WorkflowDef::getVersion).last("LIMIT 1"))
                .stream().findFirst()
                .orElseThrow(() -> new BizException(ErrorCode.RESOURCE_NOT_FOUND, "流程定义不存在: " + defKey));
    }

    /** 全部定义（按 key+版本倒序）。 */
    public List<WorkflowDef> listDefs() {
        return defMapper.selectList(new LambdaQueryWrapper<WorkflowDef>()
                .orderByAsc(WorkflowDef::getDefKey).orderByDesc(WorkflowDef::getVersion));
    }

    /** 每个流程键最新的一版已发布定义：逐行比版本号取最高的那一版（不依赖列表的排序）。 */
    private List<WorkflowDef> latestPublishedDefs() {
        Map<String, WorkflowDef> latest = new LinkedHashMap<>();
        for (WorkflowDef def : listDefs()) {
            if ("PUBLISHED".equals(def.getStatus())) {
                latest.merge(def.getDefKey(), def, (a, b) -> versionOf(b) > versionOf(a) ? b : a);
            }
        }
        return new ArrayList<>(latest.values());
    }

    private static int versionOf(WorkflowDef def) {
        return def.getVersion() == null ? 0 : def.getVersion();
    }

    /**
     * 定义体检（只读）：每个流程键最新一版里的审批节点，审批人现在已不可达的提前列出来。部署前校验只拦新部署，
     * 校验上线之前发布的、或发布之后审批人才失效（角色停用 / 改名、账号删除 / 停用）的定义照旧在库里——实例推进到
     * 该节点之前会被运行期预检拦下、不会挂死，这里把「现在重新部署会被拒」的地方一次报全。
     * 口径同部署校验（见 collectApprovers）：按定义里填的那个人查，不跟着交接换。
     * 全部定义的角色编码与用户 id 合成一次目录查询；不包事务（查目录是 HTTP，理由同 deploy）。
     */
    public List<DefHealth> defHealth() {
        record Pending(WorkflowDef def, ApproverRefs refs, String error) {
        }
        List<Pending> pending = new ArrayList<>();
        Set<String> roleCodes = new LinkedHashSet<>();
        Set<Long> userIds = new LinkedHashSet<>();
        for (WorkflowDef def : latestPublishedDefs()) {
            try {
                ProcessDefinition definition = parse(def.getDefinition());
                definition.validate();
                ApproverRefs refs = new ApproverRefs();
                collectApprovers(definition.nodes(), false, refs);
                roleCodes.addAll(refs.roleRefs().keySet());
                userIds.addAll(refs.userRefs().keySet());
                pending.add(new Pending(def, refs, null));
            } catch (RuntimeException e) {
                // 解析不了 / 结构不合法的定义本身就不可用：单独记下，不让一行坏数据拖垮整份体检。
                // 业务异常带的是给用户看的说明；其余（旧定义触发的空指针之类）只带异常类名、并留一条带堆栈的日志——
                // 异常原文不回给前端（JDK 的消息里带着内部类名与方法名，与全局异常处理的兜底同口径）
                if (!(e instanceof BizException)) {
                    log.warn("定义体检处理定义失败: defKey={} version={}", def.getDefKey(), def.getVersion(), e);
                }
                pending.add(new Pending(def, null, e instanceof BizException
                        ? e.getMessage() : e.getClass().getSimpleName() + "（详见服务日志）"));
            }
        }
        ResolvedApprovers resolved = roleCodes.isEmpty() && userIds.isEmpty()
                ? null : resolveApproversInBatches(roleCodes, userIds);
        List<DefHealth> result = new ArrayList<>();
        for (Pending p : pending) {
            List<String> problems = p.error() != null
                    ? List.of("定义不可用: " + p.error()) : judgeApprovers(p.refs(), resolved);
            result.add(new DefHealth(p.def().getDefKey(), p.def().getName(), p.def().getVersion(), problems));
        }
        return result;
    }

    /** 定义体检的一项：problems 为空即这个定义的审批节点现在都还有人能办。 */
    public record DefHealth(String defKey, String name, Integer version, List<String> problems) {
    }

    // ===== 实例 =====

    /**
     * 发起实例。不自带事务注解：流程一发起就要停下来等人的那个审批节点，建任务之前得先确认它的审批人现在还有人能办，
     * 查目录是 HTTP（理由同 deploy）——预检在事务外，建实例与推进在 TransactionTemplate 里。
     * 此前不查：定义发布之后审批人失效（角色停用、账号删除）时实例照样发起，待办建给没人能办的审批人，一发起就挂。
     */
    public WorkflowInstance start(String defKey, String bizType, Long bizId,
                                  Map<String, Object> variables, Long initiatorId) {
        WorkflowDef def = latestDef(defKey);
        Map<String, Object> vars = variables == null ? Map.of() : variables;
        ProcessDefinition.NodeDef first = nextStop(parse(def.getDefinition()), "start", vars);
        if (first != null) {
            checkApprovers(List.of(first), ErrorCode.INVALID_STATE_TRANSITION,
                    "流程第一个审批节点的审批人现在没人能办理，无法发起：", true);
        }
        return transactionTemplate.execute(status -> {
            WorkflowInstance instance = new WorkflowInstance();
            instance.setDefKey(def.getDefKey());
            instance.setDefVersion(def.getVersion());
            instance.setDefSnapshot(def.getDefinition()); // 快照：在途实例与新版定义解耦
            instance.setBizType(bizType);
            instance.setBizId(bizId);
            instance.setVariables(toJson(variables == null ? Map.of() : variables));
            instance.setState("RUNNING");
            instance.setInitiatorId(initiatorId);
            instance.setTenantId(com.openforge.common.tenant.TenantContext.getTenantId());
            instanceMapper.insert(instance);
            advance(instance, "start", vars);
            return instance;
        });
    }

    public WorkflowInstance instance(Long id) {
        WorkflowInstance instance = instanceMapper.selectById(id);
        if (instance == null) {
            throw new BizException(ErrorCode.RESOURCE_NOT_FOUND, "流程实例不存在");
        }
        // 租户边界（R10）：实例为全局表，跨租户按不存在应答（与任务 act 的指派人校验互补）
        Long tenantId = com.openforge.common.tenant.TenantContext.getTenantId();
        if (tenantId != null && tenantId != 0L && !tenantId.equals(instance.getTenantId())) {
            throw new BizException(ErrorCode.RESOURCE_NOT_FOUND, "流程实例不存在");
        }
        return instance;
    }

    /** 按业务对象查最新实例（含终态——业务详情需展示 COMPLETED/REJECTED；冒烟暴露只查 RUNNING 导致终态不可见）。 */
    public WorkflowInstance findByBiz(String bizType, Long bizId) {
        LambdaQueryWrapper<WorkflowInstance> wrapper = new LambdaQueryWrapper<WorkflowInstance>()
                .eq(WorkflowInstance::getBizType, bizType)
                .eq(WorkflowInstance::getBizId, bizId);
        // 租户边界（R10）：内部调用方（change 等）经 X-User-Tenant 透传本租户；平台租户(0)不限
        Long tenantId = com.openforge.common.tenant.TenantContext.getTenantId();
        if (tenantId != null && tenantId != 0L) {
            wrapper.eq(WorkflowInstance::getTenantId, tenantId);
        }
        return instanceMapper.selectOne(wrapper
                .orderByDesc(WorkflowInstance::getId)
                .last("LIMIT 1"));
    }

    /** 实例状态分布统计（报表）。 */
    public Map<String, Long> instanceStats() {
        return instanceMapper.selectList(new LambdaQueryWrapper<WorkflowInstance>()
                        .select(WorkflowInstance::getState))
                .stream()
                .collect(java.util.stream.Collectors.groupingBy(
                        WorkflowInstance::getState, java.util.stream.Collectors.counting()));
    }

    // ===== 任务 =====

    /** 我的待办：直接指派给我的 + 我的角色可认领的 + 生效委托规则带来的委托人任务（v1.23）。 */
    public List<WorkflowTask> myTasks(Long userId) {
        List<String> roles = permissionQueryClient.fetch(userId).roles();
        List<WorkflowDelegate> delegations = delegateService.activeForAgent(userId);
        List<Long> principals = delegations.stream()
                .map(WorkflowDelegate::getPrincipalId)
                .filter(pid -> !pid.equals(userId))
                .distinct()
                .toList();
        LambdaQueryWrapper<WorkflowTask> wrapper = new LambdaQueryWrapper<WorkflowTask>()
                .isNull(WorkflowTask::getAction)
                .orderByDesc(WorkflowTask::getId)
                .and(w -> {
                    w.eq(WorkflowTask::getAssigneeId, userId);
                    if (!roles.isEmpty()) {
                        w.or().in(WorkflowTask::getCandidateRole, roles);
                    }
                    if (!principals.isEmpty()) {
                        w.or().in(WorkflowTask::getAssigneeId, principals);
                    }
                });
        List<WorkflowTask> tasks = taskMapper.selectList(wrapper);
        if (principals.isEmpty()) {
            return tasks;
        }
        // def_key 范围过滤 + 委托来源标记（瞬态字段，前端据此打"来自委托"标）
        Map<Long, String> defKeyByInstance = instanceDefKeys(tasks);
        List<WorkflowTask> visible = new java.util.ArrayList<>(tasks.size());
        for (WorkflowTask t : tasks) {
            if (t.getAssigneeId() == null || !principals.contains(t.getAssigneeId())) {
                visible.add(t);
                continue;
            }
            boolean covered = delegations.stream().anyMatch(r -> t.getAssigneeId().equals(r.getPrincipalId())
                    && (r.getDefKey() == null || r.getDefKey().equals(defKeyByInstance.get(t.getInstanceId()))));
            if (covered) {
                t.setViaDelegation(true);
                visible.add(t);
            }
        }
        return visible;
    }

    private Map<Long, String> instanceDefKeys(List<WorkflowTask> tasks) {
        List<Long> instanceIds = tasks.stream()
                .map(WorkflowTask::getInstanceId).filter(java.util.Objects::nonNull).distinct().toList();
        if (instanceIds.isEmpty()) {
            return Map.of();
        }
        return instanceMapper.selectBatchIds(instanceIds).stream()
                .collect(java.util.stream.Collectors.toMap(WorkflowInstance::getId,
                        i -> i.getDefKey() == null ? "" : i.getDefKey()));
    }

    /**
     * 办理任务。APPROVE：ALL 会签需全票通过才推进，ANY 或签一人即决定；REJECT：按 rejectTo 回退或终止。
     * 不自带事务注解：通过之后流程要停到下一个审批节点，给它建任务之前得先确认那个节点的审批人现在还有人能办，
     * 查目录是 HTTP（理由同 deploy）——预检在事务外，锁内推进在 TransactionTemplate 里。
     * 预检不过就不动任何状态——任务还是待办、实例停在当前节点，办理人看得到是哪个节点、哪个审批人出了问题，
     * 可以改走驳回。此前不查：审批人在定义发布之后失效（角色停用、账号删除 / 停用）时照样推进，待办建给
     * 没人能办的审批人，实例挂死在节点上，谁也办不了、也驳不回。
     * 驳回（终止 / 回退）不预检：那是往回走，不拦这条路——退回到的那个节点如果审批人已失效，待办照样建得出来、
     * 也照样没人能办（与改造之前相同；要一并拦是另一条口径）。
     */
    public WorkflowInstance act(Long taskId, Long userId, String action, String comment) {
        if (userId == null) {
            // 网关路径从信任头取 uid，绕过网关直连时取不到——此前在办理资格里空指针 500
            throw new BizException(ErrorCode.UNAUTHORIZED, "未识别当前用户");
        }
        WorkflowTask probe = taskMapper.selectById(taskId);
        if (probe == null || !probe.isOpen()) {
            throw new BizException(ErrorCode.RESOURCE_NOT_FOUND, "任务不存在或已办理");
        }
        // 动作归一化 + 校验（v1.20.0 体检修复）：此前大小写敏感——小写 "approve" 会让
        // 会签判定 "APPROVE".equals(action) 恒 false，实例在当前节点静默挂起（无任何报错）
        String normalized = action == null ? "" : action.trim().toUpperCase();
        if (!"APPROVE".equals(normalized) && !"REJECT".equals(normalized)) {
            throw new BizException(ErrorCode.INVALID_ARGUMENT, "action 须为 APPROVE/REJECT: " + action);
        }
        precheckNext(probe, userId, normalized);
        return transactionTemplate.execute(status -> doAct(taskId, userId, normalized, comment));
    }

    /**
     * 事务外预检：这一次通过会让流程停到哪个审批节点（中间的条件节点按实例变量求值，只读），那个节点的审批人现在
     * 必须还有人能办。会签没到最后一票时这次办理并不推进，同样要拦——下一节点没人能接，早说比晚说好。
     */
    private void precheckNext(WorkflowTask probe, Long userId, String action) {
        // 先过办理资格（不加锁的读，事务内还会再过一遍）：拒绝提示会点名下一节点的审批人，
        // 不能让无权办理的人借着报错探知流程配置
        checkActor(probe, userId);
        if (!"APPROVE".equals(action)) {
            return; // 驳回：终止或回退到前面的节点，都是往回走
        }
        WorkflowInstance inst = instance(probe.getInstanceId());
        ProcessDefinition.NodeDef next = nextStop(parse(inst.getDefSnapshot()), probe.getNodeId(), vars(inst));
        if (next != null) {
            checkApprovers(List.of(next), ErrorCode.INVALID_STATE_TRANSITION,
                    "下一节点的审批人现在没人能办理，无法通过：", true);
        }
    }

    /**
     * act 的事务内部分：锁实例行 + 锁任务行取最新实体，锁内把办理资格再过一遍——锁外的预检只是提前拦，这里才是作数的。
     * 审批人目录那道不在事务里重复查：它是 HTTP，锁外查过即可，窗口之内审批人失效只会退回改造前的行为。
     */
    private WorkflowInstance doAct(Long taskId, Long userId, String action, String comment) {
        WorkflowTask probe = taskMapper.selectById(taskId);
        if (probe == null) {
            throw new BizException(ErrorCode.RESOURCE_NOT_FOUND, "任务不存在或已办理");
        }
        // 同实例办理互斥（v1.31 P0-2，v1.33 修正）：锁实例行 + 锁任务行取最新实体——
        // 防同任务双击双推进、ANY 或签 cancelOpenTasks 互覆/行锁互等死锁、ALL 会签末两票并发双等待静默挂死。
        // 锁顺序单一（都先实例后任务）故无互等；任务行经独立 FOR UPDATE 语句获取——
        // selectById 重读会命中 MyBatis 一级缓存旧快照（锁内重读失效，实测双推进）。
        instanceMapper.lockById(probe.getInstanceId());
        WorkflowTask task = taskMapper.lockById(taskId);
        if (task == null || !task.isOpen()) {
            throw new BizException(ErrorCode.RESOURCE_NOT_FOUND, "任务不存在或已办理");
        }
        boolean delegatedToMe = checkActor(task, userId);

        WorkflowInstance inst = instance(task.getInstanceId());
        if (delegatedToMe) {
            task.setDelegatedFrom(task.getAssigneeId()); // 代办追溯：记录原指派人
        }
        task.setAction(action);
        task.setComment(comment);
        task.setAssigneeId(userId); // 角色任务认领后记录办理人
        task.setActedAt(LocalDateTime.now());
        taskMapper.updateById(task);
        emitTask("task.completed", inst, task.getNodeName(), task);

        ProcessDefinition.NodeDef node = parse(inst.getDefSnapshot()).node(task.getNodeId());
        List<WorkflowTask> nodeTasks = taskMapper.selectList(new LambdaQueryWrapper<WorkflowTask>()
                .eq(WorkflowTask::getInstanceId, inst.getId())
                .eq(WorkflowTask::getNodeId, task.getNodeId()));
        List<WorkflowTask> openTasks = nodeTasks.stream().filter(WorkflowTask::isOpen).toList();
        boolean anyMode = "ANY".equals(node.mode());
        // 会签判定按"当前轮"（2026-11-28 子代理审查实锤：rejectTo 回退后再办通过，历史轮的
        // REJECT 任务混入 allMatch 导致实例 RUNNING 且无待办、永久挂死）。轮次分隔=最后一次
        // REJECT 的任务 id（任务 id 单调递增）；驳回重办后本轮任务 id 必大于它。
        Long lastRejectId = nodeTasks.stream()
                .filter(t -> "REJECT".equals(t.getAction()))
                .map(WorkflowTask::getId)
                .max(Long::compare).orElse(null);
        List<WorkflowTask> currentRound = lastRejectId == null
                ? nodeTasks
                : nodeTasks.stream().filter(t -> t.getId() > lastRejectId).toList();
        boolean allApproved = openTasks.isEmpty()
                && !currentRound.isEmpty()
                && currentRound.stream().allMatch(t -> "APPROVE".equals(t.getAction()));

        if ("REJECT".equals(action)) {
            cancelOpenTasks(openTasks);
            if (node.rejectTo() != null) {
                return fallBack(inst, node.rejectTo());
            }
            return terminate(inst, "REJECTED");
        }
        if (anyMode) {
            cancelOpenTasks(openTasks); // 或签：一人通过即决定
        } else if (!allApproved) {
            instanceMapper.updateById(inst); // 会签：还有未办理的，等待
            log.debug("workflow node {} waiting for remaining approvals, instance {}", node.id(), inst.getId());
            return inst;
        }
        Map<String, Object> vars = vars(inst);
        advance(inst, task.getNodeId(), vars);
        return inst;
    }

    /**
     * 办理资格，按这个顺序：提交人回避（批三-B，默认关；先于权限判定——即使发起人恰好是指派人 / 角色成员也不放行自批）
     * → 指派给本人 / 本人角色可认领 / 生效的委托代办。返回是否经委托代办。
     * 委托代办（v1.23）：仅 USER 指派任务——角色任务本就可被角色成员认领，不重复放行；
     * defKey 用裸查实例（不经租户守卫，规则本身已按租户过滤，且不改变既有校验顺序/语义）。
     * 事务外的预检与事务内各调一次。
     */
    private boolean checkActor(WorkflowTask task, Long userId) {
        if (submitterRecusal) {
            WorkflowInstance probeInst = instanceMapper.selectById(task.getInstanceId());
            if (probeInst != null && probeInst.getInitiatorId() != null
                    && probeInst.getInitiatorId().equals(userId)) {
                throw new BizException(ErrorCode.FORBIDDEN, "提交人回避：发起人不能办理自己发起的审批任务");
            }
        }
        boolean assignedToMe = userId.equals(task.getAssigneeId());
        boolean myRole = task.getCandidateRole() != null
                && permissionQueryClient.fetch(userId).roles().contains(task.getCandidateRole());
        boolean delegatedToMe = false;
        if (!assignedToMe && !myRole && task.getAssigneeId() != null) {
            WorkflowInstance raw = instanceMapper.selectById(task.getInstanceId());
            String defKey = raw == null ? null : raw.getDefKey();
            delegatedToMe = delegateService.hasActiveDelegation(task.getAssigneeId(), userId, defKey);
        }
        if (!assignedToMe && !myRole && !delegatedToMe) {
            throw new BizException(ErrorCode.FORBIDDEN, "无权办理该任务");
        }
        return delegatedToMe;
    }

    /** 回退到指定节点：重新生成该节点任务。 */
    private WorkflowInstance fallBack(WorkflowInstance inst, String targetNodeId) {
        ProcessDefinition definition = parse(inst.getDefSnapshot());
        ProcessDefinition.NodeDef target = definition.node(targetNodeId);
        createTasks(inst, target);
        inst.setCurrentNode(target.id());
        instanceMapper.updateById(inst);
        log.info("workflow fell back to {} instance {}", target.id(), inst.getId());
        return inst;
    }

    private WorkflowInstance terminate(WorkflowInstance inst, String state) {
        inst.setState(state);
        inst.setCurrentNode(null);
        inst.setEndedAt(LocalDateTime.now());
        instanceMapper.updateById(inst);
        log.info("workflow {} : instance {}", state, inst.getId());
        return inst;
    }

    private void cancelOpenTasks(List<WorkflowTask> openTasks) {
        for (WorkflowTask t : openTasks) {
            t.setAction("CANCELLED");
            t.setComment("由节点决定自动取消");
            t.setActedAt(LocalDateTime.now());
            taskMapper.updateById(t);
        }
    }

    // ===== 推进内核 =====

    /**
     * 从 fromNodeId 的出边推进：CONDITION 求值选边，APPROVAL 生成任务等待，END 完成。
     * 停到哪个节点由 {@link #nextStop} 算——条件求值只读实例变量，办理任务前的事务外预检靠它在建任务之前
     * 得出「下一个是谁」，两处必须是同一套走法。
     */
    private void advance(WorkflowInstance instance, String fromNodeId, Map<String, Object> vars) {
        ProcessDefinition.NodeDef next = nextStop(parse(instance.getDefSnapshot()), fromNodeId, vars);
        if (next == null) {
            instance.setState("COMPLETED");
            instance.setCurrentNode(null);
            instance.setEndedAt(LocalDateTime.now());
            instanceMapper.updateById(instance);
            log.info("workflow completed: instance={} biz={}/{}", instance.getId(),
                    instance.getBizType(), instance.getBizId());
            return;
        }
        createTasks(instance, next);
        instance.setCurrentNode(next.id());
        instanceMapper.updateById(instance);
        log.debug("workflow waiting at approval node {} instance {}", next.id(), instance.getId());
    }

    /** 从 fromNodeId 出发按条件求值往前走，返回流程接下来要停下来等人的审批节点；一路走到 END 则返回 null。 */
    private ProcessDefinition.NodeDef nextStop(ProcessDefinition definition, String fromNodeId, Map<String, Object> vars) {
        ProcessDefinition.EdgeDef edge = definition.edgeFrom(fromNodeId);
        String nextId = edge.to();

        while (true) {
            ProcessDefinition.NodeDef node = definition.node(nextId);
            switch (node.type()) {
                case "APPROVAL" -> {
                    return node;
                }
                case "CONDITION" -> {
                    String matched = null;
                    for (ProcessDefinition.RuleDef rule : node.rules()) {
                        if (rule.expr() == null) {
                            continue; // 默认分支最后兜底
                        }
                        if (evaluator.evaluate(rule.expr(), vars)) {
                            matched = rule.to();
                            break;
                        }
                    }
                    if (matched == null) {
                        matched = node.rules().stream().filter(r -> r.expr() == null)
                                .findFirst().orElseThrow(() -> new BizException(
                                        ErrorCode.INTERNAL_ERROR, "条件节点缺少默认分支: " + node.id()))
                                .to();
                    }
                    nextId = matched;
                    continue;
                }
                case "END" -> {
                    return null;
                }
                default -> throw new BizException(ErrorCode.INTERNAL_ERROR, "未知节点类型: " + node.type());
            }
        }
    }

    /** 按审批人配置生成任务：USER/ROLE 单条；USERS 每人一条（会签/或签由 mode 决定）。审批人已交接的派给交接人。 */
    private void createTasks(WorkflowInstance instance, ProcessDefinition.NodeDef node) {
        ProcessDefinition.AssigneeDef assignee = node.assignee();
        switch (assignee.type()) {
            case "USER", "ROLE" -> {
                WorkflowTask task = new WorkflowTask();
                task.setInstanceId(instance.getId());
                task.setNodeId(node.id());
                task.setNodeName(node.name());
                if ("USER".equals(assignee.type())) {
                    assignUser(task, Long.valueOf(assignee.value()));
                } else {
                    task.setCandidateRole(assignee.value());
                }
                taskMapper.insert(task);
                emitTask("task.created", instance, node.name(), task);
            }
            case "USERS" -> assignee.values().forEach(uid -> {
                WorkflowTask task = new WorkflowTask();
                task.setInstanceId(instance.getId());
                task.setNodeId(node.id());
                task.setNodeName(node.name());
                assignUser(task, Long.valueOf(uid));
                taskMapper.insert(task);
                emitTask("task.created", instance, node.name(), task);
            });
            default -> throw new BizException(ErrorCode.INVALID_ARGUMENT, "未知审批人类型: " + assignee.type());
        }
    }

    /** 指定给某个用户：他已把审批交接出去（停用时指定的交接人）就派给交接人，并留痕原审批人。 */
    private void assignUser(WorkflowTask task, Long userId) {
        Long owner = handoverService.ownerOf(userId);
        task.setAssigneeId(owner);
        if (!owner.equals(userId)) {
            task.setTransferredFrom(userId);
        }
    }

    private Map<String, Object> vars(WorkflowInstance instance) {
        try {
            if (instance.getVariables() == null || instance.getVariables().isBlank()) {
                return new HashMap<>();
            }
            return objectMapper.readValue(instance.getVariables(),
                    new TypeReference<Map<String, Object>>() {
                    });
        } catch (Exception e) {
            return new HashMap<>();
        }
    }

    private ProcessDefinition parse(String json) {
        try {
            return objectMapper.readValue(json, ProcessDefinition.class);
        } catch (Exception e) {
            throw new BizException(ErrorCode.INVALID_ARGUMENT, "流程定义 JSON 解析失败: " + e.getMessage());
        }
    }

    private String toJson(Object value) {
        try {
            return objectMapper.writeValueAsString(value);
        } catch (Exception e) {
            throw new BizException(ErrorCode.INTERNAL_ERROR, "变量序列化失败");
        }
    }

    /** task.created/completed：投递逻辑在 {@link TaskEventPublisher}（审批交接共用）。 */
    private void emitTask(String eventType, WorkflowInstance instance, String nodeName, WorkflowTask task) {
        taskEvents.publish(eventType, instance, nodeName, task);
    }
}
