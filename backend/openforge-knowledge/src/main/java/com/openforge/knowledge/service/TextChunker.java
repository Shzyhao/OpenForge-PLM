package com.openforge.knowledge.service;

import java.util.ArrayList;
import java.util.List;

/**
 * 正文分片（2026-12-27）：长正文按行攒成不超过上限的片，相邻两片带一段重叠（下一片从上一片末尾往前 overlap 个字符处起），
 * 保住跨片的上下文；单行就超过上限的（没有换行的长文本、一行一条的日志）按上限硬切。
 * 片的长度按 UTF-16 字符数计，切点不落在代理对中间（emoji 等增补字符占两个 char）。
 * 纯函数、无状态，便于单测。
 */
public final class TextChunker {

    private TextChunker() {
    }

    /**
     * @param text     正文（null / 空白 → 空列表）
     * @param maxSize  每片的字符上限（小于 1 按 1 算）
     * @param overlap  相邻两片重叠的字符数，夹到 [0, maxSize / 2]——重叠超过一半，每片新带进来的正文就太少
     * @return 片（都已去掉首尾空白、不为空、长度不超过 maxSize），按正文顺序
     */
    public static List<String> split(String text, int maxSize, int overlap) {
        List<String> chunks = new ArrayList<>();
        if (text == null || text.isBlank()) {
            return chunks;
        }
        int size = Math.max(1, maxSize);
        int ov = Math.min(Math.max(0, overlap), size / 2);
        StringBuilder buf = new StringBuilder();
        for (String rawLine : text.replace("\r\n", "\n").split("\n", -1)) {
            if (rawLine.isBlank()) {
                continue;   // 空行只是段落边界，不占片的长度
            }
            String line = rawLine.strip();
            if (line.length() > size) {
                flush(chunks, buf, 0);
                appendLongLine(chunks, line, size, ov);
                continue;
            }
            if (buf.length() == 0) {
                buf.append(line);
            } else if (buf.length() + 1 + line.length() <= size) {
                buf.append('\n').append(line);
            } else {
                flush(chunks, buf, ov);
                // 缓冲里现在是上一片尾部的重叠；重叠 + 这一行还超上限的话，这一片不带重叠
                if (buf.length() > 0 && buf.length() + 1 + line.length() > size) {
                    buf.setLength(0);
                }
                if (buf.length() > 0) {
                    buf.append('\n');
                }
                buf.append(line);
            }
        }
        flush(chunks, buf, 0);
        return chunks;
    }

    /**
     * 缓冲里的内容出成一片（去掉首尾空白；空的不出）。keepTail > 0 时缓冲里留下这一片末尾的 keepTail 个字符，
     * 作为下一片开头的重叠（这一片本身不长于 keepTail 时不留——否则下一片开头就是整片重复）
     */
    private static void flush(List<String> chunks, StringBuilder buf, int keepTail) {
        String chunk = buf.toString().strip();
        buf.setLength(0);
        if (chunk.isEmpty()) {
            return;
        }
        chunks.add(chunk);
        if (keepTail > 0 && chunk.length() > keepTail) {
            int from = chunk.length() - keepTail;
            if (Character.isLowSurrogate(chunk.charAt(from))) {
                from++;   // 重叠不从代理对的后半截起
            }
            buf.append(chunk, from, chunk.length());
        }
    }

    /** 单行超过上限：按上限硬切，片与片之间同样带重叠。 */
    private static void appendLongLine(List<String> chunks, String line, int size, int ov) {
        int start = 0;
        while (start < line.length()) {
            int end = Math.min(line.length(), start + size);
            if (end < line.length() && Character.isHighSurrogate(line.charAt(end - 1))) {
                // 切点落在代理对中间：整个字符留给下一片；片长只有 1 时装不下，破例带上两个 char
                end = end - 1 > start ? end - 1 : Math.min(line.length(), end + 1);
            }
            chunks.add(line.substring(start, end));
            if (end >= line.length()) {
                return;
            }
            int next = Math.max(start + 1, end - ov);
            if (next < end && Character.isLowSurrogate(line.charAt(next))) {
                next++;   // 重叠不从代理对的后半截起
            }
            start = next;
        }
    }
}
