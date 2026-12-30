import { spawn } from "node:child_process";
import { createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { networkInterfaces, tmpdir } from "node:os";
import { extname, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { localLibrary } from "./local-library.mjs";
import { serveWholeBookWav, wholeBookWav } from "./book-audio.mjs";
import { isVoiceId, narrationCache } from "./narration-cache.mjs";
import { cloudVoice, scanEnglishPage, trialUsage } from "./cloud-reading.mjs";

const root = fileURLToPath(new URL(".", import.meta.url));
const webRoot = join(root, "public");
const modelDirectory = join(root, ".runtime", "model");
const python = process.env.VOICE_PYTHON ?? join(root, ".venv", "bin", "python");
const books = new Map(JSON.parse(readFileSync(join(webRoot, "books.json"), "utf8")).map((book) => [book.id, book]));
const host = process.env.HOST ?? "127.0.0.1";
const port = Number(process.env.PORT ?? 4173);
const hosted = process.env.APP_MODE === "recording-preview";
const { AI_BUILDER_TOKEN, DASHSCOPE_API_KEY, DASHSCOPE_WORKSPACE_ID, YIQIDU_TRIAL_PASSWORD } = process.env;
const cloudTrial = hosted && Boolean(AI_BUILDER_TOKEN && DASHSCOPE_API_KEY &&
  /^[a-z0-9-]{3,63}$/.test(DASHSCOPE_WORKSPACE_ID ?? "") && (YIQIDU_TRIAL_PASSWORD?.length ?? 0) >= 24);
const recordingPreview = hosted && !cloudTrial;
const cloudDirectory = process.env.YIQIDU_DATA_DIR ?? process.env.RAILWAY_VOLUME_MOUNT_PATH ?? join(tmpdir(), "yi-qi-du-trial");
const reserve = cloudTrial ? trialUsage(cloudDirectory) : null;
const cloud = cloudTrial ? cloudVoice({ key: DASHSCOPE_API_KEY, workspace: DASHSCOPE_WORKSPACE_ID,
  directory: join(cloudDirectory, "voices"), reserve }) : null;
const library = cloudTrial ? localLibrary(root, true, {
  directory: join(cloudDirectory, "books"),
  async scanPage(bytes, format) {
    if (format !== "image" || bytes.length < 4 || bytes[0] !== 255 || bytes[1] !== 216 || bytes.at(-2) !== 255 || bytes.at(-1) !== 217) {
      throw new Error("请上传一张可以打开的书页照片。");
    }
    await reserve("scans");
    return scanEnglishPage(bytes, AI_BUILDER_TOKEN);
  }
}) : localLibrary(root, !hosted && process.platform === "darwin");
const shared = process.env.SHARE_PREVIEW === "1" || !["127.0.0.1", "localhost", "::1"].includes(host);
const accessKey = shared && !hosted
  ? (process.env.PREVIEW_KEY ?? randomBytes(24).toString("base64url"))
  : null;
const fileTypes = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".webp": "image/webp",
  ".wav": "audio/wav"
};
const pageHeaders = {
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
  "X-Robots-Tag": "noindex, nofollow",
  "Permissions-Policy": "microphone=(self), camera=(), geolocation=()",
  "Content-Security-Policy": "default-src 'self'; style-src 'self'; img-src 'self' data: blob:; media-src 'self' blob:; object-src 'none'; frame-ancestors 'none'; base-uri 'none'"
};

const cloudAuthorization = cloudTrial
  ? Buffer.from("Basic " + Buffer.from(`family:${YIQIDU_TRIAL_PASSWORD}`).toString("base64")) : null;

function verifyCloudTrial(request, response) {
  const site = request.headers["sec-fetch-site"];
  if (!["GET", "HEAD"].includes(request.method) && site && site !== "same-origin") {
    sendJSON(response, 403, { error: "请直接在一起读网页内操作。" });
    return false;
  }
  return true;
}

function equal(left, right) {
  const first = Buffer.from(left ?? "");
  const second = Buffer.from(right);
  return first.length === second.length && timingSafeEqual(first, second);
}

function cloudBrowser(request, response) {
  const token = (request.headers.cookie ?? "").split(/;\s*/)
    .find((entry) => entry.startsWith("__Host-yiqidu_browser="))?.slice("__Host-yiqidu_browser=".length);
  const [id, signature] = token?.split(".") ?? [];
  const sign = (value) => createHmac("sha256", YIQIDU_TRIAL_PASSWORD).update("voice-browser:" + value).digest("base64url");
  if (isVoiceId(id) && equal(signature, sign(id))) return id;
  const browser = randomBytes(16).toString("hex");
  response.setHeader("Set-Cookie", `__Host-yiqidu_browser=${browser}.${sign(browser)}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=15552000`);
  return browser;
}

async function ownsVoice(id, browser, claim = false) {
  if (!cloudTrial) return true;
  if (!isVoiceId(id)) return false;
  const directory = join(cloudDirectory, "voice-owners");
  const owner = join(directory, id);
  if (claim) {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    try {
      await writeFile(owner, browser, { mode: 0o600, flag: "wx" });
      return true;
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
    }
  }
  const stored = await readFile(owner, "utf8").catch((error) => {
    if (error.code === "ENOENT") return "";
    throw error;
  });
  return equal(stored, browser);
}

function shelfEntry(book, browser) {
  const { owner, ...entry } = book;
  return { ...entry, canDelete: !cloudTrial || owner === browser };
}

function isLocal(request) {
  return ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(request.socket.remoteAddress)
    && /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(request.headers.host ?? "")
    && !request.headers["x-forwarded-for"]
    && !request.headers["cf-ray"];
}

function matchesAccessKey(input) {
  if (typeof input !== "string" || !accessKey || input.length !== accessKey.length) return false;
  const candidate = Buffer.from(input);
  const expected = Buffer.from(accessKey);
  return candidate.length === expected.length && timingSafeEqual(candidate, expected);
}

function verifyAccess(request, response, url) {
  const pathname = url.pathname;
  const cookieName = request.socket.encrypted ? "yiqidu_secure_preview" : "yiqidu_preview";
  if (accessKey && request.method === "GET" && matchesAccessKey(pathname.slice(8)) && pathname.startsWith("/invite/")) {
    const secure = request.socket.encrypted || request.headers["x-forwarded-proto"] === "https";
    response.writeHead(303, {
      Location: url.searchParams.get("record") === "1" ? "/#record" : "/",
      "Cache-Control": "no-store",
      "Set-Cookie": `${cookieName}=${accessKey}; Max-Age=28800; Path=/; HttpOnly; SameSite=Lax${secure ? "; Secure" : ""}`
    }).end();
    return false;
  }
  if (!accessKey || isLocal(request)) return true;
  const prefix = cookieName + "=";
  const cookie = (request.headers.cookie ?? "").split(/;\s*/)
    .find((entry) => entry.startsWith(prefix))?.slice(prefix.length);
  if (matchesAccessKey(cookie)) return true;
  sendJSON(response, 401, { error: "请使用收到的试用链接打开一起读。" });
  return false;
}

function sendJSON(response, status, output) {
  response.writeHead(status, { "Content-Type": fileTypes[".json"], "Cache-Control": "no-store" });
  response.end(JSON.stringify(output));
}

async function sendAsset(request, response, path) {
  const asset = path === "/" ? "/index.html" : path;
  if (!/^\/(?:index\.html|styles\.css|app\.js|recording\.js|book-import\.js|books\.json|art\/(?:hero|kite-[1-4]|moon-[1-4])\.webp|demo\/(?:kite|moon)-[1-4]\.wav)$/.test(asset)) {
    return sendJSON(response, 404, { error: "没有找到这个页面。" });
  }
  let bytes;
  try {
    bytes = await readFile(join(webRoot, asset.slice(1)));
  } catch {
    return sendJSON(response, 404, { error: "没有找到这个文件。" });
  }
  const headers = { "Content-Type": fileTypes[extname(asset)], "Content-Length": bytes.length, "Cache-Control": "private, no-cache" };

  if (asset.startsWith("/demo/")) {
    headers["Accept-Ranges"] = "bytes";
    const range = request.headers.range;
    if (range) {
      const match = /^bytes=(\d*)-(\d*)$/.exec(range);
      const length = bytes.length;
      const start = Number(match?.[1] || (match?.[2] ? Math.max(0, length - Number(match[2])) : NaN));
      const end = Math.min(length - 1, Number(match?.[1] && match[2] ? match[2] : length - 1));
      if (!Number.isSafeInteger(start) || start > end || start >= length) {
        response.writeHead(416, { "Content-Range": `bytes */${length}` }).end();
        return;
      }
      bytes = bytes.subarray(start, end + 1);
      headers["Content-Length"] = bytes.length;
      headers["Content-Range"] = `bytes ${start}-${end}/${length}`;
      response.writeHead(206, headers).end(request.method === "HEAD" ? undefined : bytes);
      return;
    }
  }
  response.writeHead(200, headers).end(request.method === "HEAD" ? undefined : bytes);
}

const maxBody = 2_100_000;

async function readBody(request, limit) {
  const length = Number(request.headers["content-length"]);
  if (length > limit) return null;
  const chunks = [];
  let total = 0;
  for await (const chunk of request) {
    total += chunk.length;
    if (total > limit) return null;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function parseBody(request, limit = maxBody) {
  const body = await readBody(request, limit);
  try {
    return body === null ? null : JSON.parse(body.toString("utf8"));
  } catch {
    return null;
  }
}

function validSample(encoded) {
  if (typeof encoded !== "string" || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) return false;
  const wav = Buffer.from(encoded, "base64");
  return wav.length >= 192044 && wav.length <= 1464044 && wav.length % 2 === 0
    && wav.toString("ascii", 0, 4) === "RIFF"
    && wav.readUInt32LE(4) === wav.length - 8
    && wav.toString("ascii", 8, 16) === "WAVEfmt "
    && wav.readUInt32LE(16) === 16
    && wav.readUInt16LE(20) === 1
    && wav.readUInt16LE(22) === 1
    && wav.readUInt32LE(24) === 24000
    && wav.readUInt16LE(34) === 16
    && wav.toString("ascii", 36, 40) === "data"
    && wav.readUInt32LE(40) === wav.length - 44;
}

function referenceFrom(body) {
  const transcript = typeof body?.transcript === "string" ? body.transcript.trim() : "";
  if (body?.consent !== true || transcript.length < 4 || transcript.length > 150
      || !/\p{Script=Han}/u.test(transcript) || !validSample(body.sample)) return null;
  if (cloudTrial && (body.cloudConsent !== true || Buffer.byteLength(body.sample, "base64") < 480044)) return null;
  return { transcript, sample: body.sample };
}

let voiceState = cloudTrial ? "ready" : recordingPreview ? "recording-preview" : "unavailable";
let worker;
const pendingTasks = new Map();

function finishTask(id, error, wav) {
  const task = pendingTasks.get(id);
  if (!task) return;
  pendingTasks.delete(id);
  clearTimeout(task.timer);
  if (error) task.reject(error);
  else task.resolve(wav);
}

function startVoiceEngine() {
  if (!existsSync(python) || !existsSync(join(modelDirectory, "config.json"))) {
    console.log("Voice model is not installed. Demo narration remains available.");
    return;
  }
  voiceState = "starting";
  worker = spawn(python, ["-u", join(root, "voice_worker.py"), modelDirectory], {
    env: { ...process.env, HF_HUB_OFFLINE: "1", HF_HUB_DISABLE_IMPLICIT_TOKEN: "1", HF_HUB_DISABLE_PROGRESS_BARS: "1" },
    stdio: ["pipe", "pipe", "inherit"]
  });
  function unavailable() {
    voiceState = "unavailable";
    for (const id of pendingTasks.keys()) finishTask(id, new Error("语音引擎暂时无法使用。"));
  }
  worker.on("error", unavailable);
  worker.on("exit", unavailable);
  worker.stdin.on("error", unavailable);
  createInterface({ input: worker.stdout }).on("line", (line) => {
    let message;
    try { message = JSON.parse(line); } catch { return; }
    if (message.ready) {
      voiceState = "ready";
      console.log("Local Chinese-to-English voice engine is ready.");
      return;
    }
    if (message.error) {
      finishTask(message.id, new Error("这段录音暂时无法生成朗读，请核对录音内容，或重新录一段。"));
      return;
    }
    if (typeof message.wav === "string") finishTask(message.id, null, Buffer.from(message.wav, "base64"));
  });
}

function synthesize(payload) {
  if (voiceState !== "ready") return Promise.reject(new Error("语音引擎暂时无法使用。"));
  const id = randomUUID();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => finishTask(id, new Error("生成超过等待时间，请稍后再试。")), 105000);
    pendingTasks.set(id, { resolve, reject, timer });
    worker.stdin.write(JSON.stringify({ ...payload, id }) + "\n", (error) => {
      if (error) finishTask(id, new Error("语音引擎暂时无法使用。"));
    });
  });
}

const narration = narrationCache(
  cloudTrial ? join(cloudDirectory, "narration") : process.env.VOICE_CACHE_DIR ?? join(root, ".runtime", "narration-v1"),
  cloudTrial ? cloud.synthesize : synthesize
);

const findNarrationBook = (id) => books.get(id) ?? library.find(id);

function narrationPages(shelf) {
  return shelf.flatMap((book) => book.pages.flatMap((page, index) =>
    page.text?.trim() ? [{ book:book.id, index, text:page.text }] : []));
}

async function sendBookNarration(request, response, url, bookId, audioRequest, browser) {
  const voiceId = url.searchParams.get("voice");
  if (voiceId !== null && (recordingPreview || !isVoiceId(voiceId) || !await ownsVoice(voiceId, browser))) {
    return sendJSON(response, 404, { error: "找不到这个声音。" });
  }
  const book = voiceId ? await findNarrationBook(bookId) : books.get(bookId);
  if (!book || (cloudTrial && !voiceId && book.id !== "kite")) return sendJSON(response, 404, { error: "找不到这本绘本。" });
  const pages = narrationPages([book]);
  if (!pages.length) return sendJSON(response, 400, { error: "这本书没有可朗读的文字。" });
  const tracks = voiceId ? await narration.cachedBookPages(voiceId, pages)
    : pages.map(({ index }) => ({ page: index, path: join(webRoot, "demo", `${book.id}-${index + 1}.wav`) }));
  if (!tracks) return sendJSON(response, 409, { error: "还有书页没有准备好，请等全部完成后播放。" });
  let audio;
  try {
    audio = await wholeBookWav(tracks);
  } catch (error) {
    return sendJSON(response, error.code === "ENOENT" ? 409 : 422, {
      error: error.code === "ENOENT" ? "还有书页没有准备好，请稍后再试。" : error.message
    });
  }
  if (audioRequest) return serveWholeBookWav(request, response, audio);
  const audioUrl = `/api/narration/book/${book.id}/audio${voiceId ? `?voice=${voiceId}` : ""}`;
  return sendJSON(response, 200, { audioUrl, chapters: audio.chapters });
}

async function prepareNarration(request, response, browser) {
  if (voiceState !== "ready") return sendJSON(response, 503, { error: "语音引擎尚未就绪。" });
  const body = await parseBody(request);
  const reference = referenceFrom(body);
  if (!reference || !isVoiceId(body?.voiceId)) {
    return sendJSON(response, 400, { error: "请确认录音、中文原文和本人同意后再试。" });
  }
  const selected = body.book === undefined ? null : await findNarrationBook(body.book);
  if (body.book !== undefined && !selected) return sendJSON(response, 404, { error: "找不到这本绘本。" });
  if (!await ownsVoice(body.voiceId, browser, true)) return sendJSON(response, 404, { error: "找不到这个声音。" });
  const shelf = selected ? [selected] : cloudTrial ? [books.get("kite")] : [...books.values(), ...await library.list()];
  const pages = narrationPages(shelf);
  try {
    return sendJSON(response, 202, await narration.prepare(body.voiceId, reference, pages));
  } catch (error) {
    return sendJSON(response, 400, { error: error.message });
  }
}

async function narrate(request, response, browser) {
  if (voiceState !== "ready") {
    const error = voiceState === "starting"
      ? "语音引擎正在启动，请稍等再试。"
      : "语音引擎尚未就绪。你可以在声音设置里切换到示例朗读。";
    return sendJSON(response, 503, { error });
  }
  if (!request.headers["content-type"]?.startsWith("application/json")) {
    return sendJSON(response, 415, { error: "录音格式无效，请重新录音。" });
  }
  const body = await parseBody(request);
  const book = await findNarrationBook(body?.book);
  const page = Number.isInteger(body?.page) ? book?.pages[body.page] : null;
  const useCache = isVoiceId(body?.voiceId);
  const reference = referenceFrom(body);
  if (cloudTrial && (!useCache || (body.sample !== undefined && body.cloudConsent !== true))) {
    return sendJSON(response, 400, { error: "请先同意由百炼处理录音并保存声音。" });
  }
  if (!page?.text || (body?.sample !== undefined && !reference) || (!useCache && !reference)) {
    return sendJSON(response, 400, { error: "请确认录音、中文原文和本人同意后再试。" });
  }
  if (!await ownsVoice(body.voiceId, browser, Boolean(reference))) {
    return sendJSON(response, 409, { error: "这一页还需要准备录音。", code: "reference-required" });
  }
  if (!useCache && pendingTasks.size >= 3) {
    return sendJSON(response, 429, { error: "还有绘本正在生成，请稍等再试。" });
  }

  try {
    const result = useCache
      ? await narration.play(body.voiceId, { book:book.id, index:body.page, text:page.text }, reference)
      : { audio:await synthesize({ ...reference, text:page.text }), cached:false };
    if (!result) return sendJSON(response, 409, { error: "这一页还需要准备录音。", code: "reference-required" });
    const { audio, cached } = result;
    response.writeHead(200, {
      "Content-Type": "audio/wav",
      "Content-Length": audio.length,
      "Cache-Control": "no-store",
      "X-Narration-Cache": cached ? "hit" : "generated"
    }).end(audio);
  } catch (error) {
    sendJSON(response, 503, { error: error.message });
  }
}

let recordingUrl = null;
let activeScans = 0;

async function importBookPages(request, response, format) {
  if (format !== "image" && format !== "pdf") return sendJSON(response, 400, { error: "请选择照片或 PDF。" });
  if (activeScans >= 2) return sendJSON(response, 429, { error: "还有书页正在处理，请稍后再试。" });
  activeScans++;
  try {
    const limit = cloudTrial ? 780_000 : 28_000_000;
    const bytes = await readBody(request, limit);
    if (!bytes?.length) return sendJSON(response, 413, { error: "文件为空或超过导入大小限制。" });
    const pages = await library.scan(bytes, format);
    sendJSON(response, 200, { pages });
  } catch (error) {
    sendJSON(response, 400, { error: error.message });
  } finally {
    activeScans--;
  }
}

async function handleRequest(request, response) {
  for (const [name, value] of Object.entries(pageHeaders)) response.setHeader(name, value);
  try {
    const url = new URL(request.url ?? "/", "http://localhost");
    const path = url.pathname;
    if (path === "/health" && request.method === "GET") return sendJSON(response, 200, { ok: true });
    if (cloudTrial && !verifyCloudTrial(request, response)) return;
    if (!verifyAccess(request, response, url)) return;
    const browser = cloudTrial && (path === "/" || path.startsWith("/api/")) ? cloudBrowser(request, response) : null;
    if (path === "/api/status" && request.method === "GET") {
      return sendJSON(response, 200, { voice: voiceState, recordingUrl, bookImport: library.canScan, narrationCache: !recordingPreview, cloudTrial });
    }
    if (cloudTrial && path === "/books.json" && request.method === "GET") return sendJSON(response, 200, [books.get("kite")]);
    const wholeBook = /^\/api\/narration\/book\/([a-z0-9-]+)(\/audio)?$/.exec(path);
    if (wholeBook && (request.method === "GET" || (request.method === "HEAD" && wholeBook[2]))) {
      return await sendBookNarration(request, response, url, wholeBook[1], Boolean(wholeBook[2]), browser);
    }
    if (path === "/api/narrate" && request.method === "POST" && !recordingPreview) {
      return await narrate(request, response, browser);
    }
    if (!recordingPreview) {
      if (path === "/api/narration/prepare" && request.method === "POST") {
        return await prepareNarration(request, response, browser);
      }
      const voice = /^\/api\/narration\/voice\/([a-f0-9]{32})$/.exec(path);
      if (voice && request.method === "GET") {
        const bookId = url.searchParams.get("book");
        const book = bookId === null ? null : await findNarrationBook(bookId);
        if (bookId !== null && !book) return sendJSON(response, 404, { error: "找不到这本绘本。" });
        const status = await ownsVoice(voice[1], browser)
          ? await narration.status(voice[1], book ? narrationPages([book]) : undefined)
          : { total: 0, ready: 0, pending: 0, failed: 0 };
        return sendJSON(response, 200, status);
      }
      if (voice && request.method === "DELETE") {
        if (!await ownsVoice(voice[1], browser)) return response.writeHead(204).end();
        await narration.forgetVoice(voice[1]);
        if (cloud) await cloud.forget(voice[1]);
        return response.writeHead(204).end();
      }
    }
    if (library.canScan) {
      if (path === "/api/private-books/scan" && request.method === "POST") {
        return await importBookPages(request, response, url.searchParams.get("format"));
      }
      if (path === "/api/private-books" && request.method === "GET") {
        return sendJSON(response, 200, (await library.list()).map((book) => shelfEntry(book, browser)));
      }
      if (path === "/api/private-books" && request.method === "POST") {
        try {
          const data = await parseBody(request, 20_000_000);
          if (cloudTrial) await reserve("books");
          return sendJSON(response, 201, shelfEntry(await library.save(data, browser), browser));
        } catch (error) {
          return sendJSON(response, 400, { error: error.message });
        }
      }
      const image = /^\/api\/private-books\/(local-[a-f0-9-]+)\/([1-9]\d?)\.jpg$/.exec(path);
      if (image && request.method === "GET") {
        const bytes = await library.image(image[1], image[2]);
        if (bytes) return response.writeHead(200, { "Content-Type": "image/jpeg", "Cache-Control": "no-store" }).end(bytes);
      }
      const remove = /^\/api\/private-books\/(local-[a-f0-9-]+)$/.exec(path);
      if (remove && request.method === "DELETE") {
        const book = await library.find(remove[1]);
        if (!book) return sendJSON(response, 404, { error: "找不到这本书。" });
        if (cloudTrial && book.owner !== browser && !equal(request.headers.authorization, cloudAuthorization)) {
          return sendJSON(response, 403, { error: "只有上传者可以删除这本书。" });
        }
        if (await library.remove(book.id)) {
          await narration.forgetBook(book.id);
          return response.writeHead(204).end();
        }
      }
    }
    if (request.method === "GET" || request.method === "HEAD") return await sendAsset(request, response, path);
    return sendJSON(response, 405, { error: "这个操作暂不可用。" });
  } catch {
    if (!response.headersSent) sendJSON(response, 500, { error: "网页暂时无法完成这个操作。" });
    else response.end();
  }
}

const site = createServer(handleRequest);

function startLocalRecordingServer() {
  const directory = join(root, ".runtime", "local-https");
  const config = join(directory, "config.json");
  if (!accessKey || !existsSync(config)) return null;
  try {
    const { address, port: securePort } = JSON.parse(readFileSync(config, "utf8"));
    const https = createHttpsServer({
      key: readFileSync(join(directory, "server-key.pem")),
      cert: readFileSync(join(directory, "server.pem"))
    }, handleRequest);
    https.on("error", (error) => console.error("Local HTTPS could not start:", error.message));
    https.listen(securePort, address, () => {
      const origin = "https://" + address + ":" + https.address().port;
      recordingUrl = origin + "/invite/" + accessKey + "?record=1";
      console.log("同一 Wi-Fi 网页录音  " + recordingUrl);
    });
    return https;
  } catch (error) {
    console.error("Local HTTPS configuration could not be loaded:", error.message);
    return null;
  }
}

const secureSite = startLocalRecordingServer();

site.listen(port, host, () => {
  const localPort = site.address().port;
  console.log(`一起读  http://localhost:${localPort}`);
  if (accessKey && !["127.0.0.1", "localhost", "::1"].includes(host)) {
    for (const info of Object.values(networkInterfaces()).flat()) {
      if (info.family === "IPv4" && !info.internal && !info.address.startsWith("169.254.")) {
        console.log(`同一 Wi-Fi 试用  http://${info.address}:${localPort}/invite/${accessKey}`);
      }
    }
  }
  if (accessKey && process.env.SHARE_PREVIEW === "1" && !process.env.PREVIEW_KEY) {
    console.log(`试用链接路径  /invite/${accessKey}`);
  }
  if (!hosted) startVoiceEngine();
});

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.once(signal, () => {
    worker?.kill();
    const servers = secureSite ? [site, secureSite] : [site];
    Promise.all(servers.map((server) => new Promise((resolve) => server.close(resolve))))
      .then(() => process.exit(0));
  });
}
