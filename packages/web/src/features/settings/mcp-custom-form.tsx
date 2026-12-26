import { useState } from "react";
import { Button, Link } from "@heroui/react";
import type * as P from "@kulo/protocol";
import { FormField, SelectField, StatusAlert } from "../../components/ui-primitives";
import { useI18n } from "../../kulo-i18n";
import { generateClientId } from "../../lib/async-hooks";
import { clearConnectionDraftSecrets, McpTransportFields, type ConnectionDraft, type DraftOps } from "./connection-setup-inputs";
import { parseMcpPaste, type ParsedMcpServer } from "./mcp-paste-parser";
import { guardImeEnter } from "./device-api";
import { onSubmitForm } from "./settings-shared-utils";

function applyParsed(s: ParsedMcpServer, cur: ConnectionDraft): ConnectionDraft {
  const base = { ...clearConnectionDraftSecrets(cur), kind: "mcp" as const, category: "app" as const, mcpPresetId: undefined, mcpAppsEnabled: false, name: s.name };
  return s.mcpTransport === "http"
    ? { ...base, mcpTransport: "http", url: s.url ?? "", mcpAuthMode: s.mcpAuthMode ?? "oauth", headerName: s.headerName ?? "X-API-Key", apiKey: s.apiKey ?? "", credentialFields: [], mcpCommand: "", mcpArgsText: "", mcpCwd: "" }
    : { ...base, mcpTransport: "stdio", url: "", mcpCommand: s.mcpCommand ?? "", mcpArgsText: (s.mcpArgs ?? []).join("\n"), mcpCwd: s.mcpCwd ?? "", credentialFields: (s.envFields ?? []).map((f, i) => ({ key: `env_${i}_${f.key}`, label: f.key, value: f.value })) };
}

export function McpCustomForm(p: {
  mode: "preset" | "custom"; selectedPreset: P.McpPresetDefinition | null; draft: ConnectionDraft;
  authModes: readonly P.McpAuthMode[]; busy: boolean; localHost: boolean;
  onChange: <K extends keyof ConnectionDraft>(key: K, val: ConnectionDraft[K]) => void;
  onUpdateDraft: (fn: (cur: ConnectionDraft) => ConnectionDraft) => void;
  onClearError: () => void; onSubmit: () => void;
}) {
  const { t } = useI18n();
  const [st, setSt] = useState({ paste: "", err: null as string | null, warnings: [] as string[], choices: [] as ParsedMcpServer[], idx: "0" });

  const ops: DraftOps = {
    setDraft: p.onUpdateDraft, change: p.onChange,
    addField: () => p.onUpdateDraft((c) => c.credentialFields.length >= 32
      ? c : { ...c, credentialFields: [...c.credentialFields, { key: generateClientId("env").replaceAll("-", "_"), label: "", value: "" }] }),
    changeField: (k, patch) => {
      p.onUpdateDraft((c) => ({ ...c, credentialFields: c.credentialFields.map((f) => f.key === k ? { ...f, ...patch } : f) }));
      p.onClearError();
    },
    removeField: (k) => p.onUpdateDraft((c) => ({ ...c, credentialFields: c.credentialFields.filter((f) => f.key !== k) })),
  };

  const handleParse = () => {
    p.onClearError();
    const res = parseMcpPaste(st.paste, { localHost: p.localHost });
    if (!res.ok) return setSt((c) => ({ ...c, err: res.error, warnings: [], choices: [] }));
    const first = res.servers[0]!;
    p.onUpdateDraft((cur) => applyParsed(first, cur));
    setSt({ paste: "", err: null, warnings: first.warnings, choices: res.servers.length > 1 ? res.servers : [], idx: "0" });
  };

  const selectIdx = (idx: string) => {
    const choice = st.choices[Number(idx)];
    if (!choice) return;
    p.onUpdateDraft((cur) => applyParsed(choice, cur));
    p.onClearError();
    setSt((c) => ({ ...c, idx, warnings: choice.warnings }));
  };

  return (
    <form onKeyDown={guardImeEnter} id="kulo-add-mcp-form" autoComplete="off" className="kulo-form-stack" onSubmit={onSubmitForm(p.onSubmit)}>
      {p.mode === "preset" && p.selectedPreset?.helpUrl && (
        <Link className="self-start text-xs" href={p.selectedPreset.helpUrl} target="_blank" rel="noopener noreferrer">
          {t("官方指南", "Official guide")}<Link.Icon />
        </Link>
      )}
      {p.mode === "custom" && (
        <div className="kulo-form-stack">
          <div className="kulo-field-action-row">
            <FormField
              label={t("快速粘贴导入", "Paste config")} flex multiline rows={2} mono spellCheck={false}
              placeholder="https://... / claude mcp add ... / npx ... / mcpServers JSON"
              value={st.paste} isDisabled={p.busy} onChange={(paste) => setSt((c) => ({ ...c, paste, err: null }))}
            />
            <Button size="sm" variant="secondary" className="kulo-field-action-button" isDisabled={p.busy || !st.paste.trim()} onPress={handleParse}>{t("解析", "Parse")}</Button>
          </div>
          {st.err && <StatusAlert status="danger">{st.err}</StatusAlert>}
          {st.choices.length > 1 && (
            <SelectField
              label={t("选择要导入的服务", "Select server to import")} value={st.idx} isDisabled={p.busy}
              options={st.choices.map((s, i) => ({ value: String(i), label: s.name }))} onChange={selectIdx}
            />
          )}
          {st.warnings.length > 0 && <StatusAlert status="warning">{st.warnings.join(" ")}</StatusAlert>}
        </div>
      )}
      <FormField label={t("连接名称", "Connection name")} value={p.draft.name} onChange={(v) => p.onChange("name", v)} autoFocus={p.mode === "preset"} maxLength={120} isRequired isDisabled={p.busy} />
      <McpTransportFields
        draft={p.draft} variant="secondary" disabled={p.busy} authModes={p.authModes}
        showTransportSelect={p.mode === "custom"} localHost={p.localHost}
        urlReadOnly={p.mode === "preset" && Boolean(p.selectedPreset)} urlPlaceholder="https://mcp.example.com/mcp"
        argsPlaceholder={"-y\n@modelcontextprotocol/server-filesystem"}
        requireClientId={p.mode === "preset" && Boolean(p.selectedPreset?.requiresClientId)}
        hideAppsToggle={Boolean(p.selectedPreset?.hostedAggregator)}
        ops={ops} onClearError={p.onClearError}
      />
    </form>
  );
}
