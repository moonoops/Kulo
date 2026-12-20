import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type { Harness } from "@earendil-works/pi-durable";
import { KuloCapabilitiesDoc } from "./capabilities.js";
import { compact, isRecord } from "./core/validation.js";
import { KuloProjectsDoc } from "./projects.js";
import { KuloSettingsDoc } from "./settings.js";
import { KuloStateDoc } from "./state.js";

export interface LegacyLocalMigrationResult {
  migrated: boolean; legacyLocalNodeId: string; projectsUpdated: number; ticketsUpdated: number;
  topicsUpdated: number; settingsUpdated: boolean; capabilitiesUpdated: boolean;
}

const swapEnd = (k: string, t: string) => { const i = k.lastIndexOf(":"); return i > 0 && k.slice(i + 1) === "local" ? `${k.slice(0, i)}:${t}` : k; };

export async function migrateLegacyLocalReferences(harness: Harness, legacyLocalNodeId: string, context: Context = BACKGROUND_CONTEXT): Promise<LegacyLocalMigrationResult> {
  const t = legacyLocalNodeId.trim();
  if (!/^[a-zA-Z0-9_-]{1,100}$/.test(t) || t === "local") throw new Error("无效的集群主节点标识。");
  const r: LegacyLocalMigrationResult = { migrated: false, legacyLocalNodeId: t, projectsUpdated: 0, ticketsUpdated: 0, topicsUpdated: 0, settingsUpdated: false, capabilitiesUpdated: false };
  await harness.commit(async (tx) => {
    const pDoc = await tx.doc(KuloProjectsDoc);
    for (const p of Object.values(pDoc.projects)) if (p.deviceId === "local") { p.deviceId = t; r.projectsUpdated++; r.migrated = true; }
    for (const c of Object.values(pDoc.commands)) if (c.input?.deviceId === "local") { c.input.deviceId = t; r.migrated = true; }
    for (const b of Object.values(pDoc.bindings)) if (b.deviceId === "local") { b.deviceId = t; r.migrated = true; }
    for (const [k, c] of Object.entries(pDoc.cleanup)) {
      const nk = k.startsWith("local:") ? `${t}:${k.slice(6)}` : k;
      if (c.deviceId === "local" || nk !== k) {
        if (nk !== k) delete pDoc.cleanup[k];
        pDoc.cleanup[nk] = { ...c, deviceId: c.deviceId === "local" ? t : c.deviceId };
        r.migrated = true;
      }
    }
    const sDoc = await tx.doc(KuloStateDoc);
    for (const tk of Object.values(sDoc.tickets)) {
      let hit = false;
      if (tk.envId === "local") {
        tk.envId = t;
        if (tk.externalExecution?.binding.envId === "local") tk.externalExecution.binding.envId = t;
        hit = true;
      }
      if (tk.senderSource?.deviceId === "local") { tk.senderSource = { ...tk.senderSource, deviceId: t }; hit = true; }
      if (hit) { r.ticketsUpdated++; r.migrated = true; }
    }
    for (const tp of Object.values(sDoc.topics ?? {})) if (tp.targetDeviceId === "local") { tp.targetDeviceId = t; r.topicsUpdated++; r.migrated = true; }
    for (const [k, id] of Object.entries(sDoc.chatRequestTargets ?? {})) if (id === "local") { sDoc.chatRequestTargets![k] = t; r.migrated = true; }

    const cfg = await tx.doc(KuloSettingsDoc);
    const roles = (Array.isArray(cfg.roles) ? cfg.roles : isRecord(cfg.roles) ? Object.values(cfg.roles) : []) as Array<{ external?: { envId?: string }; externalClientId?: string }>;
    for (const role of roles) {
      if (!isRecord(role)) continue;
      if (role.external?.envId === "local") { role.external = { ...role.external, envId: t }; r.settingsUpdated = r.migrated = true; }
      if (typeof role.externalClientId === "string") {
        const next = swapEnd(role.externalClientId, t);
        if (next !== role.externalClientId) { role.externalClientId = next; r.settingsUpdated = r.migrated = true; }
      }
    }
    for (const map of [
      (cfg as { externalClients?: Record<string, { envId?: string; id?: string }> }).externalClients,
      (cfg.model as { externalAgentClients?: Record<string, { envId?: string; id?: string }> } | undefined)?.externalAgentClients,
    ]) {
      if (!isRecord(map)) continue;
      for (const [k, e] of Object.entries(map)) {
        const nk = swapEnd(k, t), nid = typeof e?.id === "string" ? swapEnd(e.id, t) : e?.id, nenv = e?.envId === "local" ? t : e?.envId;
        if (nk !== k || nid !== e?.id || nenv !== e?.envId) {
          if (nk !== k) delete map[k];
          map[nk] = compact({ ...e, id: nid, envId: nenv }); r.settingsUpdated = r.migrated = true;
        }
      }
    }
    const cap = await tx.doc(KuloCapabilitiesDoc);
    for (const c of Object.values(cap.connections)) if (c.browserEnvId === "local") { c.browserEnvId = t; r.capabilitiesUpdated = r.migrated = true; }
    for (const i of Object.values(cap.inputs)) if (i.envId === "local") { i.envId = t; r.capabilitiesUpdated = r.migrated = true; }
  }, context);
  return r;
}
