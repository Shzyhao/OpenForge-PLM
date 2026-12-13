package com.openforge.common.sql;

import org.junit.jupiter.api.DisplayName;
import org.junit.jupiter.api.Test;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatNullPointerException;

class LikeEscapeTest {

    @Test
    @DisplayName("LIKE 转义：两个通配符与转义符本身各加一层反斜杠，其余字符原样")
    void escapesWildcardsAndTheEscapeCharacter() {
        assertThat(LikeEscape.escape("sap_rfc%")).isEqualTo("sap\\_rfc\\%");
        assertThat(LikeEscape.escape("a\\b")).isEqualTo("a\\\\b");
        assertThat(LikeEscape.escape("a\\_b")).isEqualTo("a\\\\\\_b");
        assertThat(LikeEscape.escape("普通关键字 abc-123")).isEqualTo("普通关键字 abc-123");
        assertThat(LikeEscape.escape("")).isEmpty();
    }

    @Test
    @DisplayName("LIKE 转义：null 直接拒绝，报错点出参数名")
    void rejectsNull() {
        assertThatNullPointerException().isThrownBy(() -> LikeEscape.escape(null))
                .withMessageContaining("keyword");
    }
}
