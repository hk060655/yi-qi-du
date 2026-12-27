import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);
const privateId = /^local-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const jpeg = /^[a-zA-Z0-9+/]+={0,2}$/;

export function localLibrary(root, enabled, { directory = process.env.BOOK_LIBRARY_DIR ?? join(root, ".runtime", "private-books"), scanPage } = {}) {
  const scanner = join(root, ".runtime", "scan-book");
  const canScan = enabled && (Boolean(scanPage) || existsSync(scanner));

  async function find(id) {
    if (!enabled || typeof id !== "string" || !privateId.test(id)) return null;
    try {
      return JSON.parse(await readFile(join(directory, id, "book.json"), "utf8"));
    } catch {
      return null;
    }
  }

  async function list() {
    const ids = await readdir(directory).catch((error) => {
      if (error.code === "ENOENT") return [];
      throw error;
    });
    return (await Promise.all(ids.map(find))).filter(Boolean).sort((a,b) => b.createdAt.localeCompare(a.createdAt));
  }

  async function scan(bytes, format) {
    if (!canScan) throw new Error("这台 Mac 的书页识别尚未就绪。");
    if (scanPage) return scanPage(bytes, format);
    const scratch = await mkdtemp(join(tmpdir(), "yiqidu-book-"));
    try {
      const source = join(scratch, format === "pdf" ? "book.pdf" : "page");
      await writeFile(source, bytes, { mode: 0o600 });
      try {
        const { stdout } = await run(scanner, [source, format], { timeout: 90000, maxBuffer: 21_000_000 });
        return JSON.parse(stdout);
      } catch (error) {
        const message = error.stderr?.trim();
        if (message?.startsWith("无法打开") || message?.startsWith("每本书")) throw new Error(message);
        throw new Error("这次识别没有完成，可以分几次导入书页再试。");
      }
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  }

  async function save(data, owner) {
    const title = typeof data?.title === "string" ? data.title.trim() : "";
    if (!title || title.length > 100 || !Array.isArray(data?.pages) || data.pages.length < 1 || data.pages.length > 24) {
      throw new Error("请填写书名，并添加 1 至 24 页。");
    }
    const images = [];
    const pages = data.pages.map((page, index) => {
      if (typeof page?.text !== "string" || page.text.length > 3000 ||
          typeof page?.image !== "string" || page.image.length > 1_050_000 || !jpeg.test(page.image)) {
        throw new Error("第 " + (index + 1) + " 页格式有误，请重新导入。");
      }
      const bytes = Buffer.from(page.image, "base64");
      if (bytes.length < 4 || bytes[0] !== 255 || bytes[1] !== 216) throw new Error("书页图片格式有误。");
      images.push(bytes);
      return { text: page.text.trim(), alt: "第 " + (index + 1) + " 页" };
    });
    const id = "local-" + randomUUID();
    const book = { id, title, subtitle: "我的绘本", imported: true, createdAt: new Date().toISOString(), pages, ...(owner && { owner }) };
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const staged = await mkdtemp(join(directory, ".draft-"));
    try {
      for (const [index, image] of images.entries()) {
        await writeFile(join(staged, String(index + 1) + ".jpg"), image, { mode: 0o600 });
      }
      await writeFile(join(staged, "book.json"), JSON.stringify(book), { mode: 0o600 });
      await rename(staged, join(directory, id));
      return book;
    } finally {
      await rm(staged, { recursive: true, force: true });
    }
  }

  async function image(id, number) {
    if (!await find(id)) return null;
    return readFile(join(directory, id, number + ".jpg")).catch(() => null);
  }

  async function remove(id) {
    if (!await find(id)) return false;
    await rm(join(directory, id), { recursive: true, force: true });
    return true;
  }

  return { canScan, find, list, scan, save, image, remove };
}
