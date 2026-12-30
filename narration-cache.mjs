import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

export const isVoiceId = (id) => typeof id === "string" && /^[a-f0-9]{32}$/.test(id);

function pageKey(book, index, text) {
  return book + "_" + index + "_" + createHash("sha256").update(text).digest("hex");
}

async function filesIn(directory) {
  return readdir(directory).catch((error) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
}

export function narrationCache(root, synthesize) {
  const voices = new Map();
  const revoked = new Set();
  const removedBooks = new Set();
  const urgent = new Set();
  const background = new Set();
  let running = false;

  function profile(id) {
    if (revoked.has(id)) throw new Error("这个声音已删除。");
    if (!voices.has(id)) {
      const directory = join(root, id);
      const files = filesIn(directory).then((entries) =>
        new Set(entries.filter((entry) => entry.endsWith(".wav")).map((entry) => entry.slice(0, -4)))
      );
      voices.set(id, { id, directory, files, plan: new Set(), jobs: new Map(), failure: new Set() });
    }
    return voices.get(id);
  }

  function ensureActive(job) {
    if (revoked.has(job.voice.id) || removedBooks.has(job.book)) throw new Error("对应的声音或绘本已删除。");
  }

  async function save(job, audio) {
    ensureActive(job);
    const { voice, key } = job;
    const scratch = join(voice.directory, "." + randomUUID() + ".tmp");
    try {
      await mkdir(voice.directory, { recursive: true, mode: 0o700 });
      ensureActive(job);
      await writeFile(scratch, audio, { mode: 0o600 });
      ensureActive(job);
      await rename(scratch, join(voice.directory, key + ".wav"));
      (await voice.files).add(key);
    } finally {
      await rm(scratch, { force: true });
    }
  }

  async function drain() {
    if (running) return;
    running = true;
    try {
      while (urgent.size || background.size) {
        const job = (urgent.size ? urgent : background).values().next().value;
        urgent.delete(job);
        background.delete(job);
        const { voice, key } = job;
        try {
          ensureActive(job);
          const audio = await synthesize({ ...job.reference, text: job.text, voiceId: voice.id });
          ensureActive(job);
          job.saving = save(job, audio);
          await job.saving;
          voice.failure.delete(key);
          job.resolve(audio);
        } catch (error) {
          voice.failure.add(key);
          job.reject(error);
        } finally {
          voice.jobs.delete(key);
          if (!voice.jobs.size) voice.reference = null;
        }
      }
    } finally {
      running = false;
    }
  }

  function schedule(voice, page, priority) {
    const key = pageKey(page.book, page.index, page.text);
    let job = voice.jobs.get(key);
    if (!job) {
      let resolve, reject;
      const promise = new Promise((done, fail) => { resolve = done; reject = fail; });
      void promise.catch(() => {});
      job = { ...page, key, voice, reference: voice.reference, promise, resolve, reject };
      voice.jobs.set(key, job);
      background.add(job);
    }
    if (priority && background.delete(job)) urgent.add(job);
    return job;
  }

  async function status(id, pages) {
    const voice = pages && !revoked.has(id) ? profile(id) : voices.get(id);
    if (!voice) return { total:0, ready:0, pending:0, failed:0 };
    const files = await voice.files;
    const planned = pages
      ? pages.filter((page) => !removedBooks.has(page.book)).map((page) => pageKey(page.book, page.index, page.text))
      : [...voice.plan];
    return {
      total: planned.length,
      ready: planned.filter((key) => files.has(key)).length,
      pending: planned.filter((key) => !files.has(key) && voice.jobs.has(key)).length,
      failed: planned.filter((key) => !files.has(key) && voice.failure.has(key) && !voice.jobs.has(key)).length
    };
  }

  async function cachedBookPages(id, pages) {
    if (revoked.has(id)) return null;
    const voice = profile(id);
    const files = await voice.files;
    const paths = pages.map(({ book, index, text }) => ({ book, index, key: pageKey(book, index, text) }));
    if (revoked.has(id) || paths.some(({ book, key }) => removedBooks.has(book) || !files.has(key))) return null;
    return paths.map(({ index, key }) => ({ page: index, path: join(voice.directory, `${key}.wav`) }));
  }

  async function prepare(id, reference, pages) {
    const voice = profile(id);
    const files = await voice.files;
    if (revoked.has(id)) throw new Error("这个声音已删除。");
    voice.reference = reference;
    voice.plan.clear();
    for (const page of pages) {
      if (removedBooks.has(page.book)) continue;
      const key = pageKey(page.book, page.index, page.text);
      voice.plan.add(key);
      if (!files.has(key)) schedule(voice, page, false);
    }
    if (!voice.jobs.size) voice.reference = null;
    void drain();
    return status(id);
  }

  async function play(id, page, reference) {
    const voice = profile(id);
    const files = await voice.files;
    const key = pageKey(page.book, page.index, page.text);
    if (files.has(key)) {
      const audio = await readFile(join(voice.directory, key + ".wav")).catch((error) => {
        if (error.code === "ENOENT") return null;
        throw error;
      });
      if (audio && !revoked.has(id) && !removedBooks.has(page.book)) return { audio, cached:true };
      files.delete(key);
    }
    ensureActive({ voice, book:page.book });
    if (reference) voice.reference = reference;
    if (!voice.reference && !voice.jobs.has(key)) return null;
    const job = schedule(voice, page, true);
    void drain();
    return { audio: await job.promise, cached:false };
  }

  function cancelQueued(job) {
    if (!urgent.delete(job) && !background.delete(job)) return;
    job.voice.jobs.delete(job.key);
    if (!job.voice.jobs.size) job.voice.reference = null;
    job.reject(new Error("对应的声音或绘本已删除。"));
  }

  async function forgetVoice(id) {
    revoked.add(id);
    const voice = voices.get(id);
    if (voice) {
      voice.reference = null;
      for (const job of voice.jobs.values()) cancelQueued(job);
      await Promise.allSettled([...voice.jobs.values()].map((job) => job.saving));
      voices.delete(id);
    }
    await rm(join(root, id), { recursive:true, force:true });
  }

  async function forgetBook(book) {
    removedBooks.add(book);
    const prefix = book + "_";
    for (const voice of voices.values()) {
      for (const job of voice.jobs.values()) {
        if (job.book === book) cancelQueued(job);
      }
      for (const key of voice.plan) if (key.startsWith(prefix)) voice.plan.delete(key);
      await Promise.allSettled([...voice.jobs.values()]
        .filter((job) => job.book === book).map((job) => job.saving));
      const files = await voice.files;
      for (const key of files) if (key.startsWith(prefix)) files.delete(key);
      for (const key of voice.failure) if (key.startsWith(prefix)) voice.failure.delete(key);
    }
    for (const id of (await filesIn(root)).filter(isVoiceId)) {
      const directory = join(root, id);
      for (const entry of (await filesIn(directory)).filter((name) => name.startsWith(prefix))) {
        await rm(join(directory, entry), { force:true });
      }
    }
  }

  return { prepare, play, status, cachedBookPages, forgetVoice, forgetBook };
}
