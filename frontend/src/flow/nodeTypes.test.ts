import { describe, expect, it } from 'vitest'
import { behaviorOf } from './nodeTypes'
import type { FlowDef } from './flowModel'

/**
 * 节点类型注册表——新增节点的缺省属性（编排画布 e2e 首跑实纱回钉，2026-12-06）：
 * 编排步骤的显示名缺省取 key（保存回填时 chainToFlow 以 key 作名称，新增即对齐——此前新增节点
 * 一律显示「步骤」，多个步骤无从区分）；工作流节点沿用类型名，不带显示名。
 */
describe('节点类型注册表', () => {
  const def: FlowDef = { nodes: [{ id: '__end', type: 'END' }], edges: [] }

  it('新增编排步骤以 key 作显示名', () => {
    expect(behaviorOf('STEP').defaults?.(def, 's2')).toMatchObject({ name: 's2', stepType: 'HTTP_REST' })
  })

  it('工作流节点不带显示名（画布显示类型名）', () => {
    expect(behaviorOf('APPROVAL').defaults?.(def, 'a1')).not.toHaveProperty('name')
    expect(behaviorOf('CONDITION').defaults?.(def, 'c1')).not.toHaveProperty('name')
  })
})
