package com.openforge.auth.controller;

import org.junit.jupiter.api.DisplayName;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.autoconfigure.web.servlet.AutoConfigureMockMvc;
import com.openforge.auth.service.SecurityLogService;
import org.junit.jupiter.api.AfterEach;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.ResultActions;

import java.util.ArrayList;
import java.util.List;

import static org.assertj.core.api.Assertions.assertThat;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

/**
 * 安全日志分页结构回归（全页面浏览器级巡检实锤，约定 #9）：
 * 此前直返 MyBatis-Plus Page（records/size），前端读 list 得 undefined——
 * 表格"暂无数据"而总数正常。断言统一 PageResponse{list,total,page,pageSize}。
 */
@SpringBootTest
@AutoConfigureMockMvc
class SecurityLogControllerTest {

    @Autowired
    private MockMvc mockMvc;
    @Autowired
    private SecurityLogService securityLogService;
    @Autowired
    private JdbcTemplate jdbc;

    /** 通配符用例写入的日志关键字前缀，@AfterEach 里物理删除 */
    private final List<String> wildcardMarks = new ArrayList<>();

    @AfterEach
    void purgeWildcardLogs() {
        for (String mark : wildcardMarks) {
            jdbc.update("DELETE FROM sys_login_log WHERE username LIKE ?", mark + "%");
            jdbc.update("DELETE FROM sys_audit_log WHERE action LIKE ?", mark + "%");
        }
    }

    @Test
    @DisplayName("登录日志：PageResponse 结构（list 为数组 + total 字段）")
    void loginLogsUseStandardPageShape() throws Exception {
        mockMvc.perform(get("/api/v1/security/login-logs")
                        .header("X-User-Id", "1")   // admin（user:manage）
                        .header("X-User-Tenant", "0"))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.code").value(0))
                .andExpect(jsonPath("$.data.list").isArray())
                .andExpect(jsonPath("$.data.total").isNumber())
                .andExpect(jsonPath("$.data.page").value(1))
                .andExpect(jsonPath("$.data.pageSize").value(20))
                .andExpect(jsonPath("$.data.records").doesNotExist());
    }

    @Test
    @DisplayName("操作审计：PageResponse 结构")
    void auditLogsUseStandardPageShape() throws Exception {
        mockMvc.perform(get("/api/v1/security/audit-logs")
                        .header("X-User-Id", "1")
                        .header("X-User-Tenant", "0"))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.code").value(0))
                .andExpect(jsonPath("$.data.list").isArray())
                .andExpect(jsonPath("$.data.total").isNumber())
                .andExpect(jsonPath("$.data.records").doesNotExist());
    }

    @Test
    @DisplayName("登录日志的用户名、操作审计的动作：关键字按字面匹配，% 与 _ 不是通配符")
    void keywordTreatsWildcardsLiterally() throws Exception {
        String mark = "kw" + Long.toHexString(System.nanoTime());
        wildcardMarks.add(mark);
        securityLogService.recordLogin(mark + "a_x甲", true, "OK", "127.0.0.1", "probe");
        securityLogService.recordLogin(mark + "ab_y乙", true, "OK", "127.0.0.1", "probe");
        securityLogService.audit(1L, mark + "a_x甲", "PROBE", "1", "probe");
        securityLogService.audit(1L, mark + "ab_y乙", "PROBE", "1", "probe");

        search("login-logs", "username", mark).andExpect(jsonPath("$.data.total").value(2));
        search("audit-logs", "action", mark).andExpect(jsonPath("$.data.total").value(2));
        // 不转义时 a_ 里的下划线匹配任意单字符，第二条也命中（2）
        search("login-logs", "username", mark + "a_").andExpect(jsonPath("$.data.total").value(1));
        search("audit-logs", "action", mark + "a_").andExpect(jsonPath("$.data.total").value(1));
        // 不转义时 % 匹配任意串（2）
        search("login-logs", "username", mark + "%").andExpect(jsonPath("$.data.total").value(0));
        search("audit-logs", "action", mark + "%").andExpect(jsonPath("$.data.total").value(0));
    }

    @Test
    @DisplayName("操作审计：每行带操作人的用户名与显示名（按 operatorId 批量补全）；操作人为空或用户不存在时留空")
    void auditRowsCarryOperatorNames() throws Exception {
        String mark = "opname" + Long.toHexString(System.nanoTime());
        wildcardMarks.add(mark);
        String adminUsername = jdbc.queryForObject("SELECT username FROM sys_user WHERE id = 1", String.class);
        securityLogService.audit(1L, mark + "_KNOWN", "PROBE", "1", "probe");
        securityLogService.audit(999999999L, mark + "_GONE", "PROBE", "1", "probe");
        securityLogService.audit(null, mark + "_ANON", "PROBE", "1", "probe");
        String known = mark + "_KNOWN";
        String gone = mark + "_GONE";
        String anon = mark + "_ANON";

        search("audit-logs", "action", mark)
                .andExpect(jsonPath("$.data.total").value(3))
                .andExpect(jsonPath("$.data.list[?(@.action=='" + known + "')].operatorId").value(1))
                .andExpect(jsonPath("$.data.list[?(@.action=='" + known + "')].operatorName").value(adminUsername))
                .andExpect(jsonPath("$.data.list[?(@.action=='" + known + "')].operatorDisplayName").isNotEmpty())
                .andExpect(jsonPath("$.data.list[?(@.action=='" + gone + "')].operatorId").value(999999999))
                .andExpect(jsonPath("$.data.list[?(@.action=='" + gone + "')].operatorName").value(org.hamcrest.Matchers.contains(org.hamcrest.Matchers.nullValue())))
                .andExpect(jsonPath("$.data.list[?(@.action=='" + gone + "')].operatorDisplayName").value(org.hamcrest.Matchers.contains(org.hamcrest.Matchers.nullValue())))
                .andExpect(jsonPath("$.data.list[?(@.action=='" + anon + "')].operatorId").value(org.hamcrest.Matchers.contains(org.hamcrest.Matchers.nullValue())))
                .andExpect(jsonPath("$.data.list[?(@.action=='" + anon + "')].operatorName").value(org.hamcrest.Matchers.contains(org.hamcrest.Matchers.nullValue())));
    }

    private ResultActions search(String path, String param, String keyword) throws Exception {
        return mockMvc.perform(get("/api/v1/security/" + path)
                        .header("X-User-Id", "1")
                        .header("X-User-Tenant", "0")
                        .param(param, keyword))
                .andExpect(status().isOk());
    }
}
