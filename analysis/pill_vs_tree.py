"""What the composer pill counts vs what the whole session tree actually spends."""
import glob, json, os, subprocess, collections

ROOTS = [os.path.expanduser(p) for p in (
    "~/.dsh/sessions/--Volumes-Work-ori--",
    "~/.dsh/sessions/--Users-kona-Documents-deepseek-harness-default-workspace--",
)]

sessions = {}   # id -> dict(parent, preset, own_billed, own_out, label)

def read(path):
    return subprocess.run(["zstd", "-dc", path], capture_output=True, check=True).stdout

for root in ROOTS:
    for path in glob.glob(os.path.join(root, "*", "session.v4.jsonl.zstd")):
        try:
            text = read(path)
        except Exception:
            continue
        sid = parent = preset = None
        inp = out = 0
        n = 0
        for line in text.split(b"\n"):
            if not line.strip():
                continue
            if b'"type":"session"' in line[:40]:
                try:
                    h = json.loads(line)
                    sid, parent, preset = h.get("id"), h.get("parentSession"), h.get("agentPreset")
                except Exception:
                    pass
            elif b'"assistant/message"' in line:
                try:
                    u = json.loads(line)["data"].get("usage") or {}
                except Exception:
                    continue
                inp += (u.get("inputTokens") or 0) + (u.get("cacheReadTokens") or 0) + (u.get("cacheWriteTokens") or 0)
                out += u.get("outputTokens") or 0
                n += 1
        if sid:
            sessions[sid] = dict(parent=parent, preset=preset, billed=inp, out=out, n=n)

kids = collections.defaultdict(list)
for sid, s in sessions.items():
    if s["parent"]:
        kids[s["parent"]].append(sid)

def subtree(sid):
    total_b, total_o = sessions[sid]["billed"], sessions[sid]["out"]
    stack = list(kids[sid])
    count = 0
    while stack:
        c = stack.pop()
        if c not in sessions:
            continue
        count += 1
        total_b += sessions[c]["billed"]
        total_o += sessions[c]["out"]
        stack.extend(kids[c])
    return total_b, total_o, count

roots = [s for s in sessions if not sessions[s]["parent"]]
roots.sort(key=lambda s: -(sessions[s]["billed"] + sessions[s]["out"]))

print(f"{'root session':38} {'own':>11} {'tree':>11} {'ratio':>7} {'kids':>5}")
for sid in roots[:12]:
    b, o, c = subtree(sid)
    own = sessions[sid]["billed"] + sessions[sid]["out"]
    tree = b + o
    ratio = tree / own if own else 0
    print(f"{sid[:38]:38} {own:11,} {tree:11,} {ratio:7.2f} {c:5}")
