//! Machine snapshot (save state): the whole machine state in one
//! self-describing binary blob, so a picture can carry a running machine.
//!
//! Copyright (c) 2026 haruka_apps. MIT License.
//!
//! Format v2 (all integers little-endian):
//!   magic "X68KSNAP", version u32, ram_size u32,
//!   iplrom hash u64, cgrom hash u64,
//!   4 x drive state (present, geometry, write-protect, cylinder, eject
//!     inhibit, LED, image length, image hash, unsaved byte count,
//!     written-region diff: count, then offset+bytes per region),
//!   CPU, bus scalars, RAM/GVRAM/TVRAM/SRAM/Written/TVRAM row counts,
//!   video controller (palettes), CRTC, DMAC, MFP, RTC, system port,
//!   OPM (registers + timers + pending register-write events),
//!   ADPCM (decoder state + pending PCM events), FDC (rest),
//!   SCC, PPI (incl. joystick), IOC, sprite/BG (regs, ctrl, PCG, written),
//!   keyboard queue, bus stats, sprite splits, audio mixer
//!     (incl. the FM synth's operator/envelope/LFO/noise state),
//!   FNV-1a-64 checksum of everything before it.
//!
//! What is NOT in the blob, by design:
//! - The IPL-ROM and CGROM images. The host supplies the same ones again;
//!   their hashes are stored and checked on restore.
//! - The floppy disk images themselves. Drive state is stored, plus each
//!   image's length and hash, plus the regions the guest wrote (a
//!   copy-on-write diff, captured when the host inserts a
//!   [`crate::disk::CowDisk`]). The host re-supplies the pristine image
//!   (e.g. embedded next to the snapshot); restore applies the diff on
//!   top, so guest writes survive (the restore target may be any image
//!   type). With a plain `Vec<u8>` image at save time no diff is
//!   captured: if the guest wrote, restoring against a pristine image
//!   is then rejected by the hash check ([`SnapError::DiskMismatch`])
//!   unless [`Machine::restore_allow_disk_mismatch`] is used, in which
//!   case disk contents revert while machine state does not. Writes
//!   made after a restore go to whatever image the host inserted.
//! - Derived caches (RAM fast-path pointer/limits, slice bookkeeping):
//!   rebuilt on restore.
//!
//! Take a snapshot between frames (after `run_frame` / `run_until`
//! returns), not from inside a device callback. Audio events that have
//! been produced but not yet rendered are part of the state, so the
//! sample stream continues exactly.

use crate::audio::AudioMixer;
use crate::bus::{SpriteSplit, MAX_SPRITE_SPLITS};
use crate::disk::Geometry;
use crate::machine::Machine;
use alloc::boxed::Box;
use alloc::vec::Vec;

pub const SNAP_MAGIC: &[u8; 8] = b"X68KSNAP";
pub const SNAP_VERSION: u32 = 2;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SnapError {
    BadMagic,
    BadVersion(u32),
    Truncated,
    BadChecksum,
    TrailingBytes,
    BadValue(&'static str),
    /// The IPL-ROM or CGROM supplied at restore differs from save time.
    RomMismatch,
    /// Snapshot has a disk in this drive but none is inserted now.
    NoDisk(usize),
    /// The inserted image differs (length or hash) from save time.
    DiskMismatch(usize),
}

pub(crate) struct Writer {
    pub buf: Vec<u8>,
}

impl Writer {
    pub fn new() -> Self {
        Writer { buf: Vec::new() }
    }
    pub fn u8(&mut self, v: u8) {
        self.buf.push(v);
    }
    pub fn bool(&mut self, v: bool) {
        self.u8(v as u8);
    }
    pub fn u16(&mut self, v: u16) {
        self.buf.extend_from_slice(&v.to_le_bytes());
    }
    pub fn i16(&mut self, v: i16) {
        self.u16(v as u16);
    }
    pub fn u32(&mut self, v: u32) {
        self.buf.extend_from_slice(&v.to_le_bytes());
    }
    pub fn i32(&mut self, v: i32) {
        self.u32(v as u32);
    }
    pub fn u64(&mut self, v: u64) {
        self.buf.extend_from_slice(&v.to_le_bytes());
    }
    pub fn usize(&mut self, v: usize) {
        self.u64(v as u64);
    }
    /// Length-prefixed byte string.
    pub fn bytes(&mut self, v: &[u8]) {
        self.u32(v.len() as u32);
        self.buf.extend_from_slice(v);
    }
    pub fn u16s(&mut self, v: &[u16]) {
        self.u32(v.len() as u32);
        for &x in v {
            self.u16(x);
        }
    }
}

pub(crate) struct Reader<'a> {
    buf: &'a [u8],
    pos: usize,
}

impl<'a> Reader<'a> {
    pub fn new(buf: &'a [u8]) -> Self {
        Reader { buf, pos: 0 }
    }
    pub fn remaining(&self) -> usize {
        self.buf.len() - self.pos
    }
    pub fn take(&mut self, n: usize) -> Result<&'a [u8], SnapError> {
        let end = self.pos.checked_add(n).ok_or(SnapError::Truncated)?;
        let s = self.buf.get(self.pos..end).ok_or(SnapError::Truncated)?;
        self.pos = end;
        Ok(s)
    }
    pub fn u8(&mut self) -> Result<u8, SnapError> {
        Ok(self.take(1)?[0])
    }
    pub fn bool(&mut self) -> Result<bool, SnapError> {
        match self.u8()? {
            0 => Ok(false),
            1 => Ok(true),
            _ => Err(SnapError::BadValue("bool")),
        }
    }
    pub fn u16(&mut self) -> Result<u16, SnapError> {
        Ok(u16::from_le_bytes(self.take(2)?.try_into().unwrap()))
    }
    pub fn i16(&mut self) -> Result<i16, SnapError> {
        Ok(self.u16()? as i16)
    }
    pub fn u32(&mut self) -> Result<u32, SnapError> {
        Ok(u32::from_le_bytes(self.take(4)?.try_into().unwrap()))
    }
    pub fn i32(&mut self) -> Result<i32, SnapError> {
        Ok(self.u32()? as i32)
    }
    pub fn u64(&mut self) -> Result<u64, SnapError> {
        Ok(u64::from_le_bytes(self.take(8)?.try_into().unwrap()))
    }
    pub fn usize(&mut self) -> Result<usize, SnapError> {
        let v = self.u64()?;
        usize::try_from(v).map_err(|_| SnapError::BadValue("usize"))
    }
    /// Length-prefixed byte string into an existing Vec (resized).
    pub fn bytes_into(&mut self, dst: &mut Vec<u8>) -> Result<(), SnapError> {
        let n = self.u32()? as usize;
        if n > self.remaining() {
            return Err(SnapError::Truncated);
        }
        dst.clear();
        dst.extend_from_slice(self.take(n)?);
        Ok(())
    }
    pub fn u16s_into(&mut self, dst: &mut Vec<u16>) -> Result<(), SnapError> {
        let n = self.u32()? as usize;
        if n > self.remaining() / 2 {
            return Err(SnapError::Truncated);
        }
        dst.clear();
        dst.reserve(n);
        for _ in 0..n {
            dst.push(self.u16()?);
        }
        Ok(())
    }
    pub fn opt_u64(&mut self) -> Result<Option<u64>, SnapError> {
        Ok(if self.bool()? { Some(self.u64()?) } else { None })
    }
}

impl Writer {
    pub fn opt_u64(&mut self, v: Option<u64>) {
        self.bool(v.is_some());
        if let Some(x) = v {
            self.u64(x);
        }
    }
}

pub fn fnv1a64(data: &[u8]) -> u64 {
    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
    for &b in data {
        h ^= b as u64;
        h = h.wrapping_mul(0x0000_0100_0000_01b3);
    }
    h
}

fn image_hash(img: &mut dyn crate::disk::DiskImage) -> u64 {
    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
    let mut off = 0usize;
    let len = img.len();
    let mut chunk = [0u8; 8192];
    while off < len {
        let n = (len - off).min(chunk.len());
        if !img.read(off, &mut chunk[..n]) {
            return 0;
        }
        for &b in &chunk[..n] {
            h ^= b as u64;
            h = h.wrapping_mul(0x0000_0100_0000_01b3);
        }
        off += n;
    }
    h
}

#[allow(dead_code)]
struct DriveState {
    geom: Geometry,
    write_protect: bool,
    cyl: u8,
    eject_inhibit: bool,
    led_blink: bool,
    image_len: u64,
    image_hash: u64,
    unsaved: u64,
    diff: Vec<(u32, alloc::vec::Vec<u8>)>,
}

impl Machine {
    /// Serialize the whole machine. See the module docs for what is and
    /// is not included. `&mut` because disk images are hashed through
    /// their (mutable) read interface; nothing is changed.
    pub fn snapshot(&mut self) -> Vec<u8> {
        let mut w = Writer::new();
        w.buf.extend_from_slice(SNAP_MAGIC);
        w.u32(SNAP_VERSION);
        w.u32(self.bus.ram_size);
        w.u64(fnv1a64(&self.bus.mem.iplrom));
        w.u64(fnv1a64(&self.bus.mem.cgrom));
        for d in 0..4 {
            let drive = &mut self.bus.fdc.drives[d];
            match &mut drive.disk {
                Some(f) => {
                    w.bool(true);
                    w.u8(f.geom.cylinders);
                    w.u8(f.geom.heads);
                    w.u8(f.geom.sectors);
                    w.u8(f.geom.n);
                    w.usize(f.geom.data_offset);
                    w.bool(f.write_protect);
                    w.u8(drive.cyl);
                    w.bool(drive.eject_inhibit);
                    w.bool(drive.led_blink);
                    w.usize(f.image.len());
                    w.u64(image_hash(&mut *f.image));
                    w.usize(f.image.unsaved());
                    let diff = f.image.snapshot_diff();
                    w.u32(diff.len() as u32);
                    for (off, data) in &diff {
                        w.u32(*off);
                        w.bytes(data);
                    }
                }
                None => {
                    w.bool(false);
                    w.u8(drive.cyl);
                    w.bool(drive.eject_inhibit);
                    w.bool(drive.led_blink);
                }
            }
        }
        let start = w.buf.len();
        w.buf.resize(start + m68k::Cpu::SNAP_LEN, 0);
        let n = self.cpu.snap_write(&mut w.buf[start..]);
        debug_assert_eq!(n, m68k::Cpu::SNAP_LEN);
        let b = &self.bus;
        w.bool(b.rom_overlay);
        w.u8(b.ipl);
        w.bool(b.frame_ready);
        w.bool(b.nmi);
        w.u8(b.area_set);
        w.u32(b.slice_limit);
        w.u64(b.slice_base);
        w.u64(b.now);
        w.bytes(&b.mem.ram);
        w.bytes(&b.mem.gvram);
        w.bytes(&b.mem.tvram);
        w.bytes(&b.mem.sram);
        b.mem.written.snap_write(&mut w);
        w.u16s(&b.mem.tvram_row_nz);
        b.vc.snap_write(&mut w);
        b.crtc.snap_write(&mut w);
        b.dmac.snap_write(&mut w);
        b.mfp.snap_write(&mut w);
        b.rtc.snap_write(&mut w);
        b.sysport.snap_write(&mut w);
        b.opm.snap_write(&mut w);
        b.adpcm.snap_write(&mut w);
        b.fdc.snap_write_rest(&mut w);
        b.scc.snap_write(&mut w);
        b.ppi.snap_write(&mut w);
        b.ioc.snap_write(&mut w);
        b.sprite.snap_write(&mut w);
        b.keyboard.snap_write(&mut w);
        w.u64(b.stats.bus_errors);
        w.u32(b.stats.last_bus_error);
        w.u64(b.stats.io_reads);
        w.u64(b.stats.io_writes);
        w.u64(b.stats.event_wakeups);
        w.u8(b.sprite_split_count);
        for s in b.sprite_splits.iter() {
            w.u16(s.y);
            for &x in s.regs.iter() {
                w.u16(x);
            }
            for &x in s.ctrl.iter() {
                w.u16(x);
            }
        }
        match &self.audio {
            Some(mixer) => {
                w.bool(true);
                mixer.snap_write(&mut w);
            }
            None => w.bool(false),
        }
        let sum = fnv1a64(&w.buf);
        w.u64(sum);
        w.buf
    }

    /// Restore a snapshot taken by [`Machine::snapshot`]. The same ROMs
    /// must be loaded and the same disk images inserted (checked by
    /// hash). On error the machine may be partly restored only if the
    /// blob was corrupt in a way the checksum did not catch; all header
    /// and disk checks happen before any state is touched.
    pub fn restore(&mut self, data: &[u8]) -> Result<(), SnapError> {
        self.restore_inner(data, false)
    }

    /// Like [`Machine::restore`], but a disk image that differs from
    /// save time (e.g. a pristine image where the guest had written) is
    /// accepted anyway. The disk contents then are whatever was
    /// inserted, not what the machine state expects.
    pub fn restore_allow_disk_mismatch(&mut self, data: &[u8]) -> Result<(), SnapError> {
        self.restore_inner(data, true)
    }

    fn restore_inner(&mut self, data: &[u8], allow_disk_mismatch: bool) -> Result<(), SnapError> {
        if data.len() < 8 + 8 {
            return Err(SnapError::Truncated);
        }
        let (body, tail) = data.split_at(data.len() - 8);
        if fnv1a64(body) != u64::from_le_bytes(tail.try_into().unwrap()) {
            return Err(SnapError::BadChecksum);
        }
        let mut r = Reader::new(body);
        if r.take(8)? != SNAP_MAGIC {
            return Err(SnapError::BadMagic);
        }
        let version = r.u32()?;
        if version != SNAP_VERSION {
            return Err(SnapError::BadVersion(version));
        }
        let ram_size = r.u32()?;
        if r.u64()? != fnv1a64(&self.bus.mem.iplrom) || r.u64()? != fnv1a64(&self.bus.mem.cgrom) {
            return Err(SnapError::RomMismatch);
        }
        let mut drives: [Option<DriveState>; 4] = [None, None, None, None];
        let mut empty_drive: [(u8, bool, bool); 4] = [(0, false, false); 4];
        for d in 0..4 {
            if r.bool()? {
                drives[d] = Some(DriveState {
                    geom: Geometry {
                        cylinders: r.u8()?,
                        heads: r.u8()?,
                        sectors: r.u8()?,
                        n: r.u8()?,
                        data_offset: r.usize()?,
                    },
                    write_protect: r.bool()?,
                    cyl: r.u8()?,
                    eject_inhibit: r.bool()?,
                    led_blink: r.bool()?,
                    image_len: r.u64()?,
                    image_hash: r.u64()?,
                    unsaved: r.u64()?,
                    diff: {
                        let n = r.u32()? as usize;
                        let mut diff = Vec::new();
                        for _ in 0..n {
                            let off = r.u32()?;
                            let mut data = Vec::new();
                            r.bytes_into(&mut data)?;
                            diff.push((off, data));
                        }
                        diff
                    },
                });
            } else {
                empty_drive[d] = (r.u8()?, r.bool()?, r.bool()?);
            }
        }
        // Validate disks before touching any state.
        for d in 0..4 {
            if let Some(ds) = &drives[d] {
                match &mut self.bus.fdc.drives[d].disk {
                    None => return Err(SnapError::NoDisk(d)),
                    Some(f) => {
                        if !allow_disk_mismatch {
                            // Hash the image as it will be after the
                            // stored diff is applied (pristine + diff,
                            // or already-written + same diff).
                            let len = f.image.len();
                            let mut virt = alloc::vec![0u8; len];
                            let read_ok = len == 0 || f.image.read(0, &mut virt);
                            for (off, data) in &ds.diff {
                                let o = *off as usize;
                                if o + data.len() <= len {
                                    virt[o..o + data.len()].copy_from_slice(data);
                                }
                            }
                            if !read_ok
                                || len as u64 != ds.image_len
                                || fnv1a64(&virt) != ds.image_hash
                            {
                                return Err(SnapError::DiskMismatch(d));
                            }
                        }
                    }
                }
            }
        }
        // Apply drive state (images stay as inserted).
        for d in 0..4 {
            let drive = &mut self.bus.fdc.drives[d];
            match &drives[d] {
                Some(ds) => {
                    if let Some(f) = &mut drive.disk {
                        f.geom = ds.geom;
                        f.write_protect = ds.write_protect;
                        f.image.apply_snapshot_diff(&ds.diff);
                    }
                    drive.cyl = ds.cyl;
                    drive.eject_inhibit = ds.eject_inhibit;
                    drive.led_blink = ds.led_blink;
                }
                None => {
                    // No disk at save time: eject whatever is there now.
                    drive.disk = None;
                    drive.cyl = empty_drive[d].0;
                    drive.eject_inhibit = empty_drive[d].1;
                    drive.led_blink = empty_drive[d].2;
                }
            }
        }
        let mut pos = r.pos;
        self.cpu.snap_read(r.buf, &mut pos).map_err(|_| SnapError::Truncated)?;
        r.pos = pos;
        let b = &mut self.bus;
        b.ram_size = ram_size;
        b.rom_overlay = r.bool()?;
        b.ipl = r.u8()?;
        b.frame_ready = r.bool()?;
        b.nmi = r.bool()?;
        b.area_set = r.u8()?;
        b.slice_limit = r.u32()?;
        b.slice_base = r.u64()?;
        b.now = r.u64()?;
        r.bytes_into(&mut b.mem.ram)?;
        r.bytes_into(&mut b.mem.gvram)?;
        r.bytes_into(&mut b.mem.tvram)?;
        r.bytes_into(&mut b.mem.sram)?;
        b.mem.written.snap_read(&mut r)?;
        r.u16s_into(&mut b.mem.tvram_row_nz)?;
        b.vc.snap_read(&mut r)?;
        b.crtc.snap_read(&mut r)?;
        b.dmac.snap_read(&mut r)?;
        b.mfp.snap_read(&mut r)?;
        b.rtc.snap_read(&mut r)?;
        b.sysport.snap_read(&mut r)?;
        b.opm.snap_read(&mut r)?;
        b.adpcm.snap_read(&mut r)?;
        b.fdc.snap_read_rest(&mut r)?;
        b.scc.snap_read(&mut r)?;
        b.ppi.snap_read(&mut r)?;
        b.ioc.snap_read(&mut r)?;
        b.sprite.snap_read(&mut r)?;
        b.keyboard.snap_read(&mut r)?;
        b.stats.bus_errors = r.u64()?;
        b.stats.last_bus_error = r.u32()?;
        b.stats.io_reads = r.u64()?;
        b.stats.io_writes = r.u64()?;
        b.stats.event_wakeups = r.u64()?;
        b.sprite_split_count = r.u8()?;
        if b.sprite_split_count as usize > MAX_SPRITE_SPLITS {
            return Err(SnapError::BadValue("sprite_split_count"));
        }
        if b.sprite_splits.len() != MAX_SPRITE_SPLITS {
            b.sprite_splits = alloc::vec![SpriteSplit::empty(); MAX_SPRITE_SPLITS].into_boxed_slice();
        }
        for s in b.sprite_splits.iter_mut() {
            s.y = r.u16()?;
            for x in s.regs.iter_mut() {
                *x = r.u16()?;
            }
            for x in s.ctrl.iter_mut() {
                *x = r.u16()?;
            }
        }
        if r.bool()? {
            let mut mixer = AudioMixer::new(48_000, 0);
            mixer.snap_read(&mut r)?;
            self.audio = Some(Box::new(mixer));
        } else {
            self.audio = None;
        }
        if r.remaining() != 0 {
            return Err(SnapError::TrailingBytes);
        }
        // Rebuild derived caches only; restored state is kept exact
        // (including cpu.irq_dirty), so behaviour continues identically.
        let now = self.cpu.cycles;
        self.bus.snap_fix_derived(now);
        Ok(())
    }
}
