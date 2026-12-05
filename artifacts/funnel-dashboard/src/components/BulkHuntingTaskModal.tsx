import { useEffect, useRef, useState } from "react";
import { CheckCircle2, Loader2, X } from "lucide-react";

type Product = { id: number; title: string | null };
type Team = { id: number; name: string; leader_name: string };
type Props = { products: Product[]; onClose: () => void; onDone: (count: number) => void };

function defaultDeadline() {
  const d = new Date(Date.now() + 24 * 3600000);
  d.setMinutes(d.getMinutes() - d.getTimezoneOffset());
  return d.toISOString().slice(0, 16);
}

export default function BulkHuntingTaskModal({ products, onClose, onDone }: Props) {
  const [teams, setTeams] = useState<Team[]>([]);
  const [loading, setLoading] = useState(true);
  const [team, setTeam] = useState("");
  const [store, setStore] = useState("");
  const [title, setTitle] = useState("تجهيز المنتج");
  const [deadline, setDeadline] = useState(defaultDeadline);
  const [notes, setNotes] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [uncertain, setUncertain] = useState(false);
  const request = useRef("");
  const inFlight = useRef(false);
  useEffect(() => {
    let active = true;
    fetch("/api/teams", { credentials: "include" }).then(async r => {
      const data = await r.json();
      if (!r.ok || !Array.isArray(data)) throw new Error("تعذر تحميل الفرق");
      if (active) setTeams(data);
    }).catch(() => { if (active) setError("تعذر تحميل الفرق، أعد فتح النافذة"); })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, []);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (inFlight.current || loading || !products.length) return;
    if (!team || !store.trim() || !title.trim() || !deadline || !Number.isFinite(Date.parse(deadline))) {
      setError("اختر الفريق واكتب اسم المتجر وعنوان المهمة والموعد النهائي");
      return;
    }
    if (!uncertain && !window.confirm("إنشاء " + products.length + " مهمة مستقلة للفريق المختار؟")) return;
    if (!request.current) request.current = crypto.randomUUID();
    inFlight.current = true;
    setBusy(true);
    setError("");
    try {
      const r = await fetch("/api/product-hunting/bulk-tasks", {
        method: "POST", credentials: "include", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ids: products.map(p => p.id), team_id: Number(team), store_name: store.trim(),
          task_title: title.trim(), deadline: new Date(deadline).toISOString(), notes: notes.trim(), request_id: request.current })
      });
      const data = await r.json();
      if (!r.ok) {
        setUncertain(r.status >= 500);
        if (r.status < 500) request.current = "";
        setError(data.error || "تعذر إنشاء المهام");
        return;
      }
      if (data.count !== products.length) throw new Error("تعذر تأكيد العدد");
      onDone(data.count);
    } catch {
      setUncertain(true);
      setError("تعذر تأكيد النتيجة. أعد المحاولة من نفس النافذة بنفس البيانات لتجنب التكرار.");
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }
  const field = "w-full h-10 rounded-xl border border-input bg-background px-3 text-sm";
  return (
    <div className="fixed inset-0 z-[170] bg-black/55 flex items-center justify-center p-4" dir="rtl">
      <form onSubmit={submit} className="w-full max-w-xl max-h-[92vh] overflow-y-auto rounded-2xl border border-border bg-background shadow-2xl p-5 space-y-4">
        <div className="flex items-center justify-between gap-2">
          <h2 className="font-bold text-lg">إنشاء {products.length} تاسك للفريق</h2>
          <button type="button" disabled={busy || uncertain} onClick={onClose} aria-label="إغلاق"><X className="h-5 w-5"/></button>
        </div>
        <p className="text-sm text-muted-foreground">مهمة مستقلة لكل منتج مع صوره وفيديوهاته المتاحة، تصل لقائد الفريق للتوزيع. لن تتغير حالة المنتجات.</p>
        <div className="max-h-24 overflow-y-auto rounded-xl border border-border px-3 py-2 text-xs text-muted-foreground">{products.map(p => <div key={p.id}>{p.title || "منتج #" + p.id}</div>)}</div>
        {error && <p role="alert" className="rounded-xl bg-red-50 text-red-700 px-3 py-2 text-sm">{error}</p>}
        <fieldset disabled={busy || uncertain} className="space-y-4 disabled:opacity-70">
          <label className="grid gap-1 text-sm font-medium">الفريق المستلم *
            <select value={team} onChange={e => setTeam(e.target.value)} required className={field} disabled={loading}>
              <option value="">{loading ? "جاري تحميل الفرق..." : "اختر الفريق"}</option>
              {teams.map(t => <option key={t.id} value={t.id}>{t.name} — {t.leader_name}</option>)}
            </select>
          </label>
          <label className="grid gap-1 text-sm font-medium">اسم المتجر *
            <input value={store} onChange={e => setStore(e.target.value)} required maxLength={200} className={field} placeholder="مثال: ديلمي، باز بيك، كريتف ستور"/>
          </label>
          <div className="flex flex-wrap gap-2">{["ديلمي","باز بيك","كريتف ستور"].map(s => <button type="button" key={s} onClick={()=>setStore(s)} className={"px-3 py-1.5 rounded-lg border text-xs "+(store===s?"border-primary bg-primary/10":"border-input")}>{s}</button>)}</div>
          <label className="grid gap-1 text-sm font-medium">عنوان المهمة المشترك *
            <input value={title} onChange={e => setTitle(e.target.value)} required maxLength={200} className={field}/>
          </label>
          <label className="grid gap-1 text-sm font-medium">الموعد النهائي *
            <input type="datetime-local" required value={deadline} onChange={e => setDeadline(e.target.value)} className={field}/>
          </label>
          <label className="grid gap-1 text-sm font-medium">تعليمات مشتركة للميديا بايرز
            <textarea value={notes} onChange={e => setNotes(e.target.value)} maxLength={10000} rows={3} className="rounded-xl border border-input bg-background px-3 py-2 text-sm"/>
          </label>
        </fieldset>
        <div className="text-xs text-muted-foreground">مثال العنوان: {store || "اسم المتجر"} — {title || "عنوان المهمة"} — {products[0]?.title || "اسم المنتج"}. لا يتم إرسال وصف أو رابط المصدر تلقائيًا.</div>
        <div className="flex items-center justify-end gap-2 border-t border-border pt-3">
          <button type="button" disabled={busy || uncertain} onClick={onClose} className="h-10 px-4 rounded-xl border border-input text-sm disabled:opacity-40">إلغاء</button>
          <button type="submit" disabled={busy || loading || !team || !store.trim() || !title.trim() || !deadline} className="h-10 px-4 rounded-xl bg-primary text-primary-foreground text-sm flex items-center gap-2 disabled:opacity-40">
            {busy ? <Loader2 className="h-4 w-4 animate-spin"/> : <CheckCircle2 className="h-4 w-4"/>}{uncertain ? "إعادة تأكيد الإنشاء" : "إنشاء "+products.length+" تاسك"}
          </button>
        </div>
      </form>
    </div>
  );
}
