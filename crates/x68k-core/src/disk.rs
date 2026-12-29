//! Floppy disk images (XDF, DIM).
//!
//! Copyright (c) 2026 haruka_apps. MIT License.

use alloc::boxed::Box;
use alloc::vec::Vec;

/// Backing store of a disk image. Implemented by the host (a Vec in RAM,
/// a flash partition, a file...).
pub trait DiskImage {
    fn len(&self) -> usize;
    /// Read `buf.len()` bytes at `offset`. Returns false on failure.
    fn read(&mut self, offset: usize, buf: &mut [u8]) -> bool;
    /// Write `data` at `offset`. Returns false if not writable.
    fn write(&mut self, offset: usize, data: &[u8]) -> bool;
    fn is_empty(&self) -> bool {
        self.len() == 0
    }
    /// Bytes written that are lost at power off unless `save` is called.
    fn unsaved(&self) -> usize {
        0
    }
    /// Store what was written permanently. Returns false if that failed;
    /// nothing written is forgotten then.
    fn save(&mut self) -> bool {
        true
    }
    /// Regions written since insertion, as (offset, bytes) sorted by
    /// offset, for snapshots (see `CowDisk`). Default: none captured.
    fn snapshot_diff(&self) -> Vec<(u32, Vec<u8>)> {
        Vec::new()
    }
    /// Apply a diff from `snapshot_diff`. Default: write the bytes.
    fn apply_snapshot_diff(&mut self, diff: &[(u32, Vec<u8>)]) -> bool {
        diff.iter().all(|(off, data)| self.write(*off as usize, data))
    }
}

impl DiskImage for Vec<u8> {
    fn len(&self) -> usize {
        Vec::len(self)
    }
    fn read(&mut self, offset: usize, buf: &mut [u8]) -> bool {
        match self.get(offset..offset + buf.len()) {
            Some(s) => {
                buf.copy_from_slice(s);
                true
            }
            None => false,
        }
    }
    fn write(&mut self, offset: usize, data: &[u8]) -> bool {
        match self.get_mut(offset..offset + data.len()) {
            Some(s) => {
                s.copy_from_slice(data);
                true
            }
            None => false,
        }
    }
}

#[derive(Clone, Copy, Debug)]
pub struct Geometry {
    pub cylinders: u8,
    pub heads: u8,
    pub sectors: u8,
    /// Sector size code N (2 = 512, 3 = 1024).
    pub n: u8,
    /// Offset of the first sector in the image.
    pub data_offset: usize,
}

impl Geometry {
    pub const XDF_2HD: Geometry = Geometry { cylinders: 77, heads: 2, sectors: 8, n: 3, data_offset: 0 };

    pub fn sector_size(&self) -> usize {
        128usize << self.n
    }
}

pub struct Floppy {
    pub image: Box<dyn DiskImage>,
    pub geom: Geometry,
    pub write_protect: bool,
}

impl Floppy {
    /// Detect the format from the size/header. XDF (1,261,568 bytes) and
    /// DIM (256-byte header) 2HD images are supported.
    pub fn new(mut image: Box<dyn DiskImage>, write_protect: bool) -> Option<Floppy> {
        let len = image.len();
        if len == 1_261_568 {
            return Some(Floppy { image, geom: Geometry::XDF_2HD, write_protect });
        }
        if len > 256 {
            let mut hdr = [0u8; 256];
            if image.read(0, &mut hdr) && hdr[0xAB..0xB8] == *b"DIFC HEADER  " {
                let geom = match hdr[0] {
                    0 => Geometry { cylinders: 77, heads: 2, sectors: 8, n: 3, data_offset: 256 },
                    1 => Geometry { cylinders: 80, heads: 2, sectors: 9, n: 3, data_offset: 256 },
                    2 => Geometry { cylinders: 80, heads: 2, sectors: 15, n: 2, data_offset: 256 },
                    3 => Geometry { cylinders: 80, heads: 2, sectors: 9, n: 3, data_offset: 256 },
                    9 => Geometry { cylinders: 80, heads: 2, sectors: 18, n: 2, data_offset: 256 },
                    _ => return None,
                };
                return Some(Floppy { image, geom, write_protect });
            }
        }
        // Fall back to XDF geometry for other sizes that are a whole number
        // of 2HD tracks.
        if len > 0 && len % (8 * 1024) == 0 {
            return Some(Floppy { image, geom: Geometry::XDF_2HD, write_protect });
        }
        None
    }

    /// Image offset of sector C/H/R/N, if it exists.
    pub fn sector_offset(&self, c: u8, h: u8, r: u8, n: u8) -> Option<usize> {
        let g = &self.geom;
        if c >= g.cylinders || h >= g.heads || r == 0 || r > g.sectors || n != g.n {
            return None;
        }
        let lba = ((c as usize * g.heads as usize + h as usize) * g.sectors as usize) + (r as usize - 1);
        let off = g.data_offset + lba * g.sector_size();
        if off + g.sector_size() > self.image.len() {
            return None;
        }
        Some(off)
    }
}

// ---------------------------------------------------------------
// Snapshot disk-write capture (added for x68k-png).
//
// A snapshot does not contain the disk image, only the regions the
// guest wrote, as a diff against the image the host inserted. Hosts
// that want writes captured insert a `CowDisk`; a plain `Vec<u8>`
// image reports no diff, so its writes are not in the snapshot (the
// image hash check then rejects restoring against a pristine image).
// ---------------------------------------------------------------

/// Copy-on-write disk image: reads come from the original image plus
/// an overlay of written 1 KB sectors; the overlay is exactly what a
/// snapshot stores, so guest writes survive save/restore against a
/// pristine original.
pub struct CowDisk {
    original: Vec<u8>,
    written: alloc::collections::BTreeMap<u32, [u8; 1024]>,
}

impl CowDisk {
    pub fn new(original: Vec<u8>) -> Self {
        CowDisk { original, written: alloc::collections::BTreeMap::new() }
    }
    /// The pristine image as inserted.
    pub fn original(&self) -> &[u8] {
        &self.original
    }
}

impl DiskImage for CowDisk {
    fn len(&self) -> usize {
        self.original.len()
    }
    fn read(&mut self, offset: usize, buf: &mut [u8]) -> bool {
        if offset + buf.len() > self.original.len() {
            return false;
        }
        buf.copy_from_slice(&self.original[offset..offset + buf.len()]);
        let first = (offset / 1024) as u32;
        let last = ((offset + buf.len()).saturating_sub(1) / 1024) as u32;
        for sec in first..=last {
            if let Some(data) = self.written.get(&sec) {
                let sec_off = sec as usize * 1024;
                let lo = offset.max(sec_off);
                let hi = (offset + buf.len()).min(sec_off + 1024);
                buf[lo - offset..hi - offset].copy_from_slice(&data[lo - sec_off..hi - sec_off]);
            }
        }
        true
    }
    fn write(&mut self, offset: usize, data: &[u8]) -> bool {
        if offset + data.len() > self.original.len() {
            return false;
        }
        let mut done = 0;
        while done < data.len() {
            let pos = offset + done;
            let sec = (pos / 1024) as u32;
            let within = pos % 1024;
            let n = (1024 - within).min(data.len() - done);
            let entry = self.written.entry(sec).or_insert_with(|| {
                let mut a = [0u8; 1024];
                let start = sec as usize * 1024;
                let avail = self.original.len().saturating_sub(start).min(1024);
                a[..avail].copy_from_slice(&self.original[start..start + avail]);
                a
            });
            entry[within..within + n].copy_from_slice(&data[done..done + n]);
            done += n;
        }
        true
    }
    fn unsaved(&self) -> usize {
        self.written.len() * 1024
    }
    fn snapshot_diff(&self) -> Vec<(u32, Vec<u8>)> {
        self.diff()
    }
    fn apply_snapshot_diff(&mut self, diff: &[(u32, Vec<u8>)]) -> bool {
        // The diff is the whole written state: drop any other writes.
        self.written.clear();
        diff.iter().all(|(off, data)| self.write(*off as usize, data))
    }
}

impl CowDisk {
    pub fn diff(&self) -> Vec<(u32, Vec<u8>)> {
        self.written
            .iter()
            .filter(|(sec, data)| {
                let start = **sec as usize * 1024;
                let avail = self.original.len().saturating_sub(start).min(1024);
                data[..avail] != self.original[start..start + avail]
            })
            .map(|(sec, data)| {
                let start = *sec as usize * 1024;
                let avail = self.original.len().saturating_sub(start).min(1024);
                (start as u32, data[..avail].to_vec())
            })
            .collect()
    }
}
