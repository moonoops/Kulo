import * as P from "@kulo/protocol";
import { SettingsUpdateError } from "./provider-connections.js";
import type { KuloUploadStore } from "./uploads.js";

export const KULO_AVATAR_SCOPE = "kulo:avatar";

export function bindPresentationAvatarUploads(
  uploads: KuloUploadStore,
  presentation: Pick<P.PresentationConfig, "avatar" | "customAvatars" | "userAvatar" | "userCustomAvatars">,
  ownerId?: string,
): void {
  const uploadIds = new Set<string>();
  const add = (candidate: unknown) => {
    const id = P.extractKuloAvatarUploadId(candidate);
    if (id) uploadIds.add(id);
  };
  add(presentation.avatar);
  for (const item of presentation.customAvatars ?? []) add(item);
  add(presentation.userAvatar);
  for (const item of presentation.userCustomAvatars ?? []) add(item);
  for (const uploadId of uploadIds) {
    const loaded = uploads.getUpload(uploadId);
    if (!loaded || loaded.record.internalOnly || loaded.record.kind !== "image" || loaded.record.sourceProjectId) {
      throw new SettingsUpdateError(400, "头像必须是已上传的图片文件。");
    }
    try {
      uploads.bindAttachments(
        [uploadId],
        KULO_AVATAR_SCOPE,
        ownerId,
        (sc) => sc === KULO_AVATAR_SCOPE,
      );
    } catch (err) {
      const status = err && typeof err === "object" && "status" in err && err.status === 403 ? 403 : 400;
      throw new SettingsUpdateError(status, err instanceof Error ? err.message : "无权使用该头像图片。");
    }
  }
}
