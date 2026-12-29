# What comes from others

| What | Where | License |
|---|---|---|
| The behaviour of the chips and the tables of the YM2151, which this emulator follows | [esp32-x68k](https://github.com/harukaappscreate/esp32-x68k) by haruka_apps | MIT |
| DEEPER, the game inside, in the version that speaks | [esp32-x68k](https://github.com/harukaappscreate/esp32-x68k/tree/main/games/deeper) by haruka_apps | MIT |
| `bios.bin`, the small start program | [retro-disk-525](https://github.com/harukaappscreate/retro-disk-525) by haruka_apps | MIT |
| Font for the character memory | [Shinonome font](http://openlab.ring.gr.jp/efont/) of the Electronic Font Open Laboratory: `shnmk16.bdf` and `shnm8x16r.bdf`, arranged by `tools/make_cgrom.py` of [esp32-x68k](https://github.com/harukaappscreate/esp32-x68k). It is **not** the character ROM of Sharp | public domain, as far as the law allows |
| The voice: numbers calculated from the voice table of [Pyxel Annai](https://github.com/harukaappscreate/pyxel-annai) | Voice: a fictional voice made with AI ([VoxCPM2](https://github.com/OpenBMB/VoxCPM) by OpenBMB, Apache-2.0). No recording is in here | MIT, same author |
| Lengths and pitches of the two sentences, which began with those of Pyxel Annai | learned from HTS Voice "Mei" ((c) 2009-2013 Nagoya Institute of Technology, Department of Computer Science, released by the MMDAgent Project Team), and then changed | [CC BY 3.0](https://creativecommons.org/licenses/by/3.0/) |

Also inside the file, written for this project (MIT, see
[LICENSE](LICENSE)): the page script and its PNG encoder
(`tools/page.js`, `tools/head.html`), the builder (`tools/make_png.py`),
the snapshot format and the WASM wrapper (`crates/x68k-wasm`,
`crates/x68k-core/src/snapshot.rs`), and a snapshot of the machine at
the moment in the picture, taken by running the game above. The
emulator core in `crates/m68k` and `crates/x68k-core` is copied from
esp32-x68k (MIT, same author) with additions only (the snapshot
format and the WASM wrapper named above).

Used for building and tests only, not inside the file: Rust/cargo,
Node.js, Python with Pillow, pypng and html5lib, and clang (for the
dummy test core in `tools/dummy_core.c`).

## Thanks to earlier work

No code was taken from these. They showed that a picture file can also
be a game, or carry the data for one, and this project follows them.

- **Dope OS** by ProgrammingAllar — <https://os.allar.lol/> — a PNG (and
  a GIF) picture of Doom that is also a web page: rename it to `.html`
  and a small Linux system, in a virtual machine of the author's own,
  starts in the browser, with Doom in it.
- **Playable Quotes for Game Boy** (Tenmile) by Joël Franusic and Adam
  Smith — <https://tenmile.quote.games> and
  <https://joel.franusic.com/playable_quotes_for_game_boy> — a PNG
  screenshot of a Game Boy game with a save state and the part of the
  game needed for that moment hidden in the picture; their player page
  reads the PNG and lets you play that moment. (The paper about it,
  *Playable Quotes for Game Boy Games*, FDG 2023, is by Joël Franusic,
  Kathleen Tuite and Adam M. Smith.)
- **Death cards in MidBoss** by Emma "Eniko" Maassen (Kitsune Games) —
  <https://midboss.net/> — when a run ends, the game makes a card
  picture with the run's data inside it; loading the card in the game
  shows the run, replays it with the same seed and settings, or spends
  it to start again with an item from it.
- **PICO-8 cartridges** (`.p8.png`) by Joseph White (Lexaloffle Games) —
  <https://www.lexaloffle.com/dl/docs/pico-8_manual.txt> — a cartridge
  saved as a PNG picture of its label, with the game's code, pictures
  and sound encoded in the image; PICO-8 loads the picture and plays it.
- **Creature pictures in Spore Creature Creator** by Maxis — a PNG
  picture of a creature that also holds the creature's data; dragging
  the picture into the Creator brings the creature back. A contemporary
  account: <https://nedbatchelder.com/blog/200806/spore_creature_creator_and_steganography>

## Names

X68000 is a product name of Sharp. It is only used here to say what this
program is for. This is an unofficial hobby project, not connected
with, endorsed or sponsored by Sharp. No warranty.
