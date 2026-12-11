#!/usr/bin/env bash
# OpenForge 发版流程脚本化（实纱沉淀：tag 曾打到旧 merge SHA——fetch 502 后本地缓存旧 origin/main；
# GitHub push/fetch 502 风暴可持续 10 分钟+，假成功 "up-to-date" 风暴期反复出现；README 徽章/版本历史
# v1.34~v1.37 连漏四版。本脚本把「必须核验」变成内置断言，人工只做决策不做记忆。）
#
# 用法（<version> 形如 1.40.0，不带 v 前缀）：
#   ./scripts/release.sh status               # 当前 git/远端/最近 tag 与 Release 状态
#   ./scripts/release.sh preflight <version>  # 只读预检：分支/干净/上游同步/CI 绿/README 已含该版本
#   ./scripts/release.sh merge <PR号>         # merge PR → 带重试 fetch → 核验 origin/main 确实前进
#   ./scripts/release.sh tag <version>        # 在 origin/main 打 tag → 带重试 push → ls-remote 双确认
#   ./scripts/release.sh release <version> [notes.md]   # gh release create（无 notes 文件则自动生成）
#   ./scripts/release.sh backfill             # origin/main 合回 dev（--ff-only，回灌失败会明说）
#
# 502 退避：RETRY_ATTEMPTS（默认 8）× RETRY_SLEEP 秒（默认 100，风暴期实测最优 100s×8；
# 测试可 RETRY_SLEEP=1 秒级验证）。
set -euo pipefail
cd "$(cd "$(dirname "$0")/.." && pwd)"

ATTEMPTS="${RETRY_ATTEMPTS:-8}"
SLEEP="${RETRY_SLEEP:-100}"
MAIN=main; DEV=dev

usage() {
  cat <<'EOF'
OpenForge 发版流程（<version> 形如 1.40.0，不带 v 前缀）：
  ./scripts/release.sh status               # 当前 git/远端/最近 tag 与 Release 状态
  ./scripts/release.sh preflight <version>  # 只读预检：分支/干净/上游同步/CI 绿/README 已含该版本
  ./scripts/release.sh merge <PR号>         # merge PR → 带重试 fetch → 核验 origin/main 确实前进
  ./scripts/release.sh tag <version>        # 在 origin/main 打 tag → 带重试 push → ls-remote 双确认
  ./scripts/release.sh release <version> [notes.md]   # gh release create（无 notes 文件则自动生成）
  ./scripts/release.sh backfill             # origin/main 合回 dev（--ff-only，回灌失败会明说）
502 退避：RETRY_ATTEMPTS（默认 8）× RETRY_SLEEP 秒（默认 100；测试可 RETRY_SLEEP=1）
EOF
}
die() { echo "✗ $*" >&2; exit 1; }

# GitHub 间歇 502：网页 200 但 push/fetch/ls-remote 拒收，且成功也可能被误报失败——
# 重试 + 成功后由调用方另行核验（v1.24/v1.26 实纱）
gh_net() {  # gh_net <说明> <命令...>
  local desc="$1"; shift
  local i
  for i in $(seq 1 "$ATTEMPTS"); do
    if "$@"; then return 0; fi
    echo "  ⚠ $desc 第 $i/$ATTEMPTS 次失败，${SLEEP}s 后重试…" >&2
    sleep "$SLEEP"
  done
  die "$desc 重试 $ATTEMPTS 次仍失败"
}
ls_main() { gh_net "ls-remote origin $MAIN" git ls-remote origin "refs/heads/$MAIN" | cut -f1; }
fetch_main() {
  gh_net "fetch origin $MAIN" git fetch origin "$MAIN"
  git cat-file -e "origin/$MAIN^{commit}" 2>/dev/null || die "本地无 origin/$MAIN 提交对象（fetch 502 缓存旧值？重跑 fetch）"
}
# gh 不幂等命令（merge 已合并 PR / create 已存在 Release 会报错）：先查目标态，已达即视为成功
pr_merged() { [ "$(gh pr view "$1" --json state -q .state 2>/dev/null || echo '')" = "MERGED" ]; }
release_exists() { gh release view "v$1" --json tagName -q .tagName >/dev/null 2>&1; }

cmd_status() {
  echo "== 本地 =="; git status -sb | head -3
  echo "== 最近 tag =="; git describe --tags --abbrev=0 2>/dev/null || echo "（无）"
  echo "== origin/main =="; ls_main
  echo "== 最近 Release =="; gh release view --json tagName,publishedAt -q '.tagName + "  " + .publishedAt' 2>/dev/null || echo "（gh 不可用或无 Release）"
}

cmd_preflight() {
  local v="${1:?用法: release.sh preflight <version>}"
  local fail=0
  [ "$(git branch --show-current)" = "$DEV" ] || { echo "✗ 不在 $DEV 分支"; fail=1; }
  [ -z "$(git status --porcelain)" ] || { echo "✗ 工作区不干净"; fail=1; }
  # 上游同步核验必须基于真拉取（v1.26 实纱：fetch 502 后本地缓存旧值，落后远端也"同步"）
  gh_net "fetch origin $DEV" git fetch origin "$DEV"
  [ "$(git rev-parse HEAD)" = "$(git rev-parse origin/$DEV)" ] || { echo "✗ 本地 HEAD ≠ origin/$DEV（先 push 并确认 CI）"; fail=1; }
  # CI 绿（gh 不可用时降级为提醒，不硬卡）
  if command -v gh >/dev/null 2>&1; then
    local sha concl
    sha="$(git rev-parse HEAD)"
    concl="$(gh run list --branch "$DEV" --limit 5 --json headSha,conclusion \
      -q "[.[] | select(.headSha==\"$sha\")][0].conclusion" 2>/dev/null || echo '')"
    if [ "$concl" = "success" ]; then echo "  CI ✓ success @ ${sha:0:8}"
    else echo "✗ CI 状态非 success（$concl）——含 stack-smoke 起栈冒烟门，须全绿再发版"; fail=1; fi
  else
    echo "⚠ gh 不可用，跳过 CI 状态检查（人工确认 Actions 全绿）"
  fi
  # README 对齐（v1.34~v1.37 四版漏更教训）：版本徽章 + 「版本与路线」的当前版本行，目标版本号至少出现在 2 行
  local hits=0
  if grep -q "v$v" README.md; then hits="$(grep -c "v$v" README.md)"; fi
  if [ "$hits" -ge 2 ]; then echo "  README ✓ 含 v$v（$hits 处）"
  else echo "✗ README 未含 v$v（$hits 处 < 2：版本徽章 / 「版本与路线」当前版本行漏更？）"; fail=1; fi
  # tag 不存在
  gh_net "ls-remote tag v$v" git ls-remote origin "refs/tags/v$v" | grep -q . && { echo "✗ 远端已存在 tag v$v"; fail=1; }
  [ "$fail" = 0 ] && echo "预检 ✓ 全部通过" || die "预检未通过（见上）"
}

cmd_merge() {
  local pr="${1:?用法: release.sh merge <PR号>}"
  local old; old="$(ls_main)"
  if ! gh pr merge "$pr" --merge 2>/dev/null; then
    pr_merged "$pr" || { gh_net "merge PR #$pr" gh pr merge "$pr" --merge; }   # 假失败重试链
    pr_merged "$pr" || die "PR #$pr 未能确认 MERGED 状态"
  fi
  gh_net "fetch origin $MAIN" git fetch origin "$MAIN"
  local new; new="$(ls_main)"
  [ "$new" != "$old" ] || die "origin/$MAIN 未前进（$old）——merge 可能假成功，人工核对 PR #${pr}"
  git cat-file -e "$new^{commit}" 2>/dev/null || fetch_main
  echo "merge ✓ origin/$MAIN = $new（PR #$pr）"
  echo "$new" > .release-merge-sha   # tag 阶段锚定核验用；backfill 成功后清理
}

cmd_tag() {
  local v="${1:?用法: release.sh tag <version>}"
  fetch_main
  local sha; sha="$(ls_main)"
  # v1.26 实纱：fetch 502 后本地缓存旧 origin/main，tag 打到旧 merge——以远端实时值为锚，
  # 且与 merge 步骤留痕的 SHA 对得上（merge→tag 之间 main 被推进则拒绝）
  if [ -f .release-merge-sha ]; then
    local recorded; recorded="$(cat .release-merge-sha)"
    [ "$sha" = "$recorded" ] || die "origin/$MAIN($sha) ≠ merge 留痕($recorded)——中间有新合入，先人工核对再删 .release-merge-sha 重跑"
  fi
  git cat-file -e "$sha^{commit}" 2>/dev/null || die "merge 提交对象不在本地，再跑一次或先 fetch"
  git rev-parse -q --verify "refs/tags/v$v" >/dev/null && die "本地已存在 tag v$v"
  gh_net "ls-remote tag v$v" git ls-remote origin "refs/tags/v$v" | grep -q . && die "远端已存在 tag v$v"
  git tag "v$v" "$sha"
  gh_net "push tag v$v" git push origin "refs/tags/v$v"
  local remote_tag; remote_tag="$(ls-remote_tag "$v")"
  [ "$remote_tag" = "$sha" ] || die "ls-remote 双确认失败：远端 tag=$remote_tag ≠ 预期 merge=$sha"
  echo "tag ✓ v$v → $sha（远端双确认一致）"
}
ls-remote_tag() { gh_net "ls-remote tag v$1" git ls-remote origin "refs/tags/v$1" | cut -f1; }

cmd_release() {
  local v="${1:?用法: release.sh release <version> [notes.md]}"
  local notes_args=(--title "v$v")
  if [ -n "${2:-}" ]; then
    [ -f "$2" ] || die "notes 文件不存在: $2"
    notes_args+=(--notes-file "$2")
  else
    notes_args+=(--generate-notes)
  fi
  if ! gh release create "v$v" "${notes_args[@]}" 2>/dev/null; then
    release_exists "$v" || { gh_net "create release v$v" gh release create "v$v" "${notes_args[@]}"; }
    release_exists "$v" || die "Release v$v 未能确认存在"
  fi
  echo "release ✓ v$v 已发布（重要回归警示须写入 notes 文件）"
}

cmd_backfill() {
  fetch_main
  git checkout "$DEV"
  if git merge --ff-only "origin/$MAIN"; then
    gh_net "push $DEV 回灌" git push origin "$DEV"
    rm -f .release-merge-sha
    echo "backfill ✓ $DEV = $(git rev-parse --short HEAD) = origin/$MAIN"
  else
    echo "✗ --ff-only 失败：$DEV 与 origin/$MAIN 分叉——人工核对（勿盲目 reset）"; exit 1
  fi
}

case "${1:-help}" in
  status)    shift; cmd_status "$@" ;;
  preflight) shift; cmd_preflight "$@" ;;
  merge)     shift; cmd_merge "$@" ;;
  tag)       shift; cmd_tag "$@" ;;
  release)   shift; cmd_release "$@" ;;
  backfill)  shift; cmd_backfill "$@" ;;
  -h|--help|help) usage ;;
  *) usage >&2; echo "未知子命令: $1" >&2; exit 2 ;;
esac
