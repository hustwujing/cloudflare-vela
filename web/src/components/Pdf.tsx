import { useEffect, useRef, useState } from "react";
import { getDocument, GlobalWorkerOptions, type PDFDocumentProxy } from "pdfjs-dist";
import worker from "pdfjs-dist/build/pdf.worker.min.mjs?url";

GlobalWorkerOptions.workerSrc = worker;

// Render pixels only. No interactive forms, scripts, links or external assets.
export function Pdf({ data, fail }: { data: Uint8Array<ArrayBuffer>; fail: () => void }) {
  const ref = useRef<HTMLCanvasElement>(null);
  const [pdf, setPdf] = useState<PDFDocumentProxy>();
  const [page, setPage] = useState(1);
  useEffect(() => {
    let closed = false;
    const task = getDocument({
      data: data.slice(),
      useWorkerFetch: false,
      useWasm: false,
      maxImageSize: 8388608,
      canvasMaxAreaInBytes: 16777216,
      enableXfa: false,
      disableFontFace: true,
      useSystemFonts: true,
      verbosity: 0,
    });
    const timeout = setTimeout(fail, 15000);
    void task.promise
      .then((doc) => {
        if (!closed) setPdf(doc);
      })
      .catch(() => {
        if (!closed) fail();
      })
      .finally(() => clearTimeout(timeout));
    return () => {
      closed = true;
      clearTimeout(timeout);
      void task.destroy();
    };
  }, [data, fail]);
  useEffect(() => {
    if (!pdf) return;
    let closed = false;
    let cancel = () => {};
    const timeout = setTimeout(fail, 15000);
    void pdf
      .getPage(page)
      .then(async (p) => {
        if (closed) return;
        const { width, height } = p.getViewport({ scale: 1 });
        const viewport = p.getViewport({ scale: Math.min(1500 / width, 1800 / height) });
        const canvas = ref.current!;
        canvas.width = viewport.width;
        canvas.height = viewport.height;
        const render = p.render({ canvas, viewport });
        cancel = () => render.cancel();
        await render.promise;
        p.cleanup();
      })
      .catch(() => {
        if (!closed) fail();
      })
      .finally(() => clearTimeout(timeout));
    return () => {
      closed = true;
      cancel();
      clearTimeout(timeout);
    };
  }, [pdf, page, fail]);
  return (
    <>
      <canvas ref={ref} aria-label={"第 " + page + " 页"} />
      {pdf && (
        <div className="pdf-nav">
          <button type="button" disabled={page === 1} onClick={() => setPage(page - 1)}>
            上一页
          </button>
          {page} / {pdf.numPages}
          <button type="button" disabled={page === pdf.numPages} onClick={() => setPage(page + 1)}>
            下一页
          </button>
        </div>
      )}
    </>
  );
}
