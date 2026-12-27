import type { DesktopSystemPermissions, SystemPermissionKind as Kind, SystemPermissionState as State } from "@kulo/protocol";
import { translate as t } from "../../kulo-i18n";

const labels: Record<Kind, readonly [string, string, string, string]> = {
  microphone: ["麦克风", "Microphone", "语音输入和通话", "Voice input and calls"],
  camera: ["摄像头", "Camera", "视频通话", "Video calls"],
  notifications: ["通知", "Notifications", "审批、失败和任务完成提醒", "Approvals, failures and completed tasks"],
  accessibility: ["辅助功能", "Accessibility", "读取和操作应用", "Read and control apps"],
  screen: ["屏幕录制", "Screen recording", "预览应用窗口", "Preview app windows"],
  automation: ["自动化 · 系统事件", "Automation · System Events", "操作系统界面和菜单", "Control system UI and menus"],
  "automation-mail": ["自动化 · 邮件", "Automation · Mail", "打开邮件应用，供任务读取、起草和发送邮件", "Open Mail to allow reading, drafting and sending mail"],
  "automation-messages": ["自动化 · 信息", "Automation · Messages", "打开信息应用，供任务发送消息", "Open Messages to allow sending messages"],
  "local-network": ["本地网络", "Local network", "连接局域网设备与服务", "Connect to nearby devices and services"],
  "files-folders": ["文件与文件夹", "Files and folders", "依次请求访问桌面、文稿、下载目录", "Request access to Desktop, Documents and Downloads"],
  "full-disk-access": ["完全磁盘访问权限", "Full Disk Access", "读取信息历史等受保护的数据", "Access protected data such as message history"],
};
export function permissionLabel(kind: Kind, platform?: string): readonly [string, string] {
  if (kind === "notifications" && platform && platform !== "browser") {
    return [t("通知", "Notifications"), t("发送一条本机测试通知，检查任务提醒", "Show a local test notification for task alerts")];
  }
  if (platform === "win32" || platform === "linux") {
    if (kind === "accessibility") return [t("桌面操作", "Desktop control"), platform === "win32"
      ? t("通过 Windows UI 自动化操作应用", "Control apps with Windows UI Automation")
      : t("通过 AT-SPI 读取和操作应用", "Read and control apps with AT-SPI")];
    if (kind === "screen") return [t("窗口预览", "Window preview"), t("查看任务正在操作的窗口", "Preview the window used by a task")];
  }
  const [name, en, description, descEn] = labels[kind];
  return [t(name, en), t(description, descEn)] as const;
}

export function sessionHint(desk?: DesktopSystemPermissions | null) {
  if (desk?.platform === "win32") return t("桌面操作需要登录并保持解锁。管理员窗口和 UAC 确认可能仍需本人操作。文件写入受阻时，请检查账户权限和「受控文件夹访问」。",
    "Stay signed in and unlocked. Elevated windows and UAC prompts may need you at the PC. If writes are blocked, check account permissions and Controlled folder access.");
  if (desk?.platform !== "linux") return;
  const files = t("请确认运行 Kulo 的账户能读写任务目录。", "Check that the Kulo user can read and write the task directory.");
  const session = desk.linuxSession === "headless" ? t("未检测到图形会话。请在已登录的桌面中启动 Kulo，命令行任务可继续使用。",
    "No graphical session detected. Start Kulo in a signed-in desktop session. Command-line tasks remain available.")
    : desk.linuxSession === "wayland" ? t("Wayland 下无法预览指定窗口。共享屏幕时，系统仍可能要求选择画面。",
      "Individual window previews are unavailable on Wayland. Screen sharing may still open the system picker.")
    : t("请保持图形会话可用，并为应用启用辅助功能服务（AT-SPI）。",
      "Keep the graphical session available and enable the accessibility service (AT-SPI) for your apps.");
  return [session, files].join(" ");
}

export function effectiveState(kind: Kind, state: State | undefined, desk?: DesktopSystemPermissions | null): State | undefined {
  if (desk?.platform !== "linux") return state;
  if (kind === "screen" && (desk.linuxSession === "wayland" || desk.linuxSession === "headless")) return "unsupported";
  if (kind === "accessibility" && desk.linuxSession === "headless") return "unknown";
  return state;
}

export const manualPermission = (k: Kind, native: boolean) =>
  k === "full-disk-access" || k === "files-folders" || k === "local-network" || (k === "notifications" && native);
export const ready = (s?: State) => s === "granted" || s === "not-required";
export const canRequest = (s?: State) => s !== undefined && !ready(s) && s !== "restricted" && s !== "unsupported";

export function permissionHint(kind: Kind, platform: string, canReveal: boolean, state?: State) {
  const app = canReveal ? "Kulo.app" : t("启动 Kulo 的应用", "the app that started Kulo");
  switch (kind) {
    case "screen": return t(
      `在「录屏与系统录音」中开启 ${app}。若列表里没有它，点「＋」添加。按系统提示退出并重新打开后再检查。`,
      `Enable ${app} under Screen & System Audio Recording. Use + if it is missing. Reopen the app if prompted, then check again.`);
    case "accessibility": return t(`在「辅助功能」中允许 ${app} 控制电脑。列表中没有时，点「＋」添加。`,
      `Allow ${app} to control your Mac under Accessibility. Use + if it is missing.`);
    case "full-disk-access": return t(
      `此权限可访问其他应用的受保护数据。仅在需要时点「＋」添加 ${app}，开启后按提示重启。Kulo 无法直接核实总开关。`,
      `This grants access to protected data from other apps. If needed, use + to add ${app} and restart when prompted. Kulo cannot verify this switch.`);
    case "files-folders": return t("将依次请求访问桌面、文稿和下载目录，不读取文件内容。请在「文件与文件夹」核对，外部磁盘首次访问时仍可能询问。",
      "Request Desktop, Documents and Downloads without reading file contents. Check Files and Folders. External drives may still prompt on first use.");
    case "local-network": return t("允许连接局域网设备。若没有弹窗，请在「本地网络」中核对开关。Kulo 无法直接读取它。",
      "Allow local device connections. If no prompt appears, check Local Network. Kulo cannot read this switch directly.");
    case "automation": case "automation-mail": case "automation-messages": {
      const target = kind === "automation" ? t("系统事件", "System Events") : kind === "automation-mail" ? t("邮件", "Mail") : t("信息", "Messages");
      return t(`将打开「${target}」以申请控制权限。若未弹窗，请在「自动化」中展开 ${app} 并开启「${target}」。`,
        `Kulo will open ${target} to request control. If no prompt appears, expand ${app} in Automation and enable ${target}.`);
    }
    case "notifications": return platform === "browser"
      ? t("在浏览器的网站设置中允许通知。", "Allow notifications in site settings.")
      : t("将发送一条本机测试通知。若未收到，请在系统通知设置中允许 Kulo 发送提醒，并检查勿扰模式。",
        "A local test notification will appear. If it does not, allow Kulo notifications and check Do Not Disturb.");
    case "microphone": case "camera": {
      if (platform === "win32") return t("请在 Windows 隐私设置中开启访问，并允许桌面应用使用此设备。",
        "Enable access in Windows privacy settings and allow desktop apps to use this device.");
      if (platform === "darwin" && state === "denied") return t("请在系统设置中允许 Kulo 访问，必要时重启应用。",
        "Allow Kulo access in System Settings and reopen the app if necessary.");
      if (state === "denied") return t("请在网站或系统隐私设置中允许访问，然后重新检查。",
        "Allow access in site or system privacy settings, then check again.");
      if (platform !== "darwin") return t("将短暂开启设备以确认访问权限，随后立即关闭，不保存或上传内容。",
        "The device will turn on briefly to check access, then stop. Nothing is saved or uploaded.");
      return kind === "camera" ? t("用于当前设备的视频通话。", "For video calls on this device.")
        : t("用于当前设备的语音输入和通话。", "For voice input and calls on this device.");
    }
  }
}
