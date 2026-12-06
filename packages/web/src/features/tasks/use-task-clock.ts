import { useState } from "react";
import { usePolling } from "../../lib/async-hooks";

export function useTaskClock(): number {
  const [now, setNow] = useState(Date.now);
  usePolling(() => setNow(Date.now()), 15_000);
  return now;
}
