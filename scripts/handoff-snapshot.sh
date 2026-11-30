#!/usr/bin/env bash
# 交接快照事实段生成（docs/OpenForge-会话交接.md 顶部快照曾出现手写漂移——
# 记录说已补齐实际没补齐的实纱一次。版本/SHA/干净度这类硬事实由本脚本生成，
# 人只补候选与判停等主观段。只读，不改任何文件。）
set -u
cd "$(cd "$(dirname "$0")/.." && pwd)"

tag="$(git describe --tags --abbrev=0 2>/dev/null || echo '（无 tag）')"
dev="$(git rev-parse --short HEAD 2>/dev/null)"
main="$(git ls-remote origin main 2>/dev/null | cut -c1-8)"
branch="$(git branch --show-current)"
dirty="$(git status --porcelain | wc -l | tr -d ' ')"
ahead="$(git rev-list --count origin/dev..HEAD 2>/dev/null || echo '?')"
behind="$(git rev-list --count HEAD..origin/dev 2>/dev/null || echo '?')"
rel="$(gh release view --json tagName,publishedAt -q '.tagName + "（" + .publishedAt + "）"' 2>/dev/null || echo '（gh 不可用）')"
recent="$(git log --oneline -5 2>/dev/null)"

cat <<EOF
> 由 scripts/handoff-snapshot.sh 生成于 $(date '+%Y-%m-%d %H:%M')——事实段勿手写，重跑刷新。

- 当前分支：\`$branch\`（本地 HEAD $dev；未提交变更 $dirty 项；领先 origin/dev $ahead / 落后 $behind）
- 最新 tag：**$tag**；最新 Release：$rel
- origin/main：${main:-获取失败（502 风暴？重试）}
- 最近提交：
\`\`\`
$recent
\`\`\`
EOF
