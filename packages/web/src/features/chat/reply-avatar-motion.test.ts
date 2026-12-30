import { afterEach, expect, it, vi } from "vitest";
import { createReplyAvatarMotion } from "./reply-avatar-motion";

afterEach(() => vi.unstubAllGlobals());

function fixture() {
  let notify: ResizeObserverCallback;
  const disconnect = vi.fn();
  vi.stubGlobal("ResizeObserver", class {
    constructor(cb: ResizeObserverCallback) { notify = cb; }
    observe() {}
    disconnect = disconnect;
  });
  vi.stubGlobal("document", { hidden: false });
  const cancel = vi.fn();
  const animate = vi.fn((_frames: Keyframe[]) => ({ cancel, effect: { getComputedTiming: () => ({ progress: .5 }) } }));
  let rect = { height: 40, bottom: 100 };
  const row = { isConnected: true, querySelector: () => ({ animate }), getBoundingClientRect: () => rect } as unknown as HTMLDivElement;
  function resize(height: number, bottom: number) {
    rect = { height, bottom };
    notify([{ contentRect: { height } } as ResizeObserverEntry], {} as ResizeObserver);
  }
  const motion = createReplyAvatarMotion();
  const stop = motion.follow(row);
  resize(40, 100);
  return { animate, cancel, disconnect, resize, stop, motion, row };
}

it("only follows visible growth and bounds the distance after a large catch-up", () => {
  const { animate, resize } = fixture();
  resize(73, 100); // pinned at the bottom
  resize(73, 70); // scroll only
  expect(animate).not.toHaveBeenCalled();
  resize(106, 83);
  expect(animate.mock.calls[0]![0][0]?.translate).toBe("0 -13px");
  resize(1106, 1083);
  expect(animate.mock.calls[1]![0][0]?.translate).toBe("0 -80px");
});

it("continues from the displayed position on rapid appends and the final row swap", () => {
  const { animate, cancel, disconnect, resize, stop, motion, row } = fixture();
  resize(72, 132);
  resize(104, 164);
  expect(animate.mock.calls[1]![0][0]?.translate).toBe("0 -48px");
  expect(cancel).toHaveBeenCalledOnce();
  if (typeof stop === "function") stop();
  const detach = motion.finish(row);
  if (typeof detach === "function") detach();
  motion.finish(row);
  disconnect.mockClear();
  resize(104, 164);
  expect(animate.mock.calls[2]![0][0]?.translate).toBe("0 -24px");
  expect(disconnect).toHaveBeenCalledOnce();
});
