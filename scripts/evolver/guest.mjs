// Run only in a freshly prepared disposable guest, one synthetic step per
// connection. A lost reply cannot turn an interrupted test into a result.
import { runDeliveryStep } from "./delivery-worker.mjs";

const abort = new AbortController();
for (const event of ["SIGINT", "SIGTERM", "SIGHUP"]) process.once(event, () => abort.abort());
try {
  let raw = "";
  for await (const chunk of process.stdin.setEncoding("utf8")) {
    raw += chunk;
    if (raw.length > 12 * 1024 * 1024) throw new Error();
  }
  const step = JSON.parse(raw);
  if (!step?.stepId || (step.arm !== "A" && step.arm !== "B") || !Number.isSafeInteger(step.caseId)) throw new Error();
  try {
    const result = await runDeliveryStep(step, abort.signal);
    process.stdout.write(JSON.stringify(result));
  } catch {
    if (abort.signal.aborted) throw new Error();
    const { stepId, caseId, arm, snapshot } = step;
    process.stdout.write(JSON.stringify({ stepId, caseId, arm, snapshot }));
  }
} catch {
  process.exitCode = 1;
}
