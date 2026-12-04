#!/usr/bin/env bash
# OpenForge PLM 一键开发环境启动（Git Bash / Linux / macOS）
# 真实环境冒烟经验：16GB 宿主机需小内存参数 + 串行启动，避免 JVM 峰值叠加崩溃
# 用法：./scripts/dev-up.sh                    # 全部 11 服务
#       PROFILE=core ./scripts/dev-up.sh       # 预设子集（见下）——机器吃紧时优先
#       SERVICES="auth metadata gateway" ...   # 自定义子集
#       SKIP_BUILD=1 ...                       # 强制复用现有 jar（默认已按源码新旧自动判断）
#       CDS=0 ...                              # 关闭 AppCDS 类共享（默认开；首次启动自动训练）
#       START_PARALLEL=1 ...                   # 服务启动并发度（默认 2；auth 恒先行、gateway 恒收尾）
set -e
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
export JAVA_HOME="${JAVA_HOME:-$(dirname "$(dirname "$(readlink -f "$(which java)")")")}"
# 小内存画像（性能画像 §2.1）：SerialGC（每服务省 G1 线程/卡表原生开销 50~150MB）+
# 512k 线程栈（默认 1MB × 每服务数十线程）+ 元空间/代码缓存/直接内存显式上限
JVM_OPTS="-Xms48m -Xmx160m -Xss512k -XX:MaxMetaspaceSize=200m -XX:ReservedCodeCacheSize=48m -XX:MaxDirectMemorySize=64m -XX:+UseSerialGC -XX:TieredStopAtLevel=1"
# dev 收紧线程/连接池（yml 已环境变量化，默认值不变；11×2=22 PG 连接，单人开发足够）
export TOMCAT_MAX_THREADS="${TOMCAT_MAX_THREADS:-10}" TOMCAT_MIN_SPARE="${TOMCAT_MIN_SPARE:-2}"
# 集成编排器开发态默认：白名单放行本机（冒烟自测目标），生产环境不注入此变量 = 全拒语义
export OPENFORGE_CONNECTOR_EGRESS_WHITELIST="${OPENFORGE_CONNECTOR_EGRESS_WHITELIST:-localhost,127.0.0.1}"
export OPENFORGE_CONNECTOR_EGRESS_ALLOW_PRIVATE="${OPENFORGE_CONNECTOR_EGRESS_ALLOW_PRIVATE:-true}"
# 凭据加密主密钥：固定开发默认（32 字节 base64）保证重启后 dev 库凭据仍可解密；
# 生产必须显式注入 OPENFORGE_CONNECTOR_MASTER_KEY（prod compose 不给默认值，未配置=凭据功能拒绝）
export OPENFORGE_CONNECTOR_MASTER_KEY="${OPENFORGE_CONNECTOR_MASTER_KEY:-b3BlbmZvcmdlLWRldi1tYXN0ZXIta2V5LTAxMjM0NTY=}"
# 连接池：full 形态各服务独立小池（回环跨进程、不共享池），11×2=22 PG 连接单人开发足够。
# mono 形态默认对齐 yml 默认值与 CI（8）：单进程内「变更事务 T1 → 回环启动流程 T2 → T2 提交后的
# 通知回环 T3」需 3 条连接同时在场，池=2 时发起变更单必现 10s 超时，且变更单回滚而流程实例已提交
# （孤儿待办）——判停观察 #138；2026-12-04 e2e 在探针重启后的默认池栈上实锤 6/6 复现
if [ "${PROFILE:-full}" = "mono" ]; then DEFAULT_POOL=8; else DEFAULT_POOL=2; fi
export HIKARI_MAX_POOL="${HIKARI_MAX_POOL:-$DEFAULT_POOL}" HIKARI_MIN_IDLE="${HIKARI_MIN_IDLE:-1}"

echo "=== [1/4] 基础依赖 (PostgreSQL；Redis/MinIO 为 extras 可选) ==="
docker compose -f "$ROOT/docker-compose.yml" up -d
# EXTRAS=1 附加 MinIO（对象存储灰度：OPENFORGE_*_STORAGE=minio 切换用；Redis 仍为零代码预留位）
# 等 PG 真正就绪再继续（省掉服务首个 60s 健康等待窗的浪费）
for i in $(seq 1 30); do
  docker exec openforge-pg pg_isready -U openforge >/dev/null 2>&1 && break
  [ "$i" = 30 ] && echo "  警告: PostgreSQL 60s 未就绪，服务启动可能失败"
  sleep 2
done
if [ "${EXTRAS:-0}" = "1" ]; then
  echo "=== [extras] 启动 MinIO + 桶初始化（openforge-doc/openforge-drawing） ==="
  docker compose -f "$ROOT/docker-compose.yml" --profile extras up -d minio minio-init
  for i in $(seq 1 30); do
    docker exec openforge-minio sh -c 'command -v mc >/dev/null && mc ready local >/dev/null 2>&1' 2>/dev/null && break
    curl -sf -m 2 http://localhost:9000/minio/health/live >/dev/null 2>&1 && break
    [ "$i" = 30 ] && echo "  警告: MinIO 60s 未就绪"
    sleep 2
  done
fi
# MinIO 对象存储连接参数（storage=minio 切换用；默认本机 extras MinIO + dev 凭据，
# 与 docker-compose.yml minio 服务一致；生产走 .env 见 docker-compose.prod.yml x-java-env）
export OPENFORGE_DOC_MINIO_ENDPOINT="${OPENFORGE_DOC_MINIO_ENDPOINT:-http://localhost:9000}"
export OPENFORGE_DOC_MINIO_ACCESS_KEY="${OPENFORGE_DOC_MINIO_ACCESS_KEY:-openforge}"
export OPENFORGE_DOC_MINIO_SECRET_KEY="${OPENFORGE_DOC_MINIO_SECRET_KEY:-openforge123}"
export OPENFORGE_DRAWING_MINIO_ENDPOINT="${OPENFORGE_DRAWING_MINIO_ENDPOINT:-http://localhost:9000}"
export OPENFORGE_DRAWING_MINIO_ACCESS_KEY="${OPENFORGE_DRAWING_MINIO_ACCESS_KEY:-openforge}"
export OPENFORGE_DRAWING_MINIO_SECRET_KEY="${OPENFORGE_DRAWING_MINIO_SECRET_KEY:-openforge123}"

# F1 尾：Nacos 服务发现（可选，NACOS=1 启用）——A4 模块注册表的演进实现，
# 开启后服务注册到 Nacos（模块路由/启停语义仍由 sys_module 注册表承载）
if [ "${NACOS:-0}" = "1" ]; then
  echo "=== [Nacos] 启动注册中心（standalone） ==="
  docker compose -f "$ROOT/docker-compose.yml" --profile nacos up -d nacos
  export NACOS_ENABLED=true NACOS_ADDR=localhost:8848
  export NACOS_CONFIG_ENABLED=true   # B1：配置中心随 NACOS=1 一并启用（openforge-<svc>.yml 远程覆盖本地）
else
  # Nacos 关闭时清空 config import：optional:nacos: 即使 enabled=false 也会激活
  # NacosConfigDataLoader（每服务 ~1s+ 无效连接尝试，CI 实证），blank = 完全跳过
  export NACOS_CONFIG_IMPORT=""
fi

# 知识库向量存储（2026-11-29 五域审查）：dev 栈与生产同形态落 pgvector——dev PG 镜像（pgvector/pgvector:pg16）
# 内置 vector 扩展。此前两种形态都落默认的内存实现，重启后存量条目语义检索失效。
# 数据库无 vector 扩展时显式 KNOWLEDGE_VECTOR_STORE=memory 启动。
export KNOWLEDGE_VECTOR_STORE="${KNOWLEDGE_VECTOR_STORE:-pgvector}"

# v1.23 事件总线可选开关：EVENT_BUS=1 启动 RocketMQ 并开启事件总线
# （站内通知走 MQ 消费组通道——B2 预留的 notify 组；同时 drawing→change 联动切事件驱动）。
# 默认关闭：通知走 auth HTTP 回退通道全功能可用，省内存。发版验证（R20）须跑一轮 EVENT_BUS=1。
if [ "${EVENT_BUS:-0}" = "1" ]; then
  echo "=== [事件总线] 启动 RocketMQ（rocketmq profile） ==="
  docker compose -f "$ROOT/docker-compose.yml" --profile rocketmq up -d
  export OPENFORGE_EVENT_ENABLED=true
  # 等 broker 就绪并注册到 namesrv（约 10~30s）：producer 首发失败会走 outbox 重试，
  # 不等待也能最终一致，但等齐可让冒烟/探针首查即中
  for i in $(seq 1 30); do
    if docker exec openforge-mq-broker bash -c "echo > /dev/tcp/localhost/10911" 2>/dev/null        && docker exec openforge-mq-namesrv sh mqadmin clusterList -n localhost:9876 2>/dev/null | grep -q "broker-a"; then
      echo "  broker 就绪并已注册（第 ${i} 次探测）"
      break
    fi
    [ "$i" = 30 ] && echo "  警告: broker 60s 未就绪，事件管道可能延迟（outbox 会补发）"
    sleep 2
  done
else
  export OPENFORGE_EVENT_ENABLED="${OPENFORGE_EVENT_ENABLED:-false}"
fi

echo "=== [2/4] 构建后端（需先停止运行中的服务，否则 jar 被锁） ==="
# SKIP_BUILD=1 强制跳过；默认按源码新旧自动判断——无改动时省 1~2 分钟与构建内存峰值
# （多模块构建峰值曾是闪退直接诱因之一：MAVEN_OPTS 限 512m）
export MAVEN_OPTS="${MAVEN_OPTS:--Xmx512m -XX:+UseSerialGC}"
MARKER_JAR="$ROOT/backend/openforge-gateway/target/openforge-gateway-0.1.0-SNAPSHOT-exec.jar"
# yml/迁移 SQL 也计入（子代理实纱：仅改 yml/迁移时复用旧 jar——新配置缺口静默上线）
# 参照 jar 不存在时（干净检出/CI）find -newer 会报错，set -e 下赋值失败即静默退出——先判存在
STALE_SRC=""
if [ -f "$MARKER_JAR" ]; then
  STALE_SRC="$(find "$ROOT/backend" \( -name '*.java' -o -name 'pom.xml' -o -name '*.yml' -o -path '*db/migration*' \) -newer "$MARKER_JAR" -print -quit 2>/dev/null || true)"
fi
# 构建护栏（v1.20.0 实纱教训）：栈在跑时重打包与运行中 JVM 争内存（宿主机 OOM 闪退），
# Windows 上还会因 jar 替换击落在跑服务——检测到任一服务健康即跳过构建并提示
STACK_RUNNING=""
for p in 8081 8082 8083 8084 8085 8086 8087 8088 8094 8095 8090; do
  if curl -s -m 1 "http://localhost:$p/actuator/health" 2>/dev/null | grep -q UP; then STACK_RUNNING=1; break; fi
done
if [ "${SKIP_BUILD:-0}" = "1" ]; then
  echo "  SKIP_BUILD=1：复用现有 target jar"
elif [ -n "$STACK_RUNNING" ]; then
  echo "  警告：检测到运行中的服务，已跳过构建（构建与服务不同时进行）。如需重建：先 dev-down 再 dev-up"
elif [ ! -f "$MARKER_JAR" ] || [ -n "$STALE_SRC" ]; then
  echo "  源码有更新（${STALE_SRC#$ROOT/}），重新打包…"
  (cd "$ROOT/backend" && mvn -B -ntp -q package -DskipTests)
else
  echo "  源码未变，复用现有 jar（SKIP_BUILD=1 可强制）"
fi

echo "=== [3/4] 启动 Java 服务（auth 先行 → 业务服务 ${START_PARALLEL:-2} 并发 → gateway 收尾） ==="
# 依赖顺序：auth(取号/权限/模块注册中心) → 业务服务 → gateway(路由表就绪后启动最稳)
# PROFILE 预设（机器吃紧时的瘦身入口，A4 模块注册：不启动的服务不注册/不路由）：
#   core = auth gateway metadata doc workflow  （主链路：登录/动态建模/文档/审批）
#   lite = auth gateway                        （前端联调骨架）
#   mono = mono gateway                        （mono 单进程聚合 10 模块 + 网关，见 docs/OpenForge-mono单进程设计.md）
#   full = 全部 11 服务（默认）；SERVICES 显式指定时优先于 PROFILE
declare -A PORTS=(
  [auth]=8081 [material]=8082 [doc]=8083 [workflow]=8084
  [change]=8085 [knowledge]=8086 [project]=8087 [metadata]=8088 [gateway]=8080
  [connector]=8094
  [drawing]=8095
  [mono]=8090
)
SVC_ORDER="auth material doc workflow change knowledge project metadata connector drawing gateway"
case "${PROFILE:-full}" in
  core) PRESET="auth metadata doc workflow gateway" ;;
  lite) PRESET="auth gateway" ;;
  mono) PRESET="mono gateway" ;;
  *)    PRESET="$SVC_ORDER" ;;
esac
SVC_LIST=${SERVICES:-$PRESET}
# mono 模式：gateway 路由/注册中心拉取指向 mono(:8090)；其余 10 服务不启动
if [ "${PROFILE:-full}" = "mono" ]; then
  export AUTH_SERVICE_URI="${AUTH_SERVICE_URI:-http://localhost:8090}"
fi
for svc in $SVC_LIST; do
  [ -z "${PORTS[$svc]}" ] && { echo "未知服务: $svc（可选: $SVC_ORDER）"; exit 1; }
done

# AppCDS（Boot 3.3 标准路径，性能画像 §8）：fat jar 的类经 LaunchedClassLoader 装载不入档，
# 须先 -Djarmode=tools 解包到系统类路径 → onRefresh 训练跑（需 PG，本脚本时序已就绪）→
# SharedArchiveFile 启动。任何一步失败静默降级为普通启动（失败模式=现状，无新增风险）。
# 重建 jar 后（比解包目录新）自动重解包重训；解包产物在 target/cds/（mvn clean 会清掉）。
run_one() {
  local svc=$1
  local jar_dir="$ROOT/backend/openforge-$svc/target"
  local jar="$jar_dir/openforge-$svc-0.1.0-SNAPSHOT-exec.jar"
  local cds_dir="$jar_dir/cds"
  local run_jar=$jar
  local share=()   # 数组携带 CDS 参数：路径可能含空格（如 Windows 项目目录），标量会被分词拆裂
  # CDS（AppCDS）默认仅 gateway 开启：业务服务 A/B 校准收益仅 ~2-4%（画像 §8.3），
  # 而每服务的 onRefresh 训练跑会在启动期瞬时多拉一个全量 JVM（11 服务并发训练 =
  # 峰值 +10 JVM——低内存宿主机启动期 OOM 闪退主因之一，v1.20.0 实纱）。
  # CDS=1 强制全服务开启（旧行为）；CDS=0 全关；默认（gw/未设）仅 gateway。
  cds_enabled=0
  case "${CDS:-gw}" in
    1) cds_enabled=1 ;;
    0) cds_enabled=0 ;;
    *) [ "$svc" = "gateway" ] && cds_enabled=1 ;;
  esac
  if [ "$cds_enabled" = "1" ]; then
    if [ ! -f "$cds_dir/.extracted" ] || [ "$jar" -nt "$cds_dir/.extracted" ]; then
      rm -rf "$cds_dir"
      (cd "$jar_dir" && "$JAVA_HOME/bin/java" -Djarmode=tools \
        -jar openforge-$svc-0.1.0-SNAPSHOT-exec.jar extract --destination cds >/dev/null 2>&1) \
        && touch "$cds_dir/.extracted" || rm -rf "$cds_dir"
    fi
    if [ -f "$cds_dir/.extracted" ]; then
      run_jar="$cds_dir/openforge-$svc-0.1.0-SNAPSHOT-exec.jar"
      local jsa="$cds_dir/app.jsa"
      if [ ! -f "$jsa" ]; then
        java $JVM_OPTS -XX:ArchiveClassesAtExit="$jsa" -Dspring.context.exit=onRefresh \
          -jar "$run_jar" >> "/tmp/openforge-$svc.log" 2>&1 || rm -f "$jsa"
      fi
      [ -f "$jsa" ] && share=(-XX:SharedArchiveFile="$jsa")
    fi
  fi
  nohup java $JVM_OPTS "${share[@]}" -jar "$run_jar" > "/tmp/openforge-$svc.log" 2>&1 &
  echo $! > "/tmp/openforge-$svc.pid"   # dev-down 按 pid 停（跨平台；ps 列位在 Linux/macOS/Git Bash 不一致实纱）
}

wait_health() {
  local svc=$1 port=$2
  for i in $(seq 1 45); do
    sleep 2
    if curl -s -m 2 "http://localhost:$port/actuator/health" 2>/dev/null | grep -q UP; then
      echo "  $svc (:$port) UP"; return 0
    fi
  done
  echo "  $svc (:$port) 未在 90s 内就绪，查看 /tmp/openforge-$svc.log"
  return 0
}

# auth 恒先行（模块注册中心/权限/取号依赖）；gateway 恒收尾（路由表拉取最稳）
FIRST=$(echo "$SVC_LIST" | tr ' ' '\n' | head -1)
LAST=$(echo "$SVC_LIST" | tr ' ' '\n' | tail -1)
MIDDLE=$(echo "$SVC_LIST" | tr ' ' '\n' | sed '1d;$d' | tr '\n' ' ')
[ -n "$FIRST" ] && { run_one "$FIRST"; wait_health "$FIRST" "${PORTS[$FIRST]}"; }

PAR="${START_PARALLEL:-2}"
batch=()
for svc in $MIDDLE; do
  run_one "$svc"; batch+=("$svc")
  if [ "${#batch[@]}" -ge "$PAR" ]; then
    for b in "${batch[@]}"; do wait_health "$b" "${PORTS[$b]}"; done
    batch=()
  fi
done
for b in "${batch[@]}"; do wait_health "$b" "${PORTS[$b]}"; done
if [ "$LAST" != "$FIRST" ]; then
  run_one "$LAST"; wait_health "$LAST" "${PORTS[$LAST]}"
fi

echo "=== [4/4] 可选服务（手动执行） ==="
echo "  AI:   cd ai && pip install -r requirements.txt && python -m uvicorn gateway.main:app --port 8001"
if [ "${PROFILE:-full}" = "mono" ]; then
  echo "        （mono 模式 AI 网关需指向 mono: OPENFORGE_AUTH_BASE_URL=http://localhost:8090）"
fi
echo "  前端: cd frontend && npm install && npm run dev   (http://localhost:5173)"
echo ""
if [ "${PROFILE:-full}" = "mono" ]; then
  echo "完成。管理员账号 admin 的初始密码：默认 smoke-test-2026（可用环境变量 ADMIN_INITIAL_PASSWORD 单独设置），首登强制改密；自助注册默认关闭。"
else
  echo "完成。管理员账号 admin 的初始密码：默认 smoke-test-2026（可用环境变量 ADMIN_INITIAL_PASSWORD 单独设置），首登强制改密；自助注册默认关闭。"
fi
