import { useCallback, useEffect, useState } from "react";
import { toast } from "@heroui/react";
import { translate as t } from "../../kulo-i18n";
import { useAbortSlot } from "../../lib/async-hooks";
import type { HomeCollection } from "../settings/settings-pages";
import { independentPlanCount, readOngoingTasks } from "./ongoing-tasks";

export function useHomeCollections(connected: boolean) {
  const [collection, setCollection] = useState<HomeCollection>();
  const [independentCount, setCount] = useState(0);
  const { runGuarded, abort } = useAbortSlot();
  useEffect(() => {
    if (!connected) setCount(0);
    return abort;
  }, [abort, connected]);
  const openCollection = useCallback((next?: HomeCollection) => {
    abort();
    setCount(0);
    setCollection(next);
  }, [abort]);
  const onTopicArchived = (id: string) => {
    void runGuarded(readOngoingTasks, (tasks) => setCount(independentPlanCount(tasks, id)),
      () => toast.warning(t("对话已归档，未能核实仍在运行的计划。请查看持续任务。", "Archived. Check ongoing tasks to verify which plans are running.")));
  };
  return {
    onTopicArchived, openCollection,
    collectionProps: collection || independentCount ? {
      collection, independentCount, onClose: () => openCollection(), onViewTasks: () => openCollection("schedules"),
    } : null,
  };
}
