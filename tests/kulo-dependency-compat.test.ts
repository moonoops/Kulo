import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { PEER_RUNTIME_DEPS } from "../packages/env/src/peer-installer.js";
import { extractReadablePage } from "../packages/hub/src/web-content.js";

const packages = resolve(import.meta.dirname, "../packages");
const hub = createRequire(join(packages, "hub/package.json"));

describe("runtime dependency compatibility", () => {
  it("installs the same runtime versions on remote peers as on the local Env", () => {
    for (const spec of PEER_RUNTIME_DEPS) {
      const name = spec.slice(0, spec.lastIndexOf("@"));
      const pkg = JSON.parse(readFileSync(join(packages, "env/node_modules", name, "package.json"), "utf8"));
      expect(spec).toBe(pkg.name + "@" + pkg.version);
    }
  });

  it("extracts Chinese text, entities and relative links through Hub and the search provider's ESM parser", () => {
    const url = "https://example.org/articles/one";
    const html = '<!doctype html><html><head><title>测试页面</title></head><body><nav>导航</nav>'
      + '<article><h1>中文与 English</h1><p>桃子 &amp; 李子。中英文交错，内容保留。<a href="/post">链接</a></p></article></body></html>';
    // Resolve ESM-only subpaths from the provider's own dependency tree, as its MCP process does.
    const provider = execFileSync(process.execPath, ["--input-type=module", "-e", `
      import { parseHTML } from "linkedom";
      import { Defuddle } from "defuddle/node";
      import { readFileSync } from "node:fs";
      const { html, url } = JSON.parse(readFileSync(0, "utf8"));
      const { document } = parseHTML(html);
      Object.defineProperty(document, "location", { value: new URL(url), configurable: true });
      const page = await Defuddle(document, url, { markdown: true, useAsync: false });
      process.stdout.write(page.content);
    `], {
      cwd: dirname(hub.resolve("pi-web-access/package.json")),
      input: JSON.stringify({ html, url }), encoding: "utf8", timeout: 10_000,
    });
    for (const content of [extractReadablePage(html, url).content, provider]) {
      expect(content).toContain("桃子 & 李子");
      expect(content).toContain("[链接](https://example.org/post)");
      expect(content).not.toContain("导航");
    }
  });
});
