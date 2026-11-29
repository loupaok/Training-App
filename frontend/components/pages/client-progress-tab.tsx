"use client";

import { useEffect, useState } from "react";
import type { DateRange } from "react-day-picker";
import { Camera, ChevronRight, ClipboardCheck, Dumbbell, Gauge, History, Scale, X } from "lucide-react";
import { api } from "@/lib/api/client";
import { resolveMediaUrl } from "@/lib/media";
import type { ClientProgressPhoto, ClientProgressRange, ClientProgressResponse, ClientProgressWeek } from "@/types/client-progress";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Sheet, SheetContent, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { Skeleton } from "@/components/ui/skeleton";
import { DateRangePicker } from "@/components/shared/date-range-picker";

const ranges: Array<{ value: ClientProgressRange; label: string }> = [
  { value: "4w", label: "4 εβδομ." },
  { value: "3m", label: "3 μήνες" },
  { value: "all", label: "Από την αρχή" },
];

const formatDate = (value?: string | null) => value
  ? new Intl.DateTimeFormat("el-GR", { day: "numeric", month: "short", year: "numeric" }).format(new Date(value))
  : "—";

const isoDate = (value: Date) => `${value.getFullYear()}-${String(value.getMonth() + 1).padStart(2, "0")}-${String(value.getDate()).padStart(2, "0")}`;

function statusLabel(status: ClientProgressWeek["status"]) {
  if (status === "reg") return "Εγγραφή";
  if (status === "on") return "Στάλθηκε στην ώρα";
  if (status === "late") return "Εκπρόθεσμο";
  return "Δεν στάλθηκε";
}

function scoreTone(score?: number | null) {
  if (score === null || score === undefined) return "border-dashed border-[#cfcfcb] bg-transparent text-muted-foreground";
  if (score >= 75) return "border-accent bg-accent text-accent-foreground";
  if (score >= 60) return "border-[#d8ef9c] bg-[#f1fbd6] text-[#2f5200]";
  if (score >= 40) return "border-[#f1c979] bg-[#fff4dc] text-[#8a5a00]";
  return "border-[#f4b8b8] bg-[#fdecec] text-[#b42318]";
}

function scoreBarTone(score?: number | null) {
  if (score === null || score === undefined) return "border border-dashed border-[#cfcfcb] bg-transparent";
  if (score >= 75) return "bg-accent";
  if (score >= 60) return "bg-[#d8ef9c]";
  if (score >= 40) return "bg-[#e8b44a]";
  return "bg-[#e06b6b]";
}

function Rating({ value }: { value?: number | null }) {
  return <span className="flex gap-0.5" aria-label={value ? `${value}/5` : "Δεν απαντήθηκε"}>{Array.from({ length: 5 }, (_, index) => <i key={index} className={`h-1.5 w-4 rounded-full ${value && index < value ? "bg-foreground" : "bg-muted"}`} />)}</span>;
}

function WeightAndScoreOverview({ data }: { data: ClientProgressResponse }) {
  const [view, setView] = useState<"weight" | "measurements">("weight");
  const weeks = data.weeks.filter((week) => week.status !== "reg");
  const weighted = data.weeks.filter((week) => week.weight !== null && week.weight !== undefined);
  const initial = weighted[0]?.weight ?? null;
  const latest = weighted[weighted.length - 1]?.weight ?? null;
  const change = initial !== null && latest !== null ? Number(latest) - Number(initial) : null;
  const weeksElapsed = Math.max(1, weeks.length);
  const completed = weeks.filter((week) => week.status === "on" || week.status === "late").length;
  const scores = weeks.filter((week) => week.score !== null && week.score !== undefined).map((week) => Number(week.score));
  const average = scores.length ? Math.round(scores.reduce((sum, score) => sum + score, 0) / scores.length) : null;
  const trend = scores.length > 1 ? scores.at(-1)! - scores[0] : 0;
  const graphValues = weighted.map((week) => Number(week.weight));
  if (data.stats.targetWeight !== null && data.stats.targetWeight !== undefined) graphValues.push(Number(data.stats.targetWeight));
  const graphMin = graphValues.length ? Math.floor(Math.min(...graphValues) / 5) * 5 - 1 : 0;
  const graphMax = graphValues.length ? Math.ceil(Math.max(...graphValues) / 5) * 5 + 1 : 1;
  const width = 560; const height = 190; const left = 42; const right = 10; const top = 14; const bottom = 28;
  const entries = weeks.length ? weeks : data.weeks;
  const x = (index: number) => entries.length < 2 ? width / 2 : left + index * ((width - left - right) / (entries.length - 1));
  const y = (value: number) => top + ((graphMax - value) / Math.max(0.1, graphMax - graphMin)) * (height - top - bottom);
  const points = entries.map((week, index) => week.weight === null || week.weight === undefined ? null : `${x(index)},${y(Number(week.weight))}`);
  const line = points.filter(Boolean).join(" ");
  const area = line ? `${left},${height - bottom} ${line} ${x(entries.length - 1)},${height - bottom}` : "";
  const grid = [graphMax, (graphMax + graphMin) / 2, graphMin];
  const measurements: ClientProgressResponse["measurements"] = [];

  return <section className="weight-and-score-overview grid gap-5 xl:grid-cols-[minmax(0,1.25fr)_minmax(0,1fr)]">
    <style>{`.weight-and-score-overview > :nth-child(2) > :first-child > div:first-child > div:last-child { display: none; }`}</style>
    <Card className="rounded-[20px] border-border shadow-none"><CardContent className="space-y-[14px] p-5"><div className="flex flex-wrap items-center gap-3"><span className="grid h-8 w-8 shrink-0 place-items-center rounded-[10px] bg-[#0b0b0b] text-accent"><Scale className="h-[15px] w-[15px]" /></span><div className="min-w-0 flex-1"><p className="text-[15px] font-extrabold">{view === "weight" ? "Βάρος" : "Μετρήσεις"}</p>{view === "weight" ? <p className="text-[12px] text-[#6a6a6a]">{initial ?? "—"} → {latest ?? "—"}{latest !== null ? " kg" : ""}{change !== null && <><span> · </span><b className={change <= 0 ? "text-[#2f7a00]" : "text-[#b42318]"}>{change > 0 ? "+" : ""}{change.toFixed(1)} kg</b><span> σε {weeksElapsed} εβδομάδες</span></>}</p> : <p className="text-[12px] text-[#6a6a6a]">Τρέχουσες τιμές σε σύγκριση με την αρχική καταγραφή.</p>}</div><div className="flex rounded-[10px] bg-[#f4f4f2] p-[3px]"><button type="button" onClick={() => setView("weight")} className={`h-7 rounded-[8px] px-2.5 text-[12px] font-extrabold ${view === "weight" ? "bg-card shadow-sm" : "text-[#6a6a6a]"}`}>Βάρος</button><button type="button" onClick={() => setView("measurements")} className={`h-7 rounded-[8px] px-2.5 text-[12px] font-extrabold ${view === "measurements" ? "bg-card shadow-sm" : "text-[#6a6a6a]"}`}>Μετρήσεις</button></div></div>
      {view === "weight" ? (line ? <><svg viewBox={`0 0 ${width} ${height}`} className="block h-[190px] w-full overflow-visible" role="img" aria-label="Εξέλιξη βάρους">{grid.map((value) => <g key={value}><line x1={left} x2={width - right} y1={y(value)} y2={y(value)} className="stroke-[#f0f0ee]" /><text x="3" y={y(value) + 3} className="fill-[#9a9a9a] text-[10px]">{value} kg</text></g>)}{data.stats.targetWeight !== null && data.stats.targetWeight !== undefined && <><line x1={left} x2={width - right} y1={y(Number(data.stats.targetWeight))} y2={y(Number(data.stats.targetWeight))} className="stroke-[#0b0b0b]" strokeDasharray="4 4" /><text x={left + 5} y={y(Number(data.stats.targetWeight)) - 5} className="fill-[#0b0b0b] text-[10px] font-bold">Στόχος {data.stats.targetWeight} kg</text></>}<path d={`M${area}`} className="fill-accent opacity-[.18]" /><polyline points={line} fill="none" className="stroke-[#0b0b0b]" strokeWidth="2.2" />{entries.map((week, index) => { const hasWeight = week.weight !== null && week.weight !== undefined; const isLast = hasWeight && index === entries.map((entry) => entry.weight !== null && entry.weight !== undefined).lastIndexOf(true); return <g key={`${week.date}-${index}`}>{hasWeight ? <circle cx={x(index)} cy={y(Number(week.weight))} r={isLast ? 5 : 3.5} className={isLast ? "fill-accent stroke-[#0b0b0b]" : "fill-card stroke-[#0b0b0b]"} strokeWidth="1.5" /> : <circle cx={x(index)} cy={height / 2} r="5" className="fill-card stroke-[#b42318]" strokeWidth="1.5" strokeDasharray="2 2" />}<text x={x(index)} y={height - 4} textAnchor="middle" className="fill-[#9a9a9a] text-[10px]">{new Intl.DateTimeFormat("el-GR", { day: "numeric", month: "short" }).format(new Date(week.date))}</text></g>; })}</svg><div className="flex flex-wrap gap-4 text-[11px] text-[#6a6a6a]"><span className="flex items-center gap-1.5"><i className="h-[10px] w-[10px] rounded-full border-[1.5px] border-[#0b0b0b] bg-accent" />τελευταίο update</span><span className="flex items-center gap-1.5"><i className="h-[10px] w-[10px] rounded-full border-[1.5px] border-dashed border-[#b42318]" />δεν στάλθηκε update</span></div></> : <Empty text="Δεν υπάρχουν καταγεγραμμένα βάρη ακόμα." />) : <div className="grid min-h-[218px] grid-cols-2 gap-3 sm:grid-cols-3">{measurements.length ? measurements.map((item) => <div key={item.key} className="rounded-[14px] bg-muted/60 p-3"><p className="text-[11px] font-bold text-muted-foreground">{item.label}</p><b className="mt-1 block text-[19px]">{item.current} {item.unit}</b><small className={item.delta !== null && item.delta <= 0 ? "text-[#2f7a00]" : "text-[#b42318]"}>{item.delta === null ? "χωρίς σύγκριση" : `${item.delta > 0 ? "+" : ""}${item.delta} ${item.unit}`}</small></div>) : <div className="col-span-full"><Empty text="Δεν υπάρχουν μετρήσεις σώματος για το επιλεγμένο διάστημα." /></div>}</div>}</CardContent></Card>
    <Card className="rounded-[20px] border-border shadow-none"><CardContent className="space-y-[14px] p-5"><div className="flex items-center gap-3"><span className="grid h-8 w-8 shrink-0 place-items-center rounded-[10px] bg-[#0b0b0b] text-accent"><Gauge className="h-[15px] w-[15px]" /></span><div className="min-w-0 flex-1"><p className="text-[15px] font-extrabold">Σκορ εβδομάδας</p><p className="text-[12px] text-[#6a6a6a]">μέσος όρος <b className="text-[#0b0b0b]">{average ?? "—"}</b> · τάση {trend > 0 ? "↑" : trend < 0 ? "↓" : "→"}</p></div><span className="inline-flex h-6 items-center rounded-full bg-[#fff4dc] px-2.5 text-[11px] font-extrabold text-[#8a5a00]">{completed} / {weeks.length} στάλθηκαν</span></div><div className="flex h-[164px] gap-2 pt-1">{weeks.length ? weeks.map((week) => <div key={`${week.date}-${week.updateId || "miss"}`} className="flex min-w-0 flex-1 flex-col items-center gap-1.5"><b className={`text-[12px] ${week.score === null || week.score === undefined ? "text-[#b42318]" : ""}`}>{week.score ?? "—"}</b><div className="flex h-[130px] w-full items-end"><i className={`w-full rounded-[8px] ${week.score === null || week.score === undefined ? "h-full border-[1.5px] border-dashed border-[#f0b4b4]" : scoreBarTone(week.score)}`} style={week.score === null || week.score === undefined ? undefined : { height: `${Math.max(8, Math.min(100, Number(week.score)))}%` }} /></div><small className="whitespace-nowrap text-[10px] text-[#9a9a9a]">{new Intl.DateTimeFormat("el-GR", { day: "numeric", month: "short" }).format(new Date(week.date))}</small></div>) : <div className="w-full"><Empty text="Δεν υπάρχει σκορ από εβδομαδιαία updates ακόμα." /></div>}</div></CardContent></Card>
  </section>;
}

function ProgressPhotosAndTraining({ data, angle, onAngleChange, onPreview }: { data: ClientProgressResponse; angle: ClientProgressPhoto["angle"]; onAngleChange: (angle: ClientProgressPhoto["angle"]) => void; onPreview: (url: string) => void }) {
  const photos = data.photos.filter((photo) => photo.angle === angle || (angle === "front" && photo.angle === "other"));
  const [fromId, setFromId] = useState<string>("");
  const [toId, setToId] = useState<string>("");
  useEffect(() => { setFromId(String(photos[0]?.id || "")); setToId(String(photos.at(-1)?.id || "")); }, [angle, data.photos]);
  const from = photos.find((photo) => String(photo.id) === fromId) || photos[0];
  const to = photos.find((photo) => String(photo.id) === toId) || photos.at(-1);
  const maxVolume = Math.max(1, ...data.trainingMonths.map((month) => month.volumeKg));
  const monthLabel = (month: string) => new Intl.DateTimeFormat("el-GR", { month: "short" }).format(new Date(`${month}-01T12:00:00`));
  return <section className="grid gap-5 xl:grid-cols-[minmax(0,1.25fr)_minmax(0,1fr)]">
    <Card className="rounded-[20px] border-border shadow-none"><CardContent className="space-y-[14px] p-5"><div className="flex flex-wrap items-center gap-3"><span className="grid h-8 w-8 shrink-0 place-items-center rounded-[10px] bg-[#0b0b0b] text-accent"><Camera className="h-[15px] w-[15px]" /></span><div className="min-w-0 flex-1"><p className="text-[15px] font-extrabold">Σύγκριση φωτογραφιών</p><p className="text-[12px] text-[#6a6a6a]">Οποιεσδήποτε δύο εβδομάδες · η εγγραφή μετράει ως «Αρχή»</p></div><div className="flex rounded-[10px] bg-[#f4f4f2] p-[3px]">{(["front", "side", "back"] as const).map((item) => <button key={item} type="button" onClick={() => onAngleChange(item)} className={`h-7 rounded-[8px] px-2.5 text-[12px] font-extrabold ${angle === item ? "bg-card shadow-sm" : "text-[#6a6a6a]"}`}>{item === "front" ? "Μπροστά" : item === "side" ? "Πλάι" : "Πίσω"}</button>)}</div></div>{photos.length ? <div className="grid gap-3 sm:grid-cols-2">{([{ label: "Αρχή", photo: from, value: fromId, setValue: setFromId }, { label: "Τώρα", photo: to, value: toId, setValue: setToId }] as const).map(({ label, photo, value, setValue }) => <div key={label} className="min-w-0"><select value={value} onChange={(event) => setValue(event.target.value)} className="mb-2 h-9 w-full rounded-[11px] border border-[#e2e2de] bg-card px-3 text-[12px] font-extrabold outline-none focus:border-foreground">{photos.map((option) => <option key={String(option.id)} value={String(option.id)}>{option.source === "registration" ? "Αρχή · Εγγραφή" : formatDate(option.date)}</option>)}</select>{photo ? <button type="button" onClick={() => onPreview(photo.url)} className="group relative block h-[250px] w-full overflow-hidden rounded-[16px] bg-[#1a1a1a]"><img src={resolveMediaUrl(photo.url)} alt={`Φωτογραφία ${label}`} className="h-full w-full object-cover opacity-90 transition-transform group-hover:scale-[1.02]" /></button> : <Empty text="Δεν υπάρχει φωτογραφία." />}</div>)}</div> : <Empty text="Δεν υπάρχουν φωτογραφίες για αυτή τη λήψη." />}</CardContent></Card>
    <Card className="rounded-[20px] border-border shadow-none"><CardContent className="space-y-[14px] p-5"><div className="flex items-center gap-3"><span className="grid h-8 w-8 shrink-0 place-items-center rounded-[10px] bg-[#0b0b0b] text-accent"><Dumbbell className="h-[15px] w-[15px]" /></span><div className="min-w-0 flex-1"><p className="text-[15px] font-extrabold">Προπονήσεις & ρεκόρ</p><p className="text-[12px] text-[#6a6a6a]">{data.stats.completedWorkouts} ολοκληρωμένες · {data.stats.averageWorkoutsPerWeek} / εβδομάδα</p></div><span className="text-[11px] font-bold text-[#6a6a6a]">μόνο ολοκληρωμένες</span></div><div className="flex h-[96px] gap-2">{data.trainingMonths.length ? data.trainingMonths.map((month) => <div key={month.month} className="flex min-w-0 flex-1 flex-col items-center gap-1"><b className="text-[10px]">{month.volumeKg >= 1000 ? `${(month.volumeKg / 1000).toFixed(1)}t` : `${month.volumeKg}kg`}</b><div className="flex h-[66px] w-full items-end"><i className="w-full rounded-[6px] bg-[#0b0b0b]" style={{ height: `${Math.max(10, Math.round((month.volumeKg / maxVolume) * 100))}%` }} /></div><small className="text-[10px] text-[#8a8a8a]">{monthLabel(month.month)}</small></div>) : <div className="w-full"><Empty text="Δεν υπάρχουν ολοκληρωμένες προπονήσεις ακόμα." /></div>}</div><div>{data.prs.slice(0, 3).map((record) => <div key={`${record.exercise}-${record.date}`} className="flex items-center gap-3 border-t border-[#f3f3f1] py-2.5"><span className="grid h-7 w-7 shrink-0 place-items-center rounded-[8px] bg-[#f1fbd6] text-[#0b0b0b]">★</span><span className="min-w-0 flex-1"><b className="block truncate text-[13px]">{record.exercise}</b><small className="text-[11px] text-[#6a6a6a]">{formatDate(record.date)}</small></span><b className="shrink-0 text-[13px]">{record.weightKg} kg{record.reps ? ` × ${record.reps}` : ""}</b></div>)}{!data.prs.length && <Empty text="Δεν υπάρχουν ρεκόρ προπόνησης ακόμα." />}</div></CardContent></Card>
  </section>;
}

function Empty({ text }: { text: string }) { return <div className="flex min-h-28 items-center justify-center rounded-[14px] bg-muted/50 px-5 text-center text-[13px] text-muted-foreground">{text}</div>; }

type MonthlyReviewRow = { id: number; clientId: number; cycleNo: number; periodStart: string; periodEnd: string; status: "open" | "draft" | "submitted" | "reviewed" | "replied" | "expired"; dueAt: string; submittedAt?: string | null; reviewedAt?: string | null };
type MonthlyReviewDetail = { review: MonthlyReviewRow & { answers: Array<{ id: string; title: string; answers: Array<{ id: string; label: string; type: string; value: unknown }> }> }; summary: { weights: { first: number | null; last: number | null; delta: number | null }; updates: { completed: number; expected: number; averageScore: number | null }; workouts: { completed: number } }; photos: Array<{ url: string; angle?: string }> };

function MonthlyReviewSheet({ detail, onClose }: { detail: MonthlyReviewDetail | null; onClose: () => void }) {
  return <Sheet open={Boolean(detail)} onOpenChange={(open) => !open && onClose()}><SheetContent className="w-full overflow-y-auto sm:max-w-xl"><SheetHeader><SheetTitle>Μηνιαία ανασκόπηση · {detail ? `Κύκλος ${detail.review.cycleNo}` : ""}</SheetTitle></SheetHeader>{detail && <div className="space-y-5 p-4"><div className="rounded-[14px] bg-muted p-3 text-sm"><b>{formatDate(detail.review.periodStart)} – {formatDate(detail.review.periodEnd)}</b><p className="mt-1 text-xs text-muted-foreground">Updates {detail.summary.updates.completed}/{detail.summary.updates.expected} · Μ.Ο. σκορ {detail.summary.updates.averageScore ?? "—"} · Προπονήσεις {detail.summary.workouts.completed}</p></div>{detail.review.answers.map((step) => <section key={step.id}><p className="mb-2 text-xs font-extrabold uppercase tracking-[.8px] text-muted-foreground">{step.title}</p><div className="overflow-hidden rounded-[14px] border border-border">{step.answers.map((answer) => <div key={answer.id} className="border-b border-border p-3 last:border-b-0"><p className="text-xs font-bold text-muted-foreground">{answer.label}</p><p className="mt-1 whitespace-pre-wrap text-sm leading-6">{answerText(answer.value)}</p></div>)}</div></section>)}{detail.photos.length > 0 && <section><p className="mb-2 text-xs font-extrabold uppercase tracking-[.8px] text-muted-foreground">Φωτογραφίες κύκλου</p><div className="grid grid-cols-3 gap-2">{detail.photos.map((photo, index) => <a key={`${photo.url}-${index}`} href={resolveMediaUrl(photo.url)} target="_blank" rel="noreferrer" className="aspect-square overflow-hidden rounded-[12px] border"><img src={resolveMediaUrl(photo.url)} alt={photo.angle || "Φωτογραφία ανασκόπησης"} className="h-full w-full object-cover" /></a>)}</div></section>}</div>}</SheetContent></Sheet>;
}

function WeeklyReports({ weeks, clientId, onOpen }: { weeks: ClientProgressWeek[]; clientId: number | string; onOpen: (week: ClientProgressWeek) => void }) {
  const [tab, setTab] = useState<"weekly" | "monthly">("weekly");
  const [filter, setFilter] = useState<"all" | "low" | "miss">("all");
  const [reviews, setReviews] = useState<MonthlyReviewRow[]>([]);
  const [reviewsLoading, setReviewsLoading] = useState(false);
  const [selectedReview, setSelectedReview] = useState<number | null>(null);
  const [reviewDetail, setReviewDetail] = useState<MonthlyReviewDetail | null>(null);
  useEffect(() => { if (tab !== "monthly") return; let cancelled = false; setReviewsLoading(true); api.get<{ items: MonthlyReviewRow[] }>("/updates/monthly-reviews?filter=all").then((response) => { if (!cancelled) setReviews((response.items || []).filter((row) => Number(row.clientId) === Number(clientId))); }).catch(() => { if (!cancelled) setReviews([]); }).finally(() => { if (!cancelled) setReviewsLoading(false); }); return () => { cancelled = true; }; }, [tab, clientId]);
  useEffect(() => { if (!selectedReview) { setReviewDetail(null); return; } let cancelled = false; api.get<MonthlyReviewDetail>(`/updates/monthly-reviews/${selectedReview}`).then((detail) => { if (!cancelled) setReviewDetail(detail); }).catch(() => { if (!cancelled) setReviewDetail(null); }); return () => { cancelled = true; }; }, [selectedReview]);
  const allWeeks = [...weeks].filter((week) => week.status !== "reg").reverse();
  const visible = allWeeks.filter((week) => filter === "all" || (filter === "low" ? Number(week.score ?? 101) < 60 : week.status === "miss"));
  const previousWeight = (week: ClientProgressWeek) => {
    const index = weeks.indexOf(week);
    return weeks.slice(0, index).reverse().find((item) => item.weight !== null && item.weight !== undefined)?.weight ?? null;
  };
  const statusClass = (status: MonthlyReviewRow["status"]) => status === "submitted" ? "bg-accent text-accent-foreground" : status === "reviewed" || status === "replied" ? "bg-foreground text-accent" : status === "draft" ? "bg-[#fff4dc] text-[#8a5a00]" : status === "expired" ? "bg-[#fdecec] text-[#b42318]" : "bg-muted text-muted-foreground";
  const statusText: Record<MonthlyReviewRow["status"], string> = { open: "Ανοιχτή", draft: "Πρόχειρη", submitted: "Για αξιολόγηση", reviewed: "Αξιολογήθηκε", replied: "Απαντήθηκε", expired: "Έληξε" };
  return <Card className="overflow-hidden rounded-[20px] border-border shadow-none"><CardContent className="space-y-4 p-5"><div className="flex flex-col gap-3 sm:flex-row sm:items-center"><span className="grid h-8 w-8 shrink-0 place-items-center rounded-[10px] bg-[#0b0b0b] text-accent">{tab === "weekly" ? <History className="h-[15px] w-[15px]" /> : <ClipboardCheck className="h-[15px] w-[15px]" />}</span><div className="min-w-0 flex-1"><p className="text-[15px] font-extrabold">{tab === "weekly" ? "Εβδομαδιαία updates" : "Μηνιαίες ανασκοπήσεις"}</p><p className="text-[12px] text-[#6a6a6a]">{tab === "weekly" ? "Κλικ για όλες τις απαντήσεις, φωτογραφίες και απάντηση στον πελάτη." : "Οι μηνιαίες ανασκοπήσεις του συγκεκριμένου πελάτη."}</p></div><div className="flex rounded-[10px] bg-[#f4f4f2] p-[3px]"><button type="button" onClick={() => setTab("weekly")} className={`h-7 rounded-[8px] px-2.5 text-[12px] font-extrabold ${tab === "weekly" ? "bg-card shadow-sm" : "text-[#6a6a6a]"}`}>Εβδομαδιαία</button><button type="button" onClick={() => setTab("monthly")} className={`h-7 rounded-[8px] px-2.5 text-[12px] font-extrabold ${tab === "monthly" ? "bg-card shadow-sm" : "text-[#6a6a6a]"}`}>Μηνιαίες</button></div></div>
    {tab === "weekly" ? <><div className="flex flex-wrap gap-1.5">{([ ["all", "Όλα"], ["low", "Σκορ < 60"], ["miss", "Λείπουν"] ] as const).map(([value, label]) => <button key={value} type="button" onClick={() => setFilter(value)} className={`h-7 rounded-full px-3 text-[11px] font-extrabold ${filter === value ? "bg-foreground text-background" : "bg-[#f4f4f2] text-[#555]"}`}>{label}</button>)}</div><div className="overflow-x-auto"><div className="min-w-[980px] text-[13px]"><div className="grid grid-cols-[84px_92px_84px_repeat(4,54px)_54px_minmax(150px,1fr)_92px] gap-2.5 px-1.5 pb-2 text-[10px] font-extrabold tracking-[.6px] text-[#8a8a8a]"><span>ΕΒΔΟΜΑΔΑ</span><span>ΒΑΡΟΣ</span><span>ΣΚΟΡ</span><span>ΔΙΑΤΡ.</span><span>ΠΡΟΓΡ.</span><span>ΥΠΝΟΣ</span><span>ΑΠΟΚ.</span><span>ΦΩΤΟ</span><span>ΣΗΜΕΙΩΣΗ ΠΕΛΑΤΗ</span><span /></div>{visible.map((week) => { const prior = previousWeight(week); const delta = week.weight !== null && week.weight !== undefined && prior !== null ? Number(week.weight) - Number(prior) : null; if (week.status === "miss") return <div key={week.date} className="grid grid-cols-[84px_1fr_110px] items-center gap-2.5 border-t border-[#f3f3f1] bg-[#fff8f8] px-1.5 py-3"><b>{formatDate(week.date)}</b><span className="flex items-center gap-1.5 font-bold text-[#b42318]"><i className="h-3 w-3 rotate-45 border border-[#b42318]" />Δεν στάλθηκε update</span><span /></div>; return <button key={`${week.date}-${week.updateId}`} type="button" onClick={() => onOpen(week)} className="grid w-full grid-cols-[84px_92px_84px_repeat(4,54px)_54px_minmax(150px,1fr)_92px] items-center gap-2.5 border-t border-[#f3f3f1] px-1.5 py-3 text-left hover:bg-[#fcfdf6]"><span className="flex flex-col gap-1"><b>{formatDate(week.date)}</b><small className={`w-fit rounded-full px-2 py-0.5 text-[10px] font-extrabold ${week.status === "late" ? "bg-[#fff4dc] text-[#8a5a00]" : "bg-[#f1fbd6] text-[#2f5200]"}`}>{week.status === "late" ? "εκπρόθεσμο" : "στην ώρα"}</small></span><span className="flex flex-col"><b>{week.weight ?? "—"}{week.weight !== null && week.weight !== undefined ? " kg" : ""}</b>{delta !== null && <small className={delta <= 0 ? "text-[#2f7a00]" : "text-[#b42318]"}>{delta > 0 ? "+" : ""}{delta.toFixed(1)}</small>}</span><span><i className={`inline-flex h-6 items-center rounded-full border px-2 text-[11px] font-extrabold not-italic ${scoreTone(week.score)}`}>{week.score ?? "—"}{week.score !== null && week.score !== undefined ? "/100" : ""}</i></span>{(["diet", "training", "sleep", "recovery"] as const).map((key) => <Rating key={key} value={week.ratings?.[key]} />)}<span className="flex items-center gap-1 text-[12px] font-extrabold"><Camera className="h-[13px] w-[13px]" />{week.photos?.length || 0}</span><span className="truncate text-[12px] text-[#555]">{week.note || "—"}</span><span className="justify-self-end inline-flex h-[30px] items-center gap-1 rounded-full border border-[#d6d6d2] bg-card px-3 text-[12px] font-extrabold">Άνοιγμα <ChevronRight className="h-3.5 w-3.5" /></span></button>; })}{!visible.length && <Empty text="Δεν υπάρχουν updates για το φίλτρο που επέλεξες." />}</div></div></> : <div className="space-y-2">{reviewsLoading ? <Skeleton className="h-24 w-full rounded-[14px]" /> : reviews.length ? reviews.map((review) => <button key={review.id} type="button" onClick={() => setSelectedReview(review.id)} className="flex w-full items-center gap-3 rounded-[14px] border border-border p-3 text-left transition-colors hover:bg-muted/50"><span className="grid h-9 w-9 place-items-center rounded-[11px] bg-muted"><ClipboardCheck className="h-4 w-4" /></span><span className="min-w-0 flex-1"><b className="block text-[13px]">Κύκλος {review.cycleNo}</b><small className="block text-[11px] text-muted-foreground">{formatDate(review.periodStart)} – {formatDate(review.periodEnd)}</small></span><span className={`rounded-full px-2 py-1 text-[10px] font-extrabold ${statusClass(review.status)}`}>{statusText[review.status]}</span><ChevronRight className="h-4 w-4" /></button>) : <Empty text="Δεν υπάρχουν μηνιαίες ανασκοπήσεις για τον πελάτη ακόμα." />}</div>}<MonthlyReviewSheet detail={reviewDetail} onClose={() => setSelectedReview(null)} /></CardContent></Card>;
}

function ProgressSkeleton() { return <div className="space-y-5">{Array.from({ length: 4 }, (_, index) => <Skeleton key={index} className="h-52 w-full rounded-[20px]" />)}</div>; }

function answerText(value: unknown) {
  if (value === null || value === undefined || value === "") return "—";
  if (Array.isArray(value)) return value.join(", ");
  if (typeof value === "object") {
    const record = value as { chips?: unknown; text?: unknown; value?: unknown };
    return [Array.isArray(record.chips) ? record.chips.join(", ") : "", typeof record.text === "string" ? record.text : "", record.value === undefined ? "" : String(record.value)].filter(Boolean).join(" · ") || "Συμπληρώθηκε";
  }
  return String(value);
}

function UpdateSheet({ week, onClose }: { week: ClientProgressWeek | null; onClose: () => void }) {
  const groups = (week?.answers || []).reduce<Record<string, NonNullable<ClientProgressWeek["answers"]>>>(
    (result, answer) => { (result[answer.step] ||= []).push(answer); return result; },
    {},
  );
  return <Sheet open={Boolean(week)} onOpenChange={(open) => !open && onClose()}><SheetContent className="w-full overflow-y-auto sm:max-w-xl"><SheetHeader><SheetTitle>Update · {formatDate(week?.date)}</SheetTitle></SheetHeader>{week && <div className="space-y-5 p-4"><div className="flex flex-wrap gap-2"><Badge className={`rounded-full border ${scoreTone(week.score)}`}>{week.score === null || week.score === undefined ? "Χωρίς σκορ" : `${week.score}/100`}</Badge><Badge variant="outline" className="rounded-full">{statusLabel(week.status)}</Badge></div><div className="grid grid-cols-2 gap-3">{[["Διατροφή", week.ratings?.diet], ["Προπόνηση", week.ratings?.training], ["Ύπνος", week.ratings?.sleep], ["Αποκατάσταση", week.ratings?.recovery]].map(([label, value]) => <div key={String(label)} className="rounded-[14px] border border-border p-3"><p className="text-[12px] font-bold text-muted-foreground">{label}</p><div className="mt-2"><Rating value={Number(value) || null} /></div></div>)}</div>{Object.entries(groups).map(([step, answers]) => <section key={step}><p className="mb-2 text-xs font-extrabold uppercase tracking-[.8px] text-muted-foreground">{step}</p><div className="overflow-hidden rounded-[14px] border border-border">{answers.map((answer) => <div key={`${answer.step}-${answer.label}`} className="border-b border-border p-3 last:border-b-0"><p className="text-xs font-bold text-muted-foreground">{answer.label}</p><p className="mt-1 whitespace-pre-wrap text-sm leading-6">{answerText(answer.value)}</p></div>)}</div></section>)}{week.weight !== null && week.weight !== undefined && <p className="rounded-[14px] bg-muted p-3 text-sm font-extrabold">Βάρος: {week.weight} kg</p>}{week.note && <div><p className="text-xs font-extrabold uppercase tracking-[.8px] text-muted-foreground">Σημείωση</p><p className="mt-2 whitespace-pre-wrap rounded-[14px] border border-border p-3 text-sm leading-6">{week.note}</p></div>}{Boolean(week.photos?.length) && <div><p className="mb-2 text-xs font-extrabold uppercase tracking-[.8px] text-muted-foreground">Φωτογραφίες</p><div className="grid grid-cols-3 gap-2">{week.photos?.map((photo) => <a key={String(photo.id)} href={resolveMediaUrl(photo.url)} target="_blank" rel="noreferrer" className="aspect-square overflow-hidden rounded-[12px] border"><img src={resolveMediaUrl(photo.url)} alt="Φωτογραφία update" className="h-full w-full object-cover" /></a>)}</div></div>}</div>}</SheetContent></Sheet>;
}

export function ClientProgressTab({ clientId }: { clientId: number | string; clientName: string }) {
  const [range, setRange] = useState<ClientProgressRange>("4w");
  const [calendarRange, setCalendarRange] = useState<DateRange | undefined>();
  const [data, setData] = useState<ClientProgressResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [selected, setSelected] = useState<ClientProgressWeek | null>(null);
  const [angle, setAngle] = useState<ClientProgressPhoto["angle"]>("front");
  const [preview, setPreview] = useState<string | null>(null);

  useEffect(() => { let cancelled = false; setLoading(true); const query = calendarRange?.from && calendarRange.to ? `from=${isoDate(calendarRange.from)}&to=${isoDate(calendarRange.to)}` : `range=${range}`; api.get<ClientProgressResponse>(`/clients/${clientId}/progress?${query}`).then((response) => { if (!cancelled) setData(response); }).catch(() => { if (!cancelled) setData(null); }).finally(() => { if (!cancelled) setLoading(false); }); return () => { cancelled = true; }; }, [clientId, range, calendarRange]);

  const filteredPhotos = (data?.photos || []).filter((photo) => photo.angle === angle || (angle === "front" && photo.angle === "other"));
  const firstPhoto = filteredPhotos[0];
  const lastPhoto = filteredPhotos[filteredPhotos.length - 1];

  if (loading) return <ProgressSkeleton />;
  if (!data) return <Empty text="Δεν ήταν δυνατή η φόρτωση της προόδου. Δοκίμασε ξανά." />;

  return <div className="space-y-5">
    <div className="flex flex-col gap-2 sm:flex-row sm:items-center"><div className="flex w-full gap-1 overflow-x-auto rounded-full bg-muted p-1 sm:w-fit">{ranges.map((item) => <button key={item.value} type="button" onClick={() => { setCalendarRange(undefined); setRange(item.value); }} className={`h-9 shrink-0 rounded-full px-4 text-[12px] font-extrabold ${!calendarRange && range === item.value ? "bg-foreground text-background" : "text-muted-foreground hover:bg-card hover:text-foreground"}`}>{item.label}</button>)}</div><DateRangePicker value={calendarRange} onChange={setCalendarRange} className="shrink-0" />{calendarRange?.from && <Button type="button" variant="ghost" onClick={() => setCalendarRange(undefined)} className="h-9 shrink-0 rounded-full px-3 text-xs font-extrabold">Επαναφορά</Button>}</div>

    <WeightAndScoreOverview data={data} />

    <WeeklyReports weeks={data.weeks} clientId={clientId} onOpen={setSelected} />

    <ProgressPhotosAndTraining data={data} angle={angle} onAngleChange={setAngle} onPreview={setPreview} />

    <div className="hidden">
    <Card className="rounded-[20px] border-border shadow-none"><CardHeader className="flex-col gap-3 sm:flex-row sm:items-center sm:justify-between"><CardTitle className="text-[18px]">Σύγκριση φωτογραφιών</CardTitle><div className="flex gap-1 rounded-full bg-muted p-1">{(["front", "side", "back"] as const).map((value) => <button key={value} type="button" onClick={() => setAngle(value)} className={`h-8 rounded-full px-3 text-[12px] font-extrabold ${angle === value ? "bg-foreground text-background" : "text-muted-foreground"}`}>{value === "front" ? "Μπροστά" : value === "side" ? "Πλάι" : "Πίσω"}</button>)}</div></CardHeader><CardContent>{firstPhoto && lastPhoto ? <div className="grid gap-4 sm:grid-cols-2">{([{ label: "Αρχή", photo: firstPhoto }, { label: "Τώρα", photo: lastPhoto }] as Array<{ label: string; photo: ClientProgressPhoto }>).map(({ label, photo }) => <button key={label} type="button" onClick={() => setPreview(photo.url)} className="group overflow-hidden rounded-[16px] border border-border text-left"><div className="relative aspect-[4/5] bg-muted"><img src={resolveMediaUrl(photo.url)} alt={`Φωτογραφία ${label}`} className="h-full w-full object-cover transition-transform group-hover:scale-[1.02]" /></div><div className="flex items-center justify-between p-3"><b className="text-[13px]">{label}</b><span className="text-[12px] text-muted-foreground">{formatDate(photo.date)}</span></div></button>)}</div> : <Empty text="Χρειάζονται τουλάχιστον δύο φωτογραφίες για σύγκριση." />}</CardContent></Card>

    <section className="body-measurements-and-records grid gap-5 lg:grid-cols-2"><style>{`.body-measurements-and-records > :nth-child(2) { display: none; }`}</style><Card className="rounded-[20px] border-border shadow-none"><CardHeader><CardTitle className="flex items-center gap-2 text-[18px]">Μετρήσεις σώματος</CardTitle></CardHeader><CardContent className="grid grid-cols-2 gap-3 sm:grid-cols-3">{data.measurements.map((item) => <div key={item.key} className="rounded-[14px] bg-muted/60 p-3"><p className="text-[11px] font-bold text-muted-foreground">{item.label}</p><b className="mt-1 block text-[19px]">{item.current ?? "—"}{item.current !== null && item.current !== undefined ? ` ${item.unit}` : ""}</b></div>)}</CardContent></Card><Card className="rounded-[20px] border-border shadow-none"><CardHeader><CardTitle className="flex items-center gap-2 text-[18px]"><Dumbbell className="h-5 w-5" />Ρεκόρ προπόνησης</CardTitle></CardHeader><CardContent className="space-y-2">{data.prs.length ? data.prs.slice(0, 5).map((record) => <div key={`${record.exercise}-${record.date}`} className="flex items-center justify-between gap-3 rounded-[14px] bg-muted/60 p-3"><span className="min-w-0"><b className="block truncate text-[13px]">{record.exercise}</b><small className="text-[11px] text-muted-foreground">{formatDate(record.date)}</small></span><b className="shrink-0 text-[14px]">{record.weightKg} kg{record.reps ? ` × ${record.reps}` : ""}</b></div>) : <Empty text="Δεν υπάρχουν καταγεγραμμένα ρεκόρ ακόμα." />}</CardContent></Card></section>

    </div>
    <UpdateSheet week={selected} onClose={() => setSelected(null)} />
    <Sheet open={Boolean(preview)} onOpenChange={(open) => !open && setPreview(null)}><SheetContent className="w-full p-3 sm:max-w-3xl"><Button type="button" variant="ghost" size="icon" onClick={() => setPreview(null)} className="absolute right-5 top-5 z-10 rounded-full bg-card"><X className="h-4 w-4" /></Button>{preview && <img src={resolveMediaUrl(preview)} alt="Φωτογραφία προόδου" className="h-full max-h-[90vh] w-full rounded-[16px] object-contain" />}</SheetContent></Sheet>
  </div>;
}
