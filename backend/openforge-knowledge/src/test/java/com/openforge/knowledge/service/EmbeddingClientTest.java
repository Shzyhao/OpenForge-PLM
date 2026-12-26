package com.openforge.knowledge.service;

import org.junit.jupiter.api.DisplayName;
import org.junit.jupiter.api.Test;

import static org.assertj.core.api.Assertions.assertThat;

/**
 * 向量「降级」的判定（2026-12-26 独立审查）：在线模式下调用模型失败要报 degraded，离线词袋不算。
 * 在线的那条指向本机一个没人监听的端口——连接被拒即走降级分支，不依赖外部服务。
 */
class EmbeddingClientTest {

    @Test
    @DisplayName("在线模式：模型调用失败退回词袋，报 degraded=true，向量就是词袋向量")
    void onlineFailureIsReportedAsDegraded() {
        EmbeddingClient client = new EmbeddingClient("http://127.0.0.1:1", "test-key", "embedding-3");
        assertThat(client.online()).isTrue();

        EmbeddingClient.Embedding result = client.embedReported("轴承安装");

        assertThat(result.degraded()).isTrue();
        assertThat(result.vector()).containsExactly(EmbeddingClient.bagOfWords("轴承安装"));
        assertThat(client.embed("轴承安装")).containsExactly(EmbeddingClient.bagOfWords("轴承安装"));
    }

    @Test
    @DisplayName("离线模式：整库都是词袋，不算降级")
    void offlineBagOfWordsIsNotDegraded() {
        EmbeddingClient blankUrl = new EmbeddingClient("", "test-key", "embedding-3");
        EmbeddingClient blankKey = new EmbeddingClient("http://127.0.0.1:1", "", "embedding-3");

        assertThat(blankUrl.online()).isFalse();
        assertThat(blankKey.online()).isFalse();
        assertThat(blankUrl.embedReported("轴承安装").degraded()).isFalse();
        assertThat(blankKey.embedReported("轴承安装").degraded()).isFalse();
    }
}
