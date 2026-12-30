import { createReadStream } from "node:fs";
import { open } from "node:fs/promises";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

async function inspectWav(path) {
  const file = await open(path, "r");
  try {
    const { size } = await file.stat();
    const read = async (position, length) => {
      const bytes = Buffer.alloc(length);
      if ((await file.read(bytes, 0, length, position)).bytesRead !== length) throw new Error("音频文件不完整。");
      return bytes;
    };
    const riff = await read(0, 12);
    if (riff.toString("ascii", 0, 4) !== "RIFF" || riff.toString("ascii", 8) !== "WAVE") throw new Error("无法读取书页音频。");
    const riffLength = riff.readUInt32LE(4);
    const provenance = [];
    let format;
    for (let offset = 12; offset + 8 <= size;) {
      const chunk = await read(offset, 8);
      const name = chunk.toString("ascii", 0, 4);
      const length = chunk.readUInt32LE(4);
      const start = offset + 8;
      if (name === "fmt " && length >= 16) format = await read(start, 16);
      if (name === "AIGC" && length <= 65536) provenance.push(await read(offset, 8 + length + (length % 2)));
      if (name === "data" && format) {
        const blockAlign = format.readUInt16LE(12);
        const byteRate = format.readUInt32LE(8);
        if (format.readUInt16LE(0) !== 1 || !blockAlign || !byteRate) throw new Error("书页音频格式无法合并。");
        // Streaming WAV writers can leave the data size unset until the stream closes.
        const available = size - start;
        const cosyVoicePlaceholder = riffLength === 0x7fffffbf && length === riffLength - (start - 8);
        const actual = length === 0 || length === 0xffffffff || length === 0x7fffffff || cosyVoicePlaceholder ? available : length;
        if (actual > available || actual < blockAlign) throw new Error("某页朗读音频不完整。");
        return { path, start, length: actual - actual % blockAlign, format, byteRate, provenance };
      }
      offset = start + length + (length % 2);
    }
    throw new Error("找不到书页音频数据。");
  } finally {
    await file.close();
  }
}

export async function wholeBookWav(tracks) {
  const parts = await Promise.all(tracks.map(({ page, path }) => inspectWav(path).then((part) => ({ ...part, page }))));
  const { format, byteRate } = parts[0];
  const provenance = parts.flatMap((part) => part.provenance);
  const header = Buffer.alloc(44 + provenance.reduce((sum, chunk) => sum + chunk.length, 0));
  const chapters = [];
  let bytes = 0;
  for (const part of parts) {
    if (!part.format.equals(format)) throw new Error("各页录音的格式不一致，暂时无法合成整本。");
    chapters.push({ page: part.page, start: bytes / byteRate });
    bytes += part.length;
  }
  if (bytes > 0xffffffff - (header.length - 8)) throw new Error("这本书的朗读音频太长，无法一次播放。");
  header.write("RIFF", 0);
  header.writeUInt32LE(header.length - 8 + bytes, 4);
  header.write("WAVEfmt ", 8);
  header.writeUInt32LE(16, 16);
  format.copy(header, 20);
  let offset = 36;
  for (const chunk of provenance) {
    chunk.copy(header, offset);
    offset += chunk.length;
  }
  header.write("data", offset);
  header.writeUInt32LE(bytes, offset + 4);
  return { header, parts, chapters, length: header.length + bytes };
}

export async function serveWholeBookWav(request, response, audio) {
  const range = request.headers.range;
  const match = range?.match(/^bytes=(\d*)-(\d*)$/);
  const { length, header, parts } = audio;
  const start = match?.[1] ? Number(match[1]) : match?.[2] ? Math.max(0, length - Number(match[2])) : 0;
  const end = match?.[1] && match[2] ? Math.min(length - 1, Number(match[2])) : length - 1;
  response.setHeader("Accept-Ranges", "bytes");
  response.setHeader("Cache-Control", "private, no-store");
  if ((range && (!match || (!match[1] && !match[2]))) || !Number.isSafeInteger(start) || start > end || start >= length || (match?.[1] === "" && Number(match[2]) === 0)) {
    response.writeHead(416, { "Content-Range": `bytes */${length}` }).end();
    return;
  }
  if (range) response.setHeader("Content-Range", `bytes ${start}-${end}/${length}`);
  response.writeHead(range ? 206 : 200, { "Content-Type": "audio/wav", "Content-Length": end - start + 1 });
  if (request.method === "HEAD") return response.end();

  async function* chunks() {
    if (start < header.length) yield header.subarray(start, end + 1);
    let offset = header.length;
    for (const part of parts) {
      if (end < offset) break;
      const first = Math.max(0, start - offset);
      const last = Math.min(part.length - 1, end - offset);
      if (first <= last) {
        yield* createReadStream(part.path, { start: part.start + first, end: part.start + last });
      }
      offset += part.length;
    }
  }
  await pipeline(Readable.from(chunks()), response);
}
