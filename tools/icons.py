"""Writes the app icons (src/appmeta/icon_*.png): a 3D printer frame, nozzle and a print on the bed."""
import struct, zlib, os

PAL = {".": (0, 0, 0, 0), "G": (150, 150, 150, 255), "W": (255, 255, 255, 255), "O": (255, 140, 0, 255)}

FRONT = [  # 8x8
    "GGGGGGGG",
    "G..WW..G",
    "G...O..G",
    "G......G",
    "G..OO..G",
    "G..OO..G",
    "GGGGGGGG",
    "G......G",
]
BACK = [  # 11x11
    "GGGGGGGGGGG",
    "G...WWW...G",
    "G...WWW...G",
    "G....O....G",
    "G.........G",
    "G...OOO...G",
    "G...OOO...G",
    "G...OOO...G",
    "GGGGGGGGGGG",
    "G.........G",
    "G.........G",
]

def png(grid, path):
    h, w = len(grid), len(grid[0])
    raw = b"".join(b"\x00" + b"".join(bytes(PAL[c]) for c in row) for row in grid)
    def chunk(t, d):
        return struct.pack(">I", len(d)) + t + d + struct.pack(">I", zlib.crc32(t + d) & 0xFFFFFFFF)
    data = (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", w, h, 8, 6, 0, 0, 0))
            + chunk(b"IDAT", zlib.compress(raw)) + chunk(b"IEND", b""))
    open(path, "wb").write(data)

here = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "src", "appmeta")
png(FRONT, os.path.join(here, "icon_front_8x8.png"))
png(BACK, os.path.join(here, "icon_back_11x11.png"))
