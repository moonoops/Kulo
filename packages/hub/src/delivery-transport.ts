export type DeliveryTransport = {
  payloads: number; modelMatched: number; modelDifferent: number;
  httpResponses: number; http2xx: number; clientModel?: "matched" | "different";
};

function nonblank(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}

// Count provider callbacks, not requests assumed from the number of generations.
// A provider may omit either hook, report retries or translate a deployment name.
export function deliveryTransport(requested: { id: string }): {
  payload(body: unknown): void;
  response(status: number): void;
  finish(clientModel?: string): DeliveryTransport | undefined;
} {
  const expected = nonblank(requested.id);
  let payloads = 0, modelMatched = 0, modelDifferent = 0, httpResponses = 0, http2xx = 0;

  return {
    payload(body: unknown): void {
      payloads += 1;
      if (body === null || typeof body !== "object") return;
      const observed = nonblank(Object.getOwnPropertyDescriptor(body, "model")?.value);
      if (observed === undefined || expected === undefined) return;
      if (observed === expected) modelMatched += 1;
      else modelDifferent += 1;
    },
    response(status: number): void {
      if (!Number.isInteger(status) || status < 100 || status > 599) return;
      httpResponses += 1;
      if (status >= 200 && status <= 299) http2xx += 1;
    },
    finish(clientModel?: string): DeliveryTransport | undefined {
      if (payloads === 0 && httpResponses === 0) return undefined;
      const snapshot: DeliveryTransport = { payloads, modelMatched, modelDifferent, httpResponses, http2xx };
      const client = nonblank(clientModel);
      if (client !== undefined && expected !== undefined) {
        snapshot.clientModel = client === expected ? "matched" : "different";
      }
      return snapshot;
    },
  };
}

// Project the stored evidence explicitly. Old calls may have none, and a
// partial or inconsistent record must not imply a successful response.
function valid(t: DeliveryTransport): boolean {
  const { payloads, modelMatched, modelDifferent, httpResponses, http2xx, clientModel } = t;
  return [payloads, modelMatched, modelDifferent, httpResponses, http2xx].every(n => Number.isSafeInteger(n) && n >= 0)
    && (payloads > 0 || httpResponses > 0) && modelMatched + modelDifferent <= payloads && http2xx <= httpResponses
    && (clientModel === undefined || clientModel === "matched" || clientModel === "different");
}

export function transportFacts(calls: readonly { transport?: DeliveryTransport }[]) {
  let observedCalls = 0, payloads = 0, modelMatched = 0, modelDifferent = 0;
  let httpResponses = 0, http2xx = 0, clientMatched = 0, clientDifferent = 0;
  for (const { transport: t } of calls) {
    if (!t || !valid(t)) continue;
    observedCalls++;
    payloads += t.payloads;
    modelMatched += t.modelMatched;
    modelDifferent += t.modelDifferent;
    httpResponses += t.httpResponses;
    http2xx += t.http2xx;
    if (t.clientModel === "matched") clientMatched++;
    if (t.clientModel === "different") clientDifferent++;
  }
  if (!observedCalls || !Number.isSafeInteger(payloads) || !Number.isSafeInteger(httpResponses)) return;
  return {
    observedCalls,
    ...(payloads > 0 && { payloads, modelMatched, modelDifferent }),
    ...(httpResponses > 0 && { httpResponses, http2xx }),
    ...(clientMatched + clientDifferent > 0 && { clientMatched, clientDifferent }),
  };
}
