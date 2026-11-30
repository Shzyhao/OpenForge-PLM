-- 变更执行认领时刻（2026-11-29 五域审查）：retryApply 以条件更新置 APPLYING 后，进程重启或终态回写失败
-- 会使单据永久停在 APPLYING（后续重试恒报"正在执行中"，无任何恢复入口）。
-- 记录认领时刻——超过阈值仍未落到 APPLIED/FAILED 的 APPLYING 视为悬挂，允许重新认领。
ALTER TABLE change_request ADD COLUMN apply_started_at TIMESTAMP;
