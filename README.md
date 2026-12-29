# x68k-png (unofficial)

**A screenshot of an X68000 game that you can play. The picture file
`deeper.png` is also a web page: rename it to `.html`, open it in a
browser, and the game in the screenshot starts.** ([日本語](README.ja.md))

![A picture named deeper.png is renamed to deeper.html, and the game in it starts to move](images/demo.gif)

You can try it on [the page](https://harukaappscreate.github.io/x68k-png/)
without renaming anything, or with the real file as described below.

> An **unofficial hobby project** by one person. It is not connected with,
> endorsed or sponsored by Sharp. X68000 is a product name of Sharp.
> No warranty.
> There is **no ROM and no system software of Sharp** in it.

- File: `deeper.png`, 981,868 bytes
  (SHA-256: `f2ed59b129b67387602dc6c2568fe0df59db86d981c79b3461ccf80efbdb65f9`)
<!-- adopt:scene -->
The pictured moment is the last flight out, just after the core was destroyed, with GET OUT! on the screen (photo taken by the author while playing, adopted 2026-12-30).
<!-- /adopt:scene -->
- The first sound after your click is the voice of the game: 「脱出してください！」
  (Please get out!), made by the FM sound chip alone.
- Browsers: the author played the game in Safari on a Mac, starting from an
  earlier picture like this one, and took this photo there. The earlier
  picture also ran in Chrome on a Mac. This file itself worked in Safari
  on a Mac, and a test program opened it in Chrome for Linux. Firefox, Windows and phones were not tried.
  [CHECKED.md](CHECKED.md) has the details.

## How to play it

1. Download the PNG file itself, unchanged, from this repository. Do not take it from a post on X or a similar service: see
   "Posting it as a picture removes the inside" below.
2. Rename the end of the name from `.png` to `.html`. Change nothing else.
   On Windows, first turn on "File name extensions" (View → Show), or the
   file may end up named `….html.png` and stay a picture.
3. Open the renamed file in a browser. It first shows the same picture
   as the PNG. Click or tap the picture (or the Play button) to continue
   from that moment, with sound. Clicking again pauses.

| Key | What it does |
|---|---|
| Cursor keys | move |
| Z or Space | button A |
| X | button B |
| Gamepad | D-pad or left stick to move, button 0 (A) and button 1 (B) |
| Touch pad | on-screen D-pad and A/B buttons (shown on touch screens, or with the Touch pad button) |
| Buttons under the picture | Play/Pause, Take a photo (saves a new PNG of the current moment; rename that one to `.html` to continue from there), Sound on/off, Touch pad, Restart from this photo |

## Why renaming? It looks suspicious

It does look suspicious, and it is right to be careful with a file like
this. The reason for the rename is how browsers decide what a file is:
they go by the name. Opened as `.png`, the file is only drawn as a
picture, and nothing in it runs. Opened as `.html`, the browser reads the
same bytes as a web page, and the page inside starts. The rename is the
switch that says "run this"; a picture viewer never runs it.

So treat the renamed file as what it is: a program. Only open a copy you
got from this repository, and check it against the
SHA-256 above if you want to be sure it is the same file. A file with the
same name from somewhere else could contain anything. The source of what
is inside is in this repository (`crates/` and `tools/`), so it can be
read before it is run.

## What is inside

One file, with these parts in it:

- The screenshot itself, drawn when the file is opened as a picture.
- A small web page, read when the file is opened as `.html`.
- An X68000 emulator written for this family of projects, following
  [esp32-x68k](https://github.com/harukaappscreate/esp32-x68k) by the
  same author: the 68000 processor and the chips around it, including
  the FM sound chip (YM2151), the ADPCM sound chip, and the video,
  sprite/background, floppy, serial, timer and other chips around them.
  The picture in this file is 256×256; other screen modes have not been
  checked in this file.
- [DEEPER](https://github.com/harukaappscreate/esp32-x68k/tree/main/games/deeper),
  a 3D shooting game for the X68000 by the same author, in the version
  that speaks Japanese with the FM sound chip: 「奥へ、もっと奥へ」 at the
  title and 「脱出してください！」 at the last flight. There is no
  recording in it. This speaking version is the one inside this file.
- A small start program (`bios.bin`) written for this family of
  projects, instead of the program inside a real X68000.
- A character font made from the Shinonome font (public domain), not
  Sharp's character ROM.

[THIRD_PARTY.md](THIRD_PARTY.md) names where each part came from and its
license.

## It does not talk to the outside

The page inside makes no connection to anywhere: no script, font or
other file is loaded from the network, and nothing you do in it is sent
out. Once the file is downloaded, it runs with the network off.
The page contains no outside address, and it gives the browser a rule
(Content-Security-Policy, `connect-src 'none'`) that forbids connections.
In Chrome, the only thing asked for while it ran was the file itself, and
connections that a test tried to make from inside the page were refused;
see [CHECKED.md](CHECKED.md).

## See for yourself what is in it

You do not have to run it to look inside. With Python 3, and nothing else:

```sh
python3 tools/extract_disk.py deeper.png
```

This only reads the picture. It saves the disk of the X68000 that is in it
as `DEEPER-from-picture.xdf`, and compares it with
[DEEPER-VOICE.XDF](https://github.com/harukaappscreate/pyxel-x68k/blob/main/src/DEEPER-VOICE.XDF)
of pyxel-x68k, the public disk of the same game. To compare it with a copy
that you have downloaded yourself, add `--with DEEPER-VOICE.XDF`. The disk
is an ordinary floppy image for an X68000, 1,261,568 bytes long. With
`--parts folder` you get the emulator and the other parts, too. It works
with photos that you have taken yourself as well.

## Posting it as a picture removes the inside

If the PNG is posted to X or a similar service, the service rewrites the
picture — resizing it, converting it, or throwing away the parts of the
file it does not need for the picture. What comes back is only the
screenshot. Renaming that copy to `.html` will not start anything.
Editing, resizing or taking a screenshot of the picture does the same.
To pass the game on, pass the original file itself, unchanged, for
example from this repository.

## Earlier work of this kind

Putting a game, or the data for one, inside a picture file is not a new
idea. These are some of the ones this project learned from; no code was
taken from them. [THIRD_PARTY.md](THIRD_PARTY.md) has the same list with
thanks.

- **Dope OS** by ProgrammingAllar — <https://os.allar.lol/> — a PNG (and
  a GIF) picture of Doom that is also a web page: rename it to `.html`
  and a small Linux system, in a virtual machine of the author's own,
  starts in the browser, with Doom in it.
- **Playable Quotes for Game Boy** (Tenmile) by Joël Franusic and Adam
  Smith — <https://tenmile.quote.games> and
  <https://joel.franusic.com/playable_quotes_for_game_boy> — a PNG
  screenshot of a Game Boy game with a save state and the part of the
  game needed for that moment hidden in the picture; their player page
  reads the PNG and lets you play that moment.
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

## What was checked

[CHECKED.md](CHECKED.md) says what was checked, how, and what was not.
It was not compared with a real X68000.

## How AI was used

haruka_apps had the idea after seeing Dope OS, wrote down what it should be, played the game, and took and chose the photo. AIs wrote the program and did the measuring: one made the first version, and Claude checked it, corrected mistakes, and wrote the tool that takes the disk out and the page. DEEPER and the emulator, [esp32-x68k](https://github.com/harukaappscreate/esp32-x68k), were made by haruka_apps with the help of AI, too, and the voice comes from a voice made with AI: [THIRD_PARTY.md](THIRD_PARTY.md).

## License

The parts written for this project are [MIT](LICENSE). The font is in
the public domain. [THIRD_PARTY.md](THIRD_PARTY.md) names everything
that comes from others.
