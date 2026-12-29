import { useRef, useState } from "react";
import { Button } from "@heroui/react";
import type { ProposalLink, ProposalPreview, TopicSummary } from "@kulo/protocol";
import { collaborationApi } from "../../collaboration-api";
import { ConfirmDialog } from "../../components/confirm-dialog";
import { AppModal, FormField, SelectField, StatusAlert } from "../../components/ui-primitives";
import { useI18n } from "../../kulo-i18n";
import { useAsyncAction, useMountedRef } from "../../lib/async-hooks";
import { pairTopic, type Selection } from "./proposal-selection";
import type { Destination } from "./use-proposal-discussions";

interface Props {
  source: string; value: Selection; connected: boolean; topics: TopicSummary[];
  onClose: () => void; onRefresh: () => void; navigate: (dest: Destination) => void;
}
const NEW = "new";
export default function DiscussionDialog(p: Props) {
  if (p.value.kind === "link") return <PrivateLink {...p} link={p.value.link} />;
  return <ExcerptEditor {...p} value={p.value} />;
}

function PrivateLink(p: Props & { link: ProposalLink }) {
  const { t } = useI18n();
  const mounted = useMountedRef();
  const { link } = p;
  const available = !!link.sourceTopicId && !!link.sourceMessageId;
  const [confirming, setConfirming] = useState(false);
  const act = useAsyncAction(async (withdraw: boolean) => {
    if (withdraw) {
      await collaborationApi.withdrawDiscussion(link.id);
      if (!mounted.current) return;
      p.onRefresh();
      p.onClose();
      return;
    }
    // The old conversation address is never a grant. Verify the link again
    // even if this client has kept the topic open across a revocation.
    const current = (await collaborationApi.discussionLinks(p.source)).find(s => s.id === link.id);
    if (!mounted.current) return;
    if (!current?.sourceTopicId || !current.sourceMessageId) {
      p.onRefresh();
      throw new Error(t("关联已变化，无法打开原提案。", "The original proposal is no longer available."));
    }
    p.onClose();
    p.navigate({ topicId: current.sourceTopicId, messageId: current.sourceMessageId });
  }, { onError: () => setConfirming(false) });
  return <>
    <AppModal open onClose={p.onClose} title={t(`原提案 · v${link.version}`, `Original proposal · v${link.version}`)}
      busy={act.busy} size="sm" footer={<>
        {link.status !== "withdrawn" && <Button variant="ghost" isDisabled={act.busy || !p.connected}
          onPress={() => setConfirming(true)}>{t("撤回关联", "Withdraw link")}</Button>}
        {available ? <Button isPending={act.busy && !confirming} isDisabled={!p.connected || act.busy}
          onPress={() => void act.run(false)}>{t("查看原提案", "Open original proposal")}</Button>
          : <Button onPress={p.onClose}>{t("关闭", "Close")}</Button>}
      </>}>
      <div className="kulo-form-stack">
        {link.status === "superseded" && <p>{t("这个话题已有更新版本。", "This topic has a newer version.")}</p>}
        <p className="text-sm text-muted">{available
          ? t("只有你能打开原私聊。撤回关联后，已发的摘录仍会保留在话题里。", "Only you can open the private chat. Withdrawing the link leaves the posted excerpt in the topic.")
          : t("关联已撤回或失效，话题里只保留已发的摘录。", "The link is no longer available. The posted excerpt remains in this topic.")}</p>
        {act.error && <StatusAlert status="danger">{act.error}</StatusAlert>}
      </div>
    </AppModal>
    <ConfirmDialog open={confirming} title={t("撤回这版提案的关联？", "Withdraw this link?")}
      description={t("你将不能再从这条消息打开原提案或带回意见。两处已发的内容都会保留。", "This removes the shortcut and prevents further feedback for this version. Both chats keep the posted text.")}
      confirmLabel={t("撤回关联", "Withdraw link")} isPending={act.busy} isConfirmDisabled={!p.connected}
      onCancel={() => setConfirming(false)} onConfirm={() => void act.run(true)} />
  </>;
}

function ExcerptEditor(p: Props & { value: Exclude<Selection, { kind: "link" }> }) {
  const { t } = useI18n();
  const mounted = useMountedRef();
  const { value } = p;
  const returning = value.kind === "return";
  const raw = value.item.text.trim();
  const groups = p.topics.filter(pairTopic);
  const [excerpt, setExcerpt] = useState(() => value.selection?.trim() || raw);
  const [target, setTarget] = useState(() => returning ? value.links[0]!.id : groups[0]?.id ?? NEW);
  const [title, setTitle] = useState(() => t("提案讨论", "Proposal discussion"));
  const [preview, setPreview] = useState<ProposalPreview>();
  const area = useRef<HTMLTextAreaElement>(null);
  const quote = excerpt.trim();
  const creating = !returning && target === NEW;
  const duplicated = creating && p.topics.some(row => row.title === title.trim() && !row.archived && !row.deletedAt
    && !row.master && row.collaboration?.kind === "topic");
  const invalidText = quote.length > 760 ? t("请缩短到 760 个字符以内。", "Shorten the excerpt to 760 characters.")
    : quote && !raw.includes(quote) ? t("请只保留原消息中的连续文字。", "Keep a continuous passage of the original message.") : undefined;
  const invalidTarget = !returning && (creating ? !title.trim() || duplicated : !groups.some(row => row.id === target));
  const act = useAsyncAction(async () => {
    if (preview) {
      const receipt = await collaborationApi.publishDiscussion(preview.id);
      if (!mounted.current) return;
      p.onClose();
      p.navigate({ topicId: receipt.topicId, messageId: receipt.messageId });
      return;
    }
    const next = await collaborationApi.previewDiscussion({
      topicId: p.source, messageId: value.item.id, excerpt: quote,
      ...(returning ? { shareId: target } : creating ? { newTitle: title.trim() } : { targetTopicId: target }),
    });
    if (mounted.current) setPreview(next);
  }, { fallbackError: t("操作失败，草稿已保留。", "Action failed. Your draft is preserved.") });
  const changeText = (s: string) => { act.clearError(); setExcerpt(s); };
  const trim = () => {
    const node = area.current;
    if (node && node.selectionStart < node.selectionEnd) changeText(excerpt.slice(node.selectionStart, node.selectionEnd));
    else act.setError(t("请先选中要保留的文字。", "Select the text you want to keep first."));
  };
  return <AppModal open onClose={p.onClose} busy={act.busy}
    title={returning ? t("带回提案", "Bring feedback back") : t("带到话题", "Share in topic")}
    footer={<>
      <Button variant="tertiary" isDisabled={act.busy}
        onPress={() => { if (preview) { setPreview(undefined); act.clearError(); } else p.onClose(); }}>
        {preview ? t("修改", "Edit") : t("取消", "Cancel")}
      </Button>
      <Button isPending={act.busy} isDisabled={act.busy || !p.connected || !quote || !!invalidText || invalidTarget}
        onPress={() => void act.run()}>
        {!preview ? t("预览", "Preview") : returning ? t("确认带回", "Confirm feedback") : t("确认分享", "Confirm sharing")}
      </Button>
    </>}>
    <div className="kulo-form-stack">
      {preview ? <>
        <p className="break-words font-medium">{preview.destination}</p>
        {!returning && <p className="text-sm text-muted">{preview.members.join(" · ")}</p>}
        <p className="whitespace-pre-wrap break-words">{preview.text}</p>
        <p className="text-sm text-muted">{returning
          ? t("只把以上意见带回原私聊，不会启动实验或应用改动。", "Only this text goes back to the original private chat. No test or change will start.")
          : t("只分享以上摘录。撤回关联不会删除话题里已发的副本。", "Only this excerpt will be shared. Withdrawing the link keeps the posted copy.")}</p>
      </> : <>
        <SelectField label={returning ? t("提案版本", "Proposal version") : t("话题", "Topic")} value={target}
          isDisabled={act.busy} onChange={v => { act.clearError(); setTarget(v); }}
          options={returning
            ? value.links.map(row => ({ value: row.id, label: row.status === "superseded"
              ? t(`v${row.version}（旧版）`, `v${row.version} (earlier)`) : `v${row.version}` }))
            : [...groups.map(row => ({ value: row.id, label: row.title })), { value: NEW, label: t("新建话题", "New topic") }]} />
        {creating && <FormField label={t("话题名称", "Topic name")} value={title} maxLength={120} isReadOnly={act.busy}
          onChange={v => { act.clearError(); setTitle(v); }} errorMessage={duplicated ? t("名称已使用。", "This name is already in use.") : undefined} />}
        <FormField multiline rows={6} label={t("摘录", "Excerpt")} value={excerpt} textAreaRef={area}
          onChange={changeText} isReadOnly={act.busy} errorMessage={invalidText} />
        <div className="flex flex-wrap items-center gap-2">
          <Button size="sm" variant="secondary" isDisabled={act.busy} onPress={trim}>{t("仅保留选中文字", "Keep selection")}</Button>
          {excerpt !== raw && <Button size="sm" variant="ghost" isDisabled={act.busy} onPress={() => changeText(raw)}>{t("恢复原文", "Restore original")}</Button>}
        </div>
      </>}
      {!p.connected && <StatusAlert status="warning">{t("连接中断，已保留草稿。", "Disconnected. Draft preserved.")}</StatusAlert>}
      {act.error && <StatusAlert status="danger">{act.error}</StatusAlert>}
    </div>
  </AppModal>;
}
