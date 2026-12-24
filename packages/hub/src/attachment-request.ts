import { unquotedText } from "./agent-routing.js";

// Preloading a publisher is cheap. Interrupting a final answer is reserved for
// explicit delivery requests in the user's own message.
const file = /附件|文件|原件|文档|压缩包|(?:html?|pdf|docx?|xlsx?|pptx?|csv|zip|markdown|txt|json|\.md)\b|\b(?:files?|documents?|spreadsheets?|attachments?)\b/iu;
const noSend = [
  /(?:不要|不用|不必|无需|别|禁止|不需要|暂不|不准|不允许|不能)(?:再|直接|给我|作为|发送?|传|提供|生成|加|带|附上|任何|做成|把|用|写|新建|创建|保存|出|成|\s){0,8}(?:附件|文件|发送|发给|发我|上传|外发|发布|交付|发到|发出|附上)/u,
  /(?:只|仅)(?:要|需|用|提供|给我|保留|在|看|做|写|保存到?|生成|发|回复|返回){0,3}(?:本地|磁盘|目录|预览|文字|文本|纯文本|正文|路径|代码|差异|diff)|(?:等我|获得).{0,8}(?:同意|确认|批准).{0,8}(?:发|交付)/iu,
  /\b(?:(?:do not|don't|never|without|avoid)\s+(?:\w+\s+){0,2}(?:send|attach|publish|upload|deliver)|no (?:attachments?|files?)|(?:preview|text|inline|local(?:ly)?) only)\b/iu,
];
const discussion = /(?:如何|怎么|为什么|教我|能否解释|支持|有没有办法|是(?:否|不是)|可不可以不|讨论|比如|示例|转述).{0,24}(?:发|附件|附上|交付)|\b(?:how (?:can|do|to)|can i|why|explain|what does|does .+ support|discuss)\b/iu;
const external = /(?:邮件|邮箱|发(?:送)?给(?:他|她|客户|同事|团队)|发到群|微信|飞书|@\w+\.|\b(?:e-?mail|slack|send to|forward to)\b)/iu;
const send = [
  /(?:重发|补发|传给我|附上|交付|交给我|作为.{0,14}附件|以附件|可(?:直接)?下载|下载链接|发送?给我(?!的)|发(?:我|过来|回|来|到|个|份|一份|附件|文件)|发送(?:一下|这个|这份|一份|到|文件|附件|给我))/u,
  /(?:给我|给到我|需要|要|生成|提供|返回|输出|做成)(?:一?[份个张]|可直接打开的|可下载的|html|pdf|csv|报告|\s){0,12}附件|(?:以|作为|用)文件(?:形式)?(?:交|发|给)|把.{0,50}附件.{0,8}给我/iu,
  /\b(?:attach|resend|deliver|downloadable|send me|send (?:it|the|an?|this)|as (?:an? )?attachments?)\b/iu,
];

const localOnly = /(?:仅|只)(?:需|要|需要)?(?:保存|保留|存放|写入|放|存)?(?:在|到)?本地|(?:不要|不必|禁止|别|无需|不用)(?:再|给我)?(?:发送?|附上|上传|提供)?附件|\b(?:local(?:ly)? only|no attachments?|(?:don['’]t|do not|never) (?:send|attach|publish|upload) (?:an? |the )?(?:attachments?|files?))\b/iu;

export function chatAttachmentPolicy(raw: string): "requested" | "withheld" | undefined {
  const source = raw.slice(0, 12_000);
  if (!file.test(source) && !/\battach\b/iu.test(source) && !localOnly.test(source)) return;
  // Keep a filename cue when it alone is formatted as inline code, without
  // treating quoted instructions or examples as requests.
  const text = unquotedText(source.normalize("NFKC").replace(/[‘’]/g, "'")
    .replace(/`[\p{L}\p{N}_./-]+\.[\da-z]{1,8}`/giu, " file "), []);
  if (localOnly.test(text)) return "withheld";
  if (noSend.some(re => re.test(text))) return;
  const requested = text.split(/[。!?;\n]/u).some(line => {
    if (!file.test(line) && !/\battach\b/iu.test(line)) return false;
    if (discussion.test(line) || external.test(line) || /(?:发(?:送)?给[你我]|发来的?|我发送|已发送)的|我发给你|你发给我|收到的附件/u.test(line)) return false;
    return send.some(re => re.test(line));
  });
  if (requested) return "requested";
}

export const requestsChatAttachment = (raw: string) => chatAttachmentPolicy(raw) === "requested";

// A source file named in the same request as the desired output is not itself
// an authorized fallback. Require an explicit, adjacent send instruction.
export function requestsAttachmentPath(raw: string, path: string): boolean {
  const source = unquotedText(raw.slice(0, 12_000).replaceAll("`" + path + "`", () => path), [{ text: path }]);
  for (const line of source.split(/[，,。!?！？;；\n]/u)) {
    const index = line.indexOf(path);
    if (index < 0 || !requestsChatAttachment(line)) continue;
    const before = line.slice(0, index).trim(), after = line.slice(index + path.length).trim();
    if (/(?:附上|重发|补发|发送|发给我|\b(?:send(?: me)?|attach|resend|deliver)(?: the)?)$/iu.test(before)
      && /^(?:[.。]?$|作为附件|给我|到这|\bas (?:an? )?attachment\b|\bin this chat\b)/iu.test(after)) return true;
    if (/(?:把|将|^请?)$/u.test(before) && /^(?:作为附件|以附件|发给我|发送|发我|附上|重发|补发)/u.test(after)) return true;
  }
  return false;
}
