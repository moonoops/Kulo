import { useLayoutEffect, useRef, useState } from "react";

interface Link { d: string; active: boolean; connected: boolean }

// Use the rendered node positions so wrapping, font changes and the stacked
// layout don't move the labels off the links. Coordinates are local to the SVG.
function plotLinks(svg: SVGSVGElement, plot: HTMLElement) {
  const origin = svg.getBoundingClientRect();
  const rect = (el: Element) => {
    const r = el.getBoundingClientRect();
    const x = r.left - origin.left, y = r.top - origin.top;
    return { x, y, right: x + r.width, bottom: y + r.height, cx: x + r.width / 2, cy: y + r.height / 2 };
  };
  const links: Link[] = [];
  function visit(container: Element, root: boolean) {
    const source = container.querySelector(root ? ":scope > .kulo-topology-host > .kulo-topology-node" : ":scope > .kulo-topology-node");
    const targets = container.querySelectorAll<HTMLElement>(":scope > .kulo-topology-branches > .kulo-topology-branch");
    if (!source || !targets.length) return;
    const from = rect(source);
    for (const target of targets) {
      const node = target.querySelector(":scope > .kulo-topology-node");
      const edge = target.querySelector(":scope > .kulo-topology-edge");
      if (!node || !edge) continue;
      const to = rect(node), label = rect(edge);
      let d: string;
      if (root) {
        const stacked = from.right > to.x;
        const x = label.x, y = stacked ? from.bottom : from.cy;
        const dir = Math.sign(to.cy - y);
        const r = Math.min(15, Math.abs(to.cy - y) / 2);
        const start = stacked ? "M" + x + " " + y : "M" + from.right + " " + y + " H" + x;
        d = start + " V" + (to.cy - r * dir) + " Q" + x + " " + to.cy + " " + (x + r) + " " + to.cy;
        // Split only the final leg. The trunk can also carry ordinary devices.
        d += target.hasAttribute("data-sync")
          ? ` l4 -2 H${to.x} M${x + r} ${to.cy} l4 2 H${to.x}`
          : " H" + to.x;
      } else if (targets.length === 1) {
        d = "M" + to.cx + " " + from.bottom + " V" + to.y;
      } else {
        // Siblings share a trunk outside their cards. They are not a chain.
        const x = from.x + 6;
        d = "M" + x + " " + (from.bottom - 3) + " V" + (label.cy - 8) + " q0 8 8 8 H" + to.cx + " V" + to.y;
      }
      links.push({ d, active: target.dataset.active === "true", connected: target.dataset.connected === "true" });
      visit(target, false);
    }
  }
  visit(plot, true);
  // Paint the selected route over shared sections of the trunk.
  return links.sort((a, b) => Number(a.active) - Number(b.active) || Number(a.connected) - Number(b.connected));
}

export function TopologyLines() {
  const ref = useRef<SVGSVGElement>(null);
  const [links, setLinks] = useState<Link[]>([]);
  useLayoutEffect(() => {
    const svg = ref.current, plot = svg?.parentElement;
    if (!svg || !plot) return;
    const update = () => setLinks(plotLinks(svg, plot));
    const resize = new ResizeObserver(update);
    const bind = () => {
      resize.disconnect();
      resize.observe(plot);
      plot.querySelectorAll(".kulo-topology-node, .kulo-topology-edge").forEach((n) => resize.observe(n));
      update();
    };
    bind();
    const observer = new MutationObserver((mutations) => {
      if (mutations.some((m) => m.target !== svg && !svg.contains(m.target))) bind();
    });
    observer.observe(plot, { childList: true, subtree: true, attributeFilter: ["data-active", "data-connected", "data-sync"] });
    return () => { observer.disconnect(); resize.disconnect(); };
  }, []);
  return <svg ref={ref} className="kulo-topology-lines" aria-hidden="true">
    {links.map((line, index) => <path key={index} d={line.d} data-active={line.active} data-connected={line.connected} />)}
  </svg>;
}
