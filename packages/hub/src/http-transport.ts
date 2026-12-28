import { resolveHttpProxyUrlForTarget } from "@earendil-works/pi-ai/utils/node-http-proxy";
import { MODEL_TIMEOUTS } from "@kulo/protocol";
import {
  Agent, Dispatcher1Wrapper, EnvHttpProxyAgent, ProxyAgent,
  getGlobalDispatcher, setGlobalDispatcher, type Dispatcher,
} from "undici";
import { isPrivateLocalModelEndpoint } from "./local-model-endpoint.js";

let direct: Agent | undefined;
let directModel: Agent | undefined;
const modelTimeouts = {
  connectTimeout: MODEL_TIMEOUTS.connectMs,
  headersTimeout: MODEL_TIMEOUTS.totalMs,
  bodyTimeout: MODEL_TIMEOUTS.totalMs,
};
const processFetch = globalThis.fetch;
const proxies = new Map<string, ProxyAgent>();
let installation: { owners: number; previous: Dispatcher; agent: Dispatcher; transport?: EnvHttpProxyAgent } | undefined;
const REDIRECTS = new Set([301, 302, 303, 307, 308]);
const REDIRECT_GUARDED_KEY_HEADERS = new Set(["x-goog-api-key", "x-api-key", "api-key"]);

export const getDirectDispatcher = (): Dispatcher => new Dispatcher1Wrapper((direct ??= new Agent()));

function hasGuardedKeyHeader(h: Dispatcher.DispatchOptions["headers"]): boolean {
  if (!h) return false;
  if (Array.isArray(h)) {
    for (let i = 0; i < h.length; i += 2) {
      if (typeof h[i] === "string" && REDIRECT_GUARDED_KEY_HEADERS.has(h[i]!.toLowerCase())) return true;
    }
    return false;
  }
  if (Symbol.iterator in Object(h)) {
    for (const entry of h as Iterable<unknown>) {
      const k = Array.isArray(entry) ? entry[0] : undefined;
      if (typeof k === "string" && REDIRECT_GUARDED_KEY_HEADERS.has(k.toLowerCase())) return true;
    }
    return false;
  }
  return Object.entries(h as Record<string, unknown>).some(([k, v]) => v !== undefined && REDIRECT_GUARDED_KEY_HEADERS.has(k.toLowerCase()));
}

const preventApiKeyRedirects: Dispatcher.DispatcherComposeInterceptor = (dispatch) => (options, handler) => {
  if (!hasGuardedKeyHeader(options.headers)) return dispatch(options, handler);
  return dispatch(options, new Proxy(handler, {
    get(target, prop) {
      if (prop === "onResponseStart") {
        const onStart: NonNullable<Dispatcher.DispatchHandler["onResponseStart"]> = (controller, status, responseHeaders, statusMessage) => {
          if (REDIRECTS.has(status) && responseHeaders.location) return controller.abort(new Error("模型接口发生重定向，已停止请求以保护 API Key。"));
          target.onResponseStart?.(controller, status, responseHeaders, statusMessage);
        };
        return onStart;
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  }));
};

async function runTransportFetch(input: Parameters<typeof fetch>[0], init: Parameters<typeof fetch>[1], forModel: boolean): Promise<Response> {
  const request = new Request(input, init);
  let proxy: URL | undefined;
  try {
    proxy = forModel && isPrivateLocalModelEndpoint(request.url) ? undefined : resolveHttpProxyUrlForTarget(request.url);
  } catch {
    throw new Error("HTTP 代理配置无效，请检查代理地址。");
  }
  let dispatcher: Dispatcher;
  if (proxy) {
    const key = forModel ? `model:${proxy.href}` : proxy.href;
    let agent = proxies.get(key);
    if (!agent) proxies.set(key, (agent = new ProxyAgent({ uri: proxy.href, proxyTunnel: true, ...forModel && modelTimeouts })));
    dispatcher = agent;
  } else if (forModel) dispatcher = directModel ??= new Agent(modelTimeouts);
  else dispatcher = direct ??= new Agent();
  return processFetch(request, { dispatcher: new Dispatcher1Wrapper(dispatcher), redirect: "error" } as RequestInit & { dispatcher: Dispatcher });
}

export const proxyFetch: typeof fetch = (input, init) => runTransportFetch(input, init, false);
export const modelFetch: typeof fetch = (input, init) => runTransportFetch(input, init, true);

export function retainEnvironmentProxy(): () => Promise<void> {
  if (!installation) {
    const env = process.env;
    const fallback = env.all_proxy || env.ALL_PROXY;
    const httpProxy = env.http_proxy || env.HTTP_PROXY || fallback;
    const httpsProxy = env.https_proxy || env.HTTPS_PROXY || fallback;
    const previous = getGlobalDispatcher();
    let transport: EnvHttpProxyAgent | undefined;
    try {
      transport = httpProxy || httpsProxy
        ? new EnvHttpProxyAgent({ httpProxy, httpsProxy, noProxy: env.no_proxy || env.NO_PROXY, proxyTunnel: true })
        : undefined;
    } catch {
      throw new Error("HTTP 代理配置无效，请检查代理地址。");
    }
    const agent = (transport ?? previous).compose(preventApiKeyRedirects);
    installation = { owners: 0, previous, agent, transport };
    setGlobalDispatcher(agent);
  }
  const retained = installation;
  retained.owners++;
  let released = false;
  return async () => {
    if (released) return;
    released = true;
    if (--retained.owners !== 0) return;
    if (getGlobalDispatcher() === retained.agent) setGlobalDispatcher(retained.previous);
    installation = undefined;
    const owned: Dispatcher[] = [...proxies.values(), ...(direct ? [direct] : []),
      ...(directModel ? [directModel] : []), ...(retained.transport ? [retained.transport] : [])];
    proxies.clear();
    direct = directModel = undefined;
    await Promise.all(owned.map((a) => a.destroy()));
  };
}
