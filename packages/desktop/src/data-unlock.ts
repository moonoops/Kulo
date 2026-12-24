import type { Dialog } from "electron";

export type DataUnlockChoice = { action: "retry" | "reset" | "exit" } | { action: "file"; path: string };

/** These requests stay on the main process ⇄ private child channel, before any renderer is loaded. */
export async function chooseDataUnlock(dialog: Pick<Dialog, "showMessageBox" | "showOpenDialog">,
  failed: boolean, english: boolean): Promise<DataUnlockChoice> {
  const t = (zh: string, en: string) => english ? en : zh;
  const title = t("解锁 Kulo", "Unlock Kulo");
  const file = t("选择密钥文件", "Choose key file");
  const reset = t("重置 Kulo 数据", "Reset Kulo data");
  for (;;) {
    const { response } = await dialog.showMessageBox({
      title, type: "warning",
      message: t("无法加载 Kulo 数据", "Kulo cannot load your data"),
      detail: failed
        ? t("未能用所选文件解锁。请检查密钥文件和系统访问权限。", "Could not unlock with this file. Check the key file and system permissions.")
        : t("系统中没有可用的匹配密钥。请检查访问权限后重试，或选择之前保存的密钥文件。", "No matching key is available. Check system permissions and retry, or choose your saved key file."),
      buttons: [t("重试读取", "Retry"), file + "…", reset + "…", t("退出", "Quit")],
      defaultId: 0, cancelId: 3,
    });
    if (response === 0) return { action: "retry" };
    if (response === 1) {
      const result = await dialog.showOpenDialog({ title: file, properties: ["openFile"],
        filters: [{ name: t("Kulo 密钥", "Kulo key"), extensions: ["kulokey"] }] });
      if (!result.canceled && result.filePaths[0]) return { action: "file", path: result.filePaths[0] };
      continue;
    }
    if (response === 2) {
      const confirm = await dialog.showMessageBox({
        title, type: "warning", message: t("确定重置 Kulo 数据？", "Reset Kulo data?"),
        detail: t("所有对话、附件、记忆和设置都将被清除。此操作无法撤销。", "All conversations, attachments, memories and settings will be erased. This cannot be undone."),
        buttons: [t("取消", "Cancel"), reset], defaultId: 0, cancelId: 0,
      });
      if (confirm.response === 1) return { action: "reset" };
      continue;
    }
    return { action: "exit" };
  }
}

export function createDataUnlockChannel(send: (request: { type: "data-unlock"; id: number; failed: boolean }) => void) {
  let serial = 0, cancelled = false, pending: ((choice: DataUnlockChoice) => void) | undefined;
  function resolve(choice: DataUnlockChoice) {
    const fn = pending;
    pending = undefined;
    fn?.(choice);
  }
  return {
    cancel() { cancelled = true; resolve({ action: "exit" }); },
    receive(value: unknown) {
      const msg = value as { type?: unknown; id?: unknown; choice?: DataUnlockChoice } | null;
      if (msg?.type !== "data-unlock-response" || msg.id !== serial || !pending) return;
      const choice = msg.choice;
      if (choice?.action === "file" && typeof choice.path === "string" && choice.path) resolve(choice);
      else if (choice?.action === "retry" || choice?.action === "reset" || choice?.action === "exit") resolve(choice);
    },
    async unlock(failed: boolean, readFile: (path: string) => Buffer) {
      for (;;) {
        if (cancelled) return undefined;
        if (pending) throw new Error("正在等待解锁 Kulo。");
        const choice = await new Promise<DataUnlockChoice>(done => {
          pending = done;
          send({ type: "data-unlock", id: ++serial, failed });
        });
        if (cancelled || choice.action === "exit") return undefined;
        if (choice.action !== "file") return choice.action;
        try { return readFile(choice.path); }
        catch { failed = true; } // A malformed, missing or unreadable file is retryable.
      }
    },
  };
}
