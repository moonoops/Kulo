import { act, useState } from "react";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { createDomHarness } from "../../../test/helpers/dom-harness";
import { makeLiveState, makeTopic, noop } from "../../../test/helpers/fixtures";
import { ConversationHistoryPanel } from "../chat/conversation-history-panel";
import { useHistoryRail } from "../collaboration/workspace";
import type { AppShortcutCommand } from "../shortcuts/shortcuts";
import { useWorkbenchOverlays, useWorkbenchShortcuts } from "./use-workbench-state";

const dom = createDomHarness();
const topic = makeTopic();
beforeAll(() => dom.setup());
afterEach(async () => {
  await dom.cleanup();
  delete window.kuloDesktop;
  vi.restoreAllMocks();
});
afterAll(() => dom.teardown());

function Workbench({ inline = true, settingsMode = false, projectedTicketId }: {
  inline?: boolean; settingsMode?: boolean; projectedTicketId?: string;
}) {
  const [drawer, setDrawer] = useState(false);
  const rail = useHistoryRail("workspace", settingsMode || projectedTicketId ? undefined : topic.id, inline, drawer, () => setDrawer(c => !c));
  const ov = useWorkbenchOverlays({ connected: false, sendWsWithAck: vi.fn() });
  useWorkbenchShortcuts({
    ov, onFindInConversation: rail.findInConversation, settingsMode, projectedTicketId, topics: [topic],
    live: makeLiveState(), responseMessages: [], runGuarded: noop, onCreateTopic: noop, onEnterSettings: noop,
    onExitSettings: noop, onTogglePanel: noop, onOpenChatTopic: noop, onCloseProjection: noop, onAbortGeneration: noop, onSaveActive: noop,
  });
  return <>
    {ov.searchOpen && <div role="dialog" data-kulo-overlay="conversation-search" />}
    {rail.history && <div role={drawer ? "dialog" : undefined} data-kulo-overlay={drawer ? "workbench-drawer" : undefined}>
      <ConversationHistoryPanel key={rail.version} isLocal topicId={topic.id} topics={[topic]} initialFilter={rail.initialFilter}
        onFilesChange={rail.onFilesChange} onNavigate={noop} onClose={rail.closeHistory} />
    </div>}
  </>;
}

async function press(key: string) {
  const event = Object.assign(new Event("keydown", { bubbles: true, cancelable: true }), { key, metaKey: true });
  await act(async () => { document.dispatchEvent(event); });
  return event.defaultPrevented;
}

it("opens history instead of the global search dialog and refocuses without clearing the search", async () => {
  await dom.mount(<Workbench />);
  expect(await press("f")).toBe(true);
  expect(dom.q('[data-kulo-overlay="conversation-search"]')).toBeNull();
  const input = dom.q<HTMLInputElement>(".kulo-history input");
  expect(input).toBeInstanceOf(HTMLInputElement);
  await dom.click("文件");
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "notes");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const focus = vi.spyOn(input, "focus");
  expect(await press("f")).toBe(true);
  expect(focus).toHaveBeenCalled();
  expect(dom.q(".kulo-history input")).toBe(input);
  expect(input.value).toBe("notes");
  expect(dom.named("文件").getAttribute("aria-pressed")).toBe("true");
  expect(await press("k")).toBe(true);
  expect(dom.q('[data-kulo-overlay="conversation-search"]')).toBeTruthy();
  const focusedAfterClose = vi.fn();
  focus.mockImplementation(() => {
    if (!dom.q('[data-kulo-overlay="conversation-search"]')) focusedAfterClose();
  });
  expect(await press("f")).toBe(true);
  expect(focusedAfterClose).toHaveBeenCalled();
  expect(dom.q('[data-kulo-overlay="conversation-search"]')).toBeNull();
  expect(dom.q(".kulo-history input")).toBe(input);
});

it("handles desktop Find in the history drawer without closing it", async () => {
  let command!: (name: AppShortcutCommand) => void;
  Object.assign(window, { kuloDesktop: { onCommand: (listener: typeof command) => { command = listener; return noop; } } });
  await dom.mount(<Workbench inline={false} />);
  expect(await press("f")).toBe(false);
  await act(async () => command("search-conversations"));
  expect(dom.q('[data-kulo-overlay="conversation-search"]')).toBeTruthy();
  await act(async () => command("find-in-conversation"));
  expect(dom.q('[data-kulo-overlay="conversation-search"]')).toBeNull();
  const input = dom.q<HTMLInputElement>('[data-kulo-overlay="workbench-drawer"] .kulo-history input');
  expect(input).toBeInstanceOf(HTMLInputElement);
  const focus = vi.spyOn(input, "focus");
  await act(async () => command("find-in-conversation"));
  expect(focus).toHaveBeenCalled();
  expect(dom.q(".kulo-history input")).toBe(input);
});

it("leaves Find alone outside conversations and behind unrelated overlays", async () => {
  await dom.mount(<Workbench settingsMode />);
  expect(await press("f")).toBe(false);
  await dom.mount(<Workbench projectedTicketId="ticket" />);
  expect(await press("f")).toBe(false);
  await dom.mount(<><Workbench /><div role="alertdialog" /></>);
  expect(await press("f")).toBe(false);
  expect(dom.q(".kulo-history")).toBeNull();
});

it("keeps the settings save shortcut in the user memory editor but blocks it during confirmation", async () => {
  const editor = <div role="dialog" data-kulo-overlay="user-memory" />;
  await dom.mount(<><Workbench settingsMode />{editor}</>);
  expect(await press("s")).toBe(true);
  expect(await press("k")).toBe(false);
  await dom.mount(<><Workbench settingsMode />{editor}<div role="alertdialog" /></>);
  expect(await press("s")).toBe(false);
  await dom.mount(<><Workbench settingsMode /><div role="dialog" /></>);
  expect(await press("s")).toBe(false);
});
