#!/usr/bin/env python3
"""Fold one Session log's durable token usage and price it.

This mirrors what the pill does: every committed `assistant/message` with a
usage record contributes the *last* sample for its (turn, step), because a
retried attempt replaces rather than adds. The result is the same four billing
buckets the `tokenUsage` projection serves.

Usage
    session-cost.py --session <id> [--per-million prompt,completion,cacheRead]
    session-cost.py --log <path>  [--price-json '{"prompt":0.3,...}']

    # price it with what the Host currently quotes for its route:
    session-cost.py --session <id> --from-snapshot http://127.0.0.1:PORT

Prices are USD per 1M tokens. Descendant (subagent) Sessions are listed when
their headers name this Session as parent, but their tokens are counted only
with --tree; the pill always includes them.
"""
from __future__ import annotations

import argparse
import glob
import json
import os
import subprocess
import sys


def decompress(path: str) -> str:
    """Read a session log, via the stdlib module when the Python has it."""
    try:
        from compression import zstd  # Python 3.14+

        with open(path, "rb") as handle:
            return zstd.decompress(handle.read()).decode("utf-8", "replace")
    except ImportError:
        out = subprocess.run(["zstd", "-dc", path], capture_output=True, check=True)
        return out.stdout.decode("utf-8", "replace")


def events(path: str):
    for line in decompress(path).splitlines():
        line = line.strip()
        if not line:
            continue
        try:
            yield json.loads(line)
        except json.JSONDecodeError:
            continue


def find_log(session_id: str) -> str:
    pattern = os.path.expanduser(f"~/.dsh/sessions/*/{session_id}/session.v4.jsonl.zstd")
    hits = glob.glob(pattern)
    if not hits:
        raise SystemExit(f"session log not found for {session_id!r} under ~/.dsh/sessions")
    return hits[0]


def header_of(path: str) -> dict:
    for event in events(path):
        if event.get("type") == "session":
            return event
    return {}


def fold(path: str):
    """Return the billing buckets and the routes seen, like the projection."""
    last: dict[tuple, dict] = {}
    routes = set()
    steps = 0
    for event in events(path):
        if event.get("type") != "assistant/message":
            continue
        data = event.get("data") or {}
        source = ((data.get("message") or {}).get("source")) or {}
        if source.get("provider") and source.get("model"):
            routes.add((source["provider"], source["model"]))
        usage = data.get("usage")
        if not usage:
            continue
        last[(data.get("turn"), data.get("step"))] = usage
    steps = len(last)
    buckets = {"uncachedInputTokens": 0, "outputTokens": 0, "cacheReadTokens": 0, "cacheWriteTokens": 0}
    for usage in last.values():
        buckets["uncachedInputTokens"] += usage.get("inputTokens", 0) or 0
        buckets["outputTokens"] += usage.get("outputTokens", 0) or 0
        buckets["cacheReadTokens"] += usage.get("cacheReadTokens", 0) or 0
        buckets["cacheWriteTokens"] += usage.get("cacheWriteTokens", 0) or 0
    return buckets, routes, steps


def children_of(session_id: str) -> list[str]:
    """Sessions whose header names this Session as parent."""
    found = []
    for path in glob.glob(os.path.expanduser("~/.dsh/sessions/*/*/session.v4.jsonl.zstd")):
        header = header_of(path)
        if header.get("parentSession") == session_id:
            found.append(os.path.basename(os.path.dirname(path)))
    return sorted(found)


def cost_of(buckets: dict, price: dict) -> float:
    prompt = price.get("prompt")
    completion = price.get("completion")
    cache_read = price.get("cacheRead")
    cache_write = price.get("cacheWrite")
    if prompt is None and completion is None:
        raise SystemExit("price needs at least prompt or completion")
    cache_read = prompt if cache_read is None else cache_read
    cache_write = prompt if cache_write is None else cache_write
    # prices are per 1M tokens
    return (
        buckets["uncachedInputTokens"] * (prompt or 0)
        + buckets["cacheReadTokens"] * cache_read
        + buckets["cacheWriteTokens"] * cache_write
        + buckets["outputTokens"] * (completion or 0)
    ) / 1_000_000


def price_from_snapshot(base: str, session_id: str) -> dict:
    url = f"{base.rstrip('/')}/__dsh_provider_budget/snapshot?session={session_id}"
    out = subprocess.run(["curl", "-fsS", "--max-time", "10", url], capture_output=True, check=True)
    snapshot = json.loads(out.stdout)
    price = snapshot.get("price")
    if not price:
        raise SystemExit("the Host published no price for this session's route")
    return price["perMillion"]


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--session", help="Session id (defaults to $DSH_SESSION_ID)")
    parser.add_argument("--log", help="path to a session.v4.jsonl.zstd")
    parser.add_argument("--per-million", help="prompt,completion,cacheRead (USD per 1M tokens)")
    parser.add_argument("--price-json", help='{"prompt":0.3,"completion":1.2,"cacheRead":0.006}')
    parser.add_argument("--from-snapshot", metavar="URL", help="ask the live Host for this route's price")
    parser.add_argument("--tree", action="store_true", help="include descendant Sessions found by parentSession")
    parser.add_argument("--json", action="store_true", help="machine-readable output")
    args = parser.parse_args()

    session_id = args.session or os.environ.get("DSH_SESSION_ID")
    if args.log:
        path = args.log
        session_id = session_id or os.path.basename(os.path.dirname(path))
    elif session_id:
        path = find_log(session_id)
    else:
        parser.error("pass --session, --log, or set DSH_SESSION_ID")

    price = None
    if args.price_json:
        price = json.loads(args.price_json)
    elif args.per_million:
        parts = [float(value) for value in args.per_million.split(",")]
        keys = ["prompt", "completion", "cacheRead", "cacheWrite"]
        price = dict(zip(keys, parts))
    elif args.from_snapshot:
        price = price_from_snapshot(args.from_snapshot, session_id)

    buckets, routes, steps = fold(path)
    report = {
        "session": session_id,
        "log": path,
        "steps": steps,
        "buckets": buckets,
        "routes": sorted([list(route) for route in routes]),
        "children": children_of(session_id) if session_id else [],
    }
    if price is not None:
        report["price_per_million"] = price
        report["cost_usd"] = round(cost_of(buckets, price), 8)
    if args.tree and report["children"]:
        total = report.get("cost_usd", 0.0)
        for child in report["children"]:
            child_path = find_log(child)
            child_buckets, child_routes, child_steps = fold(child_path)
            entry = {"session": child, "steps": child_steps, "buckets": child_buckets,
                     "routes": sorted([list(route) for route in child_routes])}
            if price is not None:
                entry["cost_usd"] = round(cost_of(child_buckets, price), 8)
                total += entry["cost_usd"]
            report.setdefault("tree", []).append(entry)
        if price is not None:
            report["tree_cost_usd"] = round(total, 8)

    if args.json:
        json.dump(report, sys.stdout, indent=2)
        print()
        return 0

    print(f"session   {report['session']}")
    print(f"log       {report['log']}")
    print(f"steps     {report['steps']}")
    for provider, model in report["routes"]:
        print(f"route     {provider} / {model}")
    buckets = report["buckets"]
    print(f"tokens    {buckets['uncachedInputTokens']} in · {buckets['outputTokens']} out · "
          f"{buckets['cacheReadTokens']} cache read · {buckets['cacheWriteTokens']} cache write")
    if "cost_usd" in report:
        print(f"cost      ${report['cost_usd']:.6f}  (per 1M: {report['price_per_million']})")
    if report["children"]:
        print(f"children  {', '.join(report['children'])}")
    if "tree_cost_usd" in report:
        print(f"tree cost ${report['tree_cost_usd']:.6f}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
