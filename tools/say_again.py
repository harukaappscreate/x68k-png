#!/usr/bin/env python3
"""Let the voice begin its sentence again at the saved moment of DEEPER.

    python3 tools/say_again.py moment.bin out.bin

The game speaks by writing the number of the sentence into one byte of its memory (voice_say() in
voice.c; 2 is 脱出してください！). A photo taken while the voice speaks would go on in the middle of the
sentence. This writes that number again, as the game itself does it, so that the sentence begins at
its start when the moment goes on. Nothing else in the memory is changed: one byte, and the
checksum at the end of the saved moment. The picture does not change.
"""
import pathlib
import struct
import sys

RAM = 341               # where the memory of the machine begins in the saved moment (format 2)
WANTED = 0x9D5CE        # the variable "wanted" of voice.c in this build of DEEPER-VOICE.XDF
CHANNELS = 0x9D5CC      # "voice_channels": which voices of the YM2151 belong to the voice now
TABLES = 0x19E16        # "voice_tables": where the two sentences are
GET_OUT = 2


def fnv(data: bytes) -> int:
    h = 0xCBF29CE484222325
    for b in data:
        h = (h ^ b) * 0x100000001B3 & 0xFFFFFFFFFFFFFFFF
    return h


def main() -> int:
    if len(sys.argv) != 3:
        sys.exit(__doc__)
    data = bytearray(pathlib.Path(sys.argv[1]).read_bytes())
    if data[:8] != b"X68KSNAP" or struct.unpack_from("<I", data, 8)[0] != 2:
        sys.exit("this is not a saved moment of format 2")
    if fnv(data[:-8]) != struct.unpack("<Q", data[-8:])[0]:
        sys.exit("the checksum of this saved moment is wrong")
    if data[RAM + TABLES:RAM + TABLES + 8] != bytes.fromhex("00019e1e00053fc8"):
        sys.exit("this is not the build of DEEPER-VOICE.XDF that these places in memory belong to")
    if not data[RAM + CHANNELS]:
        sys.exit("the voice does not speak at this moment")
    data[RAM + WANTED] = GET_OUT
    data[-8:] = struct.pack("<Q", fnv(data[:-8]))
    pathlib.Path(sys.argv[2]).write_bytes(data)
    print("the sentence begins again: 1 byte of the memory changed, and the checksum")
    return 0


if __name__ == "__main__":
    sys.exit(main())
