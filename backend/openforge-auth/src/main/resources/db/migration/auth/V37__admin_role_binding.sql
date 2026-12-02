-- v1.41 批（#144 契约层 e2e 全新库实纱，2026-12-02）：V2 只种了角色（ADMIN，后经 V14 改名 ADMINS）
-- 与 admin 用户，但从未种 user→role 绑定——全新安装后 admin 的角色/权限列表为空。
-- 管理面一直被 SUPER 短路掩盖（权限注解放行、登录响应合成权限），但 myTasks 的
-- 候选角色匹配吃 roles() 实值 → 审批人永远看不到待办（审批流对新装不可用）。
-- 陈库靠历史手工绑定行掩盖至今。幂等补绑 admin → ADMINS。
INSERT INTO sys_user_role (user_id, role_id)
SELECT u.id, r.id
FROM sys_user u
JOIN sys_role r ON r.role_code = 'ADMINS'
WHERE u.username = 'admin'
  AND NOT EXISTS (
    SELECT 1 FROM sys_user_role x WHERE x.user_id = u.id AND x.role_id = r.id
  );
