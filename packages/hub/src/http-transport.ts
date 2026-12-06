import { resolveHttpProxyUrlForTarget } from "@earendil-works/pi-ai/utils/node-http-proxy";
import {
  Agent, Dispatcher1Wrapper, EnvHttpProxyAgent, ProxyAgent,
  getGlobalDispatcher, setGlobalDispatcher, type Dispatcher,
} from "undici";
import { isPrivateLocalModelEndpoint } from "./local-model-endpoint.js";

let direct: Agent | undefined;
const processFetch = globalThis.fetch;
const proxies = new Map<string, ProxyAgent>();
let installation: { owners: number; previous: Dispatcher; agent: Dispatcher; transport?: EnvHttpProxyAgent } | undefined;
const REDIRECTS = new Set([301, 302, 303, 307, 308]);

export const getDirectDispatcher = (): Dispatcher => new Dispatcher1Wrapper((direct ??= new Agent()));

const preventGoogleKeyRedirects: Dispatcher.DispatcherComposeInterceptor = (dispatch) => (options, handler) => {
  const h = options.headers;
  const names = Array.isArray(h) ? h.filter((_, i) => i % 2 === 0) : [...new Headers((h ?? undefined) as ConstructorParameters<typeof Headers>[0]).keys()];
  if (!names.some((name) => name.toLowerCase() === "x-goog-api-key")) return dispatch(options, handler);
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

async function runTransportFetch(input: Parameters<typeof fetch>[0], init: Parameters<typeof fetch>[1], bypassLocal: boolean): Promise<Response> {
  const request = new Request(input, init);
  let proxy: URL | undefined;
  try {
    proxy = bypassLocal && isPrivateLocalModelEndpoint(request.url) ? undefined : resolveHttpProxyUrlForTarget(request.url);
  } catch {
    throw new Error("HTTP 代理配置无效，请检查代理地址。");
  }
  let dispatcher: Dispatcher;
  if (proxy) {
    let agent = proxies.get(proxy.href);
    if (!agent) proxies.set(proxy.href, (agent = new ProxyAgent({ uri: proxy.href, proxyTunnel: true })));
    dispatcher = agent;
  } else dispatcher = direct ??= new Agent();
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
    const agent = (transport ?? previous).compose(preventGoogleKeyRedirects);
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
    const owned: Dispatcher[] = [...proxies.values(), ...(direct ? [direct] : []), ...(retained.transport ? [retained.transport] : [])];
    proxies.clear();
    direct = undefined;
    await Promise.all(owned.map((a) => a.destroy()));
  };
}
