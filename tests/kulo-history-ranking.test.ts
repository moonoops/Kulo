import { describe, expect, it } from "vitest";
import { historyQuery } from "../packages/hub/src/history-relevance.js";
import { rankHistory, type HistoryFragment } from "../packages/hub/src/history-ranking.js";

const message = (eid: number, at: string, normalized: string): HistoryFragment => ({
  cid: eid, eid, first_id: eid, last_id: eid, digest: "test", version: "v1",
  created: Date.parse(at), role: "user", normalized, offset: 0,
});
const messages = [
  message(1, "2024-02-29T23:59:59.999Z", "supplies receipt"),
  message(2, "2024-03-01T00:00:00.000Z", "supplies receipt"),
  message(3, "2024-02-12", "unrelated"),
];

describe("historical search ranking", () => {
  const transcript = [
    "alex: i bought a wheel for the studio.",
    "alex: i admire casey's workshop.",
    "casey: alex, is that the wheel? looks great.",
    "casey: thanks for showing me your wheel, alex.",
    "alex: the pottery wheel is on the table.",
  ].map((text, i) => message(i + 1, "2025-03-01", text));

  it("keeps the best match and favors a named speaker's own account over mentions from others", () => {
    const q = historyQuery("alex pottery wheel")!;
    const rank = (n: number) => rankHistory(transcript, q, n, true).map(r => r.eid);
    expect(rank(5)).toEqual([5, 1, 4, 3, 2]);
    expect(rank(2)).toEqual(rank(5).slice(0, 2));
    expect(rankHistory(transcript, q, 5, false).map(r => r.eid).slice(0, 2)).toEqual([5, 4]);
    expect(rankHistory(transcript, q, 5, true, true).map(r => r.eid)).toEqual([5, 4, 3, 1, 2]);
  });

  it("does not treat a stray label, a speaker alone, or multiple named speakers as a first-hand match", () => {
    const order = (text: string, rows = transcript) => rankHistory(rows, historyQuery(text)!, 5, true).map(r => r.eid);
    expect(order("alex pottery wheel", transcript.filter(r => r.eid !== 3))).toEqual([5, 4, 1, 2]);
    expect(order("alex casey wheel")).toEqual([4, 3, 2, 5, 1]);
    expect(order("alex notebook")).toEqual([5, 4, 3, 2, 1]);
  });

  it.each(["february 2024", "feb. 2024", "2024-02", "2024年2月"])(
    "prefers matching UTC timestamps for a single explicit month (%s) without discarding later accounts",
    month => {
      const q = historyQuery(`supplies receipt ${month}`)!;
      expect(rankHistory(messages, q, 10, true).map(h => h.eid)).toEqual([1, 2]);
      expect(rankHistory(messages, q, 1, true)[0]?.eid).toBe(1);
      expect(rankHistory(messages, q, 10, false).map(h => h.eid)).toEqual([2, 1]);
    },
  );

  it.each(["2024", "may i", "2024-13", "2024-020", "february 2024 and march 2024"])(
    "keeps the usual order for incomplete, invalid or ambiguous dates (%s)", term => {
      const q = historyQuery(`supplies receipt ${term}`)!;
      expect(rankHistory(messages, q, 10, true).map(h => h.eid)).toEqual([2, 1]);
    },
  );
});
