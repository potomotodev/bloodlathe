#!/usr/bin/env python3
"""Minimal Pillow image I/O bridge for tools/patina/bridge.mjs.

Subcommands:
  decode <in_img> <out_raw> [width height]
      Decodes PNG/JPEG/WebP (8-bit or 16-bit) to raw RGBA uint8 bytes.
      Optionally resizes with Lanczos if width and height are provided.
      Prints JSON {"width": w, "height": h} to stdout.
  encode <in_raw> <width> <height> <out_img> [png|jpeg] [quality]
      Encodes raw RGBA uint8 bytes to PNG (lossless, default) or RGB JPEG.
"""

from __future__ import annotations

import json
import sys
from pathlib import Path
from PIL import Image


def decode_cmd(args: list[str]) -> None:
    if len(args) not in (2, 4):
        raise SystemExit("usage: imgio.py decode <in_img> <out_raw> [width height]")
    in_path, out_path = Path(args[0]), Path(args[1])
    im = Image.open(in_path)
    # Handle 16-bit grayscale (e.g. Patina height PNGs) cleanly without clipping.
    if im.mode in ("I;16", "I;16B", "I;16L", "I"):
        im = im.point(lambda v: v >> 8).convert("L").convert("RGBA")
    else:
        im = im.convert("RGBA")
    if len(args) == 4:
        tw, th = int(args[2]), int(args[3])
        if im.size != (tw, th):
            im = im.resize((tw, th), Image.Resampling.LANCZOS)
    Path(out_path).write_bytes(im.tobytes())
    print(json.dumps({"width": im.width, "height": im.height}))


def encode_cmd(args: list[str]) -> None:
    if len(args) < 4 or len(args) > 6:
        raise SystemExit("usage: imgio.py encode <in_raw> <width> <height> <out_img> [png|jpeg] [quality]")
    in_path = Path(args[0])
    w, h = int(args[1]), int(args[2])
    out_path = Path(args[3])
    fmt = (args[4] if len(args) >= 5 else "png").lower()
    quality = int(args[5]) if len(args) >= 6 else 92
    raw = in_path.read_bytes()
    expected = w * h * 4
    if len(raw) != expected:
        raise SystemExit(f"raw byte length mismatch: got {len(raw)}, expected {expected}")
    im = Image.frombytes("RGBA", (w, h), raw)
    if fmt in ("jpg", "jpeg"):
        im.convert("RGB").save(out_path, format="JPEG", quality=quality, subsampling=0)
    elif fmt == "png-rgb":
        im.convert("RGB").save(out_path, format="PNG", optimize=True)
    elif fmt == "png":
        im.save(out_path, format="PNG", optimize=True)
    else:
        raise SystemExit(f"unsupported output format: {fmt}")


def main() -> None:
    if len(sys.argv) < 2:
        raise SystemExit("usage: imgio.py <decode|encode> ...")
    cmd, rest = sys.argv[1], sys.argv[2:]
    if cmd == "decode":
        decode_cmd(rest)
    elif cmd == "encode":
        encode_cmd(rest)
    else:
        raise SystemExit(f"unknown command: {cmd}")


if __name__ == "__main__":
    main()
