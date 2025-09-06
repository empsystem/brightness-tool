import React, { useEffect, useRef, useState } from "react";
import { Upload, Sun, Download, Trash2, Eraser } from "lucide-react";
import JSZip from "jszip";
import { saveAs } from "file-saver";

const LIMITS = {
  MAX_FILES: 50,      // 枚数上限
  MAX_FILE_MB: 20,    // 1ファイル上限
  MAX_BATCH_MB: 200,  // 一括の合計上限
};
const toMB = (b) => b / 1024 / 1024;

// ============================================
// 明るさ・コントラスト一括調整ツール (React + Tailwind)
// レイアウト: 薄い青系の全画面背景 + 1カラム（PCでも1カラム）
// ヘッダー: スクロール追従（sticky）なメニューバー
// テキスト色: 白背景上は濃いテキストで可読性を確保
// ============================================

function bytesFmt(n) {
  if (n == null) return "";
  const u = ["B", "KB", "MB", "GB"]; let i = 0; let x = n;
  while (x >= 1024 && i < u.length - 1) { x /= 1024; i++; }
  return `${x.toFixed(x < 10 && i > 0 ? 1 : 0)} ${u[i]}`;
}
function clamp255(v){ return v < 0 ? 0 : (v > 255 ? 255 : v); }

// ---------- Worker ----------
function makeWorker() {
  const code = `
self.onmessage = async (e) => {
  const { id, bitmap, brightness, contrast } = e.data;
  try {
    const w = bitmap.width; const h = bitmap.height;
    if (typeof OffscreenCanvas === 'undefined') {
      self.postMessage({ id, ok: false, error: 'OffscreenCanvas not supported' });
      try { bitmap.close && bitmap.close(); } catch(_) {}
      return;
    }
    const oc = new OffscreenCanvas(w, h);
    const ctx = oc.getContext('2d');

    var usedFilter = false;
    try {
      if (typeof ctx.filter === 'string') {
        ctx.filter = 'brightness(' + brightness + ') contrast(' + contrast + ')';
        ctx.drawImage(bitmap, 0, 0, w, h);
        usedFilter = true;
      }
    } catch(_) {}

    if (!usedFilter) {
      ctx.drawImage(bitmap, 0, 0, w, h);
      try {
        const img = ctx.getImageData(0, 0, w, h);
        const d = img.data;
        const fB = Math.max(0, Math.min(3, brightness || 1));
        const fC = Math.max(0, Math.min(3, contrast   || 1));
        for (let i = 0; i < d.length; i += 4) {
          let r = d[i]   * fB;
          let g = d[i+1] * fB;
          let b = d[i+2] * fB;
          r = (r - 128) * fC + 128;
          g = (g - 128) * fC + 128;
          b = (b - 128) * fC + 128;
          d[i]   = r < 0 ? 0 : (r > 255 ? 255 : r);
          d[i+1] = g < 0 ? 0 : (g > 255 ? 255 : g);
          d[i+2] = b < 0 ? 0 : (b > 255 ? 255 : b);
        }
        ctx.putImageData(img, 0, 0);
      } catch(_) {}
    }

    const blob = await oc.convertToBlob({ type: 'image/png' });
    self.postMessage({ id, ok: true, blob }, [blob]);
  } catch (err) {
    self.postMessage({ id, ok: false, error: err ? (err.message || String(err)) : 'error' });
  } finally {
    try { bitmap.close && bitmap.close(); } catch(_) {}
  }
};
  `;
  const blob = new Blob([code], { type: "application/javascript" });
  const url = URL.createObjectURL(blob);
  const worker = new Worker(url);
  URL.revokeObjectURL(url);
  return worker;
}

// ---------- Bitmap 読み込み ----------
async function createBitmapFromFile(file) {
  if (typeof createImageBitmap === "function") {
    try { return await createImageBitmap(file, { imageOrientation: "from-image" }); } catch (_) {}
  }
  const img = document.createElement("img");
  img.decoding = "async";
  img.src = URL.createObjectURL(file);
  await img.decode();
  const canvas = document.createElement("canvas");
  canvas.width = img.naturalWidth; canvas.height = img.naturalHeight;
  const ctx = canvas.getContext("2d");
  ctx.drawImage(img, 0, 0);
  const bitmap = await createImageBitmap(canvas);
  URL.revokeObjectURL(img.src);
  return bitmap;
}

export default function App() {
  const [items, setItems] = useState([]); // {id,file,name,type,size,url,processedUrl,status,error,overrideB,overrideC}
  const itemsRef = useRef(items);
  useEffect(() => { itemsRef.current = items; }, [items]);

  const [masterB, setMasterB] = useState(1.0); // 明るさ（全体）
  const [masterC, setMasterC] = useState(1.0); // コントラスト（全体）
  const [notices, setNotices] = useState([]); // string[] エラー/警告文を表示
  const workerRef = useRef(null);

  useEffect(() => { workerRef.current = makeWorker(); return () => workerRef.current?.terminate(); }, []);

  const onFiles = (files) => {
    const list = Array.from(files).filter((f) => f.type?.startsWith("image/"));
  
    // 既存キューの状況
    const current = itemsRef.current;
    const currentCount = current.length;
    const currentBytes = current.reduce((s, x) => s + (x.size || 0), 0);
  
    const accepted = [];
    const rejected = [];
  
    for (const f of list) {
      const nextCount = currentCount + accepted.length + 1;
      const nextBytes = currentBytes + accepted.reduce((s, x) => s + (x.size || 0), 0) + f.size;
  
      if (toMB(f.size) > LIMITS.MAX_FILE_MB) {
        rejected.push(`${f.name}: ${LIMITS.MAX_FILE_MB}MB超（${toMB(f.size).toFixed(1)}MB）`);
        continue;
      }
      if (nextCount > LIMITS.MAX_FILES) {
        rejected.push(`${f.name}: 枚数上限 ${LIMITS.MAX_FILES} を超過`);
        continue;
      }
      if (toMB(nextBytes) > LIMITS.MAX_BATCH_MB) {
        rejected.push(`${f.name}: 合計 ${LIMITS.MAX_BATCH_MB}MB を超えるためスキップ`);
        continue;
      }
      accepted.push(f);
    }
  
    if (rejected.length) {
      setNotices((prev) => [
        ...prev,
        `追加できなかったファイル：${rejected.join(" / ")}`
      ]);
    }
  
    if (!accepted.length) return;
  
    const mapped = accepted.map((f, i) => ({
      id: `${Date.now()}-${i}-${Math.random().toString(36).slice(2, 8)}`,
      file: f,
      name: f.name,
      type: f.type || "image/png",
      size: f.size,
      url: URL.createObjectURL(f),
      processedUrl: null,
      status: "queued",
      error: null,
      overrideB: masterB,
      overrideC: masterC,
    }));
  
    setItems((prev) => [...prev, ...mapped]);
    reprocessMany(mapped.map((m) => m.id));
  };
  

  const onDrop = (e) => { e.preventDefault(); e.stopPropagation(); const files = e.dataTransfer?.files; if (files?.length) onFiles(files); };
  const onBrowse = (e) => { const files = e.target.files; if (files?.length) onFiles(files); e.target.value = ""; };

  const processOnMain = async (file, brightness, contrast) => {
    const bitmap = await createBitmapFromFile(file);
    const w = bitmap.width, h = bitmap.height;
    const canvas = document.createElement("canvas");
    canvas.width = w; canvas.height = h;
    const ctx = canvas.getContext("2d");

    let usedFilter = false;
    try {
      if (typeof ctx.filter === "string") {
        ctx.filter = "brightness(" + brightness + ") contrast(" + contrast + ")";
        ctx.drawImage(bitmap, 0, 0, w, h);
        usedFilter = true;
      }
    } catch (_) {}

    if (!usedFilter) {
      ctx.drawImage(bitmap, 0, 0, w, h);
      try {
        const img = ctx.getImageData(0, 0, w, h);
        const d = img.data;
        const fB = Math.max(0, Math.min(3, brightness || 1));
        const fC = Math.max(0, Math.min(3, contrast   || 1));
        for (let i = 0; i < d.length; i += 4) {
          let r = d[i]   * fB;
          let g = d[i+1] * fB;
          let b = d[i+2] * fB;
          r = (r - 128) * fC + 128;
          g = (g - 128) * fC + 128;
          b = (b - 128) * fC + 128;
          d[i]   = r < 0 ? 0 : (r > 255 ? 255 : r);
          d[i+1] = g < 0 ? 0 : (g > 255 ? 255 : g);
          d[i+2] = b < 0 ? 0 : (b > 255 ? 255 : b);
        }
        ctx.putImageData(img, 0, 0);
      } catch (_) {}
    }

    const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/png"));
    try { bitmap.close && bitmap.close(); } catch (_) {}
    return blob;
  };

  const processOne = async (id) => {
    const it = itemsRef.current.find((x) => x.id === id);
    if (!it) return;
    const b = Math.max(0, Math.min(3, typeof it.overrideB === 'number' ? it.overrideB : masterB));
    const c = Math.max(0, Math.min(3, typeof it.overrideC === 'number' ? it.overrideC : masterC));

    let blob = null;
    if (typeof OffscreenCanvas !== "undefined") {
      try {
        const bitmap = await createBitmapFromFile(it.file);
        blob = await new Promise((resolve, reject) => {
          const handle = (e) => {
            const data = e.data; if (!data || data.id !== id) return;
            workerRef.current?.removeEventListener("message", handle);
            data.ok ? resolve(data.blob) : reject(new Error(data.error || "worker failed"));
          };
          workerRef.current?.addEventListener("message", handle);
          workerRef.current?.postMessage({ id, bitmap, brightness: b, contrast: c }, [bitmap]);
        });
      } catch (_) {
        blob = await processOnMain(it.file, b, c);
      }
    } else {
      blob = await processOnMain(it.file, b, c);
    }

    if (!blob) return;
    const url = URL.createObjectURL(blob);
    setItems((prev) => prev.map((x) => {
      if (x.id !== id) return x;
      if (x.processedUrl && x.processedUrl !== url) URL.revokeObjectURL(x.processedUrl);
      return { ...x, processedUrl: url, status: "done", error: null };
    }));
  };

  const reprocessMany = async (ids) => {
    for (const id of ids) {
      setItems((prev) => prev.map((x) => x.id === id ? { ...x, status: "processing", error: null } : x));
      await processOne(id);
    }
  };

  useEffect(() => {
    if (items.length === 0) return;
    setItems((prev) => prev.map((x) => ({ ...x, overrideB: masterB })));
    const ids = items.map((x) => x.id); reprocessMany(ids);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [masterB]);
  useEffect(() => {
    if (items.length === 0) return;
    setItems((prev) => prev.map((x) => ({ ...x, overrideC: masterC })));
    const ids = items.map((x) => x.id); reprocessMany(ids);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [masterC]);

  const onChangeItemBrightness = (id, valuePercent) => {
    const value = Math.max(0, Math.min(300, valuePercent)) / 100;
    setItems((prev) => prev.map((x) => x.id === id ? { ...x, overrideB: value } : x));
    processOne(id);
  };
  const onChangeItemContrast = (id, valuePercent) => {
    const value = Math.max(0, Math.min(300, valuePercent)) / 100;
    setItems((prev) => prev.map((x) => x.id === id ? { ...x, overrideC: value } : x));
    processOne(id);
  };

  const resetOne = (id) => { setItems((prev) => prev.map((x) => x.id === id ? { ...x, overrideB: masterB, overrideC: masterC } : x)); processOne(id); };
  const resetAll = () => { setMasterB(1.0); setMasterC(1.0); };
  const removeAll = () => { setItems((prev) => { prev.forEach((it) => { try { it.url && URL.revokeObjectURL(it.url); } catch(_) {} try { it.processedUrl && URL.revokeObjectURL(it.processedUrl); } catch(_) {} }); return []; }); };

  const downloadOne = async (it) => { const res = await fetch(it.processedUrl || it.url); const blob = await res.blob(); const base = it.name.replace(/\.[^.]+$/, ""); saveAs(blob, `${base}_adjusted.png`); };
  const downloadAllZip = async () => { const zip = new JSZip(); await Promise.all(items.map(async (it, idx) => { const res = await fetch(it.processedUrl || it.url); const blob = await res.blob(); const base = it.name.replace(/\.[^.]+$/, ""); zip.file(`${String(idx+1).padStart(3,'0')}_${base}_adjusted.png`, blob); })); const blob = await zip.generateAsync({ type: 'blob', compression: 'DEFLATE' }); saveAs(blob, `adjust_batch_${new Date().toISOString().replace(/[:.]/g,'-')}.zip`); };

  return (
    <div className="relative min-h-screen w-full">  
      {/* ヘッダー：全幅 + スクロール追従 */}
      <header className="sticky top-0 z-30 w-full bg-white/90 backdrop-blur border-b shadow-sm">
        {/* ヘッダーの中身だけ中央寄せ＆広めの最大幅 */}
        <div className="mx-auto max-w-[1440px] 2xl:max-w-[1600px] px-6 py-4 flex items-center gap-3">
          <div className="flex items-center gap-2 text-slate-700">
            <Sun className="w-6 h-6" />
            <h1 className="text-lg sm:text-xl font-semibold">明るさ・コントラスト一括調整ツール</h1>
          </div>
          <div className="ml-auto flex items-center gap-2">
            <button onClick={resetAll} className="inline-flex items-center gap-2 px-3 py-2 rounded-xl border bg-white text-slate-700 shadow-sm">
              <Eraser className="w-4 h-4" /> 全体リセット
            </button>
            <button onClick={removeAll} className="inline-flex items-center gap-2 px-3 py-2 rounded-xl border bg-white text-slate-700 shadow-sm">
              <Trash2 className="w-4 h-4" /> 画像の全削除
            </button>
            <button
              onClick={downloadAllZip}
              disabled={items.length === 0}
              className="inline-flex items-center gap-2 bg-slate-900 text-white px-3 py-2 rounded-xl disabled:opacity-40 shadow-sm"
            >
              <Download className="w-4 h-4" /> ZIP一括保存
            </button>
          </div>
        </div>
      </header>
  
      {/* メイン：中央寄せ（広め） */}
      <main className="mx-auto max-w-[1440px] 2xl:max-w-[1600px] px-6 py-8 space-y-6">
        {/* Global Controls */}
        <section className="grid grid-cols-1 gap-4">
          <div className="bg-white rounded-2xl shadow p-5 text-slate-800">
            <div className="flex items-center justify-between">
              <label className="font-medium">明るさ（全体）</label>
              <span className="text-sm tabular-nums">{Math.round(masterB * 100)}%</span>
            </div>
            <input
              type="range"
              min={0}
              max={300}
              step={1}
              value={Math.round(masterB * 100)}
              onChange={(e) => setMasterB(Number(e.target.value) / 100)}
              className="w-full"
            />
            <div className="text-xs text-gray-600 mt-1">0%〜300%（100%が元の明るさ）</div>
          </div>
          <div className="bg-white rounded-2xl shadow p-5 text-slate-800">
            <div className="flex items-center justify-between">
              <label className="font-medium">コントラスト（全体）</label>
              <span className="text-sm tabular-nums">{Math.round(masterC * 100)}%</span>
            </div>
            <input
              type="range"
              min={0}
              max={300}
              step={1}
              value={Math.round(masterC * 100)}
              onChange={(e) => setMasterC(Number(e.target.value) / 100)}
              className="w-full"
            />
            <div className="text-xs text-gray-600 mt-1">0%〜300%（100%が元のコントラスト）</div>
          </div>
        </section>
        {notices.length > 0 && (
          <div className="bg-amber-50 border border-amber-200 text-amber-900 rounded-xl px-4 py-3 text-sm flex items-start gap-3">
            <div className="flex-1">
              <ul className="list-disc pl-5 space-y-1">
                {notices.slice(-3).map((msg, idx) => (
                  <li key={idx}>{msg}</li>
                ))}
              </ul>
            </div>
            <button
              onClick={() => setNotices([])}
              className="shrink-0 px-2 py-1 rounded-md border bg-white text-amber-900"
              aria-label="通知をクリア"
              title="通知をクリア"
            >
              ×
            </button>
          </div>
        )}
  
        {/* Dropzone */}
        <section className="bg-white rounded-2xl shadow p-6">
          <div
            onDrop={onDrop}
            onDragOver={(e) => {
              e.preventDefault();
            }}
            className="border-2 border-dashed rounded-2xl p-8 text-center bg-white"
          >
            <input id="file-input" type="file" accept="image/*" multiple onChange={onBrowse} className="hidden" />
            <label htmlFor="file-input" className="cursor-pointer inline-flex items-center gap-2 px-5 py-3 bg-slate-900 text-white rounded-2xl">
              <Upload className="w-4 h-4" /> 画像を追加（クリックまたはドラッグ＆ドロップ）
            </label>
            <p className="text-sm text-gray-600 mt-2">JPEG / PNG / WEBP / GIF / BMP / AVIF など</p>
            <p className="mt-3 text-xs text-gray-500">
              ⚠️ アップロード制限：1ファイル最大 {LIMITS.MAX_FILE_MB}MB ／ 合計 {LIMITS.MAX_BATCH_MB}MB ／ 最大 {LIMITS.MAX_FILES}枚
            </p>
          </div>
        </section>
  
        {/* Grid of images */}
        <section className="bg-white rounded-2xl shadow p-6">
          {items.length === 0 ? (
            <div className="text-center text-gray-600 py-10">ここに画像を追加すると、プレビューと調整・保存ができます。</div>
          ) : (
            <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-3 gap-6">
              {items.map((it) => (
                <div key={it.id} className="bg-white rounded-xl border overflow-hidden flex flex-col text-slate-800">
                  <div className="aspect-video bg-gray-50 relative">
                    <img src={it.processedUrl || it.url} alt="adjusted" className="absolute inset-0 w-full h-full object-contain" />
                    {it.status === "processing" && (
                      <div className="absolute inset-0 bg-white/60 flex items-center justify-center text-sm text-slate-700">処理中…</div>
                    )}
                  </div>
                  <div className="p-3 flex flex-col gap-2">
                    <div className="flex items-center gap-2">
                      <span className="truncate text-sm" title={it.name}>
                        {it.name}
                      </span>
                      <span className="ml-auto text-xs text-gray-600">{bytesFmt(it.size)}</span>
                    </div>
                    <div>
                      <div className="flex items-center justify-between">
                        <label className="text-xs text-gray-700">明るさ（個別）</label>
                        <span className="text-xs tabular-nums">{Math.round((it.overrideB ?? masterB) * 100)}%</span>
                      </div>
                      <input
                        type="range"
                        min={0}
                        max={300}
                        step={1}
                        value={Math.round((it.overrideB ?? masterB) * 100)}
                        onChange={(e) => onChangeItemBrightness(it.id, Number(e.target.value))}
                        className="w-full"
                      />
                    </div>
                    <div>
                      <div className="flex items-center justify-between">
                        <label className="text-xs text-gray-700">コントラスト（個別）</label>
                        <span className="text-xs tabular-nums">{Math.round((it.overrideC ?? masterC) * 100)}%</span>
                      </div>
                      <input
                        type="range"
                        min={0}
                        max={300}
                        step={1}
                        value={Math.round((it.overrideC ?? masterC) * 100)}
                        onChange={(e) => onChangeItemContrast(it.id, Number(e.target.value))}
                        className="w-full"
                      />
                    </div>
                    <div className="flex items-center gap-2">
                      <button
                        onClick={() => resetOne(it.id)}
                        className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg bg-white border text-xs text-slate-700"
                      >
                        <Eraser className="w-4 h-4" />
                        個別リセット
                      </button>
                      <button
                        onClick={() => downloadOne(it)}
                        disabled={!it.processedUrl}
                        className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg bg-slate-900 text-white disabled:opacity-40 text-xs"
                      >
                        <Download className="w-4 h-4" />
                        保存
                      </button>
                      <button
                        onClick={() => setItems((prev) => prev.filter((x) => x.id !== it.id))}
                        className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg bg-white border text-xs text-slate-700"
                      >
                        <Trash2 className="w-4 h-4" />
                        削除
                      </button>
                    </div>
                  </div>
                </div>
              ))}
            </div>
          )}
        </section>
  
        {/* Footer */}
        <div className="text-xs text-slate-600 text-center">
          ⚠️ すべてブラウザ内で処理され、画像はサーバーへアップロードされません。EXIF の向きはブラウザ対応時に自動反映。
        </div>
      </main>
    </div>
  );  
}