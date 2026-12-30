import { base64, prepareSample, readVoice, storeVoice } from "./recording.js";
import { initBookImport } from "./book-import.js";

const byId = (id) => document.getElementById(id);
const storyPlayer = byId("story-player");
const dialog = byId("voice-dialog");
const samplePlayer = byId("sample-player");
const pageSelect = byId("page-select");
const sampleText = byId("sample-text").textContent.trim();
const recordControl = byId("start-record");
const fileControl = byId("audio-file");
const canRecord = Boolean(navigator.mediaDevices?.getUserMedia && window.MediaRecorder);

let books = [];
let demoBooks = [];
let importedBooks = [];
let currentBook = null;
let pageIndex = 0;
let familyVoice = null;
let preferFamily = true;
let engineState = "unknown";
let localNarration = false;
let cloudTrial = false;
let bookImportAvailable = false;
let preparation = null;
let secureRecordingUrl = null;
let toastTimer;
let generation = null;
let playbackKey = null;
let playThrough = false;
let wholeBookPlayback = null;
const audioCache = new Map();

let recording = null;
let microphone = null;
let recordingTimer;
let recordingDeadline;
let recorderSequence = 0;
let recorderPhase = "idle";
let voiceDialogBookId = null;
let draft = null;
let draftUrl = null;

const coverPath = (book, index) => book.imported
  ? `/api/private-books/${book.id}/${index + 1}.jpg`
  : `/art/${book.id}-${index + 1}.webp`;
const isRecordingPreview = () => engineState === "recording-preview";
const hasFamilyRecording = () => Boolean(familyVoice && (!cloudTrial || familyVoice.cloudConsent));
const selectedVoice = () => preferFamily && hasFamilyRecording() && (engineState === "ready" || engineState === "starting")
  ? familyVoice : null;

function setToast(message) {
  const toast = byId("toast");
  window.clearTimeout(toastTimer);
  toast.textContent = message;
  toast.hidden = false;
  toastTimer = window.setTimeout(() => { toast.hidden = true; }, 3500);
}

function setPlayStatus(message = "") {
  const status = byId("play-status");
  status.textContent = message;
  status.hidden = !message;
}

function setHomeVoiceNext(message = "") {
  const status = byId("home-voice-next");
  status.textContent = message;
  status.hidden = !message;
}

function setPlayerState(state) {
  const labels = {
    idle: ["播放本页", "#play"],
    loading: ["正在生成…", "#waves"],
    playing: ["暂停", "#pause"],
    paused: ["继续播放", "#play"],
    ended: ["再听一遍", "#play"]
  };
  const [label, icon] = labels[state];
  byId("play-label").textContent = label;
  byId("play-icon").setAttribute("href", icon);
  byId("play-page").disabled = state === "loading";
}

function setPlayThrough(active) {
  playThrough = active;
  byId("play-book-label").textContent = active ? "停止连播" : "播放全书";
  byId("play-book-icon").setAttribute("href", active ? "#stop" : "#play");
}

function stopPlayback() {
  setPlayThrough(false);
  if (wholeBookPlayback && navigator.mediaSession) navigator.mediaSession.metadata = null;
  wholeBookPlayback = null;
  const pending = generation;
  generation = null;
  pending?.abort();
  playbackKey = null;
  storyPlayer.pause();
  storyPlayer.removeAttribute("src");
  storyPlayer.load();
  setPlayerState("idle");
  setPlayStatus();
}

function clearAudioCache() {
  for (const url of audioCache.values()) URL.revokeObjectURL(url);
  audioCache.clear();
}

function newVoiceId() {
  const bytes = globalThis.crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function setPreparation(message = "", book = null) {
  const status = byId(book ? "reader-preparation-status" : "preparation-status");
  status.hidden = !message;
  if (status.textContent !== message) status.textContent = message;
}

function cancelPreparation() {
  preparation?.controller.abort();
  preparation = null;
  setPreparation();
  setPreparation("", true);
}

async function voiceReference(voice) {
  return { transcript:voice.transcript, sample:await base64(voice.blob), consent:true, cloudConsent:voice.cloudConsent === true };
}

function prepareVoice(book = currentBook, { retry = false } = {}) {
  if (!familyVoice || !localNarration || (cloudTrial && (!book || !familyVoice.cloudConsent)) || !["ready","starting"].includes(engineState)) return;
  const voice = familyVoice;
  const scope = book?.id;
  const key = `${voice.id}:${scope ?? "shelf"}`;
  if (preparation?.key === key) return preparation.result;
  cancelPreparation();
  if (book && !book.pages.some((page) => page.text?.trim())) return;
  const controller = new AbortController();
  const request = { controller, key };
  preparation = request;
  request.result = trackPreparation(book, voice, controller, retry);
  return request.result;
}

async function trackPreparation(book, voice, controller, retry) {
  const scope = book?.id;
  const { signal } = controller;
  const statusUrl = `/api/narration/voice/${voice.id}${scope ? `?book=${encodeURIComponent(scope)}` : ""}`;
  setPreparation("正在查询朗读进度…", book);
  try {
    let progress;
    if (scope) {
      const existing = await fetch(statusUrl, { signal, cache:"no-store" });
      if (existing.ok) {
        const state = await existing.json();
        if (state.total && state.ready + state.pending + state.failed === state.total && (!retry || !state.failed)) progress = state;
      }
    }
    if (!progress) {
      const body = JSON.stringify({ voiceId:voice.id, book:scope, ...await voiceReference(voice) });
      let response;
      for (let attempt = 0; attempt < 15; attempt++) {
        response = await fetch("/api/narration/prepare", {
          method:"POST", headers:{ "content-type":"application/json" }, body, signal
        });
        if (response.status !== 503) break;
        await new Promise((resolve) => setTimeout(resolve, 1700));
      }
      if (!response.ok) throw new Error("准备朗读失败");
      progress = await response.json();
    }
    while (!signal.aborted) {
      const { ready, total, pending } = progress;
      if (ready === total) {
        setPreparation(book ? `朗读已准备好 · ${ready} / ${total} 页`
          : `家人朗读已准备好 · ${ready} 页`, book);
        return progress;
      }
      if (!pending) {
        setPreparation(`已准备 ${ready} / ${total} 页。剩余页点播放可重试。`, book);
        return progress;
      }
      setPreparation(`正在准备朗读 · 已准备 ${ready} / ${total} 页`, book);
      await new Promise((resolve) => setTimeout(resolve, 1600));
      const status = await fetch(statusUrl, { signal, cache:"no-store" });
      if (!status.ok) throw new Error("无法读取准备进度");
      progress = await status.json();
    }
  } catch {
    if (!signal.aborted) setPreparation("暂时无法读取朗读进度，点播放可以重试。", book);
  } finally {
    if (preparation?.controller === controller) preparation = null;
  }
}

async function forgetCachedVoice(voice) {
  if (!localNarration || !voice || (cloudTrial && !voice.cloudConsent) || !/^[a-f0-9]{32}$/.test(voice.id)) return;
  const response = await fetch(`/api/narration/voice/${voice.id}`, { method:"DELETE" });
  if (!response.ok) throw new Error("无法删除已生成的朗读。");
}

function applyVoice() {
  const voice = selectedVoice();
  const imported = Boolean(currentBook?.imported);
  const needsRecording = imported && !hasFamilyRecording();
  byId("voice-nav-label").textContent = familyVoice ? `${familyVoice.role}的声音` : "录家人声音";
  byId("hero-action-label").textContent = familyVoice ? "管理家人声音" : "录家人声音";
  if (!bookImportAvailable) {
    byId("hero-note").textContent = voice
      ? `已录好${voice.role}的声音。选一本绘本，开始共读。`
      : "长辈录一段中文，孩子就能听英文绘本。";
  }
  byId("shelf-note").textContent = voice ? "英文原文，逐页播放。" : "点开一本，就能试听英文朗读。";
  byId("reader-record").hidden = !needsRecording;
  byId("voice-choice").hidden = needsRecording;
  byId("play-page").hidden = needsRecording;
  byId("play-book").hidden = needsRecording;
  byId("play-page").classList.toggle("primary", !imported);
  byId("play-page").classList.toggle("outline", imported);
  byId("play-book").classList.toggle("primary", imported);
  byId("play-book").classList.toggle("outline", !imported);
  byId("voice-choice-label").textContent = voice ? `${voice.role} · AI 朗读`
    : currentBook?.imported ? "家人声音" : "示例朗读";
  if (isRecordingPreview()) {
    byId("hero-title").textContent = "录下家人的声音";
    byId("hero-note").textContent = familyVoice
      ? `${familyVoice.role}的声音已保存在这个浏览器。可以选一本绘本试听。`
      : "用手机录一段中文，也可以试听两本英文绘本。";
  }
  if (familyVoice && preferFamily && engineState === "unavailable") {
    setPlayStatus("声音已保存。语音引擎暂时无法使用，当前播放示例朗读。");
  }
}

function makeBookCard(book) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "book-card";
  button.setAttribute("aria-label", `打开《${book.imported ? book.title : book.subtitle}》`);
  const cover = document.createElement("img");
  cover.className = "cover";
  cover.src = coverPath(book, 0);
  cover.alt = "";
  const details = document.createElement("span");
  details.className = "book-details";
  const words = document.createElement("span");
  const title = document.createElement("span");
  title.className = "book-title";
  title.lang = "en";
  title.textContent = book.title;
  const meta = document.createElement("span");
  meta.className = "book-meta";
  meta.textContent = `${book.subtitle} · ${book.pages.length} 页`;
  const play = document.createElement("span");
  play.className = "cover-button";
  play.setAttribute("aria-hidden", "true");
  play.innerHTML = '<svg class="icon"><use href="#play"></use></svg>';
  words.append(title, meta);
  details.append(words, play);
  button.append(cover, details);
  button.addEventListener("click", () => showBook(book, 0, "push"));
  return button;
}

function renderShelf() {
  books = [...importedBooks, ...demoBooks];
  byId("books").replaceChildren(...books.map(makeBookCard));
}

function showShelf({ updateLocation = true, focus = true } = {}) {
  const lastBook = currentBook;
  stopPlayback();
  if (lastBook) cancelPreparation();
  currentBook = null;
  byId("shelf-view").hidden = false;
  byId("reader").hidden = true;
  if (updateLocation && location.hash) history.pushState(null, "", location.pathname);
  if (focus && lastBook) {
    const index = books.indexOf(lastBook);
    byId("books").children[index]?.focus();
  }
}

function showBook(book, index, route = "replace", keepAudio = false) {
  const opening = currentBook !== book;
  if (!keepAudio) stopPlayback();
  setHomeVoiceNext();
  currentBook = book;
  pageIndex = index;
  const page = book.pages[index];
  const last = index === book.pages.length - 1;
  byId("shelf-view").hidden = true;
  byId("reader").hidden = false;
  byId("reader-title").textContent = book.title;
  byId("reader-sheet").classList.toggle("imported-book", book.imported === true);
  byId("delete-imported-book").hidden = !book.imported || (cloudTrial && !book.canDelete);
  byId("page-count").textContent = `${index + 1} / ${book.pages.length} 页`;
  byId("page-art").src = coverPath(book, index);
  byId("page-art").alt = page.alt;
  byId("page-text").textContent = page.text;
  byId("previous-page").disabled = index === 0;
  byId("next-label").textContent = last ? "读完了" : "下一页";

  if (opening) {
    pageSelect.replaceChildren(...book.pages.map((_, page) => new Option(`第 ${page + 1} 页`, page)));
  }
  pageSelect.value = String(index);

  if (route !== "none") {
    const url = `#${book.id}/${index + 1}`;
    if (route === "push") history.pushState(null, "", url);
    else history.replaceState(null, "", url);
  }
  applyVoice();
  if (opening) {
    byId("reader-title").focus({ preventScroll: true });
    if (selectedVoice()) void prepareVoice(book);
    else cancelPreparation();
  }
  window.scrollTo(0, 0);
}

function readRoute() {
  const [bookId, page] = location.hash.slice(1).split("/");
  const book = books.find((entry) => entry.id === bookId);
  const index = Number(page) - 1;
  if (book && Number.isInteger(index) && index >= 0 && index < book.pages.length) {
    if (currentBook?.id !== book.id || pageIndex !== index) showBook(book, index, "none");
  } else {
    showShelf({ updateLocation: false, focus: false });
  }
}

async function checkEngine() {
  try {
    const response = await fetch("/api/status", { cache: "no-store" });
    const status = response.ok ? await response.json() : {};
    engineState = status.voice ?? "unavailable";
    localNarration = status.narrationCache === true;
    cloudTrial = status.cloudTrial === true;
    bookImportAvailable = status.bookImport === true;
    if (cloudTrial) {
      byId("saved-voice-purpose").textContent = "用这段录音生成云端 AI 朗读。";
      byId("voice-privacy-note").textContent = "录音保存在此浏览器，并会发给阿里云百炼创建音色。服务器缓存生成的朗读，可在这里删除。";
      byId("voice-consent-text").textContent = "我是录音本人，我同意由阿里云百炼处理这段录音，创建音色并生成绘本朗读。";
      configureBookImportForCloud();
    }
    if (bookImportAvailable) {
      byId("hero-title").replaceChildren("把家里的绘本", document.createElement("br"), "读给孩子听");
      byId("hero-note").hidden = true;
      byId("hero-flow").hidden = false;
      byId("hero-upload").hidden = false;
      byId("hero-demo").hidden = false;
      byId("hero-record").classList.replace("primary", "outline");
      byId("open-book-import").hidden = false;
      const library = await fetch("/api/private-books").catch(() => null);
      if (library?.ok) {
        const remoteBooks = await library.json();
        const remoteIds = new Set(remoteBooks.map((book) => book.id));
        importedBooks = [...importedBooks.filter((book) => !remoteIds.has(book.id)), ...remoteBooks];
        renderShelf();
      }
    }
    if (isRecordingPreview()) {
      byId("saved-voice-purpose").textContent = "这段录音保存在当前浏览器。";
      byId("voice-privacy-note").textContent = "录音保存在当前浏览器，由你随时删除。绘本使用示例声音。";
      byId("voice-consent-text").textContent = "我是录音本人，我同意在这个浏览器保存这段声音。";
    }
    if (!window.isSecureContext && status.recordingUrl) {
      secureRecordingUrl = status.recordingUrl;
      byId("secure-recording-link").href = secureRecordingUrl;
    }
  } catch {
    engineState = "unavailable";
  }
  if (dialog.open) {
    refreshDialog();
    refreshRecordControls();
  }
}

async function playPage() {
  if (!currentBook || generation) return;
  if (!storyPlayer.paused) {
    storyPlayer.pause();
    return;
  }
  if (wholeBookPlayback) return playLoadedAudio(playbackKey);
  const voice = selectedVoice();
  const book = currentBook;
  const index = pageIndex;
  if (book.imported) {
    if (!book.pages[index].text) {
      setPlayStatus("这一页没有要朗读的文字。");
      return;
    }
    if (!voice) {
      setPlayThrough(false);
      if (!familyVoice || (cloudTrial && !familyVoice.cloudConsent)) openVoiceDialog();
      else setPlayStatus(engineState === "ready" ? "请在声音设置中切换到家人朗读。"
        : "语音引擎尚未就绪，请稍后重试。");
      return;
    }
  }
  const key = `${voice?.id ?? "demo"}:${book.id}:${index}`;
  setPlayStatus();
  if (playbackKey !== key) {
    let url = audioCache.get(key);
    if (!voice) url = `/demo/${book.id}-${index + 1}.wav`;
    if (!url) {
      const request = new AbortController();
      generation = request;
      setPlayerState("loading");
      setPlayStatus("正在准备这一页的朗读…");
      try {
        const payload = { book:book.id, page:index, voiceId:voice.id };
        const generate = (body) => fetch("/api/narrate", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
          signal: request.signal
        });
        let response = localNarration ? await generate(payload)
          : await generate({ ...payload, ...await voiceReference(voice) });
        if (response.status === 409) response = await generate({ ...payload, ...await voiceReference(voice) });
        if (!response.ok) {
          const detail = await response.json().catch(() => ({}));
          throw new Error(detail.error || "这页暂时无法生成，请再点一次播放。");
        }
        const audio = await response.blob();
        if (generation !== request) return;
        url = URL.createObjectURL(audio);
        audioCache.set(key, url);
        engineState = "ready";
        setPlayStatus();
      } catch (error) {
        if (generation !== request) return;
        setPlayerState("idle");
        setPlayStatus(error.name === "TypeError" ? "连接中断，请再点一次播放。" : error.message);
        return;
      } finally {
        if (generation === request) generation = null;
      }
    }
    storyPlayer.src = url;
    playbackKey = key;
  }
  await playLoadedAudio(key);
}

async function playLoadedAudio(key) {
  try {
    await storyPlayer.play();
    if (playbackKey === key) {
      setPlayerState("playing");
      setPlayStatus();
    }
  } catch (error) {
    if (playbackKey !== key) return;
    if (error.name === "NotAllowedError") {
      setPlayerState("paused");
      setPlayStatus("朗读已准备好，请点「继续播放」。");
      return;
    }
    if (wholeBookPlayback) stopPlayback();
    else playbackKey = null;
    setPlayerState("idle");
    setPlayStatus("这段音频无法播放，请再试一次。");
  }
}

async function playWholeBook() {
  const book = currentBook;
  if (!book) return;
  if (playThrough) {
    stopPlayback();
    return;
  }
  const voice = selectedVoice();
  if (book.imported && !voice) {
    if (!hasFamilyRecording()) openVoiceDialog();
    else setPlayStatus("请在声音设置中选择可用的家人声音，再播放全书。");
    return;
  }
  if (!book.pages.some((page) => page.text?.trim())) {
    setPlayStatus("这本书没有可朗读的文字。");
    return;
  }
  stopPlayback();
  setPlayThrough(true);
  setPlayerState("loading");
  setPlayStatus(voice ? "等所有书页的朗读准备好后，将播放整本音频。" : "正在准备整本音频…");
  const request = new AbortController();
  generation = request;
  const { signal } = request;
  try {
    if (voice) {
      const ready = await prepareVoice(book, { retry: true });
      if (signal.aborted) return;
      if (!ready?.total || ready.ready !== ready.total) throw new Error("还有书页没有准备好，请查看进度后重试。");
    }
    const url = `/api/narration/book/${book.id}${voice ? `?voice=${voice.id}` : ""}`;
    const response = await fetch(url, { cache: "no-store", signal });
    const manifest = await response.json();
    if (signal.aborted) return;
    if (!response.ok) throw new Error(manifest.error || "整本音频暂时无法播放，请重试。");
    const { chapters, audioUrl } = manifest;
    const page = chapters[0].page;
    wholeBookPlayback = { chapters, page };
    showBook(book, page, "replace", true);
    if (navigator.mediaSession && window.MediaMetadata) {
      navigator.mediaSession.metadata = new MediaMetadata({ title: book.title, artist: voice?.role ?? "一起读" });
    }
    storyPlayer.src = audioUrl;
    playbackKey = url;
    await playLoadedAudio(url);
  } catch (error) {
    if (signal.aborted) return;
    stopPlayback();
    setPlayStatus(error.name === "TypeError" ? "连接中断，请再点一次「播放全书」。" : error.message);
  } finally {
    if (generation === request) generation = null;
  }
}

function syncBookPage() {
  if (!wholeBookPlayback || document.hidden) return;
  const { chapters, page } = wholeBookPlayback;
  let index = chapters.length - 1;
  while (index > 0 && chapters[index].start > storyPlayer.currentTime) index--;
  const next = chapters[index].page;
  if (next === page) return;
  wholeBookPlayback.page = next;
  showBook(currentBook, next, "replace", true);
}

function goToPage(index) {
  if (!currentBook || index === pageIndex) return;
  if (!wholeBookPlayback) return showBook(currentBook, index);
  const chapter = wholeBookPlayback.chapters.find(({ page }) => page === index);
  if (chapter) {
    wholeBookPlayback.page = index;
    storyPlayer.currentTime = chapter.start;
  }
  showBook(currentBook, index, "replace", true);
}

function refreshDialog() {
  byId("saved-voice").hidden = !familyVoice;
  byId("saved-label").textContent = familyVoice ? `已保存${familyVoice.role}的声音` : "";
  byId("use-demo").hidden = !familyVoice || isRecordingPreview() || (cloudTrial && !familyVoice.cloudConsent);
  if (cloudTrial && familyVoice && !familyVoice.cloudConsent) {
    byId("saved-voice-purpose").textContent = "这段录音仅保存在浏览器。重新录制并授权后可用来生成朗读。";
  } else if (cloudTrial) {
    byId("saved-voice-purpose").textContent = "用这段录音生成云端 AI 朗读。";
  }
  byId("use-demo").textContent = preferFamily ? "切换到示例朗读" : `用${familyVoice?.role ?? "家人"}的声音朗读`;
}

function recordStatus(message, error = false) {
  const status = byId("record-status");
  status.textContent = message;
  status.dataset.error = String(error);
}

function refreshRecordControls() {
  const active = recorderPhase === "recording";
  const waiting = recorderPhase === "permission";
  const busy = ["stopping", "processing", "saving"].includes(recorderPhase);
  recordControl.disabled = (!canRecord && !secureRecordingUrl) || busy;
  recordControl.dataset.recording = String(active);
  byId("record-icon").setAttribute("href", active ? "#stop" : "#mic");
  byId("record-label").textContent = active ? "结束录音"
    : waiting ? "取消请求"
    : !canRecord && secureRecordingUrl ? "开启网页录音"
    : draft ? "重新录音" : "开始录音";
  fileControl.disabled = active || busy;
  const needsTranscript = draft?.imported && byId("transcript").value.trim().length < 4;
  const tooShort = cloudTrial && draft?.duration < 10;
  const consent = byId("consent").checked;
  const canSave = draft && recorderPhase === "idle" && !needsTranscript && !tooShort && consent;
  byId("save-voice").disabled = !canSave;
  byId("save-voice-hint").textContent = recorderPhase === "saving" ? "正在保存声音…"
    : active ? "念完后点「结束录音」，再保存。"
    : waiting ? "请先允许浏览器使用麦克风。"
    : busy ? "正在处理录音，请稍等。"
    : tooShort ? "请重新录一段至少 10 秒的声音。"
    : !draft ? "先录一段声音，录完后才能保存。"
    : needsTranscript ? "请填写这段录音里实际说的中文。"
    : !consent ? "请由录音本人勾选同意，再保存。" : "录音已准备好，可以保存。";
}

function clearDraft() {
  draft = null;
  samplePlayer.pause();
  samplePlayer.removeAttribute("src");
  samplePlayer.load();
  samplePlayer.hidden = true;
  if (draftUrl) URL.revokeObjectURL(draftUrl);
  draftUrl = null;
  fileControl.value = "";
  byId("transcript-field").hidden = true;
  byId("transcript").value = "";
}

function openVoiceDialog() {
  voiceDialogBookId = currentBook?.id ?? null;
  stopPlayback();
  clearDraft();
  byId("voice-role").value = familyVoice?.role ?? "奶奶";
  byId("consent").checked = false;
  refreshDialog();
  refreshRecordControls();
  byId("recording-setup").hidden = true;
  recordStatus(canRecord
    ? (cloudTrial ? "请录 10–20 秒。" : "建议录 6–20 秒。")
    : secureRecordingUrl ? "请打开 HTTPS 网页录音。"
    : "这个浏览器无法直接录音。请用 Chrome 或 Safari 打开本页，或导入录音。", !canRecord && !secureRecordingUrl);
  dialog.showModal();
}

function releaseMicrophone(stream) {
  for (const track of stream?.getTracks() ?? []) track.stop();
  if (microphone === stream) microphone = null;
}

function resetRecorder(message, error = false) {
  ++recorderSequence;
  clearInterval(recordingTimer);
  clearTimeout(recordingDeadline);
  const active = recording;
  recording = null;
  recorderPhase = "idle";
  if (active?.state === "recording") {
    try { active.stop(); } catch { /* The microphone is released below. */ }
  }
  releaseMicrophone(microphone);
  refreshRecordControls();
  if (message) recordStatus(message, error);
}

async function acceptSample(blob, imported, sequence) {
  clearTimeout(recordingDeadline);
  recorderPhase = "processing";
  recordingDeadline = window.setTimeout(() => {
    resetRecorder("这段录音处理时间太长，请重新录制或导入录音。", true);
  }, 15000);
  refreshRecordControls();
  recordStatus("正在准备录音…");
  try {
    const sample = await prepareSample(blob);
    if (sequence !== recorderSequence || !dialog.open) return;
    draft = { ...sample, imported };
    draftUrl = URL.createObjectURL(sample.blob);
    samplePlayer.src = draftUrl;
    samplePlayer.hidden = false;
    byId("transcript-field").hidden = !imported;
    if (imported) byId("transcript").value = sampleText;
    recordStatus(cloudTrial && sample.duration < 10 ? "请录满 10 秒后再保存。"
      : `已录好 ${Math.round(sample.duration)} 秒，可以先试听。`);
  } catch (error) {
    if (sequence === recorderSequence && dialog.open) recordStatus(error.message, true);
  } finally {
    if (sequence === recorderSequence) {
      clearTimeout(recordingDeadline);
      recorderPhase = "idle";
      refreshRecordControls();
    }
  }
}

function finishRecording() {
  if (recorderPhase !== "recording") return;
  clearInterval(recordingTimer);
  recorderPhase = "stopping";
  recordingDeadline = window.setTimeout(() => {
    resetRecorder("浏览器没有返回录音，请再录一次，或导入录音。", true);
  }, 8000);
  recordStatus("正在结束录音…");
  refreshRecordControls();
  try {
    if (recording.state === "recording") recording.stop();
  } catch {
    resetRecorder("没能结束这段录音，请再录一次。", true);
  }
}

function startMicrophoneRecorder(stream, handlers) {
  const types = ["audio/webm;codecs=opus", "audio/mp4", "audio/ogg;codecs=opus"];
  let error;
  for (const mimeType of [null, ...types.filter((type) => MediaRecorder.isTypeSupported?.(type))]) {
    try {
      const recorder = new MediaRecorder(stream, mimeType ? { mimeType } : undefined);
      Object.assign(recorder, handlers);
      recorder.start();
      return recorder;
    } catch (failure) {
      error = failure;
    }
  }
  throw error;
}

async function recordOrStop() {
  if (recorderPhase === "recording") {
    finishRecording();
    return;
  }
  if (recorderPhase === "permission") {
    resetRecorder("已取消麦克风请求，可以重新录音或导入录音。");
    return;
  }
  if (recorderPhase !== "idle") return;
  if (!canRecord) {
    if (secureRecordingUrl) {
      byId("recording-setup").hidden = false;
      byId("secure-recording-link").focus();
    }
    return;
  }
  const sequence = ++recorderSequence;
  let stream;
  const chunks = [];
  clearDraft();
  recorderPhase = "permission";
  recordStatus("正在等待麦克风权限。如果浏览器弹出提示，请点「允许」。");
  recordingDeadline = window.setTimeout(() => {
    resetRecorder("没收到麦克风授权。请检查浏览器的麦克风权限，再点「开始录音」；也可以用 Chrome 打开本页。", true);
  }, 15000);
  refreshRecordControls();
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
    if (sequence !== recorderSequence || !dialog.open) {
      releaseMicrophone(stream);
      return;
    }
    clearTimeout(recordingDeadline);
    microphone = stream;
    const recorder = startMicrophoneRecorder(stream, {
      ondataavailable(event) { if (event.data.size) chunks.push(event.data); },
      onstop() {
        releaseMicrophone(stream);
        if (sequence !== recorderSequence) return;
        clearInterval(recordingTimer);
        recording = null;
        if (!chunks.length) {
          resetRecorder("这次没有录到声音，请检查麦克风后重试。", true);
          return;
        }
        void acceptSample(new Blob(chunks, { type: recorder.mimeType || chunks[0].type }), false, sequence);
      },
      onerror() {
        if (sequence === recorderSequence) resetRecorder("录音中断，请再点一次「开始录音」。", true);
      }
    });
    recording = recorder;
    recorderPhase = "recording";
    refreshRecordControls();
    const started = performance.now();
    const update = () => {
      const seconds = Math.floor((performance.now() - started) / 1000);
      recordStatus(`正在录音  0:${String(seconds).padStart(2, "0")}`);
      if (seconds >= 30) finishRecording();
    };
    update();
    recordingTimer = window.setInterval(update, 200);
  } catch (error) {
    if (sequence !== recorderSequence) return;
    resetRecorder(error.name === "NotAllowedError"
      ? "麦克风权限被拒绝。请在浏览器的网站设置中允许麦克风，再试一次。"
      : "麦克风暂时无法使用。请关闭其他正在录音的应用，或用 Chrome、Safari 打开本页。", true);
  }
}

dialog.addEventListener("close", () => {
  resetRecorder();
  clearDraft();
  applyVoice();
});

fileControl.addEventListener("change", (event) => {
  const file = event.target.files[0];
  if (!file) return;
  if (recorderPhase === "permission") resetRecorder();
  clearDraft();
  void acceptSample(file, true, ++recorderSequence);
});

byId("save-voice").addEventListener("click", async () => {
  if (byId("save-voice").disabled || !draft) return;
  const sequence = recorderSequence;
  const originBookId = voiceDialogBookId;
  const transcript = draft.imported ? byId("transcript").value.trim() : sampleText;
  const voice = {
    id: newVoiceId(),
    role: byId("voice-role").value,
    blob: draft.blob,
    transcript,
    cloudConsent: cloudTrial && byId("consent").checked
  };
  recorderPhase = "saving";
  refreshRecordControls();
  let persisted = true;
  try {
    await storeVoice(voice);
  } catch {
    persisted = false;
  }
  stopPlayback();
  clearAudioCache();
  const previous = familyVoice;
  cancelPreparation();
  familyVoice = voice;
  preferFamily = true;
  const savedFromOpenDialog = dialog.open && sequence === recorderSequence;
  if (savedFromOpenDialog) dialog.close();
  else if (dialog.open) refreshDialog();
  applyVoice();
  const savedMessage = persisted ? "声音已保存" : "声音已保存到本次会话";
  setToast(persisted ? `已保存${voice.role}的声音` : savedMessage);
  if (savedFromOpenDialog && (currentBook?.id ?? null) === originBookId) {
    if (currentBook && (!currentBook.imported || selectedVoice())) {
      setPlayStatus(`${savedMessage}。点「播放全书」开始朗读。`);
      byId("play-book").focus({ preventScroll: true });
    } else if (!currentBook && bookImportAvailable) {
      setHomeVoiceNext(`${savedMessage}。下一步，点「上传绘本」。`);
      byId("hero-upload").focus();
    }
  }
  void forgetCachedVoice(previous).catch(() => setToast("新声音已保存。旧声音的朗读缓存暂未清除。"));
  void prepareVoice();
});

byId("remove-voice").addEventListener("click", async () => {
  if (!familyVoice || !window.confirm(cloudTrial ? "删除录音、百炼音色和已生成的朗读？" : "删除录音和 Mac 上已生成的朗读？")) return;
  cancelPreparation();
  try {
    await forgetCachedVoice(familyVoice);
    await storeVoice(null);
  } catch {
    recordStatus("无法删除保存的录音，请重试。", true);
    return;
  }
  stopPlayback();
  clearAudioCache();
  familyVoice = null;
  setHomeVoiceNext();
  refreshDialog();
  applyVoice();
});

byId("use-demo").addEventListener("click", () => {
  preferFamily = !preferFamily;
  stopPlayback();
  dialog.close();
});

for (const id of ["voice-nav", "hero-record", "voice-choice", "reader-record"]) {
  byId(id).addEventListener("click", openVoiceDialog);
}
byId("hero-demo").addEventListener("click", () => {
  if (!demoBooks.length) return;
  showBook(demoBooks[0], 0, "push");
  void playPage();
});
for (const id of ["hero-upload", "open-book-import"]) {
  byId(id).addEventListener("click", () => setHomeVoiceNext());
}
byId("close-voice").addEventListener("click", () => dialog.close());
byId("start-record").addEventListener("click", recordOrStop);
byId("consent").addEventListener("change", refreshRecordControls);
byId("transcript").addEventListener("input", refreshRecordControls);
byId("play-page").addEventListener("click", playPage);
byId("play-book").addEventListener("click", playWholeBook);
pageSelect.addEventListener("change", () => {
  goToPage(Number(pageSelect.value));
});
const configureBookImportForCloud = initBookImport((book) => {
  importedBooks.unshift(book);
  renderShelf();
  if (hasFamilyRecording()) preferFamily = true;
  showBook(book, 0, "push");
  setToast("绘本已保存到书架。");
});
byId("delete-imported-book").addEventListener("click", async () => {
  const book = currentBook;
  if (!book?.imported || (cloudTrial && !book.canDelete) || !window.confirm(`从书架删除《${book.title}》？`)) return;
  try {
    const response = await fetch(`/api/private-books/${book.id}`, { method: "DELETE" });
    if (!response.ok) throw new Error("删除失败");
    importedBooks = importedBooks.filter((entry) => entry.id !== book.id);
    if (currentBook === book) showShelf({ focus: false });
    clearAudioCache();
    renderShelf();
    void prepareVoice();
  } catch {
    setToast("暂时无法删除这本绘本，请重试。");
  }
});
byId("back-to-shelf").addEventListener("click", () => showShelf());
byId("home-link").addEventListener("click", (event) => {
  event.preventDefault();
  showShelf();
  window.scrollTo(0, 0);
});
byId("previous-page").addEventListener("click", () => {
  if (currentBook && pageIndex > 0) goToPage(pageIndex - 1);
});
byId("next-page").addEventListener("click", () => {
  if (!currentBook) return;
  if (pageIndex + 1 === currentBook.pages.length) showShelf();
  else goToPage(pageIndex + 1);
});
storyPlayer.addEventListener("pause", () => {
  if (playbackKey && storyPlayer.paused && !storyPlayer.ended) setPlayerState("paused");
});
storyPlayer.addEventListener("playing", () => {
  if (playbackKey) setPlayerState("playing");
});
storyPlayer.addEventListener("error", () => {
  if (!wholeBookPlayback || !storyPlayer.error) return;
  stopPlayback();
  setPlayStatus("整本音频播放中断，请再点一次「播放全书」。");
});
storyPlayer.addEventListener("ended", () => {
  if (!currentBook || !playbackKey || !storyPlayer.ended) return;
  if (wholeBookPlayback) {
    const last = wholeBookPlayback.chapters.at(-1).page;
    if (pageIndex !== last) showBook(currentBook, last, "replace", true);
    stopPlayback();
    setPlayStatus("整本绘本已播放完毕。");
  } else setPlayerState("ended");
});
storyPlayer.addEventListener("timeupdate", syncBookPage);
document.addEventListener("visibilitychange", syncBookPage);
window.addEventListener("popstate", readRoute);

const loadBooks = fetch("/books.json").then(async (response) => {
  if (!response.ok) throw new Error("Books could not be loaded");
  demoBooks = await response.json();
  byId("hero-demo").disabled = !demoBooks.length;
  renderShelf();
}).catch(() => { byId("shelf-error").hidden = false; });

await Promise.allSettled([
  loadBooks,
  checkEngine(),
  readVoice().then(async (savedVoice) => {
    if (savedVoice && !/^[a-f0-9]{32}$/.test(savedVoice.id)) {
      savedVoice.id = newVoiceId();
      await storeVoice(savedVoice).catch(() => {});
    }
    familyVoice = savedVoice;
  })
]);
readRoute();
applyVoice();
void prepareVoice();
if (location.hash === "#record" && canRecord) {
  history.replaceState(null, "", location.pathname);
  openVoiceDialog();
}
