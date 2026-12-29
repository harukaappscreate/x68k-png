/* Dummy core implementing the INTERFACE.md exports, for structural tests
   of the PNG/HTML polyglot before the real X68000 WASM core exists.
   Draws a moving pattern, beeps, and snapshots {frame, x, y, joy}. */
typedef unsigned char u8;
typedef unsigned int u32;
typedef short i16;

#define W 512
#define H 512
#define EXPORT(name) __attribute__((export_name(name)))

static u8 fb[W * H * 4];
static i16 audio[735 * 2];
static u8 heap[4 * 1024 * 1024];
static u32 heap_used;
static u32 frame_no, joy_bits, last_key, input_checksum;
static int box_x = 200, box_y = 200;
static u8 snapshot_buf[16];

void *memcpy(void *dst, const void *src, unsigned long n) {
  u8 *d = dst; const u8 *s = src;
  while (n--) *d++ = *s++;
  return dst;
}
void *memset(void *dst, int v, unsigned long n) {
  u8 *d = dst;
  while (n--) *d++ = (u8)v;
  return dst;
}

EXPORT("alloc") void *alloc(u32 len) {
  heap_used = (heap_used + 15) & ~15u;
  void *p = heap + heap_used;
  heap_used += len;
  return p;
}
EXPORT("dealloc") void dealloc(void *p, u32 len) { (void)p; (void)len; }

static void put32(u8 *p, u32 v) {
  p[0] = v; p[1] = v >> 8; p[2] = v >> 16; p[3] = v >> 24;
}
static u32 get32(const u8 *p) {
  return p[0] | (p[1] << 8) | (p[2] << 16) | ((u32)p[3] << 24);
}
static void apply_state(const u8 *s, u32 len) {
  if (len >= 16) {
    frame_no = get32(s);
    box_x = (int)get32(s + 4);
    box_y = (int)get32(s + 8);
    joy_bits = get32(s + 12);
  }
}
static void draw(void) {
  for (int y = 0; y < H; y++)
    for (int x = 0; x < W; x++) {
      u8 *p = fb + (y * W + x) * 4;
      int checker = ((x >> 5) + (y >> 5) + (frame_no >> 4)) & 1;
      p[0] = checker ? 30 : 10;
      p[1] = (u8)((x + frame_no) >> 1);
      p[2] = (u8)(y >> 1);
      p[3] = 255;
      if (x < 4 || y < 4 || x >= W - 4 || y >= H - 4) {
        p[0] = 255; p[1] = 255; p[2] = 255;
      }
      if (x >= box_x && x < box_x + 64 && y >= box_y && y < box_y + 64) {
        p[0] = 255; p[1] = 200; p[2] = 40;
      }
      if (y >= H - 24 && y < H - 8 && x < (int)((frame_no % 480) + 16)) {
        p[0] = 80; p[1] = 255; p[2] = 120; /* frame counter bar */
      }
      if (y >= 8 && y < 24 && x < (int)(input_checksum % 480) + 16) {
        p[0] = 120; p[1] = 160; p[2] = 255; /* input checksum bar */
      }
    }
}
EXPORT("init") void init(const u8 *bios, u32 bios_len, const u8 *cgrom,
                         u32 cgrom_len, const u8 *disk, u32 disk_len,
                         const u8 *state, u32 state_len) {
  input_checksum = bios_len + cgrom_len * 3 + disk_len * 7;
  if (bios_len) input_checksum += bios[0];
  if (cgrom_len) input_checksum += cgrom[0] * 5;
  if (disk_len) input_checksum += disk[0] * 11;
  frame_no = 0; box_x = 200; box_y = 200; joy_bits = 0;
  apply_state(state, state_len);
  draw();
}
EXPORT("run_frame") void run_frame(void) {
  frame_no++;
  if (joy_bits & 0x01) box_y -= 3;
  if (joy_bits & 0x02) box_y += 3;
  if (joy_bits & 0x04) box_x -= 3;
  if (joy_bits & 0x08) box_x += 3;
  if (box_x < 0) box_x = 0;
  if (box_y < 0) box_y = 0;
  if (box_x > W - 64) box_x = W - 64;
  if (box_y > H - 64) box_y = H - 64;
  draw();
  int period = 40 + (int)(frame_no % 60); /* beep pitch drifts */
  for (int i = 0; i < 735; i++) {
    i16 v = ((i / period) & 1) ? 6000 : -6000;
    audio[i * 2] = v;
    audio[i * 2 + 1] = v;
  }
}
EXPORT("fb_ptr") u8 *fb_ptr(void) { return fb; }
EXPORT("fb_w") u32 fb_w(void) { return W; }
EXPORT("fb_h") u32 fb_h(void) { return H; }
EXPORT("key") void key(u32 code, u32 pressed) {
  if (!pressed) return;
  last_key = code;
  if (code == 0x3C) box_y -= 8;
  if (code == 0x3E) box_y += 8;
  if (code == 0x3B) box_x -= 8;
  if (code == 0x3D) box_x += 8;
}
EXPORT("joy") void joy(u32 bits) { joy_bits = bits; }
EXPORT("audio_ptr") i16 *audio_ptr(void) { return audio; }
EXPORT("audio_len") u32 audio_len(void) { return 735 * 2; }
EXPORT("audio_rate") u32 audio_rate(void) { return 44100; }
EXPORT("snapshot_ptr") u8 *snapshot_ptr(void) {
  put32(snapshot_buf, frame_no);
  put32(snapshot_buf + 4, (u32)box_x);
  put32(snapshot_buf + 8, (u32)box_y);
  put32(snapshot_buf + 12, joy_bits);
  return snapshot_buf;
}
EXPORT("snapshot_len") u32 snapshot_len(void) { return 16; }
EXPORT("restore") void restore(const u8 *state, u32 len) {
  apply_state(state, len);
  draw();
}
