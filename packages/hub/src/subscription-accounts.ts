import { randomBytes } from "node:crypto";
import type { Api, AssistantMessageEvent, Credential, CredentialStore, Model, Provider, StreamOptions, TranscriptContext } from "@earendil-works/pi-ai";
import { lazyStream } from "@earendil-works/pi-ai/api/lazy";
import { builtinProviders } from "@earendil-works/pi-ai/providers/all";
import { extractOAuthAccountLabelFromCredential, persistedOAuthAccountLabel } from "./oauth-account-identity.js";

// Existing subscriptions keep their original provider ID. Additional accounts have
// a distinct provider ID everywhere pi-ai keys credentials, models and caches.
export const oauthAccountBase = (id: string) => /^oauth-([a-z0-9-]+)-[a-f0-9]{24}$/.exec(id)?.[1];
export const newOAuthAccountId = (base: string) => `oauth-${base}-${randomBytes(12).toString("hex")}`;
export const oauthAccountName = (credential?: Credential) =>
  credential?.type === "oauth" && typeof credential.kuloConnectionName === "string" ? credential.kuloConnectionName : undefined;

// Login and refresh can both replace the whole credential. Keep the label under
// the same lock as the tokens, including a rename concurrent with a refresh.
export function withOAuthAccountNames(store: CredentialStore, initialName: (id: string) => string | undefined): CredentialStore {
  return {
    read: (id, options) => store.read(id, options),
    list: (options) => store.list(options),
    delete: (id, options) => store.delete(id, options),
    modify: (id, update, options) => store.modify(id, async (current) => {
      const next = await update(current);
      if (next?.type !== "oauth") return next;
      const name = oauthAccountName(current) ?? initialName(id);
      const freshLabel = extractOAuthAccountLabelFromCredential(next, { includePersisted: false });
      const accountLabel = freshLabel ?? persistedOAuthAccountLabel(next) ?? persistedOAuthAccountLabel(current);
      return {
        ...next,
        ...(name ? { kuloConnectionName: name } : {}),
        ...(accountLabel ? { kuloAccountLabel: accountLabel } : {}),
      };
    }, options),
  };
}

// The SDK selects vendor-specific request fields, tool-call formats and headers
// by model.provider *after* resolving the credential. Translate only at that
// boundary, keeping account identity on all messages the Hub observes.
async function* accountEvents(source: AsyncIterable<AssistantMessageEvent>, id: string): AsyncGenerator<AssistantMessageEvent> {
  for await (const event of source) {
    if (event.type === "done") yield { ...event, message: { ...event.message, provider: id } };
    else if (event.type === "error") yield { ...event, error: { ...event.error, provider: id } };
    else yield { ...event, partial: { ...event.partial, provider: id } };
  }
}

function accountOptions<T extends StreamOptions>(options: T | undefined, id: string): T | undefined {
  if (!options) return undefined;
  const { onPayload, onResponse, onProviderStreamEvent } = options;
  const bind = <V, R>(fn: (value: V, model: Model<Api>) => R) =>
    (value: V, model: Model<Api>) => fn(value, { ...model, provider: id });
  return {
    ...options, onPayload: onPayload && bind(onPayload), onResponse: onResponse && bind(onResponse),
    onProviderStreamEvent: onProviderStreamEvent && bind(onProviderStreamEvent),
  };
}

export function oauthAccountProvider(id: string, name: string): Provider<Api> {
  const base = oauthAccountBase(id);
  // Dynamic providers retain mutable discovery state. Never share it or the
  // vendor's ambient API-key fallback between separately authorized accounts.
  const native = builtinProviders().find((p) => p.id === base);
  if (!native?.auth.oauth) throw new Error("不支持的订阅服务商。");
  const contextForVendor = (context: TranscriptContext): TranscriptContext => ({
    ...context,
    messages: context.messages.map((message) => {
      if (message.role !== "assistant") return message;
      if (message.provider === id) return { ...message, provider: native.id };
      // A message from the original unaliased account is a foreign response.
      return message.provider === native.id ? { ...message, provider: `other-${native.id}` } : message;
    }),
  });
  return {
    ...native, id, name, auth: { oauth: native.auth.oauth },
    getModels: () => native.getModels().map((m) => ({ ...m, provider: id })),
    getAllModels: () => (native.getAllModels?.() ?? native.getModels()).map((m) => ({ ...m, provider: id })),
    stream: (model, context, options) => lazyStream(model, async () => accountEvents(
      native.stream({ ...model, provider: native.id }, contextForVendor(context), accountOptions(options, id)), id,
    ), undefined, options?.signal),
    streamSimple: (model, context, options) => lazyStream(model, async () => accountEvents(
      native.streamSimple({ ...model, provider: native.id }, contextForVendor(context), accountOptions(options, id)), id,
    ), undefined, options?.signal),
  };
}
