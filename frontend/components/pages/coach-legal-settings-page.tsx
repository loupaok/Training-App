"use client";

import { useEffect, useState } from "react";
import { FileText, Save } from "lucide-react";
import { toast } from "sonner";
import { ProtectedRoute } from "@/components/auth/protected-route";
import { CoachShell } from "@/components/shell/coach-shell";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { LegalRichEditor } from "@/components/legal/legal-rich-editor";
import { useAuth } from "@/lib/auth/auth-context";
import { api } from "@/lib/api/client";

type LegalKey = "privacy" | "terms";
type LegalDocumentData = { key: LegalKey; title: string; content: string; updatedAt: string | null };
const labels: Record<LegalKey, string> = { privacy: "Πολιτική Απορρήτου", terms: "Όροι Χρήσης" };

function CoachLegalSettingsContent() {
  const { user, logout } = useAuth();
  const [documents, setDocuments] = useState<Record<LegalKey, LegalDocumentData | null>>({ privacy: null, terms: null });
  const [active, setActive] = useState<LegalKey>("privacy");
  const [saving, setSaving] = useState(false);
  useEffect(() => { void Promise.all((["privacy", "terms"] as LegalKey[]).map((key) => api.get<LegalDocumentData>(`/settings/legal/${key}`))).then(([privacy, terms]) => setDocuments({ privacy, terms })).catch(() => toast.error("Δεν φορτώθηκαν τα νομικά κείμενα.")); }, []);
  const document = documents[active];
  const update = (patch: Partial<LegalDocumentData>) => setDocuments((current) => ({ ...current, [active]: current[active] ? { ...current[active], ...patch } : current[active] }));
  const save = async () => { if (!document) return; setSaving(true); try { const saved = await api.put<LegalDocumentData>(`/settings/legal/${active}`, { title: document.title, content: document.content }); setDocuments((current) => ({ ...current, [active]: saved })); toast.success("Η σελίδα αποθηκεύτηκε."); } catch (error) { toast.error(error instanceof Error ? error.message : "Η αποθήκευση απέτυχε."); } finally { setSaving(false); } };
  return <CoachShell title="Νομικά κείμενα" user={user} logout={logout}><div className="mx-auto max-w-[var(--container-5xl)] space-y-5 p-4 sm:p-6 lg:p-8"><div className="flex flex-wrap items-start justify-between gap-4"><div><h1 className="text-3xl font-extrabold tracking-[-.5px]">Νομικά κείμενα</h1><p className="mt-2 text-sm text-muted-foreground">Επεξεργάσου ό,τι εμφανίζεται δημόσια στις σελίδες Όρων και Απορρήτου.</p></div><Button onClick={() => void save()} disabled={!document || saving} className="h-11 rounded-full bg-foreground px-5 font-extrabold text-background hover:bg-foreground/90"><Save className="mr-2 size-4" />{saving ? "Αποθήκευση..." : "Αποθήκευση"}</Button></div><Tabs value={active} onValueChange={(value) => setActive(value as LegalKey)}><TabsList className="h-auto rounded-[14px] bg-muted p-1"><TabsTrigger value="privacy" className="rounded-[10px] px-4 py-2 font-extrabold data-[state=active]:bg-foreground data-[state=active]:text-background">Πολιτική Απορρήτου</TabsTrigger><TabsTrigger value="terms" className="rounded-[10px] px-4 py-2 font-extrabold data-[state=active]:bg-foreground data-[state=active]:text-background">Όροι Χρήσης</TabsTrigger></TabsList>{(["privacy", "terms"] as LegalKey[]).map((key) => <TabsContent key={key} value={key} className="mt-5"><Card className="rounded-[20px] border-border shadow-none"><CardHeader><CardTitle className="flex items-center gap-2"><span className="grid size-9 place-items-center rounded-[11px] bg-foreground text-accent"><FileText className="size-4" /></span>{labels[key]}</CardTitle><CardDescription>Το κείμενο εμφανίζεται στη δημόσια διεύθυνση /{key}.</CardDescription></CardHeader><CardContent className="space-y-5"><Label className="block text-sm font-extrabold">Τίτλος<Input value={documents[key]?.title || ""} onChange={(event) => key === active && update({ title: event.target.value })} className="mt-2 h-11 rounded-xl font-normal" /></Label><div><p className="mb-2 text-sm font-extrabold">Περιεχόμενο</p><LegalRichEditor value={documents[key]?.content || ""} onChange={(content) => key === active && update({ content })} /></div><p className="text-xs leading-5 text-muted-foreground">Μπορείς να βάλεις έντονα, πλάγια, τίτλους, λίστες και ασφαλή links.</p></CardContent></Card></TabsContent>)}</Tabs></div></CoachShell>;
}
export default function CoachLegalSettingsPage() { return <ProtectedRoute allow="coach"><CoachLegalSettingsContent /></ProtectedRoute>; }
