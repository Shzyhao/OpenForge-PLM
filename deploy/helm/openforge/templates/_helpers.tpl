{{/* 服务通用标签 */}}
{{- define "openforge.labels" -}}
app.kubernetes.io/name: {{ .name }}
app.kubernetes.io/part-of: openforge
app.kubernetes.io/version: {{ $.Chart.AppVersion | quote }}
{{- end -}}

{{/* 后端 Deployment 通用环境变量（数据库/网关地址/信任链/模块注册地址） */}}
{{- define "openforge.javaEnv" -}}
- name: PG_HOST
  value: {{ $.Values.global.postgres.host | quote }}
- name: PG_PORT
  value: {{ $.Values.global.postgres.port | quote }}
- name: PG_DB
  value: {{ $.Values.global.postgres.database | quote }}
- name: PG_USER
  value: {{ $.Values.global.postgres.user | quote }}
- name: PG_PASSWORD
  value: {{ $.Values.global.postgres.password | quote }}
- name: AUTH_SERVICE_URI
  value: http://auth:8081
- name: INTERNAL_TOKEN
  value: {{ $.Values.global.internalToken | quote }}
- name: JWT_SECRET
  value: {{ $.Values.global.jwtSecret | quote }}
- name: ADMIN_INITIAL_PASSWORD
  value: {{ $.Values.global.adminInitialPassword | quote }}
- name: KNOWLEDGE_VECTOR_STORE
  value: {{ $.Values.global.knowledgeVectorStore | default "pgvector" | quote }}
- name: KNOWLEDGE_EMBED_CHUNK_SIZE
  value: {{ $.Values.global.knowledgeEmbedChunkSize | default 800 | quote }}
- name: KNOWLEDGE_EMBED_CHUNK_OVERLAP
  value: {{ $.Values.global.knowledgeEmbedChunkOverlap | default 80 | quote }}
- name: KNOWLEDGE_EMBED_MAX_CHUNKS
  value: {{ $.Values.global.knowledgeEmbedMaxChunks | default 32 | quote }}
- name: KNOWLEDGE_EMBED_CALL_BUDGET_SECONDS
  value: {{ $.Values.global.knowledgeEmbedCallBudgetSeconds | default 60 | quote }}
- name: KNOWLEDGE_EMBED_BATCH_SIZE
  value: {{ $.Values.global.knowledgeEmbedBatchSize | default 32 | quote }}
{{- if eq .name "knowledge" }}
- name: OPENFORGE_LLM_BASE_URL
  value: {{ $.Values.aiGateway.llm.baseUrl | quote }}
- name: OPENFORGE_LLM_API_KEY
  value: {{ $.Values.aiGateway.llm.apiKey | quote }}
- name: OPENFORGE_LLM_EMBEDDING_MODEL
  value: {{ $.Values.aiGateway.llm.embeddingModel | default "embedding-3" | quote }}
{{- end }}
- name: NACOS_ENABLED
  value: {{ $.Values.global.nacos.enabled | quote }}
- name: NACOS_ADDR
  value: {{ $.Values.global.nacos.addr | quote }}
- name: MODULE_SERVICE_URI
  value: {{ printf "http://%s:%v" .name .port | quote }}
{{- end -}}
