/// <reference types="vite/client" />
import { StrictMode, useEffect, useLayoutEffect } from "react";
import { createRoot } from "react-dom/client";
import { Toast } from "@heroui/react";
import { I18nProvider } from "react-aria-components";
import "./kulo.css";
import { App } from "./App";
import { AppErrorBoundary } from "./app-error-boundary";
import { useI18n } from "./kulo-i18n";
import { installNavigationMotion } from "./features/shell/navigation-motion";

let desktopReadyReported = false;
const isDesktopStartupPending = () => Boolean(window.kuloDesktop?.ready) && !desktopReadyReported;

function KuloApplication() {
  const { locale } = useI18n();
  useLayoutEffect(() => void (document.documentElement.lang = locale), [locale]);
  useLayoutEffect(() => installNavigationMotion(), []);
  useEffect(() => {
    if (desktopReadyReported || !window.kuloDesktop?.ready) return;
    desktopReadyReported = true;
    void window.kuloDesktop.ready().catch((e: unknown) => console.error("[KuloStartup] Unable to acknowledge the application mount", e));
  }, []);
  return (
    <I18nProvider locale={locale}>
      <Toast.Provider placement="bottom end" />
      <App />
    </I18nProvider>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <AppErrorBoundary isStartupPending={isDesktopStartupPending}>
      <KuloApplication />
    </AppErrorBoundary>
  </StrictMode>,
);

if (import.meta.env.PROD) {
  if (!window.isSecureContext || !("serviceWorker" in navigator)) {
    console.warn("[KuloOffline] Offline refresh needs HTTPS or a local address and Service Worker support");
  } else {
    const reg = () => void navigator.serviceWorker.register("/kulo-offline.js", { scope: "/", updateViaCache: "none" })
      .catch((e: unknown) => console.warn("[KuloOffline] Unable to register the offline shell", e));
    if (document.readyState === "complete") reg();
    else window.addEventListener("load", reg, { once: true });
  }
}
