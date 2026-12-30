import { failEnvChannels, isExclusiveCredential, teardownPeer, type BridgeState } from "./bridge-ws.js";
import { closeWs, ENV_ID_RE, isOpenWs, sameToken, SSH_PEER_RETIRED } from "./rpc-channel.js";

function checkCredential(s: BridgeState, id: string, token: string) {
  if (!ENV_ID_RE.test(id) || id === "local" || s.isLocalEnv(id) || /\s/.test(token) || !isExclusiveCredential(s, id, token)) {
    throw new Error("Invalid device credential");
  }
  return s.deviceTokens.get(id) ?? s.options.envTokens?.[id];
}

export function setDeviceCredential(s: BridgeState, id: string, token: string) {
  const prev = checkCredential(s, id, token);
  s.deviceTokens.set(id, token);
  if (prev === undefined || sameToken(prev, token)) return;
  failEnvChannels(s, id, "credential");
  const p = s.peers.get(id);
  if (!p) return;
  s.relay.disconnect(p.ws, "Device credential changed");
  p.descriptor.online = false;
  closeWs(p.ws, 4001, "Device credential changed");
}

/** Commit the grant and switch the only accepted credential in a single event-loop turn. */
export function tryRetireSshPeer(s: BridgeState, id: string, token: string, grant: () => undefined) {
  const p = s.peers.get(id);
  if (s.closed || !s.remoteOn || s.revoked.has(id) || !p?.descriptor.online || p.state !== "online" ||
      p.descriptor.executionKind !== "pi-env" || !isOpenWs(p.ws) || !s.leases.acceptsActive(id, p.lease)) return false;
  const prev = checkCredential(s, id, token);
  if (!prev || sameToken(prev, token)) throw new Error("A new standby credential is required");
  const ws = p.ws;
  if (p.mux.streams.size || p.openQ.size || s.tReqs.get(ws)?.size ||
      Object.values(s.rpc).some((ch) => ch.hasPendingFor(id)) ||
      [...s.previews.values()].some((sub) => sub.envId === id) ||
      !s.relay.canRetire(ws)) return false;

  // Fence even a synchronous notification fired during the durable write. A
  // failed grant leaves the same peer, relay and old credential in service.
  p.ws = null;
  try { grant(); } finally { p.ws = ws; }
  s.deviceTokens.set(id, token);
  s.tReqs.delete(ws);
  s.relay.disconnect(ws, "Peer moved to standby host");
  teardownPeer(p, "Peer moved to standby host", true, [SSH_PEER_RETIRED, "Replaced by standby host"]);
  p.conn = null;
  s.notifyChange();
  return true;
}
