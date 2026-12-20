import type { ExecutionTrustMode, ExternalAgentKind } from "@kulo/protocol";
import { getAcpFlavor } from "./external-agent-acp.js";
import { KULO_INTERNAL_SECRET_ENV_RE } from "./trusted-execution.js";

export interface NativeAgentEnvOptions {
  terminal?: boolean; trustMode?: ExecutionTrustMode; blockedEnvNames?: Iterable<string>;
}

const HOST_SECRETS = new Set((
  "DATABASE_URL POSTGRES_URL POSTGRES_PASSWORD MYSQL_PASSWORD MONGODB_URI REDIS_URL REDIS_PASSWORD " +
  "SUPABASE_SERVICE_ROLE_KEY SUPABASE_JWT_SECRET SLACK_BOT_TOKEN SLACK_SIGNING_SECRET SLACK_APP_TOKEN " +
  "DISCORD_BOT_TOKEN TELEGRAM_BOT_TOKEN NPM_TOKEN NODE_AUTH_TOKEN PYPI_API_TOKEN TWINE_PASSWORD " +
  "CARGO_REGISTRY_TOKEN SENTRY_AUTH_TOKEN VERCEL_TOKEN CLOUDFLARE_API_TOKEN NETLIFY_AUTH_TOKEN " +
  "DIGITALOCEAN_ACCESS_TOKEN FLY_API_TOKEN RENDER_API_KEY SENDGRID_API_KEY RESEND_API_KEY " +
  "TWILIO_AUTH_TOKEN MAILGUN_API_KEY"
).split(" "));
const STRIPE_RE = /^STRIPE_(?:SECRET_KEY|WEBHOOK_SECRET|API_KEY|RESTRICTED_KEY)$/i;
const LLM_KEYS = new Set((
  "ANTHROPIC_API_KEY ANTHROPIC_AUTH_TOKEN ANTHROPIC_FOUNDRY_API_KEY CLAUDE_CODE_OAUTH_TOKEN " +
  "OPENAI_API_KEY OPENAI_ADMIN_KEY CODEX_API_KEY GEMINI_API_KEY GOOGLE_API_KEY " +
  "GOOGLE_GENERATIVE_AI_API_KEY XAI_API_KEY DEEPSEEK_API_KEY OPENROUTER_API_KEY KIRO_API_KEY " +
  "GROQ_API_KEY MISTRAL_API_KEY COHERE_API_KEY TOGETHER_API_KEY FIREWORKS_API_KEY " +
  "PERPLEXITY_API_KEY MOONSHOT_API_KEY KIMI_API_KEY DASHSCOPE_API_KEY ZHIPU_API_KEY " +
  "MINIMAX_API_KEY VOLCENGINE_API_KEY ARK_API_KEY"
).split(" "));
const MULTI_VENDOR = new Set<ExternalAgentKind>(["opencode", "cursor", "acp", "hermes", "openclaw", "pi"]);
const STALE_SSH = new Set(["SSH_CLIENT", "SSH_CONNECTION", "SSH_TTY"]);
const truthy = (v?: string) => Boolean(v && /^(?:1|true|yes|on)$/i.test(v.trim()));

function allowedLlmKey(u: string, kind: ExternalAgentKind): boolean {
  if (kind === "claude-code") return u.startsWith("ANTHROPIC_") || u.startsWith("CLAUDE_");
  if (kind === "codex") return u.startsWith("OPENAI_") || u.startsWith("CODEX_");
  if (kind === "copilot") return u.startsWith("COPILOT_");
  if (kind === "gemini-cli" || kind === "antigravity") return u === "GEMINI_API_KEY" || u === "GOOGLE_API_KEY";
  return (getAcpFlavor(kind)?.approvedEnvKeys ?? []).some((k) => k.toUpperCase() === u);
}

/** Pure Layer-1 environment filter for native external agent processes. */
export function filterNativeAgentEnvironment(
  env: NodeJS.ProcessEnv, kind?: ExternalAgentKind, opts?: NativeAgentEnvOptions,
): NodeJS.ProcessEnv {
  const allowAws = (kind === "claude-code" && truthy(env.CLAUDE_CODE_USE_BEDROCK)) || kind === "kiro";
  const allowGcp = (kind === "claude-code" && truthy(env.CLAUDE_CODE_USE_VERTEX)) || kind === "gemini-cli" || kind === "antigravity";
  const trusted = opts?.trustMode === "trusted", terminal = opts?.terminal === true;
  const isolate = (!terminal || trusted) && kind !== undefined && !MULTI_VENDOR.has(kind);
  const stripSsh = Boolean(env.KULO_DESKTOP_DATA_DIR);
  const blocked = new Set(
    [...(opts?.blockedEnvNames ?? [])].filter((n) => typeof n === "string" && n.trim()).map((n) => n.trim().toUpperCase()),
  );
  const out: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(env)) {
    if (value === undefined) continue;
    const u = name.toUpperCase();
    if (KULO_INTERNAL_SECRET_ENV_RE.test(name) || blocked.has(u) || (stripSsh && STALE_SSH.has(u))) continue;
    if (!trusted) {
      if (HOST_SECRETS.has(u) || STRIPE_RE.test(name)) continue;
      if ((u === "AWS_SECRET_ACCESS_KEY" || u === "AWS_SESSION_TOKEN") && !allowAws) continue;
      if (u === "GOOGLE_APPLICATION_CREDENTIALS" && !allowGcp) continue;
    }
    if (LLM_KEYS.has(u) && ((!trusted && terminal) || (isolate && !allowedLlmKey(u, kind)))) continue;
    out[name] = value;
  }
  return out;
}
