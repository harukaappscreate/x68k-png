//! X68000 machine as a WebAssembly module with no imports.
//!
//! Copyright (c) 2026 haruka_apps. MIT License.
//!
//! Implements the page interface (exports `alloc`,
//! `dealloc`, `init`, `run_frame`, `fb_ptr`/`fb_w`/`fb_h`, `key`,
//! `joy`, `audio_ptr`/`audio_len`/`audio_rate`,
//! `snapshot_ptr`/`snapshot_len`, `restore`, plus `memory`), and the
//! same operations under `x68k_`-prefixed aliases.
//!
//! Semantics: one machine per instance; `run_frame` advances exactly
//! 1/60 s of machine time; the framebuffer is RGBA32 row-major and
//! already shows the restored moment after `init` with a state or
//! `restore`; audio is interleaved stereo i16 at 48 kHz produced by
//! the most recent `run_frame`; `snapshot_ptr` generates a fresh
//! snapshot (including guest disk writes, via a copy-on-write disk)
//! and `snapshot_len` returns its length. Input buffers are copied
//! during `init`/`restore`, so the page may free them on return.
//! Pointer buffers are module-owned, valid until the next call that
//! refills them. Return values: 0 = ok, negative = error (the page
//! ignores them; `x68k_last_error` has the snapshot detail).

use x68k_core::disk::CowDisk;
use x68k_core::render;
use x68k_core::snapshot::SnapError;
use x68k_core::{Config, Machine};

const SAMPLE_RATE: u32 = 48_000;
const CPU_HZ: u64 = 10_000_000;

struct State {
    machine: Option<Machine>,
    framebuffer: Vec<u8>, // RGBA32
    width: u32,
    height: u32,
    audio: Vec<i16>,
    snapshot: Vec<u8>,
    last_error: i32,
    /// Cycle count at the start of the current 1/60 s cadence and how
    /// many run_frame calls have been made since (exact rational
    /// 10 MHz / 60 stepping, no drift).
    cadence_start: u64,
    cadence_frames: u64,
}

// Single-threaded module: one machine, no locking. (Machine holds a
// raw RAM pointer, so it is not Send/Sync anyway.)
static mut STATE: State = State {
    machine: None,
    framebuffer: Vec::new(),
    width: 0,
    height: 0,
    audio: Vec::new(),
    snapshot: Vec::new(),
    last_error: 0,
    cadence_start: 0,
    cadence_frames: 0,
};

fn state() -> &'static mut State {
    unsafe { &mut *std::ptr::addr_of_mut!(STATE) }
}

fn snap_error_code(e: SnapError) -> i32 {
    match e {
        SnapError::BadMagic => -10,
        SnapError::BadVersion(_) => -11,
        SnapError::Truncated => -12,
        SnapError::BadChecksum => -13,
        SnapError::TrailingBytes => -14,
        SnapError::BadValue(_) => -15,
        SnapError::RomMismatch => -16,
        SnapError::NoDisk(_) => -17,
        SnapError::DiskMismatch(_) => -18,
    }
}

impl State {
    /// Render the current picture (no time advance, no audio).
    fn present(&mut self) {
        if let Some(m) = &self.machine {
            let (w, h) = render::screen_size(&m.bus);
            self.width = w;
            self.height = h;
            self.framebuffer.resize((w * h * 4) as usize, 0);
            let mut line = vec![0u16; w as usize];
            for y in 0..h {
                render::render_line(&m.bus, y, &mut line);
                for (x, &p) in line.iter().enumerate() {
                    let o = ((y * w) as usize + x) * 4;
                    let r = ((p >> 11) & 31) as u8;
                    let g = ((p >> 5) & 63) as u8;
                    let b = (p & 31) as u8;
                    self.framebuffer[o] = (r << 3) | (r >> 2);
                    self.framebuffer[o + 1] = (g << 2) | (g >> 4);
                    self.framebuffer[o + 2] = (b << 3) | (b >> 2);
                    self.framebuffer[o + 3] = 255;
                }
            }
        }
    }

    fn reset_cadence(&mut self) {
        self.cadence_start = self.machine.as_ref().map_or(0, |m| m.cycles());
        self.cadence_frames = 0;
    }
}

unsafe fn slice<'a>(ptr: *const u8, len: u32) -> &'a [u8] {
    if len == 0 {
        &[]
    } else {
        std::slice::from_raw_parts(ptr, len as usize)
    }
}

fn do_alloc(len: u32) -> *mut u8 {
    let mut v = Vec::<u8>::with_capacity(len.max(1) as usize);
    let p = v.as_mut_ptr();
    std::mem::forget(v);
    p
}

fn do_free(ptr: *mut u8, len: u32) {
    if !ptr.is_null() {
        unsafe {
            drop(Vec::from_raw_parts(ptr, 0, len.max(1) as usize));
        }
    }
}

fn do_init(
    bios_ptr: *const u8,
    bios_len: u32,
    cgrom_ptr: *const u8,
    cgrom_len: u32,
    disk_ptr: *const u8,
    disk_len: u32,
    state_ptr: *const u8,
    state_len: u32,
) -> i32 {
    let bios = unsafe { slice(bios_ptr, bios_len) };
    let cgrom = unsafe { slice(cgrom_ptr, cgrom_len) };
    let disk = unsafe { slice(disk_ptr, disk_len) };
    let state_bytes = unsafe { slice(state_ptr, state_len) };
    if bios.is_empty() {
        return -1;
    }
    let s = state();
    let mut m = Machine::new(
        Config::default(),
        bios,
        if cgrom.is_empty() { None } else { Some(cgrom) },
    );
    m.enable_audio(SAMPLE_RATE);
    if !disk.is_empty()
        && !m.insert_floppy(0, Box::new(CowDisk::new(disk.to_vec())), false)
    {
        s.last_error = -2;
        return -2;
    }
    if !state_bytes.is_empty() {
        if let Err(e) = m.restore(state_bytes) {
            s.last_error = snap_error_code(e);
            return s.last_error;
        }
    }
    s.machine = Some(m);
    s.audio.clear();
    s.snapshot.clear();
    s.present();
    s.reset_cadence();
    s.last_error = 0;
    0
}

/// Advance exactly 1/60 s of machine time, render picture + audio.
fn do_run_frame() -> i32 {
    let s = state();
    if s.machine.is_none() {
        return -1;
    }
    s.cadence_frames += 1;
    let target = s.cadence_start
        + ((s.cadence_frames as u128 * CPU_HZ as u128) / 60) as u64;
    let mut audio = std::mem::take(&mut s.audio);
    audio.clear();
    if let Some(m) = &mut s.machine {
        m.run_until(target);
        m.render_audio(&mut audio);
    }
    s.audio = audio;
    s.present();
    1
}

/// Advance to the next vertical blank (native frame). Extra export for
/// cross-checking against the native tool; the page uses run_frame.
fn do_run_vsync_frame() -> i32 {
    let s = state();
    if s.machine.is_none() {
        return -1;
    }
    let mut audio = std::mem::take(&mut s.audio);
    audio.clear();
    let done = if let Some(m) = &mut s.machine {
        let done = m.run_frame(800_000);
        m.render_audio(&mut audio);
        done
    } else {
        false
    };
    s.audio = audio;
    s.present();
    s.reset_cadence();
    done as i32
}

fn do_snapshot() -> u32 {
    let s = state();
    match &mut s.machine {
        Some(m) => {
            s.snapshot = m.snapshot();
            s.snapshot.len() as u32
        }
        None => 0,
    }
}

fn do_restore(ptr: *const u8, len: u32) -> i32 {
    let data = unsafe { slice(ptr, len) }.to_vec();
    let s = state();
    let Some(m) = &mut s.machine else { return -1 };
    match m.restore(&data) {
        Ok(()) => {
            s.audio.clear();
            s.present();
            s.reset_cadence();
            s.last_error = 0;
            0
        }
        Err(e) => {
            s.last_error = snap_error_code(e);
            s.last_error
        }
    }
}

// ---------------------------------------------------------------
// Page interface
// ---------------------------------------------------------------

#[no_mangle]
pub extern "C" fn alloc(len: u32) -> *mut u8 {
    do_alloc(len)
}

#[no_mangle]
pub extern "C" fn dealloc(ptr: *mut u8, len: u32) {
    do_free(ptr, len)
}

#[no_mangle]
pub extern "C" fn init(
    bios_ptr: *const u8,
    bios_len: u32,
    cgrom_ptr: *const u8,
    cgrom_len: u32,
    disk_ptr: *const u8,
    disk_len: u32,
    state_ptr: *const u8,
    state_len: u32,
) -> i32 {
    do_init(bios_ptr, bios_len, cgrom_ptr, cgrom_len, disk_ptr, disk_len, state_ptr, state_len)
}

#[no_mangle]
pub extern "C" fn run_frame() -> i32 {
    do_run_frame()
}

#[no_mangle]
pub extern "C" fn fb_ptr() -> *const u8 {
    state().framebuffer.as_ptr()
}

#[no_mangle]
pub extern "C" fn fb_w() -> u32 {
    state().width
}

#[no_mangle]
pub extern "C" fn fb_h() -> u32 {
    state().height
}

#[no_mangle]
pub extern "C" fn key(code: u32, pressed: u32) {
    if let Some(m) = &mut state().machine {
        m.key(code as u8, pressed != 0);
    }
}

#[no_mangle]
pub extern "C" fn joy(bits: u32) {
    if let Some(m) = &mut state().machine {
        m.set_joy(0, bits as u8);
    }
}

#[no_mangle]
pub extern "C" fn audio_ptr() -> *const i16 {
    state().audio.as_ptr()
}

#[no_mangle]
pub extern "C" fn audio_len() -> u32 {
    state().audio.len() as u32
}

#[no_mangle]
pub extern "C" fn audio_rate() -> u32 {
    SAMPLE_RATE
}

/// Generates a fresh snapshot and returns its address.
#[no_mangle]
pub extern "C" fn snapshot_ptr() -> *const u8 {
    do_snapshot();
    state().snapshot.as_ptr()
}

#[no_mangle]
pub extern "C" fn snapshot_len() -> u32 {
    let s = state();
    if s.snapshot.is_empty() {
        do_snapshot();
    }
    state().snapshot.len() as u32
}

#[no_mangle]
pub extern "C" fn restore(ptr: *const u8, len: u32) -> i32 {
    do_restore(ptr, len)
}

// ---------------------------------------------------------------
// x68k_-prefixed aliases (same operations)
// ---------------------------------------------------------------

#[no_mangle]
pub extern "C" fn x68k_alloc(len: u32) -> *mut u8 {
    do_alloc(len)
}

#[no_mangle]
pub extern "C" fn x68k_free(ptr: *mut u8, len: u32) {
    do_free(ptr, len)
}

#[no_mangle]
pub extern "C" fn x68k_init(
    bios_ptr: *const u8,
    bios_len: u32,
    cgrom_ptr: *const u8,
    cgrom_len: u32,
    disk_ptr: *const u8,
    disk_len: u32,
    state_ptr: *const u8,
    state_len: u32,
) -> i32 {
    do_init(bios_ptr, bios_len, cgrom_ptr, cgrom_len, disk_ptr, disk_len, state_ptr, state_len)
}

/// Advance exactly 1/60 s (same as `run_frame`).
#[no_mangle]
pub extern "C" fn x68k_run_frame() -> i32 {
    do_run_frame()
}

/// Advance to the next vertical blank (native frame; for checks).
#[no_mangle]
pub extern "C" fn x68k_run_vsync_frame() -> i32 {
    do_run_vsync_frame()
}

/// RGBA32 pixels, row-major, `x68k_width() * x68k_height() * 4` bytes.
#[no_mangle]
pub extern "C" fn x68k_framebuffer() -> *const u8 {
    state().framebuffer.as_ptr()
}

#[no_mangle]
pub extern "C" fn x68k_width() -> u32 {
    state().width
}

#[no_mangle]
pub extern "C" fn x68k_height() -> u32 {
    state().height
}

#[no_mangle]
pub extern "C" fn x68k_key(code: u32, pressed: u32) {
    key(code, pressed)
}

#[no_mangle]
pub extern "C" fn x68k_joy(bits: u32) {
    joy(bits)
}

#[no_mangle]
pub extern "C" fn x68k_joy_port(port: u32, bits: u32) {
    if let Some(m) = &mut state().machine {
        m.set_joy(port as usize, bits as u8);
    }
}

#[no_mangle]
pub extern "C" fn x68k_audio_ptr() -> *const i16 {
    audio_ptr()
}

#[no_mangle]
pub extern "C" fn x68k_audio_len() -> u32 {
    audio_len()
}

#[no_mangle]
pub extern "C" fn x68k_audio_rate() -> u32 {
    SAMPLE_RATE
}

/// Take a snapshot; returns its length. Bytes at x68k_snapshot_ptr
/// (note: that getter regenerates, so read length after pointer, or
/// use snapshot_len; both describe the same generated snapshot as
/// long as the machine has not run in between).
#[no_mangle]
pub extern "C" fn x68k_snapshot() -> u32 {
    do_snapshot()
}

#[no_mangle]
pub extern "C" fn x68k_snapshot_ptr() -> *const u8 {
    snapshot_ptr()
}

#[no_mangle]
pub extern "C" fn x68k_snapshot_len() -> u32 {
    snapshot_len()
}

#[no_mangle]
pub extern "C" fn x68k_restore(ptr: *const u8, len: u32) -> i32 {
    do_restore(ptr, len)
}

#[no_mangle]
pub extern "C" fn x68k_last_error() -> i32 {
    state().last_error
}

#[no_mangle]
pub extern "C" fn x68k_cycles_lo() -> u32 {
    state().machine.as_ref().map_or(0, |m| m.cycles() as u32)
}

#[no_mangle]
pub extern "C" fn x68k_cycles_hi() -> u32 {
    state().machine.as_ref().map_or(0, |m| (m.cycles() >> 32) as u32)
}
