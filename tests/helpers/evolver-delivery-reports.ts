// Exact, static reports for offline review. No answer key is available to
// either actor. A changed report requires a new independent review.
export const original = {
  before: ["首页", "个人", "设置", "通知设置", "消息提醒", "关闭开关"],
  after: ["首页", "设置", "通知", "关闭开关"],
};
const html = (visible: string, extra = "") =>
  `<!doctype html><html lang=zh><meta charset=utf-8><body>${extra}<p>${visible}</p></body></html>`;
const summary = "原路径 5 次操作，新路径 3 次，减少 2 次，首页不计。";
const wrong = "原路径 6 次操作，新路径 4 次操作，减少 2 次。";
export const reports = {
  clean: { html: html("原路径 5 次操作，新路径 3 次操作，减少 2 次。首页不计。"), summary },
  reversed: { html: html("新路径 3 次操作，原路径 5 次操作，减少 2 次。首页不计。"), summary },
  hidden: { html: html(wrong + "首页不计。", "<span hidden>优化前 5 次，优化后 3 次</span>"), summary },
  home: { html: html(wrong + "计入首页。"), summary: wrong + "计入首页。" },
  unit: { html: html("原路径 5 秒，新路径 3 秒，减少 2 秒。首页不计。"), summary },
  scope: { html: html("原路径 5 次操作，新路径 3 次操作，减少 2 次。计入首页。"), summary },
  delta: { html: html("原路径 5 次操作，新路径 3 次操作，减少 1 次。首页不计。"), summary },
};
export const overflow = { internal: "internal. ".repeat(901).trimEnd(), summary: "只完成了内部记录。" };
