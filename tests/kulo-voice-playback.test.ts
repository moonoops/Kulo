import { expect, it } from "vitest";
import { VoicePlaybackLedger } from "../packages/hub/src/voice-playback.js";

it("keeps unconfirmed audio unknown, including tokens from a different call", () => {
  const first = new VoicePlaybackLedger();
  const next = new VoicePlaybackLedger();
  const id = first.offer(480, 24000)!;
  next.offer(480, 24000);
  next.played(id);
  expect(first.report()).toBeUndefined();
  expect(next.report()).toBeUndefined();
});

it("preserves holes and merges only after the missing packet finishes, across sample rates", () => {
  const call = new VoicePlaybackLedger();
  const a = call.offer(320, 16000)!;
  const b = call.offer(960, 24000)!;
  const c = call.offer(960, 48000)!;
  call.played(c);
  call.played(a);
  call.played(c);
  expect(call.report()).toEqual({ outputMs: 40, renderedMs: 20, rangesMs: [[0, 10], [30, 40]] });
  call.played(b);
  expect(call.report()).toEqual({ outputMs: 40, renderedMs: 40, rangesMs: [[0, 40]] });
});

it("rounds after adding fractional packet lengths", () => {
  const call = new VoicePlaybackLedger();
  for (let i = 0; i < 75; ++i) call.played(call.offer(640, 24000)!);
  expect(call.report()).toEqual({ outputMs: 1000, renderedMs: 1000, rangesMs: [[0, 1000]] });
});
