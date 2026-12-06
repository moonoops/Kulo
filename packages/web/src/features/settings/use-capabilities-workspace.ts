import { useEffect, useRef } from "react";
import type { CapabilitiesWorkspaceSnapshot as Ws } from "@kulo/protocol";
import { kuloRest } from "../../kulo-api";
import { translate as t, useI18n } from "../../kulo-i18n";
import { useWorkspaceSnapshot } from "../../lib/async-hooks";

export interface CapabilitiesWorkspaceOptions {
  enabled: boolean; active?: boolean; connected: boolean;
  clientId: string; updateVersion: number; assistantBusy: boolean;
}

export function useCapabilitiesWorkspace(o: CapabilitiesWorkspaceOptions) {
  useI18n();
  const { enabled, active = enabled, connected, clientId: cid, updateVersion: ver, assistantBusy } = o;
  const prev = useRef(cid);
  const { snapshot, setSnapshot, loading, error, refresh } = useWorkspaceSnapshot<Ws>({
    enabled, connected, assistantBusy, deps: [cid, ver, active],
    load: (s) => kuloRest.getCapabilitiesWorkspace(cid, s),
    fallbackError: t("加载能力失败", "Failed to load capabilities"),
  });
  useEffect(() => {
    if (prev.current === cid) return;
    prev.current = cid;
    setSnapshot(null);
  }, [cid, setSnapshot]);
  const own = prev.current === cid;
  return { snapshot: own ? snapshot : null, loading: own && loading, error: own ? error : null, refresh };
}
