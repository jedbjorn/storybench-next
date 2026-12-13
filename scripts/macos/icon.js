// Rasterize the three shapes of web/mark.svg with Apple's transparent icon
// margin. No browser, font or SVG converter required during installation.
import { deflateSync, crc32 } from 'node:zlib'
import { writeFileSync } from 'node:fs'

const template = process.argv[3] === '--template'
const size = 1024
const coord = (i) => ((i + 0.5 - 96) * 34) / 832
const pixels = Buffer.alloc((size * 4 + 1) * size)
for (let row = 0; row < size; row++) {
  const y = coord(row)
  for (let col = 0; col < size; col++) {
    const x = coord(col)
    if (Math.max(0, Math.abs(x - 17) - 8) ** 2 + Math.max(0, Math.abs(y - 17) - 8) ** 2 > 81) continue
    const stripe = x < 17 ? x - 7 : x - 18
    const white =
      (stripe >= 0 && stripe <= 9 && Math.abs(y + (stripe * 4) / 9 - 14.5) <= 4.5) ||
      (x >= 7 && x <= 27 && Math.abs(y + (x - 7) / 5 - 25) <= 3)
    // A black mask with cutouts lets AppKit adapt the menu icon to either theme.
    const color = template ? (white ? 0 : 0x000000ff) : white ? 0xffffffff : 0xfc6137ff
    pixels.writeUInt32BE(color, row * (size * 4 + 1) + 1 + col * 4)
  }
}
function chunk(type, data) {
  const buffer = Buffer.alloc(data.length + 12)
  buffer.writeUInt32BE(data.length)
  buffer.write(type, 4)
  data.copy(buffer, 8)
  buffer.writeUInt32BE(crc32(buffer.subarray(4, -4)), buffer.length - 4)
  return buffer
}
const header = Buffer.alloc(13)
header.writeUInt32BE(size)
header.writeUInt32BE(size, 4)
header.set([8, 6], 8)
writeFileSync(
  process.argv[2],
  Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(pixels)),
    chunk('IEND', Buffer.alloc(0))
  ])
)
