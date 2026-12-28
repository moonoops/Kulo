import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "@typescript/typescript6";
import { expect, it } from "vitest";

// React may run a state updater after dispatch, when currentTarget is already null.
function capturedEventReads(source: string, fileName = "example.tsx"): string[] {
  const file = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true);
  const hits: string[] = [];
  function visit(node: ts.Node) {
    if (ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.expression)) {
      const name = node.expression.text;
      let deferred = false;
      for (let p: ts.Node | undefined = node.parent; p; p = p.parent) {
        if (!ts.isArrowFunction(p) && !ts.isFunctionExpression(p) && !ts.isFunctionDeclaration(p)) continue;
        const param = p.parameters.find(arg => ts.isIdentifier(arg.name) && arg.name.text === name);
        if (param) {
          const attr = ts.isJsxExpression(p.parent) ? p.parent.parent : undefined;
          const handler = attr && ts.isJsxAttribute(attr) && /^on[A-Z]/.test(attr.name.getText(file))
            && /^(currentTarget|target|nativeEvent|clipboardData|dataTransfer|clientX|clientY|pointerId)$/.test(node.name.text);
          if (deferred && (handler || /\w*Event\b/.test(param.type?.getText(file) ?? ""))) {
            const line = file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1;
            hits.push(`${fileName}:${line} ${node.getText(file)}`);
          }
          break;
        }
        const call = p.parent;
        if (ts.isCallExpression(call) && /(?:^|\.)(set[A-Z]\w*|requestAnimationFrame|queueMicrotask|then|catch|finally)$/.test(call.expression.getText(file))) {
          deferred = true;
        }
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(file);
  return hits;
}

it("distinguishes deferred event reads from captured values and updater parameters", () => {
  expect(capturedEventReads("<img onLoad={e => setView(v => ({...v, w: e.currentTarget.naturalWidth}))} />"))
    .toEqual(["example.tsx:1 e.currentTarget"]);
  expect(capturedEventReads("function key(e: KeyboardEvent) { setPage(p => p + Number(e.key)) }"))
    .toEqual(["example.tsx:1 e.key"]);
  expect(capturedEventReads("<Editor onUpdate={session => setDraft(d => ({...d, id: session.id}))} />")).toEqual([]);
  expect(capturedEventReads("<img onLoad={e => { const w = e.currentTarget.naturalWidth; setView(e => ({...e, w, h: e.h})) }} />"))
    .toEqual([]);
});

it("captures UI event values before passing work to state updaters", () => {
  const root = fileURLToPath(new URL("../packages/web/src/", import.meta.url));
  const files = readdirSync(root, { recursive: true }).filter(f => /\.tsx?$/.test(f) && !f.includes(".test."));
  expect(files.length).toBeGreaterThan(0);
  expect(files.flatMap(f => {
    const source = readFileSync(join(root, f), "utf8");
    return /\b(on[A-Z]\w*|\w*Event)\b/.test(source) ? capturedEventReads(source, f) : [];
  })).toEqual([]);
});
