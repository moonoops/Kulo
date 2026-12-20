import { Component, type ErrorInfo, type ReactNode } from "react";
import { Button } from "@heroui/react";
import { I18nProvider } from "react-aria-components";
import { getLanguage, translate } from "./kulo-i18n";

export interface AppErrorBoundaryProps {
  children: ReactNode;
  isStartupPending?: () => boolean;
  onReload?: () => void;
}

interface AppErrorBoundaryState {
  failed: boolean;
}

export class AppErrorBoundary extends Component<AppErrorBoundaryProps, AppErrorBoundaryState> {
  override state: AppErrorBoundaryState = { failed: false };

  static getDerivedStateFromError(): AppErrorBoundaryState {
    return { failed: true };
  }

  override componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error("[KuloErrorBoundary] Unhandled render error", error, info.componentStack);
  }

  private handleRetry = () => {
    this.setState({ failed: false });
  };

  private handleReload = () => {
    if (this.props.onReload) this.props.onReload();
    else window.location.reload();
  };

  override render(): ReactNode {
    if (!this.state.failed) return this.props.children;
    if (this.props.isStartupPending?.()) return null;
    return (
      <I18nProvider locale={getLanguage()}>
        <main role="alert" className="flex min-h-screen items-center justify-center bg-background p-6 text-foreground">
          <div className="flex max-w-md flex-col items-start gap-4">
            <h1 className="kulo-section-title m-0">{translate("界面出现异常", "Something went wrong")}</h1>
            <p className="m-0 text-sm text-muted">
              {translate("当前界面未能正常显示，可重试恢复或重新加载页面。", "This view could not be rendered. Try recovering or reloading the page.")}
            </p>
            <div className="flex items-center gap-2">
              <Button variant="primary" onPress={this.handleRetry}>{translate("重试显示", "Try again")}</Button>
              <Button variant="secondary" onPress={this.handleReload}>{translate("重新加载", "Reload")}</Button>
            </div>
          </div>
        </main>
      </I18nProvider>
    );
  }
}
