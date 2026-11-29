"use client";

import { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { ArrowLeft, Check, CheckCircle2, ClipboardCheck, ImageIcon, MessageSquare, Search, Send, Weight } from "lucide-react";
import { ProtectedRoute } from "@/components/auth/protected-route";
import { CoachShell } from "@/components/shell/coach-shell";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { useAuth } from "@/lib/auth/auth-context";
import { api } from "@/lib/api/client";
import { resolveMediaUrl } from "@/lib/media";

type ReviewListItem = { id: number; clientId: number; cycleNo: number; periodStart: string; periodEnd: string; status: "open" | "draft" | "submitted" | "reviewed" | "expired"; dueAt: string; submittedAt?: string | null; reviewedAt?: string | null; coachReply?: string | null; clientName: string; clientEmail: string; clientPhoto?: string | null };
type Answer = { id: string; label: string; type: string; value: unknown };
type ReviewDetail = { review: ReviewListItem & { answers: { id: string; title: string; answers: Answer[] }[] }; summary: { weights: { first: number | null; last: number | null; delta: number | null }; updates: { completed: number; expected: number; averageScore: number | null }; workouts: { completed: number; planned: number | null } }; photos: { url: string; angle?: string; week_start: string }[] };

const date = (value?: string | null) => value ? new Intl.DateTimeFormat("el-GR", { day: "numeric", month: "short", year: "numeric" }).format(new Date(value)) : "—";
const statusLabel: Record<ReviewListItem["status"], string> = { open: "Ανοιχτή", draft: "Πρόχειρο", submitted: "Για αξιολόγηση", reviewed: "Αξιολογήθηκε", expired: "Έληξε" };
const statusClass: Record<ReviewListItem["status"], string> = { open: "bg-muted text-muted-foreground", draft: "bg-amber-100 text-amber-900", submitted: "bg-accent text-accent-foreground", reviewed: "bg-[#0b0b0b] text-accent", expired: "bg-muted text-muted-foreground" };

function answerValue(answer: Answer) {
  if (answer.value === null || answer.value === undefined || answer.value === "") return "—";
  if (typeof answer.value === "object") {
    const value = answer.value as { chips?: string[]; text?: string };
    return [value.chips?.join(", "), value.text].filter(Boolean).join(" · ") || "Συμπληρώθηκε";
  }
  if (answer.type === "yes_no") return answer.value === true ? "Ναι" : "Όχι";
  return String(answer.value);
}

function SummaryCard({ detail }: { detail: ReviewDetail }) {
  const { weights, updates, workouts } = detail.summary;
  const delta = weights.delta === null ? "—" : `${weights.delta > 0 ? "+" : ""}${weights.delta.toLocaleString("el-GR", { maximumFractionDigits: 1 })} kg`;
  const rows = [["Βάρος αρχής", weights.first === null ? "—" : `${weights.first} kg`], ["Τελευταίο βάρος", weights.last === null ? "—" : `${weights.last} kg`], ["Μεταβολή", delta], ["Updates", `${updates.completed}/${updates.expected}`], ["Μέσο score", updates.averageScore === null ? "—" : `${updates.averageScore}/100`], ["Προπονήσεις", String(workouts.completed)]];
  return <Card className="overflow-hidden rounded-[20px] border-[#0b0b0b] bg-[#0b0b0b] text-white shadow-none"><CardContent className="relative p-5"><span className="absolute -top-4 right-[22px] h-[52px] w-2 -skew-x-[18deg] bg-accent" /><p className="text-[11px] font-extrabold tracking-[1px] text-[#9a9a9a]">Ο ΚΥΚΛΟΣ</p><div className="relative mt-4 space-y-0 text-sm">{rows.map(([label, value]) => <p key={label} className="flex justify-between gap-3 border-t border-[#222] py-2"><span className="text-[#bdbdbd]">{label}</span><b className={label === "Μεταβολή" ? "text-accent" : "text-white"}>{value}</b></p>)}</div></CardContent></Card>;
}

function ReviewList({ reviews, selected, onSelect }: { reviews: ReviewListItem[]; selected: number | null; onSelect: (review: ReviewListItem) => void }) {
  if (!reviews.length) return <Card className="rounded-[20px] shadow-none"><CardContent className="grid min-h-56 place-items-center p-6 text-center"><div><ClipboardCheck className="mx-auto h-9 w-9 text-muted-foreground" /><p className="mt-3 font-extrabold">Δεν υπάρχουν ανασκοπήσεις</p><p className="mt-1 text-sm text-muted-foreground">Οι νέες ανασκοπήσεις θα εμφανίζονται εδώ.</p></div></CardContent></Card>;
  return <div className="overflow-hidden rounded-[20px] border border-border bg-card">{reviews.map((review) => <button key={review.id} type="button" onClick={() => onSelect(review)} className={`flex w-full items-center gap-3 border-b border-border px-4 py-4 text-left last:border-0 transition-colors hover:bg-muted/60 ${selected === review.id ? "bg-muted" : ""}`}><span className="grid h-10 w-10 shrink-0 place-items-center rounded-[12px] bg-muted"><ClipboardCheck className="h-5 w-5" /></span><span className="min-w-0 flex-1"><span className="flex items-center gap-2"><b className="truncate text-sm">{review.clientName || review.clientEmail}</b><Badge className={`h-5 rounded-full px-2 text-[10px] font-extrabold ${statusClass[review.status]}`}>{statusLabel[review.status]}</Badge></span><small className="mt-1 block text-xs text-muted-foreground">Κύκλος {review.cycleNo} · {date(review.periodStart)} – {date(review.periodEnd)}</small></span><span className="hidden text-right text-xs text-muted-foreground sm:block">{review.submittedAt ? `Στάλθηκε ${date(review.submittedAt)}` : `Έως ${date(review.dueAt)}`}</span></button>)}</div>;
}

function Detail({ detail, onSaved }: { detail: ReviewDetail; onSaved: (reply: string) => void }) {
  const [reply, setReply] = useState(detail.review.coachReply || "");
  const [saving, setSaving] = useState(false);
  useEffect(() => setReply(detail.review.coachReply || ""), [detail.review.id, detail.review.coachReply]);
  const save = async () => { setSaving(true); try { const result = await api.put<{ coachReply: string | null }>(`/updates/monthly-reviews/${detail.review.id}/review`, { coachReply: reply }); onSaved(result.coachReply || ""); } finally { setSaving(false); } };
  const canReview = detail.review.status === "submitted" || detail.review.status === "reviewed";
  return <div className="space-y-5"><div className="flex flex-wrap items-start justify-between gap-3"><div><div className="flex flex-wrap items-center gap-2"><h2 className="text-2xl font-extrabold tracking-[-.4px]">{detail.review.clientName || detail.review.clientEmail}</h2><Badge className={`rounded-full ${statusClass[detail.review.status]}`}>{statusLabel[detail.review.status]}</Badge></div><p className="mt-1 text-sm text-muted-foreground">Μηνιαία ανασκόπηση · Κύκλος {detail.review.cycleNo} · {date(detail.review.periodStart)} – {date(detail.review.periodEnd)}</p></div><Button asChild variant="outline" className="h-10 rounded-full"><Link href={`/clients/${detail.review.clientId}`}>Καρτέλα πελάτη</Link></Button></div><div className="grid gap-5 xl:grid-cols-[290px_minmax(0,1fr)]"><aside><SummaryCard detail={detail} /></aside><div className="space-y-5"><Card className="rounded-[20px] shadow-none"><CardHeader><CardTitle className="text-lg">Απαντήσεις πελάτη</CardTitle></CardHeader><CardContent className="space-y-6">{detail.review.answers.map((step) => <section key={step.id}><h3 className="mb-3 text-sm font-extrabold">{step.title}</h3><div className="overflow-hidden rounded-[14px] border border-border">{step.answers.map((answer) => <div key={answer.id} className="border-b border-border p-3.5 last:border-0"><p className="text-xs font-bold text-muted-foreground">{answer.label}</p><p className="mt-1.5 whitespace-pre-wrap text-sm leading-6">{answerValue(answer)}</p></div>)}</div></section>)}</CardContent></Card>{detail.photos.length > 0 && <Card className="rounded-[20px] shadow-none"><CardHeader><CardTitle className="flex items-center gap-2 text-lg"><ImageIcon className="h-5 w-5" />Φωτογραφίες κύκλου</CardTitle></CardHeader><CardContent><div className="grid grid-cols-2 gap-3 sm:grid-cols-3">{detail.photos.map((photo, index) => <a key={`${photo.url}-${index}`} href={resolveMediaUrl(photo.url)} target="_blank" rel="noreferrer" className="group relative aspect-square overflow-hidden rounded-[14px] bg-muted"><img src={resolveMediaUrl(photo.url)} alt={`Φωτογραφία προόδου ${photo.angle || ""}`} className="h-full w-full object-cover transition-transform group-hover:scale-105" /><span className="absolute bottom-2 left-2 rounded-full bg-black/75 px-2 py-1 text-[10px] font-extrabold text-white">{photo.angle || "φωτογραφία"}</span></a>)}</div></CardContent></Card>}<Card className="rounded-[20px] shadow-none"><CardHeader><CardTitle className="flex items-center gap-2 text-lg"><MessageSquare className="h-5 w-5" />Απάντηση coach</CardTitle></CardHeader><CardContent><Textarea value={reply} onChange={(event) => setReply(event.target.value)} disabled={!canReview} placeholder="Γράψε την αξιολόγηση ή τις επόμενες οδηγίες…" className="min-h-32 rounded-[14px]" />{canReview ? <Button onClick={() => void save()} disabled={saving} className="mt-4 h-11 rounded-full px-5 font-extrabold">{saving ? "Αποθήκευση…" : <><Check className="mr-2 h-4 w-4" />Σήμανση ως αξιολογημένη</>}</Button> : <p className="mt-3 text-sm text-muted-foreground">Η ανασκόπηση πρέπει να υποβληθεί από τον πελάτη για να αξιολογηθεί.</p>}</CardContent></Card></div></div></div>;
}

function CoachMonthlyReviewsContent() {
  const { user, logout } = useAuth();
  const [reviews, setReviews] = useState<ReviewListItem[]>([]); const [selected, setSelected] = useState<ReviewListItem | null>(null); const [detail, setDetail] = useState<ReviewDetail | null>(null); const [loading, setLoading] = useState(true); const [error, setError] = useState(""); const [search, setSearch] = useState("");
  useEffect(() => { api.get<ReviewListItem[]>("/updates/monthly-reviews").then((items) => { setReviews(items); const requestedId = Number(new URLSearchParams(window.location.search).get("reviewId")); const first = items.find((item) => item.id === requestedId) || items.find((item) => item.status === "submitted") || items[0]; if (first) setSelected(first); }).catch((reason) => setError(reason instanceof Error ? reason.message : "Δεν φορτώθηκαν οι ανασκοπήσεις.")).finally(() => setLoading(false)); }, []);
  useEffect(() => { if (!selected) { setDetail(null); return; } api.get<ReviewDetail>(`/updates/monthly-reviews/${selected.id}`).then(setDetail).catch((reason) => setError(reason instanceof Error ? reason.message : "Δεν φορτώθηκε η ανασκόπηση.")); }, [selected?.id]);
  const visible = useMemo(() => reviews.filter((item) => `${item.clientName} ${item.clientEmail}`.toLocaleLowerCase("el-GR").includes(search.trim().toLocaleLowerCase("el-GR"))), [reviews, search]);
  const submitted = reviews.filter((item) => item.status === "submitted").length;
  const markSaved = (reply: string) => { if (!selected || !detail) return; const changed = { ...selected, status: "reviewed" as const, coachReply: reply, reviewedAt: new Date().toISOString() }; setSelected(changed); setReviews((current) => current.map((item) => item.id === changed.id ? changed : item)); setDetail({ ...detail, review: { ...detail.review, status: "reviewed", coachReply: reply, reviewedAt: changed.reviewedAt } }); };
  return <CoachShell title="Μηνιαίες ανασκοπήσεις" user={user} logout={logout}><main className="mx-auto max-w-[var(--container-7xl)] space-y-5 p-4 sm:p-6 lg:p-8"><header className="flex flex-wrap items-end justify-between gap-4"><div><Link href="/coach/updates" className="inline-flex items-center gap-1 text-xs font-extrabold text-muted-foreground hover:text-foreground"><ArrowLeft className="h-3.5 w-3.5" />Updates</Link><h1 className="mt-2 text-3xl font-extrabold tracking-[-.5px]">Μηνιαίες ανασκοπήσεις</h1><p className="mt-2 text-sm text-muted-foreground">Αξιολόγησε την εικόνα κάθε κύκλου και απάντησε στον πελάτη.</p></div><Badge className="h-8 rounded-full bg-foreground px-3 text-xs font-extrabold text-accent">{submitted} για αξιολόγηση</Badge></header><div className="relative max-w-md"><Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" /><Input value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Αναζήτηση πελάτη" className="h-11 rounded-full pl-10" /></div>{error && <Card className="border-destructive/30"><CardContent className="p-4 text-sm text-destructive">{error}</CardContent></Card>}{loading ? <div className="h-80 animate-pulse rounded-[20px] bg-muted" /> : <div className="grid gap-5 xl:grid-cols-[350px_minmax(0,1fr)]"><ReviewList reviews={visible} selected={selected?.id || null} onSelect={setSelected} /><div className="min-w-0">{detail ? <Detail detail={detail} onSaved={markSaved} /> : <Card className="grid min-h-72 place-items-center rounded-[20px] shadow-none"><CardContent className="text-center text-muted-foreground">Επίλεξε μια ανασκόπηση.</CardContent></Card>}</div></div>}</main></CoachShell>;
}

export default function CoachMonthlyReviewsPage() { return <ProtectedRoute allow="coach"><CoachMonthlyReviewsContent /></ProtectedRoute>; }
