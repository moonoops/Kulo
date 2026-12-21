import { inspectSensitiveText, redactSecrets } from "@kulo/protocol";

// Visual deictics and explicit visual/screen/camera cues. If any match,
// the request is treated as visual/ambiguous and keeps frame capture enabled.
const VISUAL_OR_DEICTIC_RE = new RegExp(
  [
    // Chinese demonstrative deictics (excluding temporal uses like 这周/这个月/这几天)
    "这(?!周|星期|礼拜|个月|几天|会儿|阵子|次通话)(?:个|张|页|份|封|里|边|儿|段|行|列|块|条|句|题|道|幅|套|台|件|种|些|屏|画面|图|表|文|代码|报错|错误|界面|窗口|网页|页面|邮件|消息|日程)",
    "那(?!天|周|时候|会儿|个月|次)(?:个|张|页|份|封|里|边|儿|段|行|列|块|条|图|表|上面|下面)",
    // Explicit Chinese visual/spatial/capture cues
    "你看|看到|看见|看清|看着|看图|看屏|看画面|看镜头|画面|屏幕|镜头|摄像头|相机|拍照|截图|截屏|图片|照片|图像|图表|表格|界面|窗口|网页|页面",
    "上面|下面|左边|右边|左上|右上|左下|右下|眼前|面前|手里|桌上|识别|识图|扫描|扫一下|二维码|条形码|报错|堆栈|日志|终端|上传",
    "翻译这|整理这|总结这|分析这|解释这|读一下|念一下|写着什么|显示(?:什么|的)",
    // English visual cues & deictics (excluding temporal "this morning/week/month/year/...")
    "\\bthis\\b(?!\\s+(?:morning|afternoon|evening|night|week|weekend|month|year|monday|tuesday|wednesday|thursday|friday|saturday|sunday)\\b)",
    "\\b(?:these|that|those|here|there|screen|camera|frame|image|photo|picture|screenshot|page|window|tab|chart|table|diagram|slide|document|code|error|traceback|terminal|ui|layout|ocr|qr|barcode|upload|scan|visible|displayed|shown|showing|holding|in\\s+front|on\\s+screen|look\\s+at|looking\\s+at|see\\s+on|read\\s+this|summarize\\s+this|translate\\s+this|explain\\s+this)\\b",
  ].join("|"),
  "iu",
);

// Strong non-visual domain signals: weather/time/news, calendar/reminders,
// inbox/messaging, smart home control, memory/earlier conversation lookup, explicit web search.
const NON_VISUAL_DOMAIN_RE = new RegExp(
  [
    // Weather / time / date / markets / news
    "天气|气温|温度|下雨|下雪|台风|空气质量|aqi|pm2\\.?5|穿什么|几点了|几号|星期几|周几|农历|汇率|股价|股票|新闻|头条|热搜",
    "\\b(?:weather|forecast|temperature|humidity|what\\s+time|time\\s+in|what\\s+date|what\\s+day|exchange\\s+rate|stock\\s+price|headlines?|latest\\s+news)\\b",
    // Calendar / schedule / reminders / alarms / timers / todos
    "日程|日历|日程安排|会议安排|待办(?:事项)?|任务列表|提醒事项|提醒我|设(?:置|定)?(?:个|一个)?(?:闹钟|提醒|定时)|倒计时|(?:今天|明天|后天|本周|下周)(?:有|的)(?:什么)?(?:会|安排|日程|事)",
    "\\b(?:calendar|schedule|meetings?|appointments?|reminders?|to-?do(?:\\s+list)?|set\\s+(?:an?\\s+)?(?:alarm|timer|reminder))\\b",
    // Messages / email / Lark / Slack / notifications
    "(?:查|看|收|读|搜|发|回)(?:一下|下|看)?[^\\n]{0,16}(?:邮件|邮箱|飞书|钉钉|微信|短信|私信|消息|通知|群聊)|有没有(?:新)?(?:邮件|消息|通知|飞书)|给[^\\n]{1,12}(?:发|回)(?:条|个|一封)?(?:消息|邮件|飞书|短信)",
    "\\b(?:check|read|search|find|send|reply\\s+to|any\\s+new)\\b[^\\n]{0,30}\\b(?:emails?|mail|inbox|messages?|lark|feishu|slack|notifications?|dms?)\\b",
    // Smart home / IoT control (verb-first & Chinese 把-construction object-first)
    "(?:打开|关闭|关掉|关上|关了|关一下|开启|开一下|拉上|拉开|调(?:高|低|亮|暗|到)?|设(?:置|成|为)?)[^\\n]{0,16}(?:灯|灯光|空调|窗帘|电视|音响|音箱|加湿器|净化器|扫地机|新风|地暖|风扇|插座|开关|智能家居|米家|回家模式|离家模式|睡眠模式)",
    "(?:灯|灯光|空调|窗帘|电视|音响|音箱|加湿器|净化器|扫地机|新风|地暖|风扇|插座|开关)[^\\n]{0,12}(?:打开|关闭|关掉|关上|关了|关一下|开启|开一下|拉上|拉开|调(?:高|低|亮|暗|到))",
    "\\b(?:turn\\s+(?:on|off)|switch\\s+(?:on|off)|dim|brighten|open|close|set)\\b[^\\n]{0,24}\\b(?:lights?|lamp|ac|air\\s+conditioner|thermostat|curtains?|blinds?|fan|heater|tv|speaker|smart\\s+home)\\b",
    // Memory / earlier conversation recall
    "(?:之前|上次|以前|昨天|上周|上个月|早些时候|记得|还记得|回忆|翻一下|查一下)[^\\n]{0,20}(?:聊(?:过|到|的)|说(?:过|的)|提(?:过|到)|记住|记录|记忆|决定|偏好|笔记|历史对话|聊天记录)",
    "\\b(?:remember|recall|earlier\\s+conversation|previous\\s+conversation|last\\s+time|what\\s+did\\s+(?:i|we)\\s+(?:say|discuss|decide|talk\\s+about)|check\\s+my\\s+(?:memory|memories|notes))\\b",
    // Explicit web search without visual reference
    "(?:上网|网上|全网|百度|谷歌|google)\\s*(?:搜|查|找)",
    "\\b(?:search\\s+the\\s+web|web\\s+search|google\\s+(?:for|who|what|when|where|how))\\b",
  ].join("|"),
  "iu",
);

const EXPLICIT_SECRET_ASSIGN_RE =
  /(?:\b(?:password|passwd|passphrase|pwd|api[_ -]?key|access[_ -]?key|client[_ -]?secret|secret[_ -]?key|auth[_ -]?token|access[_ -]?token|refresh[_ -]?token|token|secret)\b|密码|口令|私钥|密钥|秘钥|令牌)\s*(?:[:：=]|是|为|\bis\b)\s*["'`]?([A-Za-z0-9._~+/!@#$%^&*()-]{6,})/giu;

const ORDINARY_PROSE_TOKEN_RE =
  /^(?:required|expired|invalid|missing|enabled|disabled|changed|updated|reset|hidden|redacted|stored|encrypted|unknown|default|empty|optional|working|broken|failed|correct|incorrect|different|another|shared|private|public|needed|checked|verified|format|length|policy|status|header|config|settings?|problem|issues?|errors?)$/iu;

/**
 * Conservatively identifies spoken requests that clearly do not depend on the live
 * camera or screen frame. Any visual or ambiguous query returns `false`.
 */
export function isClearlyNonVisualRequest(text: string): boolean {
  const clean = text.trim();
  if (!clean) return false;
  if (VISUAL_OR_DEICTIC_RE.test(clean)) return false;
  return NON_VISUAL_DOMAIN_RE.test(clean);
}

/**
 * Detects actual high-risk secrets/credentials (API keys, bearer/OAuth/JWT/pairing tokens,
 * private keys, embedded URL credentials, explicit password/secret assignments) without
 * over-blocking benign queries or generic prose.
 */
export function containsHighRiskSecret(raw: string): boolean {
  const clean = raw.trim();
  if (!clean) return false;
  if (redactSecrets(clean) !== clean) return true;
  if (inspectSensitiveText(clean, { definiteOnly: true }).secrets.length > 0) return true;
  EXPLICIT_SECRET_ASSIGN_RE.lastIndex = 0;
  for (const match of clean.matchAll(EXPLICIT_SECRET_ASSIGN_RE)) {
    const val = match[1] ?? "";
    if (!val || ORDINARY_PROSE_TOKEN_RE.test(val)) continue;
    const hasDigitOrSymbol = /[\d._~+/!@#$%^&*()-]/.test(val);
    const hasMixedCase = /[a-z]/.test(val) && /[A-Z]/.test(val);
    const explicitAssign = /[:：=]/.test(match[0]);
    if (hasDigitOrSymbol || hasMixedCase || val.length >= 16 || explicitAssign) return true;
  }
  return false;
}
