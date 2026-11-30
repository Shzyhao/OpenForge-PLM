#!/usr/bin/env bash
# 同步点交叉检查（「改一处要动五处」工具化——实纱：新连接器类型四处漏一处报同一句
# 「不支持的连接器类型」；权限注解加了但种子没配=全角色 2004；事件扩映射漏同步 subscribe()
# 清单=doc.released 静默丢失。漏配的共同点是消息相同、难定位，故交给脚本。）
# 实现说明：检查逻辑为纯 Python 文件遍历（2026-11-30 实纱：subprocess shell=True 在 Windows
# 走 cmd.exe，grep/tr 静默空输出造成全量假阴性——「零命中先用宽松模式自检」再现）。
#
# 用法：./scripts/check-syncpoints.sh [--strict]   # --strict 时 WARN 也算失败（CI 可挂）
# 检查面：
#   1) 权限码三方对齐：@RequirePermission 码 / Flyway 种子码 / 前端 hasPerm 码
#      ——注解或前端有、种子无 = ✗（上线即 2004）；种子有、两处都无 = ⚠（menu:* 类属正常）
#   2) 连接器类型同步点：SUPPORTED_TYPES 每个类型须有 parseSpec 分发（ConnectorRuntime）
#      与实现面引用；TYPE_ 常量须全部入 SUPPORTED_TYPES
#   3) 事件主题盘点：全仓 emit 主题 vs 消费者订阅面（只告警——消息触发连接器的动态订阅属合法未订）
#   4) 服务注册点：每个可运行模块须有 repackage、dev-up 端口表、prometheus job（库模块跳过）
set -u
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
STRICT=0; [ "${1:-}" = "--strict" ] && STRICT=1
PY="$(command -v python || command -v python3 || true)"
[ -n "$PY" ] || { echo "需要 python"; exit 2; }
# 输出含 ✓✗⚠，Windows 默认 GBK 管道编码会 UnicodeEncodeError 崩溃（2026-11-30 审查实测）——强制 UTF-8
export PYTHONUTF8=1 PYTHONIOENCODING=utf-8

"$PY" - "$ROOT" "$STRICT" <<'PYEOF'
import os, re, sys

root = sys.argv[1]
strict = sys.argv[2] == '1'
backend = os.path.join(root, 'backend')
fail = 0
warn = 0

def read(p):
    with open(p, encoding='utf-8', errors='replace') as f:
        return f.read()

def walk(base, exts):
    out = []
    for dirpath, _, files in os.walk(base):
        for fn in files:
            if fn.endswith(exts):
                out.append(os.path.join(dirpath, fn))
    return out

def balanced(src, start):
    """src[start] == '(' → 返回配对括号内内容（无嵌套容错：计数法）"""
    depth = 0
    for i in range(start, min(start + 500, len(src))):
        if src[i] == '(':
            depth += 1
        elif src[i] == ')':
            depth -= 1
            if depth == 0:
                return src[start + 1:i]
    return ''

def report(ok_items, warn_items, fail_items):
    global fail, warn
    for m in fail_items:
        print(f"  ✗ {m}"); fail += 1
    for m in warn_items:
        print(f"  ⚠ {m}"); warn += 1
    for m in ok_items:
        print(f"  ✓ {m}")

print("=== [1/4] 权限码三方对齐（注解 / 种子 / 前端） ===")
CODE = r'[a-z][a-z_]*:[a-z_:]+'
ann_codes, seed_codes, fe_codes = set(), set(), set()
for p in walk(backend, '.java'):
    t = read(p)
    for m in re.finditer(r'@RequirePermission\s*\(', t):
        blob = balanced(t, m.end() - 1)
        ann_codes |= set(re.findall(r'"(%s)"' % CODE, blob))
for p in walk(backend, '.sql'):
    seed_codes |= set(re.findall(r"'(%s)'" % CODE, read(p)))
for p in walk(os.path.join(root, 'frontend', 'src'), ('.ts', '.tsx')):
    fe_codes |= set(re.findall(r"hasPerm\(\s*['\"](%s)['\"]" % CODE, read(p)))
f1, w1, o1 = [], [], []
for c in sorted((ann_codes | fe_codes) - seed_codes):
    src = '注解' if c in ann_codes else '前端'
    src += '+注解' if c in ann_codes and c in fe_codes else ''
    f1.append(f"权限码 {c} 在{src}有使用，但 V*.sql 种子无——上线即 2004")
for c in sorted(seed_codes - ann_codes - fe_codes):
    if not c.startswith('menu:'):
        w1.append(f"种子码 {c} 后端注解与前端门控均未见（可能经动态对象/内部面使用，人工确认）")
if not f1:
    o1.append(f"注解 {len(ann_codes)} 码 / 前端 {len(fe_codes)} 码全部有种子（种子共 {len(seed_codes)} 码）")
report(o1, w1, f1)

print("=== [2/4] 连接器类型同步点（SUPPORTED_TYPES / parseSpec 分发 / 实现面） ===")
specs_path = os.path.join(backend, 'openforge-connector', 'src', 'main', 'java', 'com',
                          'openforge', 'connector', 'spec', 'ConnectorSpecs.java')
runtime_path = os.path.join(backend, 'openforge-connector', 'src', 'main', 'java', 'com',
                            'openforge', 'connector', 'service', 'ConnectorRuntime.java')
specs, runtime = read(specs_path), read(runtime_path)
consts = dict(re.findall(r'TYPE_([A-Z_]+)\s*=\s*"([A-Z_]+)"', specs))
# 起点精确指向 Set.of( 的 '('（2026-11-30 审查：少一个字符会落到 'Set'，靠括号计数碰巧兜住）
so = specs.find('SUPPORTED_TYPES = Set.of(')
supported_blob = balanced(specs, so + len('SUPPORTED_TYPES = Set.of')) if so >= 0 else ''
in_supported = set(re.findall(r'TYPE_([A-Z_]+)', supported_blob))
f2, w2, o2 = [], [], []
for name, val in consts.items():
    if name not in in_supported:
        f2.append(f"TYPE_{name}({val}) 已定义但未入 SUPPORTED_TYPES（死类型，建模层将拒绝）")
        continue
    refs = []   # 除定义文件外的实现面引用（排除测试码）
    for p in walk(os.path.join(backend, 'openforge-connector'), '.java'):
        if p in (specs_path, runtime_path) or os.sep + 'test' + os.sep in p:
            continue
        t = read(p)
        if f'TYPE_{name}' in t or f'"{val}"' in t:
            refs.append(os.path.relpath(p, backend))
    # parseSpec 分发证据：case 分支或 equals 判定（整文件裸子串会把注释/文案误判为分发）
    if not re.search(rf'case ConnectorSpecs\.TYPE_{name}\b|TYPE_{name}\.equals\(', runtime):
        f2.append(f"连接器类型 {val} 无 parseSpec 分发（ConnectorRuntime 的 case/equals）——报同句『不支持的连接器类型』")
    elif not refs:
        w2.append(f"连接器类型 {val} 有分发但无实现面引用（spi/凭据/执行网关均未出现）——人工确认")
    else:
        o2.append(f"{val}: validateSpec + parseSpec + {len(refs)} 处实现面（{os.path.basename(refs[0])} 等）")
report(o2, w2, f2)

print("=== [3/4] 事件主题盘点（emit 面 vs 消费订阅面，只告警不卡门） ===")
emitted, subscribed, groups = set(), set(), set()
for p in walk(backend, '.java'):
    t = read(p)
    if os.sep + 'test' + os.sep in p:   # 测试码的占位主题（openforge-unknown）不入盘点
        continue
    emitted |= set(re.findall(r'"(openforge-[a-z]+)"', t))
    for m in re.finditer(r'List\.of\(([^)]*)\)', t):   # TOPICS 清单式订阅
        subscribed |= set(re.findall(r'"(openforge-[a-z]+)"', m.group(1)))
    subscribed |= set(re.findall(r'\.subscribe\(\s*"(openforge-[a-z]+)"', t))   # 直调式订阅
    groups |= set(re.findall(r'DefaultMQPushConsumer\(\s*"(openforge-[a-z]+)"', t))  # 消费组名（非主题）
    groups |= set(re.findall(r'mapper,\s*"(openforge-[a-z]+)"', t))                  # super(jdbc, mapper, "组名")
w3, o3 = [], []
for t in sorted(emitted - subscribed - groups):
    w3.append(f"主题 {t} 有 emit 引用但无消费者订阅——确认是否有下游需求（TTL/回退兜底的广播类事件可判停；已登记仓库 Issues）")
for t in sorted(subscribed - emitted):
    w3.append(f"主题 {t} 被订阅但全仓无 emit 引用——确认是否历史遗留")
if not w3:
    o3.append(f"emit {len(emitted)} 主题与订阅面一致")
report(o3, w3, [])

print("=== [4/4] 服务注册点（repackage / dev-up 端口表 / prometheus job） ===")
devup = read(os.path.join(root, 'scripts', 'dev-up.sh'))
prom = read(os.path.join(root, 'monitoring', 'prometheus.yml'))
w4, o4 = [], []
for d in sorted(os.listdir(backend)):
    full = os.path.join(backend, d)
    if not os.path.isdir(full) or not d.startswith('openforge-'):
        continue
    if d in ('openforge-common',) or d.startswith('openforge-starter-'):
        continue
    svc = d[len('openforge-'):]
    if not walk(full, 'Application.java') and not any(
            f.endswith('Application.java') for f in walk(full, '.java')):
        print(f"  - {d}: 库模块（无 Application），跳过")
        continue
    miss = []
    if 'spring-boot-maven-plugin' not in read(os.path.join(full, 'pom.xml')):
        miss.append('pom 无 spring-boot-maven-plugin（repackage）')
    if f'[{svc}]=' not in devup.replace(' ', ''):
        miss.append(f'dev-up 端口表缺 [{svc}]=')
    if f'job_name: openforge-{svc}' not in prom:
        miss.append(f'prometheus 缺 job openforge-{svc}')
    if miss:
        for m in miss:
            w4.append(f"{d}: {m}")
    else:
        o4.append(d)
report(o4, w4, [])

print("")
if fail:
    print(f"✗ 硬失败 {fail} 项"); sys.exit(1)
if warn:
    print(f"⚠ 全过，含 {warn} 项告警{'（--strict 判失败）' if strict else ''}")
    sys.exit(1 if strict else 0)
print("✓ 同步点全对齐")
PYEOF
