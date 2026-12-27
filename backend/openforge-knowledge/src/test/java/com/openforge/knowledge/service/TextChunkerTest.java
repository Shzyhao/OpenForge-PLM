package com.openforge.knowledge.service;

import org.junit.jupiter.api.DisplayName;
import org.junit.jupiter.api.Test;

import java.util.ArrayList;
import java.util.List;

import static org.assertj.core.api.Assertions.assertThat;

/** 正文分片（2026-12-27）：片不超上限、相邻带重叠、单行超长硬切、不切坏 emoji。 */
class TextChunkerTest {

    private static String line(int i, int chars) {
        String head = String.format("第%03d行", i);
        return head + "字".repeat(chars - head.length());
    }

    @Test
    @DisplayName("空白正文不分片；短正文就是一片（内容原样、首尾空白去掉）")
    void blankAndShort() {
        assertThat(TextChunker.split(null, 800, 80)).isEmpty();
        assertThat(TextChunker.split("  \n \n", 800, 80)).isEmpty();
        assertThat(TextChunker.split("第一行\n第二行", 800, 80)).containsExactly("第一行\n第二行");
        assertThat(TextChunker.split("  第一行  \n\n  第二行  ", 800, 80)).containsExactly("第一行\n第二行");
    }

    @Test
    @DisplayName("多行攒成片：每片不超过上限、顺序不变、每一行都进了某一片")
    void linesArePackedWithinLimit() {
        StringBuilder text = new StringBuilder();
        for (int i = 1; i <= 200; i++) {
            text.append(line(i, 30)).append('\n');
        }
        List<String> chunks = TextChunker.split(text.toString(), 200, 20);
        assertThat(chunks.size()).isGreaterThan(10);
        for (String chunk : chunks) {
            assertThat(chunk.length()).isLessThanOrEqualTo(200);
            assertThat(chunk.isBlank()).isFalse();
        }
        String joined = String.join("\n", chunks);
        for (int i = 1; i <= 200; i++) {
            assertThat(joined).contains(line(i, 30));
        }
        // 顺序：第 1 行在第一片里，第 200 行在最后一片里
        assertThat(chunks.get(0)).startsWith(line(1, 30));
        assertThat(chunks.get(chunks.size() - 1)).endsWith(line(200, 30));
    }

    @Test
    @DisplayName("相邻两片带重叠：下一片以这一片末尾的 overlap 个字符开头（段落之间的空行不混进重叠）")
    void adjacentChunksOverlap() {
        String text = line(1, 50) + "\n" + line(2, 50) + "\n\n" + line(3, 50) + "\n" + line(4, 50);
        List<String> chunks = TextChunker.split(text, 120, 20);
        assertThat(chunks).hasSize(3);
        assertThat(chunks.get(0)).isEqualTo(line(1, 50) + "\n" + line(2, 50));
        // 重叠取自去掉首尾空白之后的片：是第二行末尾的 20 个字 + 换行 + 第三行，空行不混进重叠
        assertThat(chunks.get(1)).isEqualTo(line(2, 50).substring(30) + "\n" + line(3, 50));
        assertThat(chunks.get(2)).isEqualTo(line(3, 50).substring(30) + "\n" + line(4, 50));
    }

    @Test
    @DisplayName("单行超长：按上限硬切，片与片之间带重叠，拼回去是原行")
    void longLineIsHardCut() {
        String text = "甲".repeat(1000);
        List<String> chunks = TextChunker.split(text, 100, 10);
        assertThat(chunks).hasSize(11);   // 0-100、90-190、…、900-1000
        for (String chunk : chunks) {
            assertThat(chunk.length()).isLessThanOrEqualTo(100);
        }
        assertThat(chunks.get(0)).hasSize(100);
        assertThat(chunks.get(10)).hasSize(100);
        // 下一片以这一片末尾 10 个字符开头
        for (int i = 0; i + 1 < chunks.size(); i++) {
            assertThat(chunks.get(i + 1)).startsWith(chunks.get(i).substring(90));
        }
    }

    @Test
    @DisplayName("emoji 不被切断：每片首尾都是完整的代理对")
    void surrogatePairsAreNotSplit() {
        String text = "😀".repeat(300);
        List<String> chunks = TextChunker.split(text, 100, 10);
        for (String chunk : chunks) {
            assertThat(chunk.length() % 2).as("片长应是偶数（每个 emoji 两个 char）：%s", chunk.length()).isZero();
            assertThat(Character.isHighSurrogate(chunk.charAt(0))).isTrue();
            assertThat(Character.isLowSurrogate(chunk.charAt(chunk.length() - 1))).isTrue();
            assertThat(chunk).isEqualTo("😀".repeat(chunk.length() / 2));
        }
        String mixed = "a😀b" + "🚀🚀🚀🚀";
        for (int size = 1; size <= 8; size++) {
            List<String> pieces = TextChunker.split(mixed, size, 0);
            assertThat(String.join("", pieces)).as("片长上限 %d：切点退让之后一个字符也没丢", size).isEqualTo(mixed);
            for (String piece : pieces) {
                assertThat(Character.isHighSurrogate(piece.charAt(piece.length() - 1))).as("片尾不是半个字符").isFalse();
                assertThat(Character.isLowSurrogate(piece.charAt(0))).as("片首不是半个字符").isFalse();
            }
        }
    }

    @Test
    @DisplayName("重叠夹到上限的一半以内（负数按 0 算）；上限小于 1 按 1 算")
    void overlapAndSizeAreClamped() {
        String text = "乙".repeat(500);
        List<String> chunks = TextChunker.split(text, 100, 500);
        assertThat(chunks.size()).as("重叠按 50 算：每片新带进 50 个字符，500 字约 9 片").isBetween(8, 11);
        for (String chunk : chunks) {
            assertThat(chunk.length()).isLessThanOrEqualTo(100);
        }
        assertThat(TextChunker.split(text, 100, -5)).hasSize(5);
        List<String> ones = TextChunker.split("丙丁戊", 0, 0);
        assertThat(ones).containsExactly("丙", "丁", "戊");
    }

    @Test
    @DisplayName("CRLF 归一成 LF；重叠的片不会整片重复（上一片不长于 overlap 时不留重叠）")
    void crlfAndShortTail() {
        assertThat(TextChunker.split("a\r\nb", 800, 80)).containsExactly("a\nb");
        // 每行 3 个字符、上限 7：两行一片；重叠 3 = 一片的尾部时，只留到片尾（不留整片）
        List<String> chunks = TextChunker.split("aaa\nbbb\nccc\nddd", 7, 3);
        List<String> unique = new ArrayList<>(chunks);
        assertThat(unique.size()).isEqualTo(chunks.size());   // 没有两片完全相同
        for (int i = 0; i + 1 < chunks.size(); i++) {
            assertThat(chunks.get(i + 1)).isNotEqualTo(chunks.get(i));
        }
    }

    @Test
    @DisplayName("向量 id 的约定：分片 id = 基号#序号，归并取基号；没有序号后缀的旧单向量 id 基号就是自己")
    void vectorIds() {
        assertThat(VectorIds.chunk("abc", 7)).isEqualTo("abc#7");
        assertThat(VectorIds.base("abc#7")).isEqualTo("abc");
        assertThat(VectorIds.base("abc")).isEqualTo("abc");
        assertThat(VectorIds.chunkPrefix("abc")).isEqualTo("abc#");
    }
}
