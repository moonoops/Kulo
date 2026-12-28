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

  private handleReload = () => {
    if (this.props.onReload) this.props.onReload();
    else window.location.reload();
  };

  override render(): ReactNode {
    if (!this.state.failed) return this.props.children;
    if (this.props.isStartupPending?.()) return null;
    return (
      <I18nProvider locale={getLanguage()}>
        <main role="alert" className="flex min-h-screen flex-col items-center justify-center gap-4 bg-background p-6 text-foreground">
          <h1 className="kulo-section-title m-0">{translate("界面出现异常", "Something went wrong")}</h1>
          <Button variant="primary" onPress={this.handleReload}>{translate("重新加载", "Reload")}</Button>
        </main>
      </I18nProvider>
    );
  }
}
