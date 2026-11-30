name: 审查发现（audit finding）
description: 只读审查登记的缺陷/契约问题——按严重度分级，附文件:行号与代码证据
title: "[审查][P?] 一句话标题"
labels: []
body:
  - type: dropdown
    id: severity
    attributes:
      label: 严重度
      options:
        - "P0（阻塞：崩溃/数据不可逆/越权成功）"
        - "P1（高：功能不可用/必现错误）"
        - "P2（中：条件触发的错误/防御缺失）"
        - "P3（低：一致性/提示/整洁度）"
    validations:
      required: true
  - type: dropdown
    id: layer
    attributes:
      label: 层
      options:
        - 后端
        - 前端
        - 前后端契约（各自对、拼起来错）
        - 脚本/部署
        - 文档
    validations:
      required: true
  - type: textarea
    id: location
    attributes:
      label: 定位
      placeholder: |
        文件路径:行号（多处逐行列）
    validations:
      required: true
  - type: textarea
    id: evidence
    attributes:
      label: 证据（实测/运行库确认优先）
      placeholder: 复现步骤、实测结果、代码片段——未经实测的推测要标注「未复核」
    validations:
      required: true
  - type: textarea
    id: suggestion
    attributes:
      label: 修复建议与批次归属（可选）
      placeholder: 建议批次（小改/中改/按已定方向）与方向；判停要写明判停理由与重启条件
