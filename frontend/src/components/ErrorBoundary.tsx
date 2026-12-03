import React from 'react'
import { Button, Result } from 'antd'

/** 全局错误边界（审查 P3 实纱：流程画布导入无 assignee 节点后一输入即整站白屏）——
 *  兜底渲染错误卡片，避免单点异常摧毁整个 SPA。 */
export default class ErrorBoundary extends React.Component<
  { children: React.ReactNode },
  { error: Error | null }
> {
  state = { error: null as Error | null }

  static getDerivedStateFromError(error: unknown) {
    // 渲染期可能 throw 非 Error 值——统一包装防兜底自身抛错（审查 P3）
    return { error: error instanceof Error ? error : new Error(String(error)) }
  }

  componentDidCatch(error: Error, info: React.ErrorInfo) {
    // eslint-disable-next-line no-console
    console.error('未捕获的渲染异常:', error, info.componentStack)
  }

  render() {
    if (this.state.error) {
      return (
        <Result
          status="error"
          title="页面渲染出错"
          subTitle={this.state.error.message.slice(0, 200)}
          extra={[
            <Button key="reload" type="primary" onClick={() => window.location.reload()}>
              刷新页面
            </Button>,
            <Button key="retry" onClick={() => this.setState({ error: null })}>
              重试渲染
            </Button>,
          ]}
        />
      )
    }
    return this.props.children
  }
}
