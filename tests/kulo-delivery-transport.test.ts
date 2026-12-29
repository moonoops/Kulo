import { describe, expect, it } from "vitest";
import { deliveryTransport, transportFacts, type DeliveryTransport } from "../packages/hub/src/delivery-transport.js";

describe("deliveryTransport and transportFacts", () => {
  it("keeps a private snapshot and projects only counters even when a stored receipt has extra keys", () => {
    const t = deliveryTransport({ id: "writer" });
    t.payload({ model: "writer", input: "private prompt", headers: { "x-note": "private" } });
    t.response(200);
    const snap = t.finish("writer")!;
    t.payload({ model: "next" });
    t.response(500);
    expect(snap).toStrictEqual({ payloads: 1, modelMatched: 1, modelDifferent: 0, httpResponses: 1, http2xx: 1, clientModel: "matched" });
    const stored = { transport: { ...snap, rawBody: "untrusted", url: "not for export" }, prompt: "private" };
    expect(transportFacts([stored])).toStrictEqual({
      observedCalls: 1, payloads: 1, modelMatched: 1, modelDifferent: 0, httpResponses: 1, http2xx: 1,
      clientMatched: 1, clientDifferent: 0,
    });
  });

  it("returns undefined when no valid transport callback was observed", () => {
    expect(deliveryTransport({ id: "main" }).finish()).toBeUndefined();
    expect(deliveryTransport({ id: "main" }).finish("main")).toBeUndefined();
    const t = deliveryTransport({ id: "main" });
    for (const code of [0, -200, 99, 600, 200.5, Number.NaN, Number.POSITIVE_INFINITY]) t.response(code);
    expect(t.finish("main")).toBeUndefined();
    expect(transportFacts([])).toBeUndefined();
    expect(transportFacts([{}])).toBeUndefined();
  });

  it("counts missing, blank, nested, invalid, and unserializable payload models safely", () => {
    const t = deliveryTransport({ id: "main" });
    const circular: Record<string, unknown> = { nested: { model: "main" } };
    circular.self = circular;
    for (const body of [{}, { model: "" }, { model: "   " }, { model: 42 }, circular, null, "raw"]) t.payload(body);
    const receipt = t.finish("   ");
    expect(receipt).toEqual({ payloads: 7, modelMatched: 0, modelDifferent: 0, httpResponses: 0, http2xx: 0 });
    expect(receipt?.clientModel).toBeUndefined();
    const facts = transportFacts([{ transport: receipt }]);
    expect(facts).toStrictEqual({ observedCalls: 1, payloads: 7, modelMatched: 0, modelDifferent: 0 });
  });

  it("counts HTTP retries across different models as one observed call", () => {
    const t = deliveryTransport({ id: "main" });
    t.payload({ model: "main" }); t.response(429);
    t.payload({ model: "alias" }); t.response(503); t.response(99); t.response(600);
    t.payload({ model: "alternate" }); t.response(200);
    const receipt = t.finish("alias");
    expect(receipt).toEqual({ payloads: 3, modelMatched: 1, modelDifferent: 2, httpResponses: 3, http2xx: 1, clientModel: "different" });
    expect(transportFacts([{ transport: receipt }])).toStrictEqual({ observedCalls: 1, payloads: 3, modelMatched: 1, modelDifferent: 2, httpResponses: 3, http2xx: 1, clientMatched: 0, clientDifferent: 1 });
  });

  it("aggregates multi-generation calls and omits unused metric groups", () => {
    const g1 = deliveryTransport({ id: "m1" });
    g1.payload({ model: "m1" });
    g1.response(200);
    const g2 = deliveryTransport({ id: "m1" });
    for (const s of [100, 199, 299, 300, 599]) g2.response(s);
    const g3 = deliveryTransport({ id: "m1" });
    g3.payload({ model: "m2" });
    g3.response(500);
    const r1 = g1.finish("m1");
    const r2 = g2.finish();
    const r3 = g3.finish("m2");
    const httpOnly = transportFacts([{ transport: r2 }]);
    expect(httpOnly).toStrictEqual({ observedCalls: 1, httpResponses: 5, http2xx: 1 });
    expect(transportFacts([{ transport: r1 }, { transport: r2 }, { transport: r3 }, {}])).toStrictEqual({ observedCalls: 3, payloads: 2, modelMatched: 1, modelDifferent: 1, httpResponses: 7, http2xx: 2, clientMatched: 1, clientDifferent: 1 });
  });

  it("ignores malformed partial receipts and rejects unsafe sums", () => {
    const valid: DeliveryTransport = { payloads: 1, modelMatched: 1, modelDifferent: 0, httpResponses: 1, http2xx: 1 };
    const bad: unknown[] = [
      null, { payloads: 2, modelMatched: 1 }, { httpResponses: 1, http2xx: 1 },
      { payloads: 0, modelMatched: 0, modelDifferent: 0, httpResponses: 0, http2xx: 0, clientModel: "matched" },
      { ...valid, modelDifferent: 1 }, { ...valid, http2xx: 2 }, { ...valid, http2xx: -1 },
      { ...valid, payloads: 1.5 }, { ...valid, clientModel: "m1" }, { ...valid, payloads: Number.MAX_SAFE_INTEGER + 1 },
    ];
    const badCalls = bad.map((transport) => ({ transport: transport as DeliveryTransport }));
    expect(transportFacts(badCalls)).toBeUndefined();
    expect(transportFacts([...badCalls, { transport: valid }])).toStrictEqual({ observedCalls: 1, ...valid });
    expect(transportFacts([{ transport: { payloads: Number.MAX_SAFE_INTEGER, modelMatched: 0, modelDifferent: 0, httpResponses: 0, http2xx: 0 } }, { transport: valid }])).toBeUndefined();
  });
});
