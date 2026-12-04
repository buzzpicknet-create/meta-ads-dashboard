import { useEffect, useRef, useState } from "react";
import { FolderOpen, RefreshCw, X, CheckCircle2, AlertCircle, Image as ImageIcon } from "lucide-react";

type DriveFile = { id: string; name: string; mime_type: string; size: number; too_large: boolean; imported: boolean };
type Result = { status: "imported" | "duplicate" | "failed"; message: string };
type DriveConfig = { configured: boolean; mode?: "service_account" | "api_key" | null; service_account_email: string | null };

async function api(path: string, body?: unknown) {
  const res = await fetch("/api/product-hunting/drive/" + path, {
    credentials: "include",
    ...(body === undefined ? {} : { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || "تعذر إتمام الطلب (" + res.status + ")");
  return data;
}

export default function DriveProductImport({ onClose, onDone }: { onClose: () => void; onDone: () => Promise<void> | void }) {
  const [config, setConfig] = useState<DriveConfig | null>(null);
  const [url, setUrl] = useState("");
  const [folder, setFolder] = useState<{ id: string; name: string; url: string } | null>(null);
  const [files, setFiles] = useState<DriveFile[]>([]);
  const [next, setNext] = useState<string | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [results, setResults] = useState<Record<string, Result>>({});
  const [loading, setLoading] = useState(false);
  const [importing, setImporting] = useState(false);
  const [ai, setAi] = useState(false);
  const [error, setError] = useState("");
  const [progress, setProgress] = useState({ done: 0, total: 0, current: "" });
  const busyRef = useRef(false);
  const stopRef = useRef(false);
  useEffect(() => {
    let active = true;
    api("config").then(data => { if (active) setConfig(data); }).catch(e => { if (active) setError(e.message); });
    return () => { active = false; stopRef.current = true; };
  }, []);
  const eligible = files.filter(f => !f.imported && !f.too_large && results[f.id]?.status !== "imported" && results[f.id]?.status !== "duplicate");
  const chosen = eligible.filter(f => selected.has(f.id));
  const busy = loading || importing;

  async function list(more = false) {
    if (busyRef.current || !(more ? folder?.url : url.trim())) return;
    busyRef.current = true;
    setLoading(true); setError("");
    if (!more) {
      setFolder(null); setFiles([]); setNext(null); setSelected(new Set()); setResults({}); setProgress({done:0,total:0,current:""});
    }
    try {
      const target = more ? folder!.url : url.trim();
      const data = await api("list", { folder_url: target, ...(more ? { page_token: next } : {}) });
      const incoming = data.files as DriveFile[];
      setFolder({ id: data.folder_id, name: data.folder_name, url: target });
      setFiles(prev => more ? [...prev, ...incoming.filter(f => !prev.some(p => p.id === f.id))] : incoming);
      setSelected(prev => new Set([...(more ? prev : []), ...incoming.filter(f => !f.imported && !f.too_large).map(f => f.id)]));
      setNext(data.next_page_token || null);
    } catch (e) { setError(e instanceof Error ? e.message : "تعذر قراءة الفولدر"); }
    finally { busyRef.current = false; setLoading(false); }
  }

  async function runImport() {
    if (busyRef.current || !folder || !chosen.length) return;
    busyRef.current = true; stopRef.current = false;
    setImporting(true); setError("");
    const batch = [...chosen];
    let imported = 0, duplicates = 0, failed = 0, done = 0;
    setProgress({done:0,total:batch.length,current:""});
    try {
      for (const file of batch) {
        if (stopRef.current) break;
        setProgress({done,total:batch.length,current:file.name});
        try {
          const data = await api("import", { folder_id: folder.id, file_id: file.id, suggest_name: ai });
          const duplicate = !!data.duplicate;
          if (duplicate) duplicates++; else imported++;
          setResults(prev => ({...prev,[file.id]: {status:duplicate?"duplicate":"imported",message:duplicate?"مضاف من قبل":ai&&!data.ai_named?"تم الاستيراد بكود الملف":"تم الاستيراد"}}));
          setSelected(prev => {const updated = new Set(prev); updated.delete(file.id); return updated;});
        } catch (e) {
          failed++;
          setResults(prev => ({...prev,[file.id]: {status:"failed",message:e instanceof Error?e.message:"فشل الاستيراد"}}));
        }
        done++;
        setProgress({done,total:batch.length,current:""});
      }
      setError("تم استيراد " + imported + " منتج، موجود مسبقاً " + duplicates + "، فشل " + failed + (stopRef.current ? " — تم إيقاف باقي الدفعة." : ""));
      if (imported || duplicates) await onDone();
    } finally { busyRef.current = false; setImporting(false); }
  }

  return (
    <div className="fixed inset-0 z-[130] bg-black/50 flex items-center justify-center p-3 sm:p-6" dir="rtl">
      <section role="dialog" aria-modal="true" aria-label="استيراد من Google Drive" className="bg-background border border-border rounded-2xl shadow-xl w-full max-w-5xl max-h-[92vh] overflow-y-auto">
        <header className="sticky top-0 bg-background z-10 flex justify-between items-center gap-3 border-b border-border p-4">
          <div><h2 className="font-bold flex items-center gap-2"><FolderOpen className="h-5 w-5"/> استيراد منتجات من Google Drive</h2><p className="text-xs text-muted-foreground mt-1">كل صورة = كارت منتج مستقل. الصور المضافة مسبقاً لا تتكرر.</p></div>
          <button type="button" onClick={onClose} disabled={busy} aria-label="إغلاق" className="p-2 rounded-lg hover:bg-muted disabled:opacity-40"><X className="h-5 w-5"/></button>
        </header>
        <div className="p-4 space-y-4">
          {config && !config.configured && <div className="rounded-xl border border-amber-500/40 bg-amber-500/10 p-3 text-sm">ربط Drive غير مفعّل بعد. راجع مفتاح Google API الموجود في Render، أو اربط حساب خدمة بصلاحية القراءة للفولدر الخاص.</div>}
          {config?.mode==="api_key" && <div className="rounded-xl bg-muted/50 p-3 text-xs">متصل بمفتاح Google API الموجود. استخدم فولدر مشارك بالفعل بصلاحية Anyone with the link — Viewer. الفولدر الخاص يحتاج حساب خدمة.</div>}
          {config?.service_account_email && <div className="rounded-xl bg-muted/50 p-3 text-xs">شارك الفولدر بصلاحية Viewer مع: <span dir="ltr" className="select-all break-all font-mono">{config.service_account_email}</span></div>}
          <div className="flex flex-col sm:flex-row gap-2">
            <input type="url" dir="ltr" value={url} onChange={e=>setUrl(e.target.value)} placeholder="https://drive.google.com/drive/folders/..." disabled={busy} className="flex-1 min-w-0 rounded-xl border border-input bg-background px-3 py-2 text-sm"/>
            <button type="button" disabled={busy || !url.trim() || config?.configured!==true} onClick={()=>void list()} className="rounded-xl bg-primary text-primary-foreground px-4 py-2 text-sm font-semibold disabled:opacity-40">{loading?"جاري قراءة الفولدر...":"عرض الصور"}</button>
          </div>
          {folder && <>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="text-sm font-medium">{folder.name} — {files.length} صورة معروضة — {chosen.length} محددة</div>
              <div className="flex flex-wrap gap-2">
                <button type="button" disabled={busy} onClick={()=>setSelected(new Set(eligible.map(f=>f.id)))} className="px-3 py-1.5 text-xs border rounded-lg disabled:opacity-40">تحديد كل المعروض</button>
                <button type="button" disabled={busy} onClick={()=>setSelected(new Set())} className="px-3 py-1.5 text-xs border rounded-lg disabled:opacity-40">إلغاء التحديد</button>
              </div>
            </div>
            {files.length===0 && <p className="text-sm text-muted-foreground">لا توجد صور JPG أو PNG أو WebP أو GIF داخل هذا الفولدر مباشرة.</p>}
            <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 gap-3">
              {files.map(file=>{
                const result = results[file.id];
                const done = file.imported || result?.status==="imported" || result?.status==="duplicate";
                const disabled = busy || done || file.too_large;
                return <label key={file.id} className={"border rounded-xl overflow-hidden relative bg-card "+(selected.has(file.id)?"ring-2 ring-primary":"border-border")}>
                  <div className="aspect-square bg-muted flex items-center justify-center relative">
                    {file.too_large ? <ImageIcon className="h-8 w-8 text-muted-foreground"/> : <img alt={file.name} loading="lazy" decoding="async" src={"/api/product-hunting/drive/preview/"+encodeURIComponent(folder.id)+"/"+encodeURIComponent(file.id)} className="w-full h-full object-contain" onError={e=>{e.currentTarget.style.visibility="hidden";}}/>}
                    <input aria-label={"اختيار "+file.name} type="checkbox" disabled={disabled} checked={!done&&selected.has(file.id)} onChange={e=>{const check=e.target.checked;setSelected(prev=>{const update=new Set(prev);if(check)update.add(file.id);else update.delete(file.id);return update;});}} className="absolute right-2 top-2 h-5 w-5 accent-primary"/>
                  </div>
                  <div className="p-2 space-y-1"><p dir="auto" title={file.name} className="truncate text-xs font-medium">{file.name}</p>
                    {done ? <p className="text-xs text-green-600 flex items-center gap-1"><CheckCircle2 className="h-3 w-3"/> {result?.message||"مضاف من قبل"}</p> : file.too_large ? <p className="text-xs text-amber-600">أكبر من 12 ميجابايت</p> : result?.status==="failed" ? <p className="text-xs text-red-600 break-words"><AlertCircle className="h-3 w-3 inline"/> {result.message}</p> : null}
                  </div>
                </label>;
              })}
            </div>
            {next && <button type="button" disabled={busy} onClick={()=>void list(true)} className="w-full border rounded-xl px-3 py-2 text-sm disabled:opacity-40">تحميل المزيد من الصور</button>}
            <label className="flex gap-2 items-center text-sm"><input type="checkbox" checked={ai} disabled={busy} onChange={e=>setAi(e.target.checked)}/> اقتراح اسم وتصنيف بالذكاء الاصطناعي (اختياري، قد يستهلك رصيد API)</label>
          </>}
          {progress.total>0 && <div className="space-y-1"><div className="text-xs">{progress.done} / {progress.total} — {progress.current}</div><progress className="w-full" value={progress.done} max={progress.total}/></div>}
          {error && <div role="status" className="rounded-xl bg-muted p-3 text-sm break-words">{error}</div>}
        </div>
        <footer className="sticky bottom-0 bg-background border-t border-border p-4 flex flex-wrap justify-end gap-2">
          {importing && <button type="button" onClick={()=>{stopRef.current=true;}} className="rounded-xl border px-4 py-2 text-sm">إيقاف بعد الصورة الحالية</button>}
          <button type="button" disabled={busy || !chosen.length} onClick={()=>void runImport()} className="rounded-xl bg-primary text-primary-foreground px-5 py-2 text-sm font-semibold disabled:opacity-40 inline-flex items-center gap-2">{importing&&<RefreshCw className="h-4 w-4 animate-spin"/>}{importing?"جاري الاستيراد...":"استيراد المحدد ("+chosen.length+")"}</button>
        </footer>
      </section>
    </div>
  );
}
