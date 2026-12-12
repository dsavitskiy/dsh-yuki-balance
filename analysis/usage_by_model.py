"""Aggregate assistant-message usage per model across every local DSH session."""
import glob, json, os, subprocess, statistics, collections

ROOTS = [os.path.expanduser(p) for p in (
    "~/.dsh/sessions/--Volumes-Work-ori--",
    "~/.dsh/sessions/--Users-kona-Documents-deepseek-harness-default-workspace--",
)]

rows = collections.defaultdict(list)      # model -> [dict]
preset_model = collections.Counter()

for root in ROOTS:
    for path in glob.glob(os.path.join(root, "*", "session.v4.jsonl.zstd")):
        try:
            text = subprocess.run(["zstd", "-dc", path], capture_output=True, check=True).stdout
        except Exception:
            continue
        preset = None
        for line in text.split(b"\n"):
            if b'"assistant/message"' not in line:
                # cheap capture of the session header's preset
                if preset is None and b'"agentPreset"' in line and b'"type":"session"' in line:
                    try:
                        preset = json.loads(line).get("agentPreset")
                    except Exception:
                        pass
                continue
            try:
                ev = json.loads(line)
            except Exception:
                continue
            d = ev.get("data") or {}
            msg = d.get("message") or {}
            src = msg.get("source") or {}
            model = src.get("model")
            if not model:
                continue
            u = d.get("usage") or {}
            blocks = msg.get("content") or []
            reasoning = sum(len(b.get("text") or "") for b in blocks if b.get("type") == "reasoning")
            visible = sum(len(b.get("text") or "") for b in blocks if b.get("type") == "text")
            tools = sum(1 for b in blocks if b.get("type") == "tool-call")
            rows[model].append(dict(inp=u.get("inputTokens") or 0,
                                    out=u.get("outputTokens") or 0,
                                    rch=reasoning, vch=visible, tools=tools))

def pct(xs, p):
    xs = sorted(xs)
    if not xs: return 0
    return xs[min(len(xs) - 1, int(len(xs) * p))]

print(f"{'model':34} {'n':>6} {'in(med)':>9} {'out(med)':>9} {'rch(med)':>9} {'vch(med)':>9} {'r%':>5} {'maxOut':>7}")
for model, rs in sorted(rows.items(), key=lambda kv: -len(kv[1])):
    inp = [r["inp"] for r in rs]; out = [r["out"] for r in rs]
    rch = [r["rch"] for r in rs]; vch = [r["vch"] for r in rs]
    tr, tv = sum(rch), sum(vch)
    share = 100.0 * tr / (tr + tv) if (tr + tv) else 0
    print(f"{model:34} {len(rs):6} {pct(inp,.5):9} {pct(out,.5):9} {pct(rch,.5):9} {pct(vch,.5):9} {share:5.1f} {max(out):7}")

print("\n-- totals per model --")
print(f"{'model':34} {'msgs':>6} {'inTot':>12} {'outTot':>10} {'reasonChars':>12}")
for model, rs in sorted(rows.items(), key=lambda kv: -sum(r['out'] for r in kv[1])):
    print(f"{model:34} {len(rs):6} {sum(r['inp'] for r in rs):12,} {sum(r['out'] for r in rs):10,} {sum(r['rch'] for r in rs):12,}")
