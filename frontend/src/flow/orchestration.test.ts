import { describe, expect, it } from 'vitest'
import { chainFlowWithLayout, chainToFlow, flowToChain } from './orchestration'
import type { FlowDef } from './flowModel'

/**
 * 编排链转换（2026-12-27 流程 / 编排批）：步骤可选 name 往返 + 链内 SMTP_EMAIL 步骤。
 * 旧链 spec 无 name（或空白）→ 画布按 key 显示、保存时不补写 name（存量 / 旧行为零影响）。
 */
describe('编排链转换', () => {
  const httpSpec = { schemaVersion: 1, method: 'GET', url: 'https://example.com/api' }

  it('旧链无 name：显示名取 key，保存不补写 name（旧链保持原样）', () => {
    const flow = chainToFlow({
      schemaVersion: 2,
      steps: [{ key: 's1', type: 'HTTP_REST', spec: httpSpec }],
    })
    expect(flow.nodes.find((n) => n.id === 's1')?.name).toBe('s1')
    const saved = flowToChain(flow)
    expect((saved.steps as Array<Record<string, unknown>>)[0]).not.toHaveProperty('name')
  })

  it('步骤改名落可选 name：保存写出、重开读回；name 为空白退回 key', () => {
    const flow = chainToFlow({
      schemaVersion: 2,
      steps: [
        { key: 's1', type: 'HTTP_REST', name: '校验下单', spec: httpSpec },
        { key: 's2', type: 'HTTP_REST', name: '   ', spec: httpSpec },
      ],
    })
    expect(flow.nodes.find((n) => n.id === 's1')?.name).toBe('校验下单')
    expect(flow.nodes.find((n) => n.id === 's2')?.name).toBe('s2')
    const saved = flowToChain(flow)
    const steps = saved.steps as Array<Record<string, unknown>>
    expect(steps[0].name).toBe('校验下单')
    expect(steps[1]).not.toHaveProperty('name')

    // 画布上改节点名 → 保存写出新 name；改回 key → 不再写 name
    const edited: FlowDef = {
      ...flow,
      nodes: flow.nodes.map((n) => (n.id === 's1' ? { ...n, name: '新名字' } : n)),
    }
    expect((flowToChain(edited).steps as Array<Record<string, unknown>>)[0].name).toBe('新名字')
    const renamedBack: FlowDef = {
      ...flow,
      nodes: flow.nodes.map((n) => (n.id === 's1' ? { ...n, name: 's1' } : n)),
    }
    expect((flowToChain(renamedBack).steps as Array<Record<string, unknown>>)[0]).not.toHaveProperty('name')
  })

  it('链内 SMTP_EMAIL 步骤：类型与 name 往返保留', () => {
    const spec = {
      schemaVersion: 2,
      steps: [{
        key: 'notify', type: 'SMTP_EMAIL', name: '发通知',
        spec: {
          schemaVersion: 1, host: 'smtp.example.com', port: 587, starttls: true,
          from: 'plm@example.com', to: 'ops@example.com', subject: 's', bodyText: 'b',
        },
      }],
    }
    const flow = chainFlowWithLayout(spec)
    expect(flow.nodes.find((n) => n.id === 'notify')).toMatchObject({
      name: '发通知', stepType: 'SMTP_EMAIL',
    })
    const saved = flowToChain(flow)
    expect(saved.steps).toEqual([{
      key: 'notify', type: 'SMTP_EMAIL', name: '发通知',
      spec: spec.steps[0].spec, params: {}, x: expect.any(Number), y: expect.any(Number),
    }])
  })
})
