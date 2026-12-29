// Snapshot round-trip / error-path tests (x68k-png).
use x68k_core::snapshot::SnapError;
use x68k_core::{Config, Machine};

fn machine() -> Machine {
    let bios = vec![0u8; 128 * 1024];
    let mut m = Machine::new(Config { ram_size: 1024 * 1024, ..Config::default() }, &bios, None);
    m.enable_audio(48_000);
    m
}

#[test]
fn round_trip_is_byte_identical_and_continues_the_same() {
    let mut a = machine();
    a.bus.mem.ram[0x1000] = 0x5A;
    for _ in 0..30 {
        a.run_frame(800_000);
    }
    let snap = a.snapshot();
    let mut b = machine();
    b.restore(&snap).unwrap();
    assert_eq!(b.snapshot(), snap);
    let mut audio_a = Vec::new();
    let mut audio_b = Vec::new();
    for _ in 0..60 {
        a.run_frame(800_000);
        a.render_audio(&mut audio_a);
        b.run_frame(800_000);
        b.render_audio(&mut audio_b);
    }
    assert_eq!(audio_a, audio_b);
    assert_eq!(a.bus.mem.ram, b.bus.mem.ram);
    assert_eq!(a.snapshot(), b.snapshot());
}

#[test]
fn corrupt_and_mismatched_snapshots_are_rejected() {
    let mut a = machine();
    a.run_frame(800_000);
    let snap = a.snapshot();
    let mut bad = snap.clone();
    bad[100] ^= 1;
    assert_eq!(machine().restore(&bad), Err(SnapError::BadChecksum));
    assert_eq!(machine().restore(&snap[..100]), Err(SnapError::BadChecksum));
    // Different ROM contents: hash check fires before state is touched.
    let bios2 = vec![1u8; 128 * 1024];
    let mut other = Machine::new(Config::default(), &bios2, None);
    assert_eq!(other.restore(&snap), Err(SnapError::RomMismatch));
}

#[test]
fn guest_disk_writes_survive_via_cow_diff() {
    use x68k_core::disk::{CowDisk, DiskImage};
    let bios = vec![0u8; 128 * 1024];
    let disk = vec![0xA5u8; 1_261_568];
    let mut a = Machine::new(Config::default(), &bios, None);
    a.insert_floppy(0, Box::new(CowDisk::new(disk.clone())), false);
    // Simulate a guest write through the image interface.
    a.floppy(0).unwrap().write(5000, &[1, 2, 3, 4]);
    let snap = a.snapshot();
    // Restore against a pristine disk: diff must be applied.
    let mut b = Machine::new(Config::default(), &bios, None);
    b.insert_floppy(0, Box::new(CowDisk::new(disk.clone())), false);
    b.restore(&snap).unwrap();
    let mut buf = [0u8; 4];
    assert!(b.floppy(0).unwrap().read(5000, &mut buf));
    assert_eq!(buf, [1, 2, 3, 4]);
    assert_eq!(b.snapshot(), snap);
    // The diff is in the snapshot, so even a plain Vec image as the
    // restore target receives the writes.
    let mut c = Machine::new(Config::default(), &bios, None);
    c.insert_floppy(0, Box::new(disk.clone()), false);
    c.restore(&snap).unwrap();
    assert!(c.floppy(0).unwrap().read(5000, &mut buf));
    assert_eq!(buf, [1, 2, 3, 4]);
    // But if the save-time image captured no diff (plain Vec) and the
    // guest had written, restoring against pristine is rejected.
    let mut d = Machine::new(Config::default(), &bios, None);
    d.insert_floppy(0, Box::new(disk.clone()), false);
    d.floppy(0).unwrap().write(5000, &[9, 9, 9, 9]);
    let snap_d = d.snapshot();
    let mut e = Machine::new(Config::default(), &bios, None);
    e.insert_floppy(0, Box::new(CowDisk::new(disk)), false);
    assert_eq!(e.restore(&snap_d), Err(SnapError::DiskMismatch(0)));
}
