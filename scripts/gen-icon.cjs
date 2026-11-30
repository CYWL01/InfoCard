const fs = require("fs");

// 手写最小 PNG 生成器(无外部依赖)
const zlib = require("zlib");

function crc32(buf) {
  let table = crc32.table;
  if (!table) {
    table = crc32.table = [];
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) {
        c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      }
      table[n] = c >>> 0;
    }
  }
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = table[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const typeBuf = Buffer.from(type, "ascii");
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])));
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

// 绘制 1024x1024:深绿渐变背景 + 品牌青柠 "IC" 圆角方块
function drawLogo() {
  const size = 1024;
  const top = Buffer.alloc(size * (size * 4 + 1)); // rgba rows with filter byte
  for (let y = 0; y < size; y++) {
    const rowStart = y * (size * 4 + 1);
    top[rowStart] = 0; // filter: none
    for (let x = 0; x < size; x++) {
      const px = rowStart + 1 + x * 4;
      const t = y / size;
      // 背景渐变: #0d1410 -> #16241c
      const bgR = Math.round(13 + (22 - 13) * t);
      const bgG = Math.round(20 + (36 - 20) * t);
      const bgB = Math.round(16 + (28 - 16) * t);
      top[px] = bgR;
      top[px + 1] = bgG;
      top[px + 2] = bgB;
      top[px + 3] = 255;

      // 中央圆角方块:青柠渐变
      const box = 620;
      const bx0 = (size - box) / 2;
      const r = 150;
      let inBox = false;
      if (x >= bx0 && x < bx0 + box && y >= (size - box) / 2 && y < (size - box) / 2 + box) {
        const dx = Math.min(x - bx0, bx0 + box - 1 - x);
        const dy = Math.min(y - (size - box) / 2, (size - box) / 2 + box - 1 - y);
        const dist = Math.sqrt(dx * dx + dy * dy);
        const minCorner = r;
        if (dist <= minCorner || dx >= r || dy >= r) {
          inBox = true;
        }
      }
      if (inBox) {
        const fx = (x - bx0) / box;
        const lr = Math.round(0xc6 + (0x00 - 0xc6) * fx);
        const lg = Math.round(0xff + (0xb3 - 0xff) * fx);
        const lb = Math.round(0x4d + (0x77 - 0x4d) * fx);
        top[px] = lr;
        top[px + 1] = lg;
        top[px + 2] = lb;
      }
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // color type RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  const png = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", zlib.deflateSync(top, { level: 9 })),
    chunk("IEND", Buffer.alloc(0)),
  ]);
  return png;
}

fs.writeFileSync("app-icon.png", drawLogo());
console.log("app-icon.png written, size:", fs.statSync("app-icon.png").size);