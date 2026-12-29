// Runs in the operator's process. It never loads modules from the development
// copy, executes the proposal, changes a running release or invokes Git.
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { dirname, join, sep } from "node:path";
import { isPackageSource } from "@kulo/protocol";
import { previewDeliverySource } from "./delivery-controller.mjs";
import { digest } from "./source-candidate.mjs";

const hash = value => digest(JSON.stringify(value));
const check = ok => { if (!ok) throw new Error("开发副本或试验依据已变化。"); };
const writeNew = (file, data) => fs.writeFileSync(file, data, { flag: "wx", mode: 0o600, flush: true });
const read = file => {
  const st = fs.lstatSync(file);
  check(st.isFile() && st.nlink === 1 && fs.realpathSync(file) === file);
  return fs.readFileSync(file);
};
const json = file => JSON.parse(read(file).toString("utf8"));

function directory(lab) {
  const root = lab.sourceCopy;
  const st = fs.lstatSync(root, { bigint: true });
  check(st.isDirectory() && fs.realpathSync(root) === root);
  for (const other of [lab.base, lab.ledgerDir, lab.dataDir]) {
    const p = fs.realpathSync(other);
    check(root !== p && !root.startsWith(p + sep) && !p.startsWith(root + sep));
  }
  return hash([root, String(st.dev), String(st.ino)]);
}

// The independent ledger already knows whether this exact trial completed.
// Retain its lookup context and aggregate result, never source or a permission.
function proofFile(lab, id) {
  check(typeof id === "string" && /^[a-f0-9-]{36}$/.test(id));
  return join(fs.realpathSync(lab.ledgerDir), "recovery", "trial-" + id + ".json");
}

export function recordTrial(lab, request, review, outcome) {
  if (!lab.sourceCopy) return;
  const { identity, cases, proposal } = request;
  const files = review.edits.map(e => ({ path: e.path, before: digest(e.original), after: digest(e.proposed) }));
  writeNew(proofFile(lab, identity.trialId), JSON.stringify({
    identity, cases, files, scope: review.scope, proposalHash: hash(proposal), outcome,
  }));
}

function load(lab, ledger, request) {
  const { trialId, session } = request;
  const trial = json(proofFile(lab, trialId));
  check(trial.identity.trialId === trialId && trial.identity.sessionId === session &&
    trial.identity.ownerId === lab.owner && trial.scope.purpose === "trial");
  const backup = join(fs.realpathSync(lab.ledgerDir), "source-backups", trialId);
  const targetHash = directory(lab);
  const files = trial.files.map(({ path, before, after }, i) => {
    check(isPackageSource(path) && lab.allowed.includes(path));
    const file = join(lab.sourceCopy, path), old = join(backup, String(i));
    const now = digest(read(file));
    return { path, file, before, after, now, old };
  });
  const observed = state => ({ trial, backup, targetHash, files, state });
  const original = files.every(f => f.now === f.before);
  const record = join(backup, "operation.json");
  if (!fs.existsSync(record)) return observed(original ? "original" : "changed");
  const operation = json(record);
  check(operation.targetHash === targetHash && operation.sessionId === session && operation.purpose === "activation");
  check(ledger.executor.inspect(operation).outcome !== "not_started");
  if (files.every(f => f.now === f.after)) return observed("copied");
  if (original && fs.readdirSync(backup).some(name => name.startsWith("restore-"))) return observed("restored");
  return observed(files.every(f => f.now === f.before || f.now === f.after) ? "unknown" : "changed");
}

function reviewCopy(lab, ledger, request, identity) {
  const { trial, backup, targetHash, files, state } = load(lab, ledger, request);
  const restoring = request.action === "source_restore";
  let edits;
  if (restoring) {
    // The original copy must be recoverable even after the source grant expires
    // or the controller has moved on to a different release.
    check(state === "copied" || state === "unknown");
    edits = files.filter(f => f.now === f.after).map(f => {
      const proposed = read(f.old);
      check(digest(proposed) === f.before);
      return { path: f.path, original: read(f.file).toString("utf8"), proposed: proposed.toString("utf8") };
    });
    check(edits.length);
  } else {
    check(state === "original" && trial.proposalHash === hash(request.proposal));
    // Read source and tests from the selected copy. Keep the trusted judge,
    // dependency paths and isolation machinery in the controller's checkout.
    const reviewed = previewDeliverySource(lab.base, { identity: trial.identity, cases: trial.cases,
      target: lab.target, allowed: lab.allowed, proposal: request.proposal }, lab.sourceCopy);
    check(hash(reviewed.scope) === hash(trial.scope) && ledger.executor.inspect(reviewed.scope).status === "succeeded");
    edits = reviewed.edits;
    check(edits.length === files.length);
  }
  for (const edit of edits) {
    const f = files.find(file => file.path === edit.path);
    check(f && f.now === digest(edit.original) && digest(edit.proposed) === (restoring ? f.before : f.after));
  }
  const operation = request.action;
  const { decisionId, ownerId, sessionId, roundId, recoveryEpoch, expiresAt } = identity;
  const scope = { decisionId, ownerId, sessionId, roundId, recoveryEpoch, expiresAt, purpose: "activation", policyVersion: "source-copy-v1",
    audienceHash: hash([lab.owner, request.session]), targetHash,
    sourceHash: hash(files.map(f => [f.path, f.now])),
    contentHash: hash([operation, request.trialId, trial.scope, trial.outcome, trial.files]),
  };
  return { scope, target: lab.sourceCopy, operation, edits, files, backup, cases: trial.cases, outcome: trial.outcome };
}

function replace(file, before, after) {
  const tmp = join(dirname(file), ".kulo-" + randomUUID());
  writeNew(tmp, after);
  try {
    fs.chmodSync(tmp, fs.lstatSync(file).mode & 0o777);
    check(read(file).equals(before));
    fs.renameSync(tmp, file);
  } finally { fs.rmSync(tmp, { force: true }); }
}

// Save all originals before replacing the first file. The operation record is
// exclusive and remains valid for readback after a lost socket or process exit.
function writeCopy(review) {
  const { backup, operation, files, scope } = review;
  if (operation === "source_apply") {
    fs.mkdirSync(dirname(backup), { mode: 0o700, recursive: true });
    check(fs.realpathSync(dirname(backup)) === dirname(backup));
    fs.mkdirSync(backup, { mode: 0o700 });
    for (const f of files) {
      const bytes = read(f.file);
      check(digest(bytes) === f.before);
      writeNew(f.old, bytes);
    }
    writeNew(join(backup, "operation.json"), JSON.stringify(scope));
  } else {
    writeNew(join(backup, "restore-" + scope.decisionId + ".json"), JSON.stringify(scope));
  }
  for (const edit of review.edits) {
    const dest = files.find(f => f.path === edit.path);
    replace(dest.file, Buffer.from(edit.original), Buffer.from(edit.proposed));
  }
}

export async function serveCopy(channel, lab, ledger, request, identity) {
  if (!lab.sourceCopy || !lab.authorizeCopy) return channel.send("unavailable");
  const { signal } = channel;
  let review, claim, checking = false;
  try {
    if (request.action === "source_status") return channel.send(load(lab, ledger, request).state);
    check(request.action === "source_apply" || request.action === "source_restore");
    review = reviewCopy(lab, ledger, request, identity);
    const { scope } = review;
    channel.send({ type: "review", id: identity.trialId, target: scope.targetHash.slice(0, 12),
      source: scope.sourceHash, expiresAt: scope.expiresAt });
    const answer = await channel.read();
    if (answer === "reject") { ledger.authority.decide(scope, "rejected"); return; }
    check(answer === "authorize" && scope.expiresAt > Date.now());
    checking = true;
    const approved = await lab.authorizeCopy(review, signal);
    checking = false;
    signal.throwIfAborted();
    if (approved !== true) {
      ledger.authority.decide(scope, "rejected");
      return channel.send("cancelled");
    }
    // Reconfirm the live conversation and attachment after the native dialog.
    channel.send("capacity");
    check(await channel.read() === "ready");
    const current = reviewCopy(lab, ledger, request, identity);
    check(hash(current.scope) === hash(scope));
    signal.throwIfAborted();
    check(ledger.authority.decide(scope, "approved").status === "approved");
    claim = ledger.executor.claim(scope);
    check(claim.granted);
    writeCopy(current);
    const status = load(lab, ledger, request).state;
    check(status === (request.action === "source_apply" ? "copied" : "restored"));
    check(claim.finish("succeeded").status === "succeeded");
    channel.send(status);
  } catch (error) {
    if (claim?.granted) claim.finish("unknown");
    else if (review) ledger.authority.revoke(review.scope);
    if (!signal.aborted) channel.send(claim?.granted ? "unknown" : checking ? "owner_unavailable"
      : error?.code && !review ? "unavailable" : "changed");
  }
}
