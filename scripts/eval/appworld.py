"""Replay recorded public API calls against a local, trusted AppWorld installation."""
import contextlib
import json
import os
from pathlib import Path
import re
import shutil
import sys


def offline(event, args):
    if event in ("socket.connect", "socket.getaddrinfo", "socket.sendto"):
        raise RuntimeError("Network disabled")


def verify():
    request = json.load(sys.stdin)
    task_id = request["id"]
    split = request["split"]
    src, data = Path(request["data"]), Path(os.environ["APPWORLD_ROOT"]) / "data"
    if split not in ("train", "dev") or task_id not in (src / "datasets" / (split + ".txt")).read_text().split():
        raise ValueError("Task outside authorized split")
    data.mkdir(parents=True)
    for name in ("api_docs", "base_dbs", "datasets"):
        shutil.copytree(src / name, data / name)
    shutil.copyfile(src / "version.txt", data / "version.txt")
    folder = Path("tasks") / task_id
    for name in ("specs.json", "dbs"):
        old, new = src / folder / name, data / folder / name
        new.parent.mkdir(parents=True, exist_ok=True)
        if old.is_dir():
            shutil.copytree(old, new)
        else:
            shutil.copyfile(old, new)

    from appworld import AppWorld, evaluate_task
    from appworld.task import load_task_ids, task_id_to_generator_id

    if task_id not in load_task_ids(split) or task_id_to_generator_id(task_id) != request["group"]:
        raise ValueError("Wrong source family")
    calls = [json.loads(line) for line in Path("actions.jsonl").read_text().splitlines()]
    if not 1 <= len(calls) <= 32:
        raise ValueError("Invalid number of operations")
    results = {}

    def resolve(v):
        # Only previous simulated return values. Never expose raw simulated credentials to the Hub.
        if isinstance(v, str) and re.fullmatch(r"@[0-9]+(?:\.[a-zA-Z0-9_]+)*", v):
            number, *fields = v[1:].split(".")
            v = results[int(number)]
            for field in fields:
                v = v[int(field) if isinstance(v, list) else field]
            return v
        if isinstance(v, list):
            return [resolve(x) for x in v]
        if isinstance(v, dict):
            return {k: resolve(x) for k, x in v.items()}
        return v

    with AppWorld(task_id=task_id, experiment_name="replay", load_ground_truth=False) as world:
        if world.task.ground_truth is not None or world.task.instruction != request["prompt"]:
            raise ValueError("Unexpected task inputs")
        public = {app["name"]: set(world.apis[app["name"]].keys())
                  for app in world.apis.api_docs.show_app_descriptions() if app["name"] != "admin"}
        for i, call in enumerate(calls, start=1):
            app, method = call["fn"].split(".")
            args = json.loads(call["args"])
            if world.task_completed() or method.startswith("_") or method not in public.get(app, ()):
                raise ValueError("Unknown or out-of-scope operation")
            if not isinstance(args, dict) or any(k.startswith("_") or k in ("system_datetime", "raise_on_failure") for k in args):
                raise ValueError("Unexpected operation argument")
            results[i] = world.apis[app][method](**resolve(args))
        # Commit pending simulator changes. Only this fixed literal goes to execute().
        if "failed" in world.execute("pass").lower():
            raise RuntimeError("Simulator persistence failed")
        submitted = world.task_completed()
    # Make the official checker available only after the recorded run has been closed.
    shutil.copytree(src / folder / "ground_truth", data / folder / "ground_truth")
    score = evaluate_task(task_id=task_id, experiment_name="replay", save_report=False)
    return dict(submitted=submitted, success=score.success, total=score.num_tests, passed=score.pass_count)


if __name__ == "__main__":
    sys.addaudithook(offline)
    with contextlib.redirect_stdout(sys.stderr):
        summary = verify()
    print(json.dumps(summary))
