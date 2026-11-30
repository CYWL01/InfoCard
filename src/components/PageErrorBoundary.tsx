import { Component, type ReactNode } from "react";
import { api } from "../lib/api";
import { useI18nStore } from "../store/i18n";

interface Props {
  children: ReactNode;
  /** 便于日志定位：main/editor/shot/settings/clipboard/infocard */
  label?: string;
}

interface State {
  error: Error | null;
}

/**
 * 页面级错误边界（审计 E8）：单个页面/窗口的渲染异常只替换该区域，
 * 不再由顶层 ErrorBoundary 把整个窗口变成错误页；提供“重试”（重置边界重渲染）
 * 与“重新加载”两个出口。
 */
export class PageErrorBoundary extends Component<Props, State> {
  state: State = { error: null };

  static getDerivedStateFromError(error: Error): State {
    return { error };
  }

  componentDidCatch(error: Error, info: { componentStack?: string | null }) {
    api
      .logLine(
        `[boundary:${this.props.label ?? "page"}] ${error.message}\n${info.componentStack ?? ""}`.slice(
          0,
          1800,
        ),
      )
      .catch(() => {});
  }

  private reset = () => this.setState({ error: null });

  render() {
    if (!this.state.error) return this.props.children;
    const t = useI18nStore.getState().t;
    return (
      <div className="page-error" role="alert">
        <div className="page-error-title">{t("renderError")}</div>
        <div className="page-error-msg">{this.state.error.message}</div>
        <div className="page-error-actions">
          <button className="btn btn-secondary" onClick={this.reset}>
            {t("retry")}
          </button>
          <button className="btn btn-ghost" onClick={() => window.location.reload()}>
            {t("reload")}
          </button>
        </div>
      </div>
    );
  }
}

export default PageErrorBoundary;
