import type { PeerMuseBleHubApi, PeerMuseBlePairingBridge } from "@kulo/env";
import type { PersonalExternalAgentKind } from "@kulo/protocol";
import { KuloHttpError } from "./core/errors.js";
import {
  MuseBlePairingManager,
  type MuseBleTransportFactory,
} from "./remote-agents/muse-ble-manager.js";

export interface PeerMuseBlePairingBridgeOptions {
  stateDir?: string;
  binaryPath?: string;
  hostName?: string;
  baseFetch?: typeof fetch;
  allowPrivateNetwork?: boolean;
  redact?: (text: string) => string;
  now?: () => number;
  chunkStaggerMs?: number;
  setupWindowMs?: number;
  shutdownDelayMs?: number;
  createTransport?: MuseBleTransportFactory;
}

export function createPeerMuseBlePairingBridge(
  options: PeerMuseBlePairingBridgeOptions = {},
): PeerMuseBlePairingBridge {
  const hubApis = new Map<string, PeerMuseBleHubApi>();
  const prefetchedAccounts = new Map<string, {
    accountId: string;
    agentKind: PersonalExternalAgentKind;
    enabled: boolean;
  } | undefined>();
  const seenSecrets = new Set<string>();
  const redact = (raw: string) => {
    let text = options.redact ? options.redact(raw) : raw;
    for (const secret of seenSecrets) {
      if (secret) text = text.replaceAll(secret, "[已隐藏]");
    }
    return text;
  };

  const manager = new MuseBlePairingManager({
    stateDir: options.stateDir,
    binaryPath: options.binaryPath,
    hostName: options.hostName,
    pairingSource: "local-peer",
    baseFetch: options.baseFetch,
    allowPrivateNetwork: options.allowPrivateNetwork,
    redact,
    now: options.now,
    chunkStaggerMs: options.chunkStaggerMs,
    setupWindowMs: options.setupWindowMs,
    shutdownDelayMs: options.shutdownDelayMs,
    createTransport: options.createTransport,
    getAccount: async (accountId) => {
      if (prefetchedAccounts.has(accountId)) {
        const cached = prefetchedAccounts.get(accountId);
        prefetchedAccounts.delete(accountId);
        return cached;
      }
      const api = hubApis.get(accountId);
      if (!api) return undefined;
      const snap = await api.getPersonalBots();
      const bot = snap.bots.find((b) => b.accountId === accountId);
      return bot ? { accountId: bot.accountId, agentKind: bot.agentKind, enabled: bot.enabled } : undefined;
    },
    getExistingCredentials: async () => undefined,
    commitPairing: async (accountId, { pairingJson, sdkToken }) => {
      const api = hubApis.get(accountId);
      if (!api) throw new KuloHttpError(503, "hub_unreachable", "主脑连接不可用，无法保存配对凭据。");
      await api.commitMusePairing(accountId, {
        musePairingJson: pairingJson,
        ...(sdkToken ? { museSdkToken: sdkToken } : {}),
      });
    },
  });

  return {
    getStatus: (accountId) => manager.getStatus(accountId),
    startPairing: async (accountId, opts, hubApi) => {
      const trimmedToken = opts.sdkToken?.trim() ?? "";
      if (trimmedToken) seenSecrets.add(trimmedToken);
      hubApis.set(accountId, hubApi);
      const snap = await hubApi.getPersonalBots();
      const bot = snap.bots.find((b) => b.accountId === accountId);
      if (!trimmedToken && bot?.agentKind === "muse" && bot.museSdkHasToken) {
        throw new KuloHttpError(
          400,
          "invalid_muse_sdk_config",
          "在本机蓝牙重新配对时，请粘贴 gadgets.muse.ai 的 SDK Token（mgst_...）。",
        );
      }
      prefetchedAccounts.set(
        accountId,
        bot ? { accountId: bot.accountId, agentKind: bot.agentKind, enabled: bot.enabled } : undefined,
      );
      try {
        return await manager.startPairing(accountId, opts);
      } finally {
        prefetchedAccounts.delete(accountId);
      }
    },
    stopPairing: (accountId) => manager.stopPairing(accountId),
    close: () => {
      manager.close();
      hubApis.clear();
      prefetchedAccounts.clear();
      seenSecrets.clear();
    },
  };
}
