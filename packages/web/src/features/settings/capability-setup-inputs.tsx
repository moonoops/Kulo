import { useEffect, useState } from "react";
import { Button } from "@heroui/react";
import { redactSecrets as redact, type EnvNodeDescriptor as Env, type SettingsAssistantContext as Ctx, type SetupInputRequest as Req } from "@kulo/protocol";
import { FormField } from "../../components/ui-primitives";
import { kuloRest as api } from "../../kulo-api";
import { translate as t, useI18n } from "../../kulo-i18n";
import { useKeyedAction as useAct } from "../../lib/async-hooks";
import { ActionCard } from "./model-selection-fields";
import { actionBtn as btn, Note } from "./settings-shared-utils";

type Base = { clientId: string; connected: boolean; envs: Env[]; onChanged: () => void; onCompleted?: (r: Req) => void };

export function safeSetupInputError(err: unknown, secret = ""): string {
  let msg = err instanceof Error ? err.message : t("提交失败，请重试。", "Submission failed. Please retry.");
  for (const v of [secret, secret.trim()]) if (v) msg = msg.replaceAll(v, t("[已隐藏]", "[Hidden]"));
  return redact(msg);
}

export const visibleSetupInputs = (inputs: Req[], cid: string, tgt?: Ctx["target"]) =>
  inputs.filter((i) => i.status === "pending" && i.clientId === cid && (!tgt || (tgt.kind === "capability" && i.capabilityId === tgt.id)));

export async function submitSetupInput(req: Req, cid: string, val: string, cancel = false): Promise<void> {
  if (req.clientId !== cid) throw new Error(t("请在发起配置的窗口继续。", "Continue in the window where setup was started."));
  if (req.status !== "pending" || req.expiresAt <= Date.now()) throw new Error(t("请求已过期，请重新发起。", "This request has expired. Please start again."));
  if (cancel) return void (await api.submitCapabilityInput(req.id, { clientId: cid, cancel: true }));
  if (req.kind === "browser") return void (await api.completeCapabilityBrowserInput(req.id, cid));
  if (!val.trim()) throw new Error(t("请输入密钥。", "Enter a key."));
  await api.submitCapabilityInput(req.id, { clientId: cid, secret: val });
}

function SetupInput({ request: req, clientId: cid, connected, envs, onChanged, onCompleted }: Base & { request: Req }) {
  useI18n();
  const act = useAct();
  const [secret, setSecret] = useState("");
  const [expired, setExpired] = useState(req.expiresAt <= Date.now());
  const locked = !connected || !!act.busy || expired;
  const isSec = req.kind === "secret";
  const dev = envs.find((e) => e.id === req.envId)?.name ?? req.envId;
  useEffect(() => {
    const expire = () => {
      setExpired(true);
      setSecret("");
    };
    const left = req.expiresAt - Date.now();
    if (left <= 0) return expire();
    const id = setTimeout(expire, Math.min(left, 2_147_483_647));
    return () => clearTimeout(id);
  }, [req.expiresAt]);
  useEffect(() => { if (!connected) setSecret(""); }, [connected]);
  const submit = (cancel = false) => {
    if (locked) return;
    const val = secret;
    void act.run("s", async () => {
      await submitSetupInput(req, cid, val, cancel);
      onChanged();
      if (!cancel) onCompleted?.(req);
    }, { onError: (_, c) => act.setError(safeSetupInputError(c, val)), onFinally: () => setSecret("") });
  };
  return (
    <ActionCard
      title={req.label}
      footer={
        <>
          <Button size="sm" variant="tertiary" isDisabled={locked} onPress={() => submit(true)}>{t("取消", "Cancel")}</Button>
          {btn(isSec ? t("保存密钥", "Save key") : t("已连接", "Connected"), () => submit(), { variant: "secondary", isPending: !!act.busy, isDisabled: locked || (isSec && !secret.trim()) })}
        </>
      }
    >
      {isSec ? (
        <FormField
          layout="context" variant="primary" type="password" ariaLabel={req.label} value={secret} onChange={setSecret}
          isDisabled={locked} autoComplete="new-password" placeholder={t("输入 API Key", "Enter an API key")} onEnter={() => submit()}
        />
      ) : (
        <Note>{t(`在${dev ? ` ${dev} 的` : ""}主 Chrome 中授权 Flow 标签页`, `Authorize the Flow tab in primary Chrome${dev ? ` on ${dev}` : ""}`)}</Note>
      )}
      {expired && <Note tone="warning">{t("请求已过期，请重新发起", "This request has expired. Please start again.")}</Note>}
      {act.error && <Note tone="danger" alert>{act.error}</Note>}
    </ActionCard>
  );
}

export const CapabilitySetupInputs = ({ inputs, clientId, target, ...rest }: Base & { inputs: Req[]; target?: Ctx["target"] }) => (
  <>{visibleSetupInputs(inputs, clientId, target).map((r) => <SetupInput key={`${r.id}:${r.expectedRevision}`} request={r} clientId={clientId} {...rest} />)}</>
);
