// Draws a PDF's pages as canvases with PDF.js. Phone browsers can't show a PDF
// inside an <iframe> (Android shows nothing, iOS only the first page), so the
// media viewer uses this there. PDF.js is loaded only when a PDF is opened.
// The legacy build supports older mobile Safari.
import workerUrl from "pdfjs-dist/legacy/build/pdf.worker.min.mjs?url";

let pdfjsPromise = null;

function loadPdfjs() {
  if (!pdfjsPromise) {
    pdfjsPromise = import("pdfjs-dist/legacy/build/pdf.min.mjs").then((pdfjs) => {
      pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;
      return pdfjs;
    });
  }
  return pdfjsPromise;
}

// Renders every page of `url` into `container`, one canvas per page, sized to the
// container's width. Pages are drawn as they scroll near view. Stops quietly if
// `container` is removed (the viewer was closed or moved to another item).
export async function renderPdfPages(container, url) {
  const pdfjs = await loadPdfjs();
  const pdf = await pdfjs.getDocument({ url }).promise;
  if (!container.isConnected) {
    pdf.destroy();
    return;
  }

  const width = container.clientWidth || 320;
  const scaleOut = Math.min(window.devicePixelRatio || 1, 2);
  const pending = new Map();

  const drawPage = async (canvas) => {
    const page = await pdf.getPage(Number(canvas.dataset.page));
    const viewport = page.getViewport({ scale: (width / page.getViewport({ scale: 1 }).width) * scaleOut });
    canvas.width = Math.floor(viewport.width);
    canvas.height = Math.floor(viewport.height);
    await page.render({ canvasContext: canvas.getContext("2d"), viewport }).promise;
    canvas.classList.add("is-drawn");
  };

  const observer = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting || pending.has(entry.target)) continue;
        observer.unobserve(entry.target);
        pending.set(entry.target, drawPage(entry.target).catch(() => {}));
      }
    },
    { root: container, rootMargin: "800px 0px" },
  );

  // Placeholder canvases keep each page's height so scrolling is steady before pages draw.
  const first = await pdf.getPage(1);
  const ratio = first.getViewport({ scale: 1 }).height / first.getViewport({ scale: 1 }).width;
  for (let n = 1; n <= pdf.numPages; n++) {
    const canvas = document.createElement("canvas");
    canvas.className = "media-viewer-pdf-page";
    canvas.dataset.page = String(n);
    canvas.style.aspectRatio = `1 / ${ratio}`;
    canvas.setAttribute("aria-label", `Page ${n} of ${pdf.numPages}`);
    canvas.setAttribute("role", "img");
    container.appendChild(canvas);
    observer.observe(canvas);
  }

  // Release PDF.js memory once the viewer drops this container.
  const watch = new MutationObserver(() => {
    if (container.isConnected) return;
    watch.disconnect();
    observer.disconnect();
    pdf.destroy();
  });
  watch.observe(document.body, { childList: true, subtree: true });
}
