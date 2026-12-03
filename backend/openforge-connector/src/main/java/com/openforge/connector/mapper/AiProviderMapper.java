package com.openforge.connector.mapper;

import com.baomidou.mybatisplus.annotation.InterceptorIgnore;
import com.baomidou.mybatisplus.core.mapper.BaseMapper;
import com.openforge.connector.entity.AiProvider;
import org.apache.ibatis.annotations.Param;
import org.apache.ibatis.annotations.Select;

import java.util.List;

public interface AiProviderMapper extends BaseMapper<AiProvider> {

    /** 密钥轮换批查（R1）：跨租户游标分页（密钥列仅轮换路径需要）。 */
    @InterceptorIgnore(tenantLine = "true")
    @Select("SELECT id, provider_code, provider_name, base_url, api_key_enc, model, timeout_ms, "
            + "enabled, priority, tenant_id FROM ai_provider WHERE deleted = 0 AND id > #{cursor} "
            + "ORDER BY id LIMIT #{limit}")
    List<AiProvider> selectBatchForRotation(@Param("cursor") Long cursor, @Param("limit") int limit);

    /** 同码软删行物理清理（#157：UNIQUE 不含 deleted，软删行挡住同码重建；凭据软删行含密文，物理删除合理） */
    @org.apache.ibatis.annotations.Delete(
            "DELETE FROM ai_provider WHERE tenant_id = #{tenantId} AND provider_code = #{code} AND deleted = 1")
    int purgeDeletedByCode(@org.apache.ibatis.annotations.Param("tenantId") Long tenantId,
                           @org.apache.ibatis.annotations.Param("code") String code);
}