"""Per-model usage, bucketed by the reasoning effort actually requested."""
import glob, json, os, subprocess, collections

ROOTS = [os.path.expanduser(p) for p in (
    "~/.dsh/sessions/--Volumes-Work-ori--",
    "~/.dsh/sessions/--Users-kona-Documents-deepseek-harness-default-workspace--",
)]

buckets = collections.defaultdict(list)

for root in ROOTS:
    for path in glob.glob(os.path.join(root, "*", "session.v4.jsonl.zstd")):
        try:
            text = subprocess.run(["zstd", "-dc", path], capture_output=True, check=True).stdout
        except Exception:
            continue
        cur = None          # (model, effort) from the last request header
        for line in text.split(b"\n"):
            if b'"request/header"' in line:
                try:
                    cfg = json.loads(line)["data"]["header"]["config"]
                    cur = (cfg.get("model"), cfg.get("reasoningEffort"))
                except Exception:
                    pass
            elif b'"assistant/message"' in line:
                try:
                    d = json.loads(line)["data"]
                except Exception:
                    continue
                msg = d.get("message") or {}
                src = msg.get("source") or {}
                model = src.get("model") or (cur[0] if cur else None)
                eff = (cur[1] if cur and cur[0] == model else None) or "?"
                u = d.get("usage") or {}
                blocks = msg.get("content") or []
                rch = sum(len(b.get("text") or "") for b in blocks if b.get("type") == "reasoning")
                tools = sum(1 for b in blocks if b.get("type") == "tool-call")
                buckets[(model, eff)].append((u.get("inputTokens") or 0,
                                              u.get("outputTokens") or 0, rch, tools))

def med(xs):
    xs = sorted(xs)
    return xs[len(xs) // 2] if xs else 0

print(f"{'model':32} {'eff':>5} {'n':>6} {'in':>7} {'out':>7} {'reasonCh':>9} {'tools':>6}")
for (model, eff), rs in sorted(buckets.items(), key=lambda kv: (str(kv[0][0]), str(kv[0][1]))):
    if len(rs) < 5:
        continue
    print(f"{str(model):32} {str(eff):>5} {len(rs):6} "
          f"{med([r[0] for r in rs]):7} {med([r[1] for r in rs]):7} "
          f"{med([r[2] for r in rs]):9} {med([r[3] for r in rs]):6}")
