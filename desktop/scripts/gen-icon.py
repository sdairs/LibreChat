"""Generate a 1024x1024 placeholder app icon (solid background + chat-bubble glyph).

Pure stdlib PNG encoder so the icon pipeline has a real source without image
libraries installed. Replace with final artwork before release.
"""

import math
import struct
import sys
import zlib

SIZE = 1024
BG = (59, 91, 219, 255)
FG = (255, 255, 255, 255)
DOT = BG


def rounded_rect(x, y, x0, y0, x1, y1, radius):
    if x0 <= x <= x1 and y0 <= y <= y1:
        for (cx, cy, sx, sy) in (
            (x0 + radius, y0 + radius, -1, -1),
            (x1 - radius, y0 + radius, 1, -1),
            (x0 + radius, y1 - radius, -1, 1),
            (x1 - radius, y1 - radius, 1, 1),
        ):
            in_x = (sx < 0 and x < cx) or (sx > 0 and x > cx)
            in_y = (sy < 0 and y < cy) or (sy > 0 and y > cy)
            if in_x and in_y:
                if math.hypot(x - cx, y - cy) > radius:
                    return False
        return True
    return False


def in_tail(x, y):
    apex_x, apex_y = 380, 830
    left_x, right_x, base_y = 300, 470, 690
    if y < base_y or y > apex_y:
        return False
    t = (y - base_y) / (apex_y - base_y)
    span_left = left_x + (apex_x - left_x) * t
    span_right = right_x + (apex_x - right_x) * t
    return span_left <= x <= span_right


def in_dot(x, y):
    for cx in (392, 512, 632):
        if math.hypot(x - cx, y - 445) <= 42:
            return True
    return False


def pixel(x, y):
    bubble = rounded_rect(x, y, 200, 210, 824, 700, 120) or in_tail(x, y)
    if bubble:
        return DOT if in_dot(x, y) else FG
    return BG


def png_chunk(tag, data):
    return (
        struct.pack(">I", len(data))
        + tag
        + data
        + struct.pack(">I", zlib.crc32(tag + data) & 0xFFFFFFFF)
    )


def main(out_path):
    raw = bytearray()
    for y in range(SIZE):
        raw.append(0)
        for x in range(SIZE):
            raw.extend(pixel(x, y))
    ihdr = struct.pack(">IIBBBBB", SIZE, SIZE, 8, 6, 0, 0, 0)
    png = b"\x89PNG\r\n\x1a\n"
    png += png_chunk(b"IHDR", ihdr)
    png += png_chunk(b"IDAT", zlib.compress(bytes(raw), 9))
    png += png_chunk(b"IEND", b"")
    with open(out_path, "wb") as fh:
        fh.write(png)


if __name__ == "__main__":
    main(sys.argv[1] if len(sys.argv) > 1 else "icon-source.png")
