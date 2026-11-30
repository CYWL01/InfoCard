import { Component, type CSSProperties, type ReactNode } from "react";
import { api } from "../lib/api";
import { useI18nStore } from "../store/i18n";

interface Props {
  children: ReactNode;
}

interface State {
  error: Error | null;
}

/** 顶层兜底（最后一道防线）：任何未被页面级边界捕获的渲染异常都不允许把界面变成一片空白。 */
export class ErrorBoundary extends Component<Props, State> {
  state: State = { error: null };

  static getDerivedStateFromError(error: Error): State {
    return { error };
  }

  componentDidCatch(error: Error, info: { componentStack?: string | null }) {
    api
      .logLine(`[boundary] ${error.message}\n${info.componentStack ?? ""}`.slice(0, 1800))
      .catch(() => {});
  }

  private reset = () => this.setState({ error: null });

  render() {
    if (!this.state.error) return this.props.children;
    // 审计 E5：错误边界文案走 i18n（原先硬编码中文）；崩溃后不再随语言切换重渲染，可接受。
    const t = useI18nStore.getState().t;
    const btnStyle: CSSProperties = {
      padding: "7px 16px",
      borderRadius: 8,
      border: "1px solid var(--border, rgba(15,23,42,.18))",
      background: "var(--surface, rgba(255,255,255,.6))",
      color: "inherit",
      cursor: "pointer",
    };
    return (
      <div
        style={{
          height: "100%",
          display: "flex",
          flexDirection: "column",
          alignItems: "center",
          justifyContent: "center",
          gap: 10,
          padding: 24,
          boxSizing: "border-box",
          background: "var(--bg, #f7f8fa)",
          color: "var(--text-1, #0f172a)",
          fontFamily: "system-ui, sans-serif",
          textAlign: "center",
        }}
      >
        <div style={{ fontSize: 15, fontWeight: 600 }}>{t("renderError")}</div>
        <div style={{ fontSize: 12, opacity: 0.7, wordBreak: "break-word", maxWidth: 360 }}>
          {this.state.error.message}
        </div>
        <div style={{ display: "flex", gap: 8, marginTop: 6 }}>
          {/* 审计 E8：先给“重试”（可能只是瞬态错误），避免直接整窗 reload 丢失未保存状态 */}
          <button onClick={this.reset} style={btnStyle}>
            {t("retry")}
          </button>
          <button onClick={() => window.location.reload()} style={btnStyle}>
            {t("reload")}
          </button>
        </div>
      </div>
    );
  }
}
