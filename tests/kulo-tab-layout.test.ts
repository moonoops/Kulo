import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { auditCssTabLayout, auditJsxTabLayout } from "./helpers/tab-layout";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const webSrc = path.join(repoRoot, "packages/web/src");
const container = "w-fit max-w-full min-w-0 shrink-0";
const list = "w-max";
const tab = "w-auto shrink-0 whitespace-nowrap";
const jsx = (view: string) => auditJsxTabLayout(`import { Tabs } from "@heroui/react";\n${view}`, "view.tsx");
function sourceFiles(directory: string): string[] {
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const file = path.join(directory, entry.name);
    if (entry.isDirectory()) return entry.name === "__tests__" ? [] : sourceFiles(file);
    return /\.(css|tsx)$/.test(entry.name) && !/\.(test|spec)\.tsx$/.test(entry.name) ? [file] : [];
  }).sort();
}

describe("HeroUI tab width contracts", () => {
  it("keeps all production tabs intrinsic", () => {
    const files = sourceFiles(webSrc).map((file) => ({ name: path.relative(repoRoot, file), source: fs.readFileSync(file, "utf8") }));
    const audits = files.filter((file) => file.name.endsWith(".tsx")).map((file) => auditJsxTabLayout(file.source, file.name));
    expect(audits.reduce((total, audit) => total + audit.slotCount, 0)).toBeGreaterThan(0);
    const slotClasses = new Set(audits.flatMap((audit) => [...audit.slotClasses]));
    const violations = [...audits.flatMap((audit) => audit.violations), ...files.filter((file) => file.name.endsWith(".css")).flatMap((file) => auditCssTabLayout(file.source, file.name, slotClasses))];
    expect(violations, violations.join("\n")).toEqual([]);
  });

  it("rejects the old two-column exception in the topics sidebar", () => {
    const audit = auditJsxTabLayout(`import { Tabs } from "@heroui/react";
      <Tabs data-kulo-sidebar-tabs><Tabs.List className="w-full"><Tabs.Tab className="w-0 flex-1" /></Tabs.List></Tabs>`,
      "packages/web/src/features/topics/topics-sidebar.tsx");
    expect(audit.slotCount).toBe(2);
    expect(audit.violations.filter(message => message.includes("must not stretch"))).toHaveLength(2);
  });

  it("allows full-width content panels while the tab controls stay intrinsic", () => {
    const audit = jsx(`<Tabs className="w-full"><Tabs.ListContainer className="${container}"><Tabs.List className="${list}"><Tabs.Tab className="${tab}" /></Tabs.List></Tabs.ListContainer><Tabs.Panel className="w-full flex-1" /></Tabs>`);
    expect(audit.slotCount).toBe(3);
    expect(audit.violations).toEqual([]);
  });

  it("requires the container cap, content-width list, and explicit auto-width tabs", () => {
    expect(jsx('<><Tabs.ListContainer/><Tabs.List/><Tabs.Tab/></>').violations).toHaveLength(3);
    expect(jsx('<Tabs.Tab className="shrink-0 whitespace-nowrap"/>').violations[0]).toContain("w-auto");
  });

  it.each(["w-full", "md:w-full", "w-[500px]", "sm:w-72", "!w-full", "lg:w-full!"])("rejects forced tab-slot width %s", (width) => {
    expect(jsx(`<Tabs.ListContainer className="${container} ${width}"/>`).violations.some((message) => message.includes("must not stretch"))).toBe(true);
  });

  it.each(["flex-1", "sm:flex-auto", "grow", "md:grow-1", "grid grid-cols-3", "grid-cols-[repeat(3,1fr)]", "basis-1/3", "justify-between"])("rejects equal distribution via %s", (sizing) => {
    expect(jsx(`<Tabs.Tab className="${tab} ${sizing}"/>`).violations.some((message) => message.includes("must not stretch"))).toBe(true);
  });

  it("checks both conditional branches and static template additions", () => {
    expect(jsx('<Tabs.ListContainer className={`' + container + ' ${singleFile ? "hidden" : ""}`}/>').violations).toEqual([]);
    expect(jsx('<Tabs.List className={compact ? "w-max" : "w-full"}/>').violations.length).toBeGreaterThan(0);
    expect(jsx('<Tabs.List className={`w-max ${compact ? "md:w-full" : ""}`}/>').violations.some((message) => message.includes("md:w-full"))).toBe(true);
    expect(jsx('<Tabs.List className={"w-" + "max"}/>').violations).toEqual([]);
  });

  it("resolves HeroUI aliases and namespace imports without checking domain Tabs", () => {
    const audit = auditJsxTabLayout(`import { Tabs as Navigation } from "@heroui/react";
      import * as Hero from "@heroui/react";
      import { Tabs } from "./domain";
      const view = <><Navigation.List/><Hero.Tabs.Tab/><Tabs.List className="w-full"/></>;`, "aliases.tsx");
    expect(audit.slotCount).toBe(2);
    expect(audit.violations).toHaveLength(2);
  });

  it.each(["width: '100%'", "flex: 1", "flexGrow: 1", "gridTemplateColumns: '1fr 1fr'"])("rejects inline tab sizing %s", (style) => {
    expect(jsx(`<Tabs.Tab className="${tab}" style={{${style}}}/>`).violations.some((message) => message.includes("inline width/flex"))).toBe(true);
  });

  it("catches local CSS that reintroduces fixed widths or growing tabs", () => {
    const classes = new Set(["local-tabs", "local-tab"]);
    for (const source of [".local-tabs { width:100%; }", ".local-tab { width:180px; }", ".local-tab { flex:1; }", "@media (min-width:600px) { .wrapper .local-tabs { display:grid; grid-template-columns:repeat(3,1fr); } }", ".local-tab { @apply sm:flex-1; }"]) {
      expect(auditCssTabLayout(source, "style.css", classes)).toHaveLength(1);
    }
    expect(auditCssTabLayout(".kulo-ui .tabs__list { width:100%; }", "style.css", classes)).toHaveLength(1);
  });

  it("allows intrinsic CSS, touch minimums, and full-width panels or descendants", () => {
    const css = `/* .local-tab { width:100%; } */
      .local-tabs { width:fit-content; max-width:100%; min-width:0; }
      .local-tab { width:auto; flex:0 0 auto; min-width:44px; }
      .panel { width:100%; flex:1; }
      .local-tab .description { width:100%; }`;
    expect(auditCssTabLayout(css, "style.css", new Set(["local-tabs", "local-tab"]))).toEqual([]);
  });
});
