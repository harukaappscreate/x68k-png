//! Native test tool for the snapshot work.
//!
//! Copyright (c) 2026 haruka_apps. MIT License.
//!
//! Boots DEEPER-VOICE.XDF with the substitute IPL (bios.bin) and CGROM,
//! lets the title time out into the attract demo (the demo pilot is
//! invincible: `hurt()` returns early for `player.demo`, and the demo
//! plays every scene, shortening METAL/CORE), and watches the HUD name
//! row in the BG0 name table. When "GET OUT!" appears (the same frame
//! the voice says the escape line), it re-runs deterministically to a
//! point a fixed number of frames before that, snapshots the machine
//! there, writes the screen as PNG, and then verifies:
//!   A. 600 frames continuing without saving,
//!   B. 600 frames after restore into a fresh machine,
//!   C. 600 frames with save/restore three times along the way
//!      (200 + 200 + 200, fresh machine each time),
//! comparing every frame's pixels, every audio sample, the final RAM,
//! and the final snapshot bytes.
//!
//! Usage: snaptool --bios bios.bin --cgrom cgrom.dat --disk DEEPER-VOICE.XDF
//!                 --out-dir DIR [--before 20] [--max-frames 30000]

use std::time::Instant;
use x68k_core::render;
use x68k_core::snapshot::fnv1a64;
use x68k_core::{Config, Machine};

const SAMPLE_RATE: u32 = 48_000;
/// run_frame budget: a frame is ~180k cycles at 55.46 Hz; allow 4x.
const FRAME_BUDGET: u64 = 800_000;

struct Args {
    bios: String,
    cgrom: String,
    disk: String,
    out_dir: String,
    before: u64,
    max_frames: u64,
}

fn parse_args() -> Args {
    let mut a = Args {
        bios: String::new(),
        cgrom: String::new(),
        disk: String::new(),
        out_dir: ".".into(),
        before: 20,
        max_frames: 30_000,
    };
    let mut it = std::env::args().skip(1);
    while let Some(arg) = it.next() {
        let mut val = || it.next().expect("missing value");
        match arg.as_str() {
            "--bios" => a.bios = val(),
            "--cgrom" => a.cgrom = val(),
            "--disk" => a.disk = val(),
            "--out-dir" => a.out_dir = val(),
            "--before" => a.before = val().parse().expect("--before N"),
            "--max-frames" => a.max_frames = val().parse().expect("--max-frames N"),
            _ => panic!("unknown arg {arg}"),
        }
    }
    assert!(!a.bios.is_empty() && !a.disk.is_empty(), "--bios and --disk required");
    a
}

fn boot(bios: &[u8], cgrom: &[u8], disk: &[u8]) -> Machine {
    let mut m = Machine::new(Config::default(), bios, Some(cgrom));
    m.enable_audio(SAMPLE_RATE);
    assert!(m.insert_floppy(0, Box::new(x68k_core::disk::CowDisk::new(disk.to_vec())), false), "disk rejected");
    m
}

/// HUD name row (BG0 = $EBE000, row 23) decoded from tile codes.
/// hud() writes (palette << 8) | (char - 32).
fn hud_row23(m: &Machine) -> String {
    let pcg = &m.bus.sprite.pcg;
    let base = 0x6000 + (23 * 64) * 2;
    let mut s = String::new();
    for col in 0..32 {
        let o = base + col * 2;
        let w = ((pcg[o] as u16) << 8) | pcg[o + 1] as u16;
        let c = (w & 0xFF) as u8;
        s.push(if w >> 8 == 0 || c == 0 { ' ' } else { (c + 32) as char });
    }
    s.trim().to_string()
}

fn frame_rgb565(m: &Machine) -> (u32, u32, Vec<u16>) {
    let (w, h) = render::screen_size(&m.bus);
    let mut px = vec![0u16; (w * h) as usize];
    let mut line = vec![0u16; w as usize];
    for y in 0..h {
        render::render_line(&m.bus, y, &mut line);
        px[(y * w) as usize..((y + 1) * w) as usize].copy_from_slice(&line);
    }
    (w, h, px)
}

fn run_one_frame(m: &mut Machine, audio: &mut Vec<i16>) {
    assert!(m.run_frame(FRAME_BUDGET), "frame did not complete");
    m.render_audio(audio);
}

/// Run `frames` frames collecting per-frame pixel hashes and all audio.
fn run_collect(m: &mut Machine, frames: u64) -> (Vec<u64>, Vec<i16>) {
    let mut hashes = Vec::new();
    let mut audio = Vec::new();
    for _ in 0..frames {
        run_one_frame(m, &mut audio);
        let (_, _, px) = frame_rgb565(m);
        let bytes: Vec<u8> = px.iter().flat_map(|p| p.to_le_bytes()).collect();
        hashes.push(fnv1a64(&bytes));
    }
    (hashes, audio)
}

fn main() {
    let args = parse_args();
    let bios = std::fs::read(&args.bios).expect("read bios");
    let cgrom = if args.cgrom.is_empty() { Vec::new() } else { std::fs::read(&args.cgrom).expect("read cgrom") };
    let disk = std::fs::read(&args.disk).expect("read disk");
    std::fs::create_dir_all(&args.out_dir).unwrap();
    println!("bios {} bytes, cgrom {} bytes, disk {} bytes", bios.len(), cgrom.len(), disk.len());

    // Pass 1: find the frame where "GET OUT!" first appears.
    let t0 = Instant::now();
    let mut m = boot(&bios, &cgrom, &disk);
    let mut audio = Vec::new();
    let mut last_hud = String::new();
    let mut get_out_frame = None;
    for frame in 1..=args.max_frames {
        run_one_frame(&mut m, &mut audio);
        audio.clear();
        let hud = hud_row23(&m);
        if hud != last_hud {
            if !hud.is_empty() {
                println!("frame {frame}: HUD row23 = {hud:?} (cycles {})", m.cycles());
            }
            last_hud = hud.clone();
        }
        if hud == "GET OUT!" {
            get_out_frame = Some(frame);
            break;
        }
    }
    let get_out = get_out_frame.expect("GET OUT! not reached");
    let (w, h, _) = frame_rgb565(&m);
    println!(
        "GET OUT! first shown at frame {get_out}, screen {w}x{h}, pass1 {:.2}s",
        t0.elapsed().as_secs_f64()
    );
    write_png(&format!("{}/getout_shown.png", args.out_dir), &m);

    // Pass 2: deterministic re-run to `before` frames earlier.
    let target = get_out - args.before;
    let mut m = boot(&bios, &cgrom, &disk);
    let mut audio = Vec::new();
    for _ in 0..target {
        run_one_frame(&mut m, &mut audio);
        audio.clear();
    }
    assert_ne!(hud_row23(&m), "GET OUT!", "target already shows GET OUT!");
    let (w, h, px) = frame_rgb565(&m);
    println!(
        "target frame {target} ({} frames before GET OUT!), cycles {}, screen {w}x{h}, HUD row23 {:?}",
        args.before,
        m.cycles(),
        hud_row23(&m)
    );
    write_png(&format!("{}/scene.png", args.out_dir), &m);
    let _ = px;

    // Snapshot at the target; check snapshot->restore->snapshot identity.
    let snap = m.snapshot();
    std::fs::write(format!("{}/state.bin", args.out_dir), &snap).unwrap();
    println!("state.bin: {} bytes raw", snap.len());
    {
        let mut m2 = boot(&bios, &cgrom, &disk);
        m2.restore(&snap).expect("restore for identity check");
        let snap2 = m2.snapshot();
        println!("snapshot->restore->snapshot identical: {}", snap == snap2);
        if snap != snap2 {
            let i = snap.iter().zip(&snap2).position(|(a, b)| a != b).unwrap_or(usize::MAX);
            panic!("snapshot identity failed: len {} vs {}, first diff at {i}", snap.len(), snap2.len());
        }
    }

    // A: continue 600 frames without saving. (Also confirm GET OUT!
    // really does appear `before` frames into this run.)
    let mut a = m;
    let (hash_a, audio_a) = {
        let mut hashes = Vec::new();
        let mut audio = Vec::new();
        for i in 1..=600u64 {
            run_one_frame(&mut a, &mut audio);
            if i == args.before {
                assert_eq!(hud_row23(&a), "GET OUT!", "GET OUT! timing differs in pass A");
                println!("pass A: GET OUT! appears {i} frames after the snapshot point, as in pass 1");
            }
            let (_, _, px) = frame_rgb565(&a);
            let bytes: Vec<u8> = px.iter().flat_map(|p| p.to_le_bytes()).collect();
            hashes.push(fnv1a64(&bytes));
        }
        (hashes, audio)
    };
    let ram_a = a.bus.mem.ram.clone();
    let snap_a = a.snapshot();

    // B: fresh machine, restore, 600 frames.
    let mut b = boot(&bios, &cgrom, &disk);
    b.restore(&snap).expect("restore B");
    let (hash_b, audio_b) = run_collect(&mut b, 600);
    let ram_b = b.bus.mem.ram.clone();
    let snap_b = b.snapshot();

    // C: restore three times (200+200+200), fresh machine each time.
    let mut cur = snap.clone();
    let mut hash_c = Vec::new();
    let mut audio_c = Vec::new();
    let mut ram_c = Vec::new();
    let mut snap_c = Vec::new();
    for leg in 0..3 {
        let mut c = boot(&bios, &cgrom, &disk);
        c.restore(&cur).expect("restore C");
        let (hh, aa) = run_collect(&mut c, 200);
        hash_c.extend(hh);
        audio_c.extend(aa);
        cur = c.snapshot();
        if leg == 2 {
            ram_c = c.bus.mem.ram.clone();
            snap_c = cur.clone();
        }
    }

    let report = |name: &str, hash: &[u64], audio: &[i16], ram: &[u8], snap_x: &[u8]| {
        let frames_ok = hash == hash_a.as_slice();
        let audio_ok = audio == audio_a.as_slice();
        let ram_ok = ram == ram_a.as_slice();
        let snap_ok = snap_x == snap_a.as_slice();
        println!(
            "{name}: frames {}/600 match, audio {} samples match={}, RAM match={}, final snapshot match={}",
            hash.iter().zip(&hash_a).filter(|(x, y)| x == y).count(),
            audio.len(),
            audio_ok,
            ram_ok,
            snap_ok
        );
        assert!(frames_ok && audio_ok && ram_ok && snap_ok, "{name} diverged");
    };
    println!("A (no save): {} audio samples in 600 frames", audio_a.len());
    report("B (restore x1)", &hash_b, &audio_b, &ram_b, &snap_b);
    report("C (restore x3)", &hash_c, &audio_c, &ram_c, &snap_c);
    // Fingerprints for cross-checking other hosts (e.g. the WASM build
    // starting from state.bin and running the same 600 frames).
    let audio_bytes: Vec<u8> = audio_a.iter().flat_map(|x| x.to_le_bytes()).collect();
    println!("A frame hash first {:016x} last {:016x}", hash_a[0], hash_a[599]);
    println!("A audio fnv1a64 {:016x} ({} i16)", fnv1a64(&audio_bytes), audio_a.len());
    println!("A final snapshot {} bytes fnv1a64 {:016x}", snap_a.len(), fnv1a64(&snap_a));
    std::fs::write(format!("{}/state_after600.bin", args.out_dir), &snap_a).unwrap();
    println!("ALL CHECKS PASSED");
}

// ---------------------------------------------------------------
// Minimal PNG writer (own code): RGB8, stored-deflate zlib stream.
// ---------------------------------------------------------------

fn crc32(data: &[u8]) -> u32 {
    let mut crc = 0xFFFF_FFFFu32;
    for &b in data {
        crc ^= b as u32;
        for _ in 0..8 {
            crc = (crc >> 1) ^ (0xEDB8_8320 & (0u32.wrapping_sub(crc & 1)));
        }
    }
    !crc
}

fn adler32(data: &[u8]) -> u32 {
    let (mut a, mut b) = (1u32, 0u32);
    for &x in data {
        a = (a + x as u32) % 65521;
        b = (b + a) % 65521;
    }
    (b << 16) | a
}

fn chunk(out: &mut Vec<u8>, kind: &[u8; 4], data: &[u8]) {
    out.extend_from_slice(&(data.len() as u32).to_be_bytes());
    out.extend_from_slice(kind);
    out.extend_from_slice(data);
    let mut crc_data = Vec::with_capacity(4 + data.len());
    crc_data.extend_from_slice(kind);
    crc_data.extend_from_slice(data);
    out.extend_from_slice(&crc32(&crc_data).to_be_bytes());
}

fn write_png(path: &str, m: &Machine) {
    let (w, h, px) = frame_rgb565(m);
    let mut raw = Vec::with_capacity((w * 3 + 1) as usize * h as usize);
    for y in 0..h {
        raw.push(0); // filter: none
        for x in 0..w {
            let p = px[(y * w + x) as usize];
            let r = ((p >> 11) & 31) as u8;
            let g = ((p >> 5) & 63) as u8;
            let b = (p & 31) as u8;
            raw.push((r << 3) | (r >> 2));
            raw.push((g << 2) | (g >> 4));
            raw.push((b << 3) | (b >> 2));
        }
    }
    // zlib: header + stored blocks + adler32.
    let mut z = vec![0x78u8, 0x01];
    let mut chunks = raw.chunks(65535).peekable();
    while let Some(c) = chunks.next() {
        z.push(if chunks.peek().is_none() { 1 } else { 0 });
        z.extend_from_slice(&(c.len() as u16).to_le_bytes());
        z.extend_from_slice(&(!(c.len() as u16)).to_le_bytes());
        z.extend_from_slice(c);
    }
    z.extend_from_slice(&adler32(&raw).to_be_bytes());

    let mut png = Vec::new();
    png.extend_from_slice(b"\x89PNG\r\n\x1a\n");
    let mut ihdr = Vec::new();
    ihdr.extend_from_slice(&w.to_be_bytes());
    ihdr.extend_from_slice(&h.to_be_bytes());
    ihdr.extend_from_slice(&[8, 2, 0, 0, 0]); // 8-bit RGB
    chunk(&mut png, b"IHDR", &ihdr);
    chunk(&mut png, b"IDAT", &z);
    chunk(&mut png, b"IEND", &[]);
    std::fs::write(path, &png).unwrap();
    println!("wrote {path}: {w}x{h}, {} bytes", png.len());
}
