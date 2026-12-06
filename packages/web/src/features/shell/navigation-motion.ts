import { interruptSettingsTransition } from "./settings-transition";

const SURFACE = '[data-kulo-navigation-key], .tabs__panel[role="tabpanel"]';
const INACTIVE = '[hidden], [inert], [data-inert="true"], [aria-hidden="true"], [data-exiting="true"]';
const EASING = "cubic-bezier(.2,.7,.2,1)";
interface SurfaceState { key: string; active: boolean; ready: boolean }

export function installNavigationMotion(root: HTMLElement = document.body): () => void {
  const docRoot = root.ownerDocument.documentElement;
  const media = window.matchMedia("(prefers-reduced-motion: reduce)");
  const states = new WeakMap<HTMLElement, SurfaceState>();
  const tabs = new WeakMap<HTMLElement, number>();
  const running = new Map<HTMLElement, Animation>();
  const pending = new Set<HTMLElement>();
  let frame: number | undefined;

  const reduced = () => media.matches || Boolean(root.closest('[data-reduce-motion="true"]'));
  const stateOf = (el: HTMLElement): SurfaceState => ({
    key: el.dataset.kuloNavigationKey ?? el.id, active: !el.closest(INACTIVE), ready: el.dataset.kuloNavigationReady !== "false",
  });
  const tabPos = (el: HTMLElement) => {
    const group = el.matches('.tabs__panel[role="tabpanel"]') ? el.closest<HTMLElement>(".tabs") : null;
    if (!group) return undefined;
    const label = el.getAttribute("aria-labelledby");
    const index = [...group.querySelectorAll<HTMLElement>('[role="tab"]')]
      .filter((t) => t.closest(".tabs") === group)
      .findIndex((t) => t.id === label);
    return index < 0 ? undefined : { group, index };
  };
  const cancel = (el: HTMLElement) => {
    running.get(el)?.cancel();
    running.delete(el);
  };
  const cancelBranch = (parent: HTMLElement) => {
    for (const el of running.keys()) if (el === parent || parent.contains(el)) cancel(el);
  };
  const stopReduced = () => {
    if (!reduced()) return;
    for (const el of running.keys()) cancel(el);
    if (docRoot.dataset.kuloTransition) interruptSettingsTransition();
  };

  function flush() {
    frame = undefined;
    for (const el of running.keys()) if (!root.contains(el)) cancel(el);
    const entering = [...pending].filter((el) => root.contains(el)).flatMap((el) => {
      const before = states.get(el);
      const next = stateOf(el);
      const pos = tabPos(el);
      const dir = pos && pos.index < (tabs.get(pos.group) ?? pos.index) ? -1 : 1;
      states.set(el, next);
      if (next.active && pos) tabs.set(pos.group, pos.index);
      if (!next.active || !next.ready) {
        cancelBranch(el);
        return [];
      }
      return !before || before.key !== next.key || !before.active || !before.ready ? [{ el, before, pos, dir }] : [];
    });
    pending.clear();
    if (reduced()) return stopReduced();
    if (docRoot.dataset.kuloTransition && entering.some((e) => e.before)) interruptSettingsTransition();
    if (docRoot.dataset.kuloTransition) return;

    for (const { el, pos, dir } of entering) {
      if (
        el.closest('[data-kulo-navigation="none"], [data-entering], [data-exiting]')
        || entering.some((o) => o.el !== el && o.el.contains(el))
        || [...running.keys()].some((p) => p !== el && p.contains(el))
        || !el.getClientRects().length || typeof el.animate !== "function"
      ) continue;
      const cur = running.has(el) ? getComputedStyle(el) : undefined;
      const content = el.dataset.kuloNavigation === "content";
      const offset = pos ? `${8 * dir * (getComputedStyle(pos.group).direction === "rtl" ? -1 : 1)}px 0px` : content ? "0px 4px" : "0px 0px";
      cancelBranch(el);
      const anim = el.animate(
        [{ opacity: cur?.opacity ?? "0", translate: cur?.translate === "none" ? offset : cur?.translate ?? offset }, { opacity: "1", translate: "0px 0px" }],
        { duration: pos || content ? 160 : 140, easing: EASING },
      );
      anim.id = "kulo-navigation";
      running.set(el, anim);
      const release = () => void (running.get(el) === anim && running.delete(el));
      void anim.finished.then(release, (err: unknown) => {
        release();
        if (!(err instanceof DOMException && err.name === "AbortError")) console.error("页面过渡未完成。", err);
      });
    }
  }

  for (const el of root.querySelectorAll<HTMLElement>(SURFACE)) {
    const st = stateOf(el);
    states.set(el, st);
    const pos = st.active && tabPos(el);
    if (pos) tabs.set(pos.group, pos.index);
  }
  const obs = new MutationObserver((records) => {
    for (const r of records) {
      if (r.type === "childList") {
        for (const n of r.addedNodes) {
          if (!(n instanceof HTMLElement)) continue;
          if (n.matches(SURFACE)) pending.add(n);
          for (const el of n.querySelectorAll<HTMLElement>(SURFACE)) pending.add(el);
        }
      } else if (r.target instanceof HTMLElement && r.target.matches(SURFACE)) pending.add(r.target);
    }
    stopReduced();
    if (frame === undefined && (pending.size || running.size)) frame = requestAnimationFrame(flush);
  });
  obs.observe(root, { childList: true, subtree: true, attributes: true, attributeFilter: ["data-kulo-navigation-key", "data-kulo-navigation-ready", "inert", "data-inert", "hidden", "aria-hidden"] });
  const prefObs = new MutationObserver(stopReduced);
  prefObs.observe(docRoot, { subtree: true, attributes: true, attributeFilter: ["data-reduce-motion"] });
  media.addEventListener("change", stopReduced);
  return () => {
    obs.disconnect();
    prefObs.disconnect();
    media.removeEventListener("change", stopReduced);
    if (frame !== undefined) cancelAnimationFrame(frame);
    pending.clear();
    for (const el of running.keys()) cancel(el);
  };
}
