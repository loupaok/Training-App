"use client";

import { useEffect, useState } from "react";
import { Building2, Loader2, ReceiptText, Save } from "lucide-react";
import { useAuth } from "@/lib/auth/auth-context";
import { api } from "@/lib/api/client";
import { ProtectedRoute } from "@/components/auth/protected-route";
import { CoachShell } from "@/components/shell/coach-shell";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";

type Settings = {
  business: Record<string, string>;
  receipt: { prefix: string; yearlyReset: boolean; nextNumber: number; showPeriod: boolean; showMethod: boolean; showPoints: boolean; showClientVat: boolean; showPackageFeatures: boolean; footerText: string; smallNote: string; emailEnabled: boolean; emailSubject: string; emailBody: string; [key: string]: unknown };
};
type ReceiptRow = { id: number; number: string; paymentId: number; clientName: string | null; clientEmail: string | null; amountCents: number; currency: string; status: "issued" | "void"; issuedAt: string };

const empty: Settings = { business: { businessName: "", tradeName: "", vatNumber: "", taxOffice: "", street: "", streetNumber: "", city: "", postalCode: "", country: "Ελλάδα", contactEmail: "", phone: "" }, receipt: { prefix: "SPT-", yearlyReset: true, nextNumber: 1, showPeriod: true, showMethod: true, showPoints: true, showClientVat: true, showPackageFeatures: false, footerText: "", smallNote: "", emailEnabled: false, emailSubject: "", emailBody: "" } };

function ReceiptSettingsContent() {
  const { user, logout } = useAuth();
  const [settings, setSettings] = useState<Settings>(empty);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [backfilling, setBackfilling] = useState(false);
  const [receipts, setReceipts] = useState<ReceiptRow[]>([]);
  const [actionId, setActionId] = useState<number | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const isAdmin = user?.role === "admin";

  useEffect(() => {
    if (!isAdmin) { setLoading(false); return; }
    api.get<Settings>("/receipts/settings").then(setSettings).catch(() => setMessage("Δεν φορτώθηκαν οι ρυθμίσεις.")).finally(() => setLoading(false));
  }, [isAdmin]);
  const loadReceipts = async () => {
    if (!isAdmin) return;
    try { setReceipts((await api.get<{ receipts: ReceiptRow[] }>("/receipts?limit=20")).receipts); } catch { /* settings remain usable */ }
  };
  useEffect(() => { void loadReceipts(); }, [isAdmin]);

  const business = (key: string, value: string) => setSettings((current) => ({ ...current, business: { ...current.business, [key]: value } }));
  const receipt = (key: string, value: string | boolean | number) => setSettings((current) => ({ ...current, receipt: { ...current.receipt, [key]: value } }));
  const save = async () => {
    setSaving(true); setMessage(null);
    try { setSettings(await api.put<Settings>("/receipts/settings", settings)); setMessage("Οι ρυθμίσεις αποθηκεύτηκαν."); }
    catch { setMessage("Δεν ήταν δυνατή η αποθήκευση."); }
    finally { setSaving(false); }
  };
  const backfill = async () => {
    setBackfilling(true); setMessage(null);
    try {
      const result = await api.post<{ processed: number; created: number }>("/receipts/backfill", { limit: 500 });
      setMessage(`Ελέγχθηκαν ${result.processed} παλιές πληρωμές · δημιουργήθηκαν ${result.created} αποδείξεις.`);
    } catch { setMessage("Δεν ήταν δυνατή η δημιουργία των παλιών αποδείξεων."); }
    finally { setBackfilling(false); }
  };
  const resend = async (item: ReceiptRow) => {
    setActionId(item.id); setMessage(null);
    try { const result = await api.post<{ skipped?: boolean; email?: string }>(`/receipts/${item.id}/email`); setMessage(result.skipped ? "Το SMTP ή το email πελάτη δεν είναι διαθέσιμο." : `Η απόδειξη στάλθηκε στο ${result.email}.`); }
    catch { setMessage("Δεν ήταν δυνατή η αποστολή της απόδειξης."); }
    finally { setActionId(null); }
  };
  const reissue = async (item: ReceiptRow) => {
    if (!window.confirm(`Να ακυρωθεί η ${item.number} και να εκδοθεί νέα απόδειξη; Η ενέργεια καταγράφεται στο ιστορικό.`)) return;
    const reason = window.prompt("Αιτιολογία επανέκδοσης:", "Διόρθωση στοιχείων") || "Επανέκδοση απόδειξης";
    setActionId(item.id); setMessage(null);
    try { const result = await api.post<{ number: string }>(`/receipts/${item.id}/reissue`, { reason }); setMessage(`Η παλιά απόδειξη ακυρώθηκε. Εκδόθηκε η ${result.number}.`); await loadReceipts(); }
    catch (caught) { setMessage(caught instanceof Error ? caught.message : "Δεν ήταν δυνατή η επανέκδοση."); }
    finally { setActionId(null); }
  };

  return <CoachShell title="Αποδείξεις" user={user} logout={logout}><div className="mx-auto max-w-5xl space-y-5">
    <div><span className="grid size-11 place-items-center rounded-[13px] bg-foreground text-accent"><ReceiptText className="size-5" /></span><h1 className="mt-4 text-2xl font-extrabold">Αποδείξεις</h1><p className="mt-1 text-sm text-muted-foreground">Στοιχεία επιχείρησης και αρίθμηση για τις νέες αποδείξεις.</p></div>
    {!isAdmin ? <Card className="rounded-[20px] shadow-none"><CardContent className="p-6 text-sm text-muted-foreground">Μόνο ο admin μπορεί να αλλάξει αυτές τις ρυθμίσεις.</CardContent></Card> : null}
    {message ? <div className="rounded-xl border border-border bg-muted/40 px-4 py-3 text-sm font-semibold">{message}</div> : null}
    {isAdmin && (loading ? <Card className="rounded-[20px] shadow-none"><CardContent className="flex items-center gap-2 p-6 text-sm text-muted-foreground"><Loader2 className="size-4 animate-spin" />Φόρτωση…</CardContent></Card> : <>
      <Card className="rounded-[20px] shadow-none"><CardHeader><CardTitle className="flex items-center gap-2 text-[17px]"><Building2 className="size-4" />Επιχείρηση</CardTitle><CardDescription>Τα στοιχεία αυτά θα αποτυπώνονται μόνο στις επόμενες αποδείξεις.</CardDescription></CardHeader><CardContent className="grid gap-4 sm:grid-cols-2">
        <Field label="Επωνυμία"><Input value={settings.business.businessName || ""} onChange={(e) => business("businessName", e.target.value)} /></Field><Field label="Διακριτικός τίτλος"><Input value={settings.business.tradeName || ""} onChange={(e) => business("tradeName", e.target.value)} /></Field>
        <Field label="ΑΦΜ"><Input value={settings.business.vatNumber || ""} onChange={(e) => business("vatNumber", e.target.value)} /></Field><Field label="ΔΟΥ"><Input value={settings.business.taxOffice || ""} onChange={(e) => business("taxOffice", e.target.value)} /></Field>
        <Field label="Οδός"><Input value={settings.business.street || ""} onChange={(e) => business("street", e.target.value)} /></Field><Field label="Αριθμός"><Input value={settings.business.streetNumber || ""} onChange={(e) => business("streetNumber", e.target.value)} /></Field>
        <Field label="Πόλη"><Input value={settings.business.city || ""} onChange={(e) => business("city", e.target.value)} /></Field><Field label="ΤΚ"><Input value={settings.business.postalCode || ""} onChange={(e) => business("postalCode", e.target.value)} /></Field>
        <Field label="Email"><Input type="email" value={settings.business.contactEmail || ""} onChange={(e) => business("contactEmail", e.target.value)} /></Field><Field label="Τηλέφωνο"><Input value={settings.business.phone || ""} onChange={(e) => business("phone", e.target.value)} /></Field>
      </CardContent></Card>
      <Card className="rounded-[20px] shadow-none"><CardHeader><CardTitle className="text-[17px]">Αρίθμηση & εμφάνιση</CardTitle></CardHeader><CardContent className="space-y-4"><div className="grid gap-4 sm:grid-cols-2"><Field label="Prefix"><Input value={settings.receipt.prefix} onChange={(e) => receipt("prefix", e.target.value)} /></Field><Field label="Επόμενος αριθμός"><Input type="number" min="1" value={settings.receipt.nextNumber} onChange={(e) => receipt("nextNumber", Math.max(1, Number(e.target.value) || 1))} /></Field></div><Toggle label="Ετήσια επανεκκίνηση αρίθμησης" value={settings.receipt.yearlyReset} onChange={(value) => receipt("yearlyReset", value)} /><Toggle label="Εμφάνιση περιόδου συνδρομής" value={settings.receipt.showPeriod} onChange={(value) => receipt("showPeriod", value)} /><Toggle label="Εμφάνιση τρόπου πληρωμής" value={settings.receipt.showMethod} onChange={(value) => receipt("showMethod", value)} /><Toggle label="Εμφάνιση πόντων" value={settings.receipt.showPoints} onChange={(value) => receipt("showPoints", value)} /><Field label="Footer"><Textarea value={settings.receipt.footerText} onChange={(e) => receipt("footerText", e.target.value)} /></Field><Field label="Νομική σημείωση"><Textarea value={settings.receipt.smallNote} onChange={(e) => receipt("smallNote", e.target.value)} /></Field></CardContent></Card>
      <Card className="rounded-[20px] shadow-none"><CardHeader><CardTitle className="text-[17px]">Πρόσφατες αποδείξεις</CardTitle><CardDescription>Επαναποστολή ή ασφαλής επανέκδοση με διατήρηση ιστορικού.</CardDescription></CardHeader><CardContent className="space-y-2">{receipts.length ? receipts.map((item) => <div key={item.id} className="flex flex-wrap items-center gap-3 rounded-xl border border-border p-3"><div className="min-w-0 flex-1"><b className="block text-sm">{item.number}</b><span className="block truncate text-xs text-muted-foreground">{item.clientName || item.clientEmail || "Πελάτης"} · {(item.amountCents / 100).toLocaleString("el-GR", { style: "currency", currency: item.currency || "EUR" })}</span></div><span className={`rounded-full px-2.5 py-1 text-[10px] font-extrabold ${item.status === "void" ? "bg-muted text-muted-foreground" : "bg-[var(--sp-lime-soft)] text-[#2f5200]"}`}>{item.status === "void" ? "Ακυρωμένη" : "Εκδόθηκε"}</span>{item.status === "issued" && <><Button type="button" variant="outline" disabled={actionId === item.id} onClick={() => void resend(item)} className="h-8 rounded-full px-3 text-[11px] font-extrabold">Email</Button><Button type="button" variant="outline" disabled={actionId === item.id} onClick={() => void reissue(item)} className="h-8 rounded-full px-3 text-[11px] font-extrabold">Επανέκδοση</Button></>}</div>) : <p className="py-3 text-sm text-muted-foreground">Δεν υπάρχουν αποδείξεις ακόμα.</p>}</CardContent></Card>
      <div className="flex flex-wrap justify-end gap-2"><Button type="button" variant="outline" onClick={() => void backfill()} disabled={backfilling || saving} className="h-11 rounded-full px-5 font-extrabold">{backfilling ? <Loader2 className="size-4 animate-spin" /> : null}Δημιουργία παλιών αποδείξεων</Button><Button onClick={() => void save()} disabled={saving} className="h-11 rounded-full bg-foreground px-5 text-background hover:bg-foreground/90">{saving ? <Loader2 className="size-4 animate-spin" /> : <Save className="size-4" />}Αποθήκευση</Button></div>
    </>)}
  </div></CoachShell>;
}

function Field({ label, children }: { label: string; children: React.ReactNode }) { return <div className="space-y-2"><Label className="text-[13px] font-bold">{label}</Label>{children}</div>; }
function Toggle({ label, value, onChange }: { label: string; value: boolean; onChange: (value: boolean) => void }) { return <div className="flex items-center justify-between rounded-xl border border-border px-4 py-3"><span className="text-sm font-bold">{label}</span><Switch checked={value} onCheckedChange={onChange} /></div>; }

export default function CoachReceiptSettingsPage() { return <ProtectedRoute allow="coach"><ReceiptSettingsContent /></ProtectedRoute>; }
