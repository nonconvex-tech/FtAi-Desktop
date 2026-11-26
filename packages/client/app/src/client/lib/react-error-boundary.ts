import { Component, type ErrorInfo, type ReactNode } from 'react'

/**
 * React 异步提交阶段的渲染错误不经过 root.render 的 try/catch，必须在树内交还应用所有者清理。
 * `resetKey` 变化时清掉失败态重新渲染子树：局部边界（如单个图表）在输入换代后再试一次，不必卸掉重来。
 */
export class ReactErrorBoundary extends Component<{
  children: ReactNode
  onError: (error: Error, info: ErrorInfo) => void
  fallback?: ReactNode
  resetKey?: unknown
}, { failed: boolean, resetKey: unknown }> {
  state = { failed: false, resetKey: this.props.resetKey }
  static getDerivedStateFromError() { return { failed: true } }
  static getDerivedStateFromProps(props: { resetKey?: unknown }, state: { resetKey: unknown }) {
    return props.resetKey === state.resetKey ? null : { failed: false, resetKey: props.resetKey }
  }
  componentDidCatch(error: Error, info: ErrorInfo) { this.props.onError(error, info) }
  render() { return this.state.failed ? this.props.fallback ?? null : this.props.children }
}
