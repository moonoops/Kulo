import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BackgroundInferenceDiagnostics } from "../packages/hub/src/background-inference-diagnostics.js";
import { useTempDir } from "./helpers/temp-env.js";

function fixture() {
  const root = useTempDir("kulo-inference-");
  const file = path.join(root, "background-inference.jsonl");
  return {
    root, file, log: new BackgroundInferenceDiagnostics(root),
    read: () => fs.readFileSync(file, "utf8").trim().split("\n").map(row => JSON.parse(row)),
  };
}

afterEach(() => vi.restoreAllMocks());

describe("local background inference diagnostics", () => {
  it("correlates concurrent attempts, preserves the first response and records one terminal outcome", () => {
    const { log, file, read } = fixture();
    const clock = vi.spyOn(Date, "now").mockReturnValue(10_000);
    const opts = { diagnosticPurpose: "group_routing", diagnosticRequestId: "private-request" };
    const first = log.start({ ...opts, diagnosticResult: () => "needs_selection" });
    first.model("acp:pi", "google-ai-ultra/gemini-helium", "xhigh");
    const second = log.start(opts);
    expect(read().map(row => row.result)).toEqual(["started", "started"]);
    clock.mockReturnValue(10_030);
    first.dispatched();
    second.firstResponse(8);
    second.success("private answer");
    second.failure(new Error("late error"));
    clock.mockReturnValue(24_000);
    first.firstResponse();
    clock.mockReturnValue(30_000);
    first.firstResponse();
    first.success('{"id":null}');
    const [one, two, secondEnd, firstEnd] = read();
    expect(read()).toHaveLength(4);
    expect(one.requestFingerprint).toMatch(/^[a-f0-9]{16}$/);
    expect(two.requestFingerprint).toBe(one.requestFingerprint);
    expect(one.id).not.toEqual(two.id);
    expect(secondEnd).toMatchObject({ id: two.id, result: "ok", firstResponseMs: 8, durationMs: 30 });
    expect(firstEnd).toMatchObject({
      id: one.id, purpose: "group_routing", provider: "acp:pi", model: "google-ai-ultra/gemini-helium",
      result: "needs_selection", effort: "xhigh", startedAt: 10_000, dispatchedAt: 10_030, firstResponseMs: 14_000,
      durationMs: 20_000, finishedAt: 30_000,
    });
    expect(fs.readFileSync(file, "utf8")).not.toMatch(/private|late error|"id":null/);
    if (process.platform !== "win32") expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  });

  it("excludes aliases, paths, custom model names, messages, error details and callback-controlled return values", () => {
    const { log, file, read } = fixture();
    const info = {
      diagnosticPurpose: "private-purpose", diagnosticRequestId: "private-request",
      systemPrompt: "private-prompt", userContent: "private-message", images: ["private-image"],
    };
    const call = log.start(info);
    call.model("private-account", "https://private-endpoint/v1/private-model", "private-effort");
    call.failure(Object.assign(new Error("private-error"), { code: "private-code", stack: "private-stack" }));
    const alias = log.start({ diagnosticPurpose: "topic_title", diagnosticResult: () => "private-result" as never });
    alias.model("oauth-openai-codex-0123456789abcdef01234567", "private-model");
    alias.success("private-reply");
    const exceptional = log.start({ diagnosticResult: () => { throw new Error("private-exception"); } });
    exceptional.model("local-managed", "/Users/private-owner/model.gguf");
    expect(() => exceptional.success("private-thoughts")).not.toThrow();
    expect(read()[1]).toMatchObject({ result: "request_failed", purpose: "other", provider: "custom",
      model: expect.stringMatching(/^custom#[a-f0-9]{16}$/) });
    expect(read()[3]).toMatchObject({ result: "invalid_response", provider: "openai-codex" });
    expect(read()[5]).toMatchObject({ result: "invalid_response", provider: "local-managed" });
    expect(fs.readFileSync(file, "utf8")).not.toMatch(/private|https|Users|0123456789abcdef01234567/);
  });

  it("distinguishes disabled, unavailable, invalid, timeout, cancellation and authorization failures", () => {
    const { log, read } = fixture();
    for (const code of [
      "assistant_model_disabled", "assistant_model_unavailable", "assistant_model_invalid_response",
      "first_response_timeout", "connect_timeout", "idle_timeout", "total_timeout",
    ]) log.start({}).failure({ code });
    log.start({ signal: AbortSignal.abort() }).failure(new Error());
    log.start({ signal: AbortSignal.abort(new DOMException("deadline", "TimeoutError")) }).failure(new Error());
    log.start({}).failure({ status: 403 });
    log.start({}).failure({ status: 429 });
    log.start({}).failure(new Error(), "idle_timeout");
    log.start({}).success(undefined);
    expect(read().map(row => row.result).filter(result => result !== "started")).toEqual([
      "disabled", "unavailable", "invalid_response", "first_response_timeout", "connect_timeout", "idle_timeout",
      "total_timeout", "cancelled", "deadline_exceeded", "not_authorized", "rate_limited", "idle_timeout", "invalid_response",
    ]);
  });

  it("rotates one private archive across restarts", () => {
    const { log, root, file, read } = fixture();
    const bytes = 512 * 1024;
    fs.writeFileSync(file, "a".repeat(bytes), { mode: 0o600 });
    log.start({}).success("one");
    expect(fs.statSync(file + ".1").size).toBe(bytes);
    fs.writeFileSync(file, "b".repeat(bytes));
    new BackgroundInferenceDiagnostics(root).start({}).success("two");
    expect(read().map(row => row.result)).toEqual(["started", "ok"]);
    expect(fs.readFileSync(file + ".1", "utf8")[0]).toBe("b");
    expect(fs.readdirSync(root)).toHaveLength(2);
  });

  it.skipIf(process.platform === "win32")("rejects links and survives a write failure without logging the path", () => {
    const { log, file, root, read } = fixture();
    const target = path.join(root, "target");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    fs.writeFileSync(target, "unchanged");
    for (const link of [fs.symlinkSync, fs.linkSync]) {
      link(target, file);
      expect(() => log.start({}).success("ok")).not.toThrow();
      expect(fs.readFileSync(target, "utf8")).toBe("unchanged");
      fs.unlinkSync(file);
    }
    expect(warn).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(warn.mock.calls)).not.toContain(root);
    fs.writeFileSync(file, "", { mode: 0o644 });
    log.start({}).success("ok");
    expect(read().at(-1)).toMatchObject({ result: "ok" });
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  });
});
