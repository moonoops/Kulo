import { act } from "react";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { createDomHarness } from "../../test/helpers/dom-harness";
import { deferred } from "../../test/helpers/react-harness";
import { PersonalBotAvatar } from "../features/personal-bots/personal-bot-avatar";
import { resetMediaSession } from "../kulo-api-rest";
import { CatAvatar } from "./cat-avatar";
import { UserAvatar } from "./user-avatar";

describe("uploaded avatar recovery", () => {
  const dom = createDomHarness();
  beforeAll(() => dom.setup());
  afterEach(async () => {
    await dom.cleanup();
    resetMediaSession();
  });
  afterAll(() => dom.teardown());

  const user = "/api/uploads/att_user_01";
  const cat = "/api/uploads/att_cat_01";
  const session = () => Response.json({ expiresAt: Date.now() + 600_000 });

  it("recovers both avatars when their image requests fail together", async () => {
    dom.mockHttp({ "POST /api/media/session": session });
    await dom.mount(<><UserAvatar avatar={user} /><CatAvatar appearance={cat} animated={false} /></>);
    const images = dom.qa<HTMLImageElement>("img");
    expect(images.map(img => img.getAttribute("src"))).toEqual([user, cat]);
    const refresh = deferred<Response>();
    const calls = dom.mockHttp({
      "POST /api/media/session": (_body: unknown, init?: RequestInit) => {
        init?.signal?.addEventListener("abort", () => refresh.reject(new DOMException("Aborted", "AbortError")));
        return refresh.promise;
      },
    });
    await act(async () => { for (const img of images) img.dispatchEvent(new Event("error")); });
    await act(async () => refresh.resolve(session()));
    expect(calls).toHaveLength(1);
    const retried = dom.qa<HTMLImageElement>("img");
    expect(retried.map(img => img.getAttribute("src"))).toEqual([user, cat]);
    expect(retried.every((img, i) => img !== images[i])).toBe(true);
  });

  it("waits for the media session before loading the original bot avatar", async () => {
    const refresh = deferred<Response>();
    dom.mockHttp({ "POST /api/media/session": () => refresh.promise });
    await dom.mount(<PersonalBotAvatar kind="dots" avatarUrl={cat} />);
    const src = () => dom.q("img").getAttribute("src");
    await act(async () => { dom.q("img").dispatchEvent(new Event("error")); });
    const pendingSrc = src();
    await act(async () => refresh.resolve(session()));
    expect(pendingSrc).toBe(`${cat}?variant=thumb`);
    expect(src()).toBe(cat);
  });
});
