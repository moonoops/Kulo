import { createInterface } from "node:readline/promises";

type Ask = (question: string) => Promise<string>;

async function terminalQuestion(question: string): Promise<string> {
  const reader = createInterface({ input: process.stdin, output: process.stderr });
  const stop = new AbortController();
  reader.once("close", () => stop.abort());
  reader.once("SIGINT", () => stop.abort());
  try { return await reader.question(question, { signal: stop.signal }); }
  catch (error) {
    if (stop.signal.aborted) return "";
    throw error;
  } finally { reader.close(); }
}

/** A path is read only if the OS key is unavailable. Key bytes never enter argv or stdout. */
export function createCliDataUnlock(file: string | undefined, readFile: (path: string) => Buffer,
  ask: Ask | undefined = process.stdin.isTTY ? terminalQuestion : undefined) {
  return async (failed: boolean): Promise<Buffer | "retry" | "reset" | undefined> => {
    for (;;) {
      if (file !== undefined) {
        const path = file;
        file = undefined;
        try { return readFile(path); }
        catch { failed = true; }
      }
      const message = failed ? "密钥文件无法解锁数据，请检查文件和系统权限。" : "系统中没有可用的匹配密钥，无法加载 Kulo 数据。";
      if (!ask) throw new Error(message + "请在终端重试，或使用 --key-file <文件路径> 指定密钥文件。");
      const action = (await ask(message + "\n1 重试读取   2 选择密钥文件   3 重置 Kulo 数据   回车退出\n> ")).trim();
      if (!action) return undefined;
      if (action === "1") return "retry";
      if (action === "2") {
        file = (await ask("输入 .kulokey 文件路径，回车返回\n> ")).trim() || undefined;
      } else if (action === "3") {
        const confirm = await ask("重置将清除所有对话、附件、记忆和设置，无法撤销。输入 RESET 确认，其他输入取消\n> ");
        if (confirm === "RESET") return "reset";
      }
    }
  };
}
