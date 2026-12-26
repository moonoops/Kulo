import { useState } from "react";
import {
  externalClientDisplayName, type EnvNodeDescriptor, type ExternalAgentKind, type ExternalAgentQuickConnectResult,
  type ExternalAgentScanCandidate, type ExternalAgentScanResult,
} from "@kulo/protocol";
import { orderDevices } from "../../components/device-identity";
import { kuloRest } from "../../kulo-api";
import { translate, useI18n } from "../../kulo-i18n";
import { generateClientId, useAbortableResource, useCurrentDeviceId } from "../../lib/async-hooks";
import { distinctLabels } from "./option-labels";

type DiscoveryApi = Pick<typeof kuloRest, "scanExternalAgents">;
type ConnectionApi = Pick<typeof kuloRest, "connectExternalAgent"> & Partial<Pick<typeof kuloRest, "verifyExternalClient">>;

export function useExternalAgentDiscovery({
  envs, connected, api = kuloRest, initialScan, currentDeviceId, preferredId, kinds,
}: {
  envs: readonly EnvNodeDescriptor[]; connected: boolean; api?: DiscoveryApi; initialScan?: ExternalAgentScanResult;
  currentDeviceId?: string; preferredId?: string; kinds?: ExternalAgentKind[];
}) {
  const { t } = useI18n();
  const computers = envs.filter(e => e.executionKind !== "native-device");
  const { deviceId } = useCurrentDeviceId({ enabled: connected && !currentDeviceId && computers.length > 1 });
  const [picked, setPicked] = useState<string>();
  // While the workbench is still receiving its first device snapshot the scan can
  // provide the computer list. A scoped scan must never replace that whole list.
  const [discovered, setDiscovered] = useState(initialScan?.devices);
  const devices = orderDevices(initialScan?.devices ?? (envs.length ? computers : discovered ?? []), {
    currentDeviceId: currentDeviceId ?? deviceId ?? undefined, preferHub: true,
  });
  const labels = distinctLabels(devices, d => d.name, d => d.id);
  const deviceOptions = devices.map(d => ({ value: d.id, label: d.online ? labels.get(d.id)! :
    [labels.get(d.id), t("离线", "Offline")].join(" · ") }));
  const selected = devices.find(d => d.id === (picked ?? preferredId)) ?? devices.find(d => d.online) ?? devices[0];
  const selectedId = selected?.id ?? "";
  const scope = envs.length ? selectedId : undefined;
  const enabled = connected && !initialScan && (!envs.length || !!selected?.online);
  const [requestScope, setRequestScope] = useState(scope);
  const scan = useAbortableResource(signal => {
    setRequestScope(scope);
    return api.scanExternalAgents({ ...(scope && { envId: scope }), ...(kinds && { kinds }) }, { signal });
  }, [api, scope, kinds], {
    enabled, initialData: initialScan ?? null,
    fallbackError: t("扫描失败，请重试。", "Scan failed. Try again."),
    onSuccess: result => { if (!scope) setDiscovered(result.devices); },
  });
  const changing = !initialScan && requestScope !== scope;
  const loading = enabled && (changing || scan.loading || (!scan.data && !scan.error));
  const candidates = !changing && selected?.online ? scan.data?.candidates.filter(c => c.envId === selectedId && c.online) ?? [] : [];
  function acceptConnection(result: ExternalAgentQuickConnectResult) {
    scan.setData(prev => prev && ({ ...prev, candidates: prev.candidates.map(c =>
      c.envId === result.envId && c.kind === result.kind && (!c.connectedClientId || c.connectedClientId === result.clientId)
        ? { ...c, alreadyConnected: true, connectedClientId: result.clientId, connectedVerified: result.enabled && result.verificationLevel === "roundtrip" }
        : c) }));
  }
  function rescan() {
    if (connected && !scan.loading && (!scope || selected?.online)) void scan.reload();
  }
  return { devices, deviceOptions, labels, selectedId, pick: setPicked, candidates, loading,
    error: changing || selected?.online === false ? null : scan.error, rescan, acceptConnection };
}

const changed = () => new Error(translate("客户端已变化，请重新扫描。", "The client changed. Scan again."));

export async function verifyConnectedAgent(api: ConnectionApi, id: string, target: Pick<ExternalAgentScanCandidate, "kind" | "envId">,
  expectedRevision?: number): Promise<ExternalAgentQuickConnectResult> {
  if (!api.verifyExternalClient) throw changed();
  const result = await api.verifyExternalClient(id, { commandId: generateClientId("agent-verify"), expectedRevision });
  const client = result.settings.externalClients?.[id];
  if (result.clientId !== id || !client || client.id !== id || client.kind !== target.kind || client.envId !== target.envId) throw changed();
  return { ...result, kind: client.kind, envId: client.envId, label: externalClientDisplayName(client), enabled: Boolean(client.verifiedAt) };
}

// Only an explicit user action runs the verification request. Existing profiles
// must be verified by ID so their executable, arguments and label are preserved.
export async function connectDiscoveredAgent(api: ConnectionApi, clientId: string, candidate: ExternalAgentScanCandidate,
  expectedRevision?: number): Promise<ExternalAgentQuickConnectResult> {
  const { kind, envId, connectedClientId } = candidate;
  if (!clientId || !candidate.online || !candidate.installed || candidate.authenticated === false) throw changed();
  if (candidate.alreadyConnected) {
    if (!connectedClientId) throw changed();
    return verifyConnectedAgent(api, connectedClientId, candidate, expectedRevision);
  }
  const commandId = generateClientId("agent-connect");
  const result = await api.connectExternalAgent({ clientId, kind, envId, commandId, runTest: true });
  const client = result.settings.externalClients?.[result.clientId];
  if (result.kind !== kind || result.envId !== envId || !client || client.id !== result.clientId || client.kind !== kind || client.envId !== envId) throw changed();
  return result;
}
