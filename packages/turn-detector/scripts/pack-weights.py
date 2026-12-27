"""Flatten turn-1-mini's safetensors into the order src/lib.rs reads. Usage: pack.py <in.safetensors> <out.bin>"""
import json, struct, sys
raw = open(sys.argv[1], "rb").read(); n = struct.unpack("<Q", raw[:8])[0]; head = json.loads(raw[8:8 + n]); body = raw[8 + n:]
get = lambda k: body[slice(*head[k]["data_offsets"])]
int8 = head["head.1.weight"]["dtype"] == "I8"
def linear(p, w="weight", b="bias"):
    k = p + w; return (get(k + ".__scale") if int8 else b"") + get(k) + get(p + b)
norm = lambda p: get(p + "weight") + get(p + "bias")
out = [struct.pack("<I", int8), linear("trunk.sub.0."), linear("trunk.sub.2.")]
for i in range(6):
    p = f"trunk.blocks.{i}."
    out += [norm(p + "n1."), linear(p + "attn.", "in_proj_weight", "in_proj_bias"), linear(p + "attn.out_proj."), norm(p + "n2."), linear(p + "ff.0."), linear(p + "ff.3.")]
out += [norm("trunk.norm."), norm("head.0."), linear("head.1."), linear("head.4.")]
open(sys.argv[2], "wb").write(b"".join(out)); print(sys.argv[2], sum(map(len, out)), "int8" if int8 else "float32")
