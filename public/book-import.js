const byId = (id) => document.getElementById(id);
const maxPages = 24;

async function resizePhoto(file) {
  const url = URL.createObjectURL(file);
  try {
    const image = new Image();
    image.src = url;
    await image.decode();
    const scale = Math.min(1, 1500 / Math.max(image.naturalWidth, image.naturalHeight));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
    canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
    const context = canvas.getContext("2d", { alpha: false });
    context.fillStyle = "#fff";
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.drawImage(image, 0, 0, canvas.width, canvas.height);
    const jpeg = await new Promise((resolve) => canvas.toBlob(resolve, "image/jpeg", 0.72));
    if (!jpeg || jpeg.size > 780_000) throw new Error();
    return jpeg;
  } catch {
    throw new Error("无法准备这张照片，请改用较清晰的 JPG 或 PNG。");
  } finally {
    URL.revokeObjectURL(url);
  }
}

async function request(url, options) {
  const response = await fetch(url, options);
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(result.error || "操作没有完成，请重试。");
  return result;
}

export function initBookImport(onSaved) {
  const dialog = byId("book-import-dialog");
  const files = byId("import-book-files");
  const picker = byId("import-book-picker");
  const pickerLabel = byId("import-book-file-label");
  const title = byId("import-book-title");
  const titleField = byId("import-title-field");
  const text = byId("import-page-text");
  const status = byId("import-book-status");
  const save = byId("save-import-book");
  let pages = [];
  let index = 0;
  let busy = false;
  let cloud = false;

  function show() {
    const page = pages[index];
    byId("import-page-review").hidden = !page;
    titleField.hidden = !page;
    title.disabled = busy;
    save.hidden = !page;
    picker.classList.toggle("primary", !page);
    picker.classList.toggle("outline", Boolean(page));
    pickerLabel.textContent = page ? "继续添加书页" : cloud ? "选书页照片" : "选照片或 PDF";
    files.disabled = busy || pages.length >= maxPages;
    save.disabled = busy || !pages.length || !title.value.trim();
    byId("close-book-import").disabled = busy;
    if (!page) {
      byId("import-page-image").removeAttribute("src");
      text.value = "";
      return;
    }
    byId("import-page-image").src = "data:image/jpeg;base64," + page.image;
    byId("import-page-number").textContent = (index + 1) + " / " + pages.length + " 页";
    text.value = page.text;
    byId("import-back").disabled = busy || index === 0;
    byId("import-next").disabled = busy || index === pages.length - 1;
    byId("import-move-back").disabled = busy || index === 0;
    byId("import-move-next").disabled = busy || index === pages.length - 1;
    byId("import-remove-page").disabled = busy;
    text.disabled = busy;
  }

  function movePage(offset) {
    const target = index + offset;
    if (target < 0 || target >= pages.length) return;
    [pages[index], pages[target]] = [pages[target], pages[index]];
    index = target;
    show();
  }

  function openImport() {
    pages = [];
    index = 0;
    files.value = "";
    title.value = "";
    status.textContent = "";
    show();
    dialog.showModal();
  }
  byId("hero-upload").addEventListener("click", openImport);
  byId("open-book-import").addEventListener("click", openImport);
  byId("close-book-import").addEventListener("click", () => dialog.close());
  dialog.addEventListener("cancel", (event) => { if (busy) event.preventDefault(); });
  title.addEventListener("input", () => { save.disabled = busy || !pages.length || !title.value.trim(); });
  text.addEventListener("input", () => { if (pages[index]) pages[index].text = text.value; });
  byId("import-back").addEventListener("click", () => { if (index > 0) { index--; show(); } });
  byId("import-next").addEventListener("click", () => { if (index + 1 < pages.length) { index++; show(); } });
  byId("import-move-back").addEventListener("click", () => movePage(-1));
  byId("import-move-next").addEventListener("click", () => movePage(1));
  byId("import-remove-page").addEventListener("click", () => {
    pages.splice(index, 1);
    index = Math.max(0, Math.min(index, pages.length - 1));
    show();
  });

  files.addEventListener("change", async () => {
    const chosen = Array.from(files.files);
    files.value = "";
    if (!chosen.length || busy) return;
    busy = true;
    show();
    const first = pages.length;
    try {
      for (const [position, file] of chosen.entries()) {
        if (file.size > 28_000_000) throw new Error("这个文件超过 28 MB，请分开导入。");
        if (pages.length >= maxPages) throw new Error("已达到 24 页的导入上限。");
        const pdf = file.type === "application/pdf" || /\.pdf$/i.test(file.name);
        if (cloud && pdf) throw new Error("公网试用先支持书页照片，请选择 JPG 或 PNG。");
        status.textContent = "正在识别第 " + (position + 1) + " 个文件，共 " + chosen.length + " 个…";
        const result = await request("/api/private-books/scan?format=" + (pdf ? "pdf" : "image"), {
          method: "POST",
          body: cloud ? await resizePhoto(file) : file
        });
        if (pages.length + result.pages.length > maxPages) throw new Error("每本书最多导入 24 页。");
        pages.push(...result.pages);
        if (pdf && !title.value.trim()) title.value = file.name.replace(/\.pdf$/i, "").slice(0, 100);
      }
      status.textContent = "已识别 " + pages.length + " 页。填好书名，再核对英文和页序。";
    } catch (error) {
      status.textContent = error.message;
    } finally {
      if (pages.length > first) index = first;
      busy = false;
      show();
    }
  });

  save.addEventListener("click", async () => {
    if (busy || save.disabled) return;
    busy = true;
    show();
    status.textContent = "正在保存到书架…";
    try {
      const book = await request("/api/private-books", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ title: title.value.trim(), pages })
      });
      dialog.close();
      pages = [];
      show();
      onSaved(book);
    } catch (error) {
      status.textContent = error.message;
    } finally {
      busy = false;
      show();
    }
  });

  return () => {
    cloud = true;
    files.accept = "image/jpeg,image/png,image/webp";
    byId("import-book-intro").textContent = "先选照片，一页也可以。照片会交给 Gemini 提取英文，保存后的绘本对所有访客可见。";
    save.textContent = "保存到公共书架";
    show();
  };
}
