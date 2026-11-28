-- 2026-11-28 审查修复（读接口零校验）：图纸/元对象域缺 *:view 权限码——补码并按 V15 模式绑定三内置角色。
-- 业务域读接口统一由对应 *:view 门控（对齐审查清单「读接口普遍无 @RequirePermission」项）。

INSERT INTO sys_permission (perm_code, perm_name, perm_type, sort_order)
SELECT 'drawing:view', '图纸查看', 'OPERATION', 60
WHERE NOT EXISTS (SELECT 1 FROM sys_permission WHERE perm_code = 'drawing:view');

INSERT INTO sys_permission (perm_code, perm_name, perm_type, sort_order)
SELECT 'meta:view', '对象建模查看', 'OPERATION', 61
WHERE NOT EXISTS (SELECT 1 FROM sys_permission WHERE perm_code = 'meta:view');

-- 三内置角色绑定（ADMINS 全量在 V15 已覆盖此处新增码需显式补；ENGINEER/VIEWER 对齐 V15 只读基线模式）
INSERT INTO sys_role_permission (role_id, permission_id)
SELECT r.id, p.id FROM sys_role r
CROSS JOIN sys_permission p
WHERE r.role_code = 'ADMINS' AND p.perm_code IN ('drawing:view', 'meta:view')
  AND NOT EXISTS (
      SELECT 1 FROM sys_role_permission rp
      WHERE rp.role_id = r.id AND rp.permission_id = p.id
  );

INSERT INTO sys_role_permission (role_id, permission_id)
SELECT r.id, p.id FROM sys_role r
CROSS JOIN sys_permission p
WHERE r.role_code IN ('ENGINEER', 'VIEWER') AND p.perm_code IN ('drawing:view', 'meta:view')
  AND NOT EXISTS (
      SELECT 1 FROM sys_role_permission rp
      WHERE rp.role_id = r.id AND rp.permission_id = p.id
  );
