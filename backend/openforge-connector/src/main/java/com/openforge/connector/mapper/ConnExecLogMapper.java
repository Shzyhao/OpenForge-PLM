package com.openforge.connector.mapper;

import com.baomidou.mybatisplus.core.mapper.BaseMapper;
import com.openforge.connector.entity.ConnExecLog;

@com.baomidou.mybatisplus.annotation.InterceptorIgnore(tenantLine = "true")
public interface ConnExecLogMapper extends BaseMapper<ConnExecLog> {
}
