"""A tiny ONNX file writer for tests, so a real onnxruntime session can be tested without a real model and without the
``onnx`` package (which the engine does not need and the tests should not require).

``nearest_upscaler`` writes a network that enlarges a picture N times by repeating pixels (one ``Resize`` node). It
takes a 1x3xHxW float picture (0..1) and returns 1x3x(H*N)x(W*N), exactly what the upscaling models of the app do, so
the stitching, the size handling (dynamic and fixed) and the honesty check can be run through the real runtime.

The field numbers are those of onnx.proto (ModelProto, GraphProto, NodeProto, AttributeProto, TensorProto,
ValueInfoProto, TypeProto, TensorShapeProto, OperatorSetIdProto).
"""
from __future__ import annotations

import struct
from typing import List, Optional

FLOAT = 1  # TensorProto.DataType.FLOAT


def _varint(n: int) -> bytes:
    if n < 0:
        n += 1 << 64
    out = bytearray()
    while True:
        b = n & 0x7F
        n >>= 7
        if n:
            out.append(b | 0x80)
        else:
            out.append(b)
            return bytes(out)


def _field(number: int, wire: int, payload: bytes) -> bytes:
    return _varint((number << 3) | wire) + payload


def _int(number: int, value: int) -> bytes:
    return _field(number, 0, _varint(value))


def _bytes(number: int, value: bytes) -> bytes:
    return _field(number, 2, _varint(len(value)) + value)


def _str(number: int, value: str) -> bytes:
    return _bytes(number, value.encode("utf-8"))


def _msg(number: int, *parts: bytes) -> bytes:
    return _bytes(number, b"".join(parts))


def _dim(value) -> bytes:
    # TensorShapeProto.Dimension: dim_value = 1 (int64), dim_param = 2 (string)
    return _msg(1, _int(1, value)) if isinstance(value, int) else _msg(1, _str(2, str(value)))


def _value_info(name: str, dims: List) -> bytes:
    shape = _msg(2, *[_dim(d) for d in dims])                       # TensorShapeProto
    tensor_type = _msg(1, _int(1, FLOAT), shape)                      # TypeProto.Tensor {elem_type, shape}
    return _str(1, name) + _msg(2, tensor_type)                       # ValueInfoProto {name, type}


def _attr_str(name: str, value: str) -> bytes:
    return _str(1, name) + _bytes(4, value.encode("utf-8")) + _int(20, 3)   # type STRING


def _initializer(name: str, values: List[float]) -> bytes:
    raw = struct.pack("<%df" % len(values), *values)
    return _int(1, len(values)) + _int(2, FLOAT) + _str(8, name) + _bytes(9, raw)


def nearest_upscaler(path: str, scale: int = 4, height: Optional[int] = None, width: Optional[int] = None) -> str:
    """Write the network to ``path``. With ``height`` and ``width`` the input has that fixed size (like a model exported
    for one tile size); without them the picture size is free."""
    in_dims: List = [1, 3, height if height else "h", width if width else "w"]
    out_dims: List = [1, 3, height * scale if height else "oh", width * scale if width else "ow"]
    node = (_str(1, "x") + _str(1, "") + _str(1, "scales") + _str(2, "y") + _str(3, "up") + _str(4, "Resize")
            + _msg(5, _attr_str("mode", "nearest"))
            + _msg(5, _attr_str("coordinate_transformation_mode", "asymmetric"))
            + _msg(5, _attr_str("nearest_mode", "floor")))
    graph = (_msg(1, node) + _str(2, "nearest-upscaler")
             + _msg(5, _initializer("scales", [1.0, 1.0, float(scale), float(scale)]))
             + _msg(11, _value_info("x", in_dims)) + _msg(12, _value_info("y", out_dims)))
    opset = _msg(8, _str(1, "") + _int(2, 13))
    model = _int(1, 8) + _str(2, "ephoto-tests") + _bytes(7, graph) + opset
    with open(path, "wb") as f:
        f.write(model)
    return path
