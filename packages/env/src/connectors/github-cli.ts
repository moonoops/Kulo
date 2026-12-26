import type { ConnectorCallResult, DeviceConnectorCall, DeviceConnectorCandidate } from "@kulo/protocol";
import { tryJson } from "../platform-fs.js";
import { changed, failed, fingerprint, object, text, type CliRunner } from "./cli-runner.js";

const api = ["api", "--hostname", "github.com", "--method", "GET"];
const positive = (value: unknown, max = Number.MAX_SAFE_INTEGER) => Number.isSafeInteger(value) && Number(value) > 0 && Number(value) <= max;
export async function discoverGitHub(run: CliRunner): Promise<DeviceConnectorCandidate> {
  // Only the authenticated identity is requested. Never run 'gh auth token' or return credential fields.
  const result = await run([...api, "user", "--jq", "{id,login}"], 5_000);
  const identity = object(result.ok ? tryJson(result.stdout) : undefined), login = text(identity.login, 100);
  return positive(identity.id) && /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(login)
    ? { driverId: "gh", ready: true, accountLabel: login, accountFingerprint: fingerprint(["github.com", String(identity.id)]) }
    : { driverId: "gh", ready: false };
}

function issue(value: unknown, short: boolean) {
  const item = object(value), limit = short ? 512 : 32_000;
  if (!positive(item.number) || typeof item.title !== "string") return;
  const body = typeof item.body === "string" ? item.body : "";
  return {
    number: item.number, title: item.title, state: item.state, body: body.slice(0, limit), ...(body.length > limit ? { bodyTruncated: true } : {}),
    url: item.html_url, author: object(item.user).login, comments: item.comments, isPullRequest: Boolean(item.pull_request),
    createdAt: item.created_at, updatedAt: item.updated_at,
  };
}
export async function invokeGitHub(run: CliRunner, request: Extract<DeviceConnectorCall, { driverId: "gh" }>): Promise<ConnectorCallResult> {
  const p = request.params, list = request.action === "list_issues";
  const allowed = list ? ["owner", "repo", "state", "page", "limit"] : ["owner", "repo", "issue_number"];
  const { owner, repo, state = "open", limit = 30, page = 1 } = p;
  if (Object.keys(p).some((k) => !allowed.includes(k)) || typeof owner !== "string" || !/^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/.test(owner) ||
      typeof repo !== "string" || !/^[A-Za-z0-9_.-]{1,100}$/.test(repo) || repo === "." || repo === ".." ||
      (list ? typeof state !== "string" || !["open", "closed", "all"].includes(state) || !positive(limit, 100) || !positive(page, 10) : !positive(p.issue_number))) {
    return failed("invalid_request", "GitHub 查询参数无效。");
  }
  const account = await discoverGitHub(run);
  if (!account.ready) return failed("auth_required", "请检查 GitHub CLI 登录状态。");
  if (account.accountFingerprint !== request.accountFingerprint) return changed();
  const endpoint = `repos/${owner}/${repo}/issues` + (list ? `?state=${state}&per_page=${limit}&page=${page}` : `/${p.issue_number}`);
  const format = "{number,title,state,body:((.body // \"\")[0:" + (list ? "513" : "32001") + "]),html_url,user:{login:.user.login},comments,pull_request:(.pull_request!=null),created_at,updated_at}";
  const result = await run([...api, endpoint, "--include", "--jq", list ? "map(" + format + ")" : format], 12_000);
  const invalid = () => failed("github_query_failed", "无法读取 Issue，请检查仓库名称和权限。");
  if (!result.ok) return invalid();
  if ((await discoverGitHub(run)).accountFingerprint !== request.accountFingerprint) return changed();
  const response = result.stdout.replace(/\r\n/g, "\n"), split = response.startsWith("HTTP/") ? response.indexOf("\n\n") : -1;
  const body = tryJson(split < 0 ? response : response.slice(split + 2));
  if (!list) {
    const data = issue(body, false);
    return data && data.number === p.issue_number ? { ok: true, data } : invalid();
  }
  if (!Array.isArray(body) || body.length > Number(limit)) return invalid();
  const issues = body.map((item) => issue(item, true));
  if (issues.some((item) => !item)) return invalid();
  const hasMore = split >= 0 && /^link:.*rel="next"/im.test(response.slice(0, split));
  return { ok: true, data: { issues, limit, page, hasMore } };
}
