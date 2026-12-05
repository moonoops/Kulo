export interface HttpErrorOptions {
  details?: Record<string, unknown>;
  headers?: Record<string, string>;
  body?: Record<string, unknown>;
  cause?: unknown;
}

export class KuloHttpError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details?: Record<string, unknown>;
  readonly headers?: Record<string, string>;
  readonly body?: Record<string, unknown>;

  constructor(status: number, code: string, message: string, options: HttpErrorOptions = {}) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "KuloHttpError";
    this.status = status;
    this.code = code;
    this.details = options.details;
    this.headers = options.headers;
    this.body = options.body;
  }
}

export const isKuloHttpError = (error: unknown): error is KuloHttpError => error instanceof KuloHttpError;

export interface HttpErrorResponse {
  status: number;
  headers?: Record<string, string>;
  body: Record<string, unknown>;
}

export interface ToHttpErrorResponseOptions {
  redact?: (text: string) => string;
  fallbackStatus?: number;
  fallbackCode?: string;
  fallbackMessage?: string;
}

const asObj = (v: unknown): Record<string, unknown> | undefined =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;

export function toHttpErrorResponse(error: unknown, opts: ToHttpErrorResponseOptions = {}): HttpErrorResponse {
  const redact = opts.redact ?? ((s: string) => s);
  if (error instanceof KuloHttpError) {
    const body = error.body ?? { error: redact(error.message), ...(error.code ? { code: error.code } : {}), ...error.details };
    return error.headers ? { status: error.status, headers: error.headers, body } : { status: error.status, body };
  }
  if (error instanceof Error && error.name === "SessionFailed") {
    return { status: 503, body: { error: "本地会话存储连接异常，请重启 Kulo 后重试。", code: "session_failed" } };
  }
  const rec = asObj(error);
  const rawStatus = rec?.status;
  const status = typeof rawStatus === "number" && Number.isInteger(rawStatus) && rawStatus >= 100 && rawStatus <= 599
    ? rawStatus : (opts.fallbackStatus ?? 500);
  const code = typeof rec?.code === "string" && rec.code ? rec.code : opts.fallbackCode;
  const hdrObj = asObj(rec?.headers);
  const hdrEntries = hdrObj ? Object.entries(hdrObj).filter((e): e is [string, string] => typeof e[1] === "string") : [];
  const rawMsg = error instanceof Error ? error.message
    : typeof rec?.message === "string" ? rec.message : (opts.fallbackMessage ?? String(error));
  const body: Record<string, unknown> = { error: redact(rawMsg), ...(code ? { code } : {}), ...asObj(rec?.details) };
  return hdrEntries.length > 0 ? { status, headers: Object.fromEntries(hdrEntries), body } : { status, body };
}
