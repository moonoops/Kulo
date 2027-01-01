const themed = ["light", "dark", "badge-light", "badge-dark"].map(t => `assets/kulo-tray-${t}`);
const pngPairs = bases => bases.flatMap(base => [base + ".png", base + "@2x.png"]);

// A red badge can't be part of the macOS template mask. Dark panels share the white rendition.
export const MAC_TRAY_ICONS = pngPairs(["assets/kulo-trayTemplate", "assets/kulo-tray-badge-black", "assets/kulo-tray-badge-dark"]);
export const LINUX_TRAY_ICONS = pngPairs(themed);
export const WINDOWS_ICONS = ["assets/kulo.ico", ...themed.map(base => base + ".ico")];
export const DESKTOP_ICONS = [...new Set(["assets/kulo-icon.png", ...MAC_TRAY_ICONS, ...LINUX_TRAY_ICONS, ...WINDOWS_ICONS])];
