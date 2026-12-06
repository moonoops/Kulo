import { afterEach, expect, it, vi } from "vitest";
import { ensureMediaSession, getAuthTokenFromUrl } from "./kulo-api";
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});
const stubWin = (search = "", hash = "", replaceState = vi.fn()) => {
  const s = new Map<string, string>();
  const location = { pathname: "/", search, hash };
  vi.stubGlobal("window", {
    location, history: { state: { idx: 1 }, replaceState },
    sessionStorage: { getItem: (k: string) => s.get(k) ?? null, setItem: (k: string, v: string) => s.set(k, v) },
  });
  return { location, replaceState };
};
it("absorbs ?token= & aborts stuck media session", async () => {
  const TOK = "secret-token-123";
  const QS = "?topic=t1&view=chat";
  const { location, replaceState } = stubWin(`?topic=t1&token=${TOK}&view=chat`, "#bottom", vi.fn((_s, _t, next: string) => {
    const u = new URL(next, "http://127.0.0.1:7788");
    Object.assign(location, { pathname: u.pathname, search: u.search, hash: u.hash });
  }));
  expect(getAuthTokenFromUrl()).toBe(TOK);
  expect(replaceState).toHaveBeenCalledWith({ idx: 1 }, "", `/${QS}#bottom`);
  expect([location.search, location.hash, getAuthTokenFromUrl()]).toEqual([QS, "#bottom", TOK]);
  stubWin();
  const sigs: AbortSignal[] = [];
  vi.stubGlobal("fetch", vi.fn((_u: string, init?: RequestInit) => {
    const sig = init?.signal as AbortSignal;
    sigs.push(sig);
    if (sigs.length === 1) {
      return new Promise<Response>((_, rej) =>
        sig.addEventListener("abort", () => rej(new DOMException("Aborted", "AbortError")), { once: true }),
      );
    }
    const limits = { imageBytes: 1, audioBytes: 1, videoBytes: 1, fileBytes: 1, messageBytes: 1, maxAttachments: 1 };
    return Promise.resolve(Response.json({ expiresAt: Date.now() + 600_000, limits }));
  }));
  const [first, second] = [ensureMediaSession(true), ensureMediaSession(true)];
  expect([sigs.length, sigs[0]?.aborted, sigs[1]?.aborted]).toEqual([2, true, false]);
  await expect(first).rejects.toThrow();
  expect((await second).limits.maxAttachments).toBe(1);
});
