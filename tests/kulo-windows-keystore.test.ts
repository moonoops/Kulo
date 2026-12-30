import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { expect, it } from "vitest";
import { WINDOWS_KEYSTORE_SCRIPT } from "../packages/hub/src/connection-vault.js";

it("parses the Windows key store script without accessing the user's credentials", ({ skip }) => {
  const windows = process.platform === "win32";
  const shell = windows
    ? join(process.env.SystemRoot!, "System32", "WindowsPowerShell", "v1.0", "powershell.exe")
    : "pwsh";
  const parse = `
    $tokens = $null
    $errors = $null
    $null = [System.Management.Automation.Language.Parser]::ParseInput(
      [Console]::In.ReadToEnd(), [ref]$tokens, [ref]$errors)
    if ($errors.Count) { $errors | ForEach-Object { $_.Message }; exit 1 }
  `;
  const result = spawnSync(shell, ["-NoProfile", "-NonInteractive", "-Command", parse], {
    input: WINDOWS_KEYSTORE_SCRIPT, encoding: "utf8", windowsHide: true, timeout: 15_000,
  });
  if (!windows && (result.error as NodeJS.ErrnoException)?.code === "ENOENT") skip("PowerShell is unavailable");
  if (result.error) throw result.error;
  expect(result.status, result.stdout + result.stderr).toBe(0);
});
