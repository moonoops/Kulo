import {
  clampThinkingLevel,
  type Api,
  type Model,
  type Provider,
  type ProviderStreams,
} from "@earendil-works/pi-ai";

const GOOGLE_APIS = new Set<string>(["google-generative-ai", "google-vertex"]);

/** Matches Google models that use discrete `thinkingConfig.thinkingLevel` instead of `thinkingBudget`. */
export function usesGoogleThinkingLevel(modelId: string): boolean {
  const id = modelId.toLowerCase();
  return (
    /gemini-3(?:\.\d+)?-(?:pro|flash)/.test(id) ||
    /gemini-(?:[4-9]|[1-9]\d)/.test(id) ||
    id === "gemini-flash-latest" ||
    id === "gemini-flash-lite-latest" ||
    /gemma-?4/.test(id)
  );
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function patchGoogleThinkingPayload(payload: unknown, level: "XHIGH"): unknown {
  if (!isObjectRecord(payload)) return payload;
  const config = payload.config;
  if (!isObjectRecord(config)) return payload;
  const thinkingConfig = config.thinkingConfig;
  if (!isObjectRecord(thinkingConfig) || thinkingConfig.thinkingLevel === undefined) return payload;
  return {
    ...payload,
    config: {
      ...config,
      thinkingConfig: {
        ...thinkingConfig,
        thinkingLevel: level,
      },
    },
  };
}

function composeOnPayload(
  userOnPayload: ((payload: unknown, model: Model<Api>) => unknown | Promise<unknown>) | undefined,
  level: "XHIGH",
): (payload: unknown, model: Model<Api>) => Promise<unknown> {
  return async (payload, chosen) => {
    const patched = patchGoogleThinkingPayload(payload, level);
    if (!userOnPayload) return patched;
    const next = await userOnPayload(patched, chosen);
    return next !== undefined ? next : patched;
  };
}

function resolvesToXhigh(model: Model<Api>, reasoning: unknown): string | undefined {
  if (typeof reasoning !== "string" || !reasoning || reasoning === "off") return undefined;
  const clamped = clampThinkingLevel(model, reasoning as Parameters<typeof clampThinkingLevel>[1]);
  if (clamped === "off") return undefined;
  const mapped = model.thinkingLevelMap?.[clamped];
  const resolved = typeof mapped === "string" ? mapped.toLowerCase() : clamped;
  return resolved === "xhigh" ? clamped : undefined;
}

/**
 * Wraps `google-generative-ai` / `google-vertex` ProviderStreams so models advertising
 * `"xhigh"` (such as `gemini-4-neon` and `gemini-4-hydrogen`) serialize `"XHIGH"` in
 * `config.thinkingConfig.thinkingLevel` without throwing in pi-ai 1.5.2.
 */
export function wrapGoogleThinkingStreams(streams: ProviderStreams): ProviderStreams {
  return {
    ...streams,
    stream(model, context, options) {
      const opts = options as Record<string, unknown> | undefined;
      const thinking = isObjectRecord(opts?.thinking) ? opts.thinking : undefined;
      const requestedLevel = typeof thinking?.level === "string" ? thinking.level.toUpperCase() : undefined;
      if (requestedLevel !== "XHIGH" || !GOOGLE_APIS.has(model.api)) {
        return streams.stream(model, context, options);
      }
      const nextOptions = {
        ...opts,
        thinking: { ...thinking, level: "HIGH" },
        ...(usesGoogleThinkingLevel(model.id)
          ? { onPayload: composeOnPayload(opts?.onPayload as ((p: unknown, m: Model<Api>) => unknown) | undefined, "XHIGH") }
          : {}),
      };
      return streams.stream(model, context, nextOptions as typeof options);
    },
    streamSimple(model, context, options) {
      if (!GOOGLE_APIS.has(model.api)) {
        return streams.streamSimple(model, context, options);
      }
      const clampedKey = resolvesToXhigh(model, options?.reasoning);
      if (!clampedKey) {
        return streams.streamSimple(model, context, options);
      }
      // Route pi-ai through "high" validation and upgrade the wire payload to "XHIGH" for thinkingLevel models.
      const patchedModel: Model<Api> = {
        ...model,
        thinkingLevelMap: { ...model.thinkingLevelMap, [clampedKey]: "high" },
      };
      const opts = options as Record<string, unknown> | undefined;
      const nextOptions = usesGoogleThinkingLevel(model.id)
        ? {
            ...opts,
            onPayload: composeOnPayload(opts?.onPayload as ((p: unknown, m: Model<Api>) => unknown) | undefined, "XHIGH"),
          }
        : options;
      return streams.streamSimple(patchedModel, context, nextOptions as typeof options);
    },
  };
}

/** Wraps stream methods on a built-in Provider whose models may use Google APIs. */
export function wrapGoogleProviderStreams(provider: Provider<Api>): Provider<Api> {
  if (!provider.getModels().some((model) => GOOGLE_APIS.has(model.api)) && provider.id !== "google" && provider.id !== "google-vertex") {
    return provider;
  }
  const wrapped = wrapGoogleThinkingStreams({
    stream: (model, context, options) => provider.stream(model, context, options),
    streamSimple: (model, context, options) => provider.streamSimple(model, context, options),
  });
  return {
    ...provider,
    stream: wrapped.stream as Provider<Api>["stream"],
    streamSimple: wrapped.streamSimple as Provider<Api>["streamSimple"],
  };
}
