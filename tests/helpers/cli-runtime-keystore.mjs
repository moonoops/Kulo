// Preserve the real CLI entry and argv, including symlinks. Only replace the OS store.
import { createHash } from "node:crypto";
import { KuloHub } from "../../packages/hub/dist/index.js";

const open = KuloHub.open.bind(KuloHub);
const keyStore = {
  async getOrCreateKey(namespace) {
    return createHash("sha256").update("headless-fixture").update(namespace).digest();
  },
};
KuloHub.open = (init, ...rest) => open({ ...init, dataProtection: { ...init.dataProtection, keyStore } }, ...rest);
