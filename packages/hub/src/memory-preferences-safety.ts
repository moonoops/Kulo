import * as P from "@kulo/protocol";
import { isSafeMemoryText } from "./memory-helpers.js";
import { hasAppleHealthPrivateMarkers } from "./living-summary.js";
import { isSuspiciousMemoryInstruction } from "./working-memory.js";

export const sensitivePreference = /地址|住址|门牌|身份证|护照|手机号|电话|收入|银行卡|信用卡|工资|宗教|出生|address|phone number|salary|passport/i;
const prohibited = /密码|密钥|私钥|口令|验证码|访问令牌|病历|诊断|用药|服药|过敏|病史|医疗|病情|疾病|password|passphrase|secret|api[_ -]?key|token\b|private key|health record|diagnosis|medication|\[KULO_|[<>]|[\x00-\x1f\x7f]/i;
export function safePreference(raw: string, redact: (s: string) => string) {
  return raw.length <= 500 && !raw.includes(P.SENSITIVE_TEXT_REDACTION) && isSafeMemoryText(raw) && !isSuspiciousMemoryInstruction(raw)
    && !prohibited.test(raw) && !hasAppleHealthPrivateMarkers(raw) && !P.isInternalCoordinatorPromptText(raw)
    && !P.isSilentCoordinatorReplyText(raw) && P.redactSecrets(P.redactSensitiveText(redact(raw))) === raw;
}
