"""Turn Nearfield's ONNX file into the 8-bit weights that src/lib.rs reads. Usage: pack-weights.py <in.onnx> <out.bin>"""
import sys

import numpy as np
import onnx
from onnx import numpy_helper

LARGEST_ACTIVATION = 63
ROOM = 32767 // LARGEST_ACTIVATION  # a 16-bit sum of weight x activation cannot overflow below this
INPUTS_PER_SUM = 64

graph = onnx.load(sys.argv[1]).graph
tensors = {t.name: numpy_helper.to_array(t) for t in graph.initializer}
for node in graph.node:
    if node.op_type == "Constant":
        tensors[node.output[0]] = numpy_helper.to_array(node.attribute[0].t)
nodes = lambda kind: [n for n in graph.node if n.op_type == kind]
out = []


def floats(array):
    out.append(np.ascontiguousarray(array, "<f4").tobytes())


def matrix(weights):  # [outputs][inputs]
    outputs, inputs = weights.shape
    unit = np.abs(weights).max(1) / 127
    for o in range(outputs):
        while True:
            q = np.rint(weights[o] / unit[o]).astype(np.int32)
            sums = np.abs(q).reshape(inputs // INPUTS_PER_SUM, INPUTS_PER_SUM // 4, 2, 2).sum((1, 3))
            if sums.max() <= ROOM:
                break
            unit[o] *= 1.02
    floats(unit / LARGEST_ACTIVATION)
    out.append(np.rint(weights / unit[:, None]).astype(np.int8).tobytes())


def recurrent(node):
    w, r, b = (tensors[name] for name in node.input[1:4])
    for d in range(w.shape[0]):
        matrix(w[d])
        matrix(r[d])
        floats(b[d])


def linear(node, bias):
    matrix(tensors[node.input[1]].T)
    floats(tensors[bias])


for e in range(3):
    w = tensors[f"m.enc.{e}.weight"]  # [64][3 channels][1][taps]
    floats(w[:, :, 0].transpose(2, 1, 0))
    floats(tensors[f"m.enc.{e}.bias"])
grus, projections = nodes("GRU"), nodes("MatMul")
for b in range(4):
    block = f"m.blocks.{b}."
    for half in (0, 1):
        floats(tensors[f"{block}n{half + 1}.weight"])
        floats(tensors[f"{block}n{half + 1}.bias"])
        recurrent(grus[2 * b + half])
        linear(projections[2 * b + half], f"{block}p{half + 1}.bias")
for node in nodes("ConvTranspose"):
    w = tensors[node.input[1]]  # [64][32][1][taps]
    matrix(w[:, :, 0].transpose(2, 1, 0).reshape(-1, 64))
    floats(tensors[node.input[2]])
last = nodes("Conv")[-1]
floats(tensors[last.input[1]])
floats(tensors[last.input[2]])
data = b"".join(out)
open(sys.argv[2], "wb").write(data)
print(sys.argv[2], len(data), "bytes")
