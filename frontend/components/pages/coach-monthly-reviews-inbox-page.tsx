"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { toast } from "sonner";
import { AlertTriangle, Bell, Check, ChevronLeft, ChevronRight, ClipboardCheck, Play, Search, Send, X } from "lucide-react";
import { ProtectedRoute } from "@/components/auth/protected-route";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Sheet, SheetContent } from "@/components/ui/sheet";
import { Skeleton } from "@/components/ui/skeleton";
import { Textarea } from "@/components/ui/textarea";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { UserAvatar } from "@/components/shared/user-avatar";
import { api } from "@/lib/api/client";
import { getInitials } from "@/lib/media";

export type Status = "submitted" | "reviewed" | "replied" | "expired";
type FlagLevel = "red" | "amber";
export type Flag = { type: string; level: FlagLevel; label: string; field: string; commentField: string };
export type Satisfaction = {
  training: number | null; nutrition: number | null; consistency: number | null; communication: number | null;
  trainingLabel?: string | null; nutritionLabel?: string | null; consistencyLabel?: string | null; communicationLabel?: string | null;
};
export type Summary = { weights: { first: number | null; last: number | null; delta: number | null }; updates: { completed: number; expected: number; averageScore: number | null }; workouts: { completed: number; planned: number | null } };
export type Review = {
  id: number; clientId: number; clientName: string; clientEmail: string; clientPhoto?: string | null;
  planName?: string | null; planDurationMonths?: number | null;
  cycleNo: number; periodStart: string; periodEnd: string; status: Status; dueAt: string;
  submittedAt?: string | null; reviewedAt?: string | null; coachReply?: string | null;
  flags: Flag[]; summary: Summary; satisfaction: Satisfaction;
};
export type Answer = { id: string; label: string; type: string; value: unknown };
export type AnswerStep = { id: string; title: string; answers: Answer[] };
export type Detail = { review: Review & { answers: AnswerStep[] }; summary: Summary; photos: Array<{ url: string; angle: string; week_start: string }> };
type Counts = {
  pending: number; flagged: number; reviewed: number; missing: number; all: number;
  oldestPendingSubmittedAt?: string | null; redCount: number; amberCount: number;
  topRedFlag: { clientName: string; label: string } | null; amberCategories: string[];
};
type Filter = "pending" | "flagged" | "reviewed" | "missing" | "all";
function planLabel(planName?: string | null, durationMonths?: number | null) {
  if (!planName) return null;
  const base = planName.replace(/\s*[·•]\s*\d+\s*μ(ή|η)ν(ας|ες)?\s*$/i, "").trim() || planName;
  return durationMonths ? `${base} · ${durationMonths}μ` : base;
}

const statusText: Record<Status, string> = { submitted: "Προς έλεγχο", reviewed: "Ελέγχθηκε", replied: "Απαντήθηκε", expired: "Δεν υποβλήθηκε" };
const statusClass: Record<Status, string> = { submitted: "bg-accent text-accent-foreground", reviewed: "bg-muted text-muted-foreground", replied: "bg-foreground text-accent", expired: "bg-[#fdecec] text-[#b42318]" };
const monthFormatter = new Intl.DateTimeFormat("el-GR", { month: "long", year: "numeric" });
const shortDateFormatter = new Intl.DateTimeFormat("el-GR", { day: "numeric", month: "short" });
const timeFormatter = new Intl.DateTimeFormat("el-GR", { hour: "2-digit", minute: "2-digit" });

function date(value?: string | null) { return value ? shortDateFormatter.format(new Date(value)) : "—"; }
function dateTimeLabel(value?: string | null) {
  if (!value) return "—";
  const diffDays = Math.round((Date.now() - new Date(value).getTime()) / 86_400_000);
  const day = diffDays <= 0 ? "σήμερα" : diffDays === 1 ? "χθες" : date(value);
  return `${day} ${timeFormatter.format(new Date(value))}`;
}
function relativeOrDate(value?: string | null) {
  if (!value) return "—";
  const diffDays = Math.round((Date.now() - new Date(value).getTime()) / 86_400_000);
  if (diffDays <= 0) return "σήμερα";
  if (diffDays === 1) return "χθες";
  if (diffDays < 7) return `πριν ${diffDays} ημέρες`;
  return date(value);
}
function monthOptions() {
  const options: Array<{ value: string; label: string }> = [];
  const cursor = new Date();
  cursor.setDate(1);
  for (let index = 0; index < 13; index += 1) {
    const value = `${cursor.getFullYear()}-${String(cursor.getMonth() + 1).padStart(2, "0")}`;
    options.push({ value, label: monthFormatter.format(cursor) });
    cursor.setMonth(cursor.getMonth() - 1);
  }
  return options;
}
function answerText(value: unknown) {
  if (value === null || value === undefined || value === "") return "— δεν απάντησε";
  if (typeof value === "boolean") return value ? "Ναι" : "Όχι";
  if (Array.isArray(value)) return value.join(", ");
  if (typeof value === "object") { const object = value as { chips?: string[]; text?: string }; return [object.chips?.join(", "), object.text].filter(Boolean).join(" · ") || "Συμπληρώθηκε"; }
  return String(value);
}
function satisfactionTone(value: number | null) { if (value == null) return "bg-muted"; if (value >= 4) return "bg-accent"; if (value === 3) return "bg-[#f2cf7a]"; return "bg-[#e06b6b]"; }

function SatisfactionBars({ satisfaction }: { satisfaction: Satisfaction }) {
  const items: Array<{ key: "training" | "nutrition" | "consistency" | "communication"; label: string }> = [
    { key: "training", label: "Προπόνηση" }, { key: "nutrition", label: "Διατροφή" },
    { key: "consistency", label: "Συνέπεια" }, { key: "communication", label: "Επικοινωνία" },
  ];
  return <span className="grid w-fit grid-cols-2 gap-x-2.5 gap-y-1">{items.map((item) => {
    const value = satisfaction[item.key] ?? null;
    const tone = satisfactionTone(value);
    return <Tooltip key={item.key}><TooltipTrigger render={<span className="flex gap-0.5" />}>{Array.from({ length: 5 }, (_, index) => <i key={index} className={`h-2.5 w-1 rounded-full ${value != null && index < value ? tone : "bg-muted"}`} />)}</TooltipTrigger><TooltipContent>{item.label}{value != null ? `: ${value}/5` : ": —"}</TooltipContent></Tooltip>;
  })}</span>;
}

function FlagBadges({ flags }: { flags: Flag[] }) {
  if (!flags.length) return <span className="text-xs text-muted-foreground">—</span>;
  return <div className="flex flex-wrap gap-1">{flags.map((flag, index) => <Badge key={index} className={`h-5 rounded-full px-2 text-[10px] font-extrabold ${flag.level === "red" ? "bg-[#fdecec] text-[#b42318]" : "bg-[#fff4dc] text-[#8a5a00]"}`}>{flag.label}</Badge>)}</div>;
}

function Metric({ label, value, lime }: { label: string; value: string | number; lime?: boolean }) {
  return <div className={`rounded-[12px] p-2.5 ${lime ? "bg-accent text-accent-foreground" : "bg-muted"}`}><p className={`text-[10px] font-bold ${lime ? "text-black/70" : "text-muted-foreground"}`}>{label}</p><b className="mt-0.5 block text-[16px]">{value}</b></div>;
}

function StatCards({ counts, filter, onSelect }: { counts: Counts; filter: Filter; onSelect: (filter: Filter) => void }) {
  const cardClass = "rounded-[18px] border bg-card px-4 py-3.5 text-left transition-transform active:scale-[.97] hover:border-foreground/30 focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-[var(--sp-lime-glow)]";
  return <div className="grid grid-cols-2 gap-3 sm:grid-cols-5">
    <button type="button" onClick={() => onSelect("pending")} className={`rounded-[18px] bg-foreground px-4 py-3.5 text-left transition-transform active:scale-[.97] ${filter === "pending" ? "ring-2 ring-accent" : ""}`}>
      <p className="text-[11px] font-bold text-background/55">Προς έλεγχο</p>
      <p className="mt-0.5 text-[26px] font-black italic leading-tight tracking-tight text-accent">{counts.pending}</p>
      <p className="mt-0.5 truncate text-[11px] text-background/70">{counts.oldestPendingSubmittedAt ? `η παλαιότερη από ${date(counts.oldestPendingSubmittedAt)}` : "—"}</p>
    </button>
    <button type="button" onClick={() => onSelect("flagged")} className={`${cardClass} border-[#f3c4c0] ${filter === "flagged" ? "ring-2 ring-[#b42318]" : ""}`}>
      <p className="text-[11px] font-bold text-muted-foreground">Με κόκκινη σημάνση</p>
      <p className="mt-0.5 text-[26px] font-black italic leading-tight tracking-tight text-[#b42318]">{counts.redCount}</p>
      <p className="mt-0.5 truncate text-[11px] text-muted-foreground">{counts.topRedFlag ? `${counts.topRedFlag.clientName} · ${counts.topRedFlag.label}` : "—"}</p>
    </button>
    <button type="button" onClick={() => onSelect("flagged")} className={`${cardClass} ${filter === "flagged" ? "ring-2 ring-[#8a5a00]" : ""}`}>
      <p className="text-[11px] font-bold text-muted-foreground">Με κίτρινη σημάνση</p>
      <p className="mt-0.5 text-[26px] font-black italic leading-tight tracking-tight">{counts.amberCount}</p>
      <p className="mt-0.5 truncate text-[11px] text-muted-foreground">{counts.amberCategories.length ? counts.amberCategories.join(" · ") : "—"}</p>
    </button>
    <button type="button" onClick={() => onSelect("missing")} className={`${cardClass} ${filter === "missing" ? "ring-2 ring-foreground" : ""}`}>
      <p className="text-[11px] font-bold text-muted-foreground">Δεν υποβλήθηκαν</p>
      <p className="mt-0.5 text-[26px] font-black italic leading-tight tracking-tight">{counts.missing}</p>
      <p className="mt-0.5 text-[11px] text-muted-foreground">έληξε η προθεσμία</p>
    </button>
    <button type="button" onClick={() => onSelect("reviewed")} className={`${cardClass} ${filter === "reviewed" ? "ring-2 ring-foreground" : ""}`}>
      <p className="text-[11px] font-bold text-muted-foreground">Ελέγχθηκαν</p>
      <p className="mt-0.5 text-[26px] font-black italic leading-tight tracking-tight">{counts.reviewed}</p>
      <p className="mt-0.5 text-[11px] text-muted-foreground">σύνολο</p>
    </button>
  </div>;
}

function satisfactionAverage(satisfaction: Satisfaction) {
  const values = [satisfaction.training, satisfaction.nutrition, satisfaction.consistency, satisfaction.communication].filter((value): value is number => value != null);
  return values.length ? (values.reduce((sum, value) => sum + value, 0) / values.length).toFixed(1) : "—";
}

function CycleComparison({ clientId, currentReviewId }: { clientId: number; currentReviewId: number }) {
  const [rows, setRows] = useState<Review[] | null>(null);
  useEffect(() => {
    let cancelled = false;
    setRows(null);
    api.get<{ items: Review[] }>(`/updates/monthly-reviews?filter=all&clientId=${clientId}`)
      .then((response) => { if (!cancelled) setRows(response.items); })
      .catch(() => { if (!cancelled) setRows([]); });
    return () => { cancelled = true; };
  }, [clientId]);

  if (!rows) return <div className="rounded-[14px] border p-3 text-[12px] text-muted-foreground">Φόρτωση κύκλων…</div>;
  const sorted = [...rows].sort((a, b) => a.cycleNo - b.cycleNo);
  if (sorted.length < 2) return <div className="rounded-[14px] border p-3 text-[12px] text-muted-foreground">Δεν υπάρχουν άλλοι κύκλοι για σύγκριση ακόμα.</div>;

  return <div className="overflow-hidden rounded-[14px] border">
    <div className="grid grid-cols-4 gap-2 bg-muted px-3 py-2 text-[10px] font-extrabold tracking-[.6px] text-muted-foreground"><span>ΚΥΚΛΟΣ</span><span>ΒΑΡΟΣ Δ</span><span>ΣΚΟΡ</span><span>ΙΚΑΝ. Μ.Ο.</span></div>
    {sorted.map((row) => <div key={row.id} className={`grid grid-cols-4 gap-2 border-t px-3 py-2 text-[12px] ${row.id === currentReviewId ? "bg-accent/15 font-extrabold" : ""}`}>
      <span>{row.cycleNo}ος μήνας</span>
      <span>{row.summary.weights.delta == null ? "—" : `${row.summary.weights.delta > 0 ? "+" : ""}${row.summary.weights.delta} kg`}</span>
      <span>{row.summary.updates.averageScore ?? "—"}</span>
      <span>{satisfactionAverage(row.satisfaction)}</span>
    </div>)}
  </div>;
}

function findAnswer(detail: Detail | null, id: string): Answer | undefined {
  for (const step of detail?.review.answers || []) { const found = step.answers.find((answer) => answer.id === id); if (found) return found; }
  return undefined;
}

function buildReplyDraft(detail: Detail) {
  const priority = findAnswer(detail, "next_cycle_priority")?.value;
  const goalChanged = findAnswer(detail, "goal_unchanged")?.value === false;
  const newGoal = goalChanged ? findAnswer(detail, "new_goal")?.value : null;
  const lines: string[] = [];
  if (priority) lines.push(`Προτεραιότητα επόμενου κύκλου: ${answerText(priority)}`);
  if (newGoal) lines.push(`Νέος στόχος: ${answerText(newGoal)}`);
  lines.push("", "Τι αλλάζει στο πλάνο:", "");
  return lines.join("\n");
}

export function ReviewSheet({ detail, loading, queueMode, index, total, onClose, onMove, onReview, onReply, onRemind }: {
  detail: Detail | null; loading: boolean; queueMode: boolean; index: number; total: number;
  onClose: () => void; onMove: (direction: -1 | 1) => void;
  onReview: () => Promise<void>; onReply: (message: string) => Promise<void>; onRemind: () => Promise<void>;
}) {
  const [reply, setReply] = useState(""); const [saving, setSaving] = useState<"review" | "reply" | "remind" | null>(null);
  const [showComparison, setShowComparison] = useState(false);
  const replyRef = useRef<HTMLTextAreaElement>(null);
  useEffect(() => setReply(detail ? detail.review.coachReply || buildReplyDraft(detail) : ""), [detail?.review.id, detail?.review.coachReply]);
  useEffect(() => setShowComparison(false), [detail?.review.id]);

  useEffect(() => {
    if (!detail) return;
    const handler = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      const typing = target && ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName);
      if (event.key === "Escape") { onClose(); return; }
      if (typing) return;
      if (event.key === "j" || event.key === "J" || event.key === "ArrowRight") onMove(1);
      else if (event.key === "k" || event.key === "K" || event.key === "ArrowLeft") onMove(-1);
      else if (event.key === "e" || event.key === "E") void mark();
      else if (event.key === "r" || event.key === "R") replyRef.current?.focus();
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [detail?.review.id]);

  const review = detail?.review;
  const delta = detail?.summary.weights.delta;
  const expired = review?.status === "expired";
  const reviewed = review?.status === "reviewed" || review?.status === "replied";
  const alreadySent = review?.status === "replied" && reply.trim() === (review.coachReply || "").trim();
  const mark = async () => { if (!review || expired || reviewed) return; setSaving("review"); try { await onReview(); } finally { setSaving(null); } };
  const send = async () => { if (!review || expired || !reply.trim()) return; setSaving("reply"); try { await onReply(reply.trim()); } finally { setSaving(null); } };

  return <Sheet open={Boolean(detail) || loading} onOpenChange={(open) => !open && onClose()}>
    <SheetContent className="w-full overflow-y-auto border-0 p-0 sm:max-w-[580px]">
      <div className="sticky top-0 z-10 flex flex-col gap-3 border-b bg-card px-6 py-4">
        <div className="flex items-center gap-2">
          {index >= 0 && total > 0 && <Badge className="h-6 rounded-full bg-foreground px-2.5 text-[11px] font-extrabold text-accent"><Play className="mr-1 h-2.5 w-2.5 fill-current" />{queueMode ? "Έλεγχος · " : ""}{index + 1} / {total}</Badge>}
          <div className="flex-1" />
          {total > 1 && <>
            <Button variant="outline" size="icon" className="h-[34px] w-[34px] rounded-full" disabled={index <= 0} onClick={() => onMove(-1)}><ChevronLeft className="h-4 w-4" /></Button>
            <Button variant="outline" size="icon" className="h-[34px] w-[34px] rounded-full" disabled={index >= total - 1} onClick={() => onMove(1)}><ChevronRight className="h-4 w-4" /></Button>
          </>}
          <Button variant="outline" size="icon" className="h-[34px] w-[34px] rounded-full" onClick={onClose}><X className="h-4 w-4" /></Button>
        </div>
        {review && <div className="flex items-center gap-3">
          <UserAvatar initials={getInitials(review.clientName || review.clientEmail)} photoUrl={review.clientPhoto} size="h-[34px] w-[34px] shrink-0" />
          <div className="min-w-0 flex-1">
            <p className="truncate text-[19px] font-extrabold tracking-[-.3px]">{review.clientName || review.clientEmail}</p>
            <p className="mt-0.5 truncate text-[12px] text-muted-foreground">Μηνιαία ανασκόπηση · {review.cycleNo}ος μήνας · υποβλήθηκε {dateTimeLabel(review.submittedAt)}</p>
          </div>
          <div className="flex shrink-0 flex-col items-end gap-1">
            <Link href={`/clients/${review.clientId}`} className="text-[12px] font-extrabold hover:underline">Καρτέλα πελάτη ↗</Link>
            <button type="button" onClick={() => setShowComparison((value) => !value)} className="text-[12px] font-bold text-muted-foreground hover:text-foreground hover:underline">Σύγκριση μηνών</button>
          </div>
        </div>}
      </div>

      {loading || !detail ? <div className="space-y-4 p-6"><Skeleton className="h-20 w-full" /><Skeleton className="h-32 w-full" /><Skeleton className="h-48 w-full" /></div> : <div className="space-y-5 px-6 py-5">
        {showComparison && review && <CycleComparison clientId={review.clientId} currentReviewId={review.id} />}
        {review && review.flags.length > 0 && <div className="flex flex-col gap-2">{review.flags.map((flag, index) => {
          const comment = findAnswer(detail, flag.commentField);
          const commentText = comment && typeof comment.value === "string" && comment.value.trim() ? comment.value.trim() : null;
          return <div key={index} className={`flex items-start gap-2 rounded-xl px-3 py-2.5 text-[12px] ${flag.level === "red" ? "bg-[#fdecec] text-[#8a1c12]" : "bg-[#fff4dc] text-[#5c3c00]"}`}>
            <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            <span><b>{flag.label}</b>{commentText ? <> · «{commentText}»</> : null}</span>
          </div>;
        })}</div>}
        <div className="grid grid-cols-4 gap-2">
          <Metric label="Βάρος κύκλου" value={delta == null ? "—" : `${delta > 0 ? "+" : ""}${delta} kg`} lime />
          <Metric label="Μ.ό. σκορ" value={detail.summary.updates.averageScore ?? "—"} />
          <Metric label="Updates" value={`${detail.summary.updates.completed} / ${detail.summary.updates.expected}`} />
          <Metric label="Προπονήσεις" value={detail.summary.workouts.planned ? `${detail.summary.workouts.completed} / ${detail.summary.workouts.planned}` : detail.summary.workouts.completed} />
        </div>

        <section>
          <p className="mb-2 text-[11px] font-extrabold tracking-[.8px] text-muted-foreground">ΙΚΑΝΟΠΟΙΗΣΗ</p>
          <div className="flex flex-col gap-3 rounded-[14px] border p-3">
            {[["training", "Προπονητικό πλάνο"], ["nutrition", "Διατροφικό πλάνο"], ["consistency", "Συνέπεια πελάτη"], ["communication", "Επικοινωνία & καθοδήγηση"]].map(([key, label]) => {
              const value = review?.satisfaction[key as keyof Satisfaction] as number | null | undefined;
              const scoreLabel = review?.satisfaction[`${key}Label` as keyof Satisfaction] as string | null | undefined;
              const comment = findAnswer(detail, `${key}_satisfaction_comment`);
              const commentText = comment && typeof comment.value === "string" && comment.value.trim() ? comment.value.trim() : null;
              return <div key={key} className="flex flex-col gap-1">
                <div className="flex items-center gap-2.5">
                  <span className="flex-1 text-[13px] font-bold">{label}</span>
                  <span className="flex gap-0.5">{Array.from({ length: 5 }, (_, index) => <i key={index} className={`h-2 w-4 rounded-sm ${value != null && index < value ? satisfactionTone(value) : "bg-muted"}`} />)}</span>
                  <b className="w-28 shrink-0 text-right text-[12px]">{scoreLabel || "—"}</b>
                </div>
                {commentText && <p className="rounded-lg bg-muted px-2.5 py-1.5 text-[12px] text-muted-foreground">«{commentText}»</p>}
              </div>;
            })}
          </div>
        </section>

        <section>
          <p className="mb-2 text-[11px] font-extrabold tracking-[.8px] text-muted-foreground">ΣΤΟΧΟΣ &amp; ΕΣΤΙΑΣΗ</p>
          <div className="flex flex-col gap-3 rounded-[14px] border p-3 text-[13px]">
            <div><span className="text-[12px] text-muted-foreground">Στόχος</span><p className="font-bold">{findAnswer(detail, "goal_unchanged")?.value === false ? answerText(findAnswer(detail, "new_goal")?.value) : "Ίδιος στόχος"}</p></div>
            <div className="flex flex-wrap gap-1.5"><span className="w-full text-[12px] text-muted-foreground">Εστίαση</span>{([["training_focus", "Προπόνηση"], ["nutrition_focus", "Διατροφή"]] as const).flatMap(([id, category]) => {
              const answer = findAnswer(detail, id);
              const value = answer?.value as { chips?: string[] } | string[] | undefined;
              const chips = Array.isArray(value) ? value : value?.chips || [];
              return chips.map((chip, index) => <Badge key={`${id}-${index}`} className="h-6 rounded-full bg-muted px-2.5 text-[11px] font-bold text-foreground">{category} · {chip}</Badge>);
            })}</div>
            <div><span className="text-[12px] text-muted-foreground">Προτεραιότητα επόμενου κύκλου</span><p className="mt-1 inline-block rounded-md bg-[#f1fbd6] px-2 py-1 font-bold">{answerText(findAnswer(detail, "next_cycle_priority")?.value)}</p></div>
          </div>
        </section>

        <section>
          <p className="mb-2 text-[11px] font-extrabold tracking-[.8px] text-muted-foreground">ΔΥΣΚΟΛΙΕΣ &amp; ΑΛΛΑΓΕΣ</p>
          <div className="overflow-hidden rounded-[14px] border">
            {["main_progress", "main_difficulty", "life_changed_details", "other_discussion"].map((id) => {
              const answer = findAnswer(detail, id);
              if (!answer) return null;
              return <div key={id} className="border-b p-3 last:border-0"><p className="text-[12px] text-muted-foreground">{answer.label}</p><p className="mt-1 whitespace-pre-wrap text-[13px] font-bold leading-5">{answerText(answer.value)}</p></div>;
            })}
          </div>
        </section>

        <section>
          <p className="mb-2 text-[11px] font-extrabold tracking-[.8px] text-muted-foreground">ΑΠΑΝΤΗΣΗ COACH</p>
          <Textarea ref={replyRef} value={reply} onChange={(event) => setReply(event.target.value)} placeholder="Τι αλλάζει στον επόμενο κύκλο;" className="min-h-28 rounded-[14px]" />
          <p className="mt-1.5 text-[11px] text-muted-foreground">Στέλνεται στον πελάτη ως μήνυμα, στα Μηνύματά του.</p>
        </section>
      </div>}

      <div className="sticky bottom-0 flex flex-col gap-2 border-t bg-card px-6 py-4">
        {expired ? <Button variant="outline" disabled={saving !== null} onClick={() => void (async () => { setSaving("remind"); try { await onRemind(); } finally { setSaving(null); } })()} className="h-11 rounded-full font-extrabold"><Bell className="mr-1.5 h-4 w-4" />Υπενθύμιση</Button> : <div className="flex gap-2">
          <Button variant="outline" disabled={saving !== null || !review || reviewed} onClick={() => void mark()} className={`h-11 rounded-full px-4 font-extrabold ${reviewed ? "border-transparent bg-muted text-muted-foreground disabled:opacity-100" : ""}`}><Check className="mr-1.5 h-4 w-4" />{reviewed ? "Ελέγχθηκε" : queueMode ? "Ελέγχθηκε & επόμενη" : "Ελέγχθηκε"}</Button>
          <Button disabled={saving !== null || !review || !reply.trim() || alreadySent} onClick={() => void send()} className={`h-11 flex-1 rounded-full px-3 font-extrabold ${alreadySent ? "bg-muted text-muted-foreground disabled:opacity-100" : "bg-accent text-accent-foreground"}`}>{alreadySent ? <Check className="mr-1.5 h-4 w-4 shrink-0" /> : <Send className="mr-1.5 h-4 w-4 shrink-0" />}<span className="truncate">{alreadySent ? "Στάλθηκε μήνυμα" : "Απάντηση"}</span></Button>
        </div>}
        <span className="hidden text-center text-[11px] text-muted-foreground sm:block">Πλήκτρα: <b>J/K</b> επόμενη/προηγούμενη · <b>E</b> ελέγχθηκε · <b>R</b> απάντηση · <b>Esc</b> κλείσιμο</span>
      </div>
    </SheetContent>
  </Sheet>;
}

export function MonthlyReviewsInbox() {
  const [items, setItems] = useState<Review[]>([]);
  const [counts, setCounts] = useState<Counts>({ pending: 0, flagged: 0, reviewed: 0, missing: 0, all: 0, redCount: 0, amberCount: 0, topRedFlag: null, amberCategories: [] });
  const [filter, setFilter] = useState<Filter>("pending");
  const [month, setMonth] = useState("");
  const [query, setQuery] = useState("");
  const [page, setPage] = useState(1);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [detail, setDetail] = useState<Detail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [queueMode, setQueueMode] = useState(false);

  const loadCounts = () => api.get<Counts>("/updates/monthly-reviews/counts").then(setCounts).catch(() => {});
  const load = (targetPage: number, append = false) => {
    append ? setLoadingMore(true) : setLoading(true);
    const params = new URLSearchParams({ filter, page: String(targetPage) });
    if (month) params.set("month", month);
    if (query.trim()) params.set("q", query.trim());
    api.get<{ items: Review[]; total: number; page: number }>(`/updates/monthly-reviews?${params}`)
      .then((response) => { setItems((current) => append ? [...current, ...response.items] : response.items); setTotal(response.total); setPage(response.page); })
      .finally(() => { setLoading(false); setLoadingMore(false); });
  };
  useEffect(() => { void loadCounts(); }, []);
  useEffect(() => { void load(1); }, [filter, month]);
  useEffect(() => { const id = window.setTimeout(() => load(1), 300); return () => window.clearTimeout(id); }, [query]);

  useEffect(() => {
    const url = new URL(window.location.href);
    const reviewId = Number(url.searchParams.get("review"));
    if (reviewId) setSelectedId(reviewId);
  }, []);

  useEffect(() => {
    const url = new URL(window.location.href);
    if (selectedId) url.searchParams.set("review", String(selectedId)); else url.searchParams.delete("review");
    window.history.replaceState(null, "", url.toString());
    if (!selectedId) { setDetail(null); return; }
    setDetailLoading(true);
    api.get<Detail>(`/updates/monthly-reviews/${selectedId}`).then(setDetail).finally(() => setDetailLoading(false));
  }, [selectedId]);

  const queue = useMemo(() => items, [items]);
  const queueIndex = selectedId ? queue.findIndex((item) => item.id === selectedId) : -1;

  const close = () => { setSelectedId(null); setQueueMode(false); };
  const open = (review: Review, fromQueue = false) => { setSelectedId(review.id); setQueueMode(fromQueue || filter === "pending"); };
  const move = (direction: -1 | 1) => { const next = queue[queueIndex + direction]; if (next) setSelectedId(next.id); };

  const applyLocalUpdate = (id: number, patch: Partial<Review>) => {
    setItems((current) => current.map((item) => item.id === id ? { ...item, ...patch } : item));
    setDetail((current) => current && current.review.id === id ? { ...current, review: { ...current.review, ...patch } } : current);
  };

  const advanceOrFinish = (id: number) => {
    if (!queueMode) return;
    const remaining = queue.filter((item) => item.id !== id && item.status === "submitted");
    const next = remaining[0];
    if (next) { setSelectedId(next.id); return; }
    toast.success("Τελείωσες! Όλες ελέγχθηκαν");
    close();
  };

  const review = async () => {
    if (!selectedId) return;
    const response = await api.put<{ status: Status; reviewedAt: string }>(`/updates/monthly-reviews/${selectedId}/review`, {});
    applyLocalUpdate(selectedId, { status: response.status, reviewedAt: response.reviewedAt });
    toast.success("Ελέγχθηκε.");
    void loadCounts();
    advanceOrFinish(selectedId);
  };
  const reply = async (message: string) => {
    if (!selectedId) return;
    const response = await api.post<{ status: Status; coachReply: string; reviewedAt: string }>(`/updates/monthly-reviews/${selectedId}/reply`, { message });
    applyLocalUpdate(selectedId, { status: response.status, coachReply: response.coachReply, reviewedAt: response.reviewedAt });
    toast.success("Στάλθηκε η απάντηση.");
    void loadCounts();
    advanceOrFinish(selectedId);
  };
  const remind = async () => {
    if (!selectedId) return;
    try { await api.post(`/updates/monthly-reviews/${selectedId}/remind`, {}); toast.success("Στάλθηκε υπενθύμιση."); }
    catch (error) { toast.error(error instanceof Error ? error.message : "Δεν στάλθηκε η υπενθύμιση."); }
  };

  return <div className="space-y-5">
    <header className="flex flex-wrap items-end justify-between gap-4">
      <div><h1 className="text-2xl font-extrabold tracking-[-.5px]">Μηνιαίες ανασκοπήσεις</h1><p className="mt-1 text-sm text-muted-foreground">{counts.pending} προς έλεγχο · {counts.flagged} με σημάνσεις</p></div>
      <Button className="h-11 rounded-full bg-accent px-5 font-extrabold text-accent-foreground" disabled={!counts.pending} onClick={() => { const first = queue.find((item) => item.status === "submitted"); if (first) open(first, true); else setFilter("pending"); }}><ClipboardCheck className="mr-2 h-4 w-4" />Ξεκίνα έλεγχο{counts.pending > 0 ? ` · ${counts.pending}` : ""}</Button>
    </header>

    <div className="flex flex-wrap items-center gap-2">
      {filter !== "all" && <button type="button" onClick={() => setFilter("all")} className="h-9 rounded-full px-3 text-[12px] font-extrabold text-muted-foreground hover:text-foreground">Όλες <span className="ml-1 opacity-70">{counts.all}</span></button>}
      <div className="relative min-w-[200px] flex-1 sm:max-w-xs"><Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" /><Input value={query} onChange={(event) => setQuery(event.target.value)} className="h-9 rounded-full pl-9" placeholder="Αναζήτηση πελάτη" /></div>
      <Select items={[{ value: "all", label: "Όλοι οι μήνες" }, ...monthOptions()]} value={month || "all"} onValueChange={(value) => value && setMonth(value === "all" ? "" : value)}>
        <SelectTrigger className="h-9 rounded-full px-3 text-[12px] font-extrabold capitalize"><SelectValue /></SelectTrigger>
        <SelectContent className="w-56">
          <SelectItem value="all">Όλοι οι μήνες</SelectItem>
          {monthOptions().map((option) => <SelectItem key={option.value} value={option.value} className="capitalize">{option.label}</SelectItem>)}
        </SelectContent>
      </Select>
    </div>

    <StatCards counts={counts} filter={filter} onSelect={setFilter} />

    {loading ? <div className="space-y-2"><Skeleton className="h-16 w-full rounded-[20px]" /><Skeleton className="h-16 w-full rounded-[20px]" /><Skeleton className="h-16 w-full rounded-[20px]" /></div> : queue.length ? <Card className="overflow-hidden rounded-[20px] shadow-none"><CardContent className="p-0">
      <div className="hidden grid-cols-[minmax(160px,1.2fr)_110px_90px_minmax(140px,1fr)_130px_120px_110px_100px] gap-3 bg-muted px-5 py-3 text-[10px] font-extrabold tracking-[.6px] text-muted-foreground lg:grid">
        <span>ΠΕΛΑΤΗΣ</span><span>ΚΥΚΛΟΣ</span><span>ΥΠΟΒΛΗΘΗΚΕ</span><span>ΣΗΜΑΝΣΕΙΣ</span><span>ΙΚΑΝΟΠΟΙΗΣΗ</span><span>ΒΑΡΟΣ · ΣΚΟΡ</span><span>STATUS</span><span />
      </div>
      {queue.map((item) => {
        const redFlag = item.flags.some((flag) => flag.level === "red");
        return <div key={item.id} className={`grid grid-cols-1 gap-3 border-t px-5 py-4 lg:grid-cols-[minmax(160px,1.2fr)_110px_90px_minmax(140px,1fr)_130px_120px_110px_100px] lg:items-center ${item.status === "submitted" ? "bg-card" : "bg-card/60 opacity-80"} ${redFlag ? "shadow-[inset_3px_0_0_#0b0b0b]" : ""}`}>
          <div className="flex min-w-0 items-center gap-2.5">
            <UserAvatar initials={getInitials(item.clientName || item.clientEmail)} photoUrl={item.clientPhoto} size="h-8 w-8 shrink-0" />
            <div className="min-w-0">
              <b className="block truncate text-[14px]">{item.clientName || item.clientEmail}</b>
              {item.planName && <small className="block truncate text-[11px] text-muted-foreground">{planLabel(item.planName, item.planDurationMonths)}</small>}
            </div>
          </div>
          <div className="flex flex-col"><b className="text-[13px]">{item.cycleNo}ος μήνας</b><small className="text-[11px] text-muted-foreground">{date(item.periodStart)} – {date(item.periodEnd)}</small></div>
          <span className="text-[12px] font-bold">{item.status === "expired" ? "—" : relativeOrDate(item.submittedAt)}</span>
          <FlagBadges flags={item.flags} />
          <SatisfactionBars satisfaction={item.satisfaction} />
          <div className="flex flex-col text-[12px] text-muted-foreground"><b className={`text-[13px] ${item.summary.weights.delta != null && item.summary.weights.delta < 0 ? "text-[#2f7a00]" : "text-foreground"}`}>{item.summary.weights.delta == null ? "—" : `${item.summary.weights.delta > 0 ? "+" : ""}${item.summary.weights.delta} kg`}</b><span>σκορ {item.summary.updates.averageScore ?? "—"} · {item.summary.updates.completed}/{item.summary.updates.expected}</span></div>
          <Badge className={`h-6 w-fit rounded-full px-2 text-[11px] font-extrabold ${statusClass[item.status]}`}>{statusText[item.status]}</Badge>
          {item.status === "expired" ? <Button size="sm" variant="outline" className="rounded-full font-extrabold" onClick={() => open(item)}><Bell className="mr-1.5 h-3.5 w-3.5" />Υπενθύμιση</Button> : <Button size="sm" className="rounded-full bg-foreground font-extrabold text-background" onClick={() => open(item)}>Άνοιγμα</Button>}
        </div>;
      })}
    </CardContent></Card> : <Card className="rounded-[20px] shadow-none"><CardContent className="grid min-h-60 place-items-center text-center"><div><ClipboardCheck className="mx-auto h-9 w-9 text-accent" /><h2 className="mt-3 font-extrabold">Όλα ελέγχθηκαν 🎉</h2><p className="mt-1 text-sm text-muted-foreground">Καμία ανασκόπηση δεν περιμένει.</p></div></CardContent></Card>}

    {!loading && queue.length < total && <div className="flex justify-center"><Button variant="outline" onClick={() => void load(page + 1, true)} disabled={loadingMore}>{loadingMore ? "Φόρτωση…" : "Δείτε περισσότερες"}</Button></div>}

    <ReviewSheet detail={detail} loading={detailLoading} queueMode={queueMode} index={queueIndex} total={queue.length} onClose={close} onMove={move} onReview={review} onReply={reply} onRemind={remind} />
  </div>;
}

// The inbox now lives under the merged "Updates & ανασκοπήσεις" nav item as a
// tab (`/coach/updates?tab=monthly`). This route only redirects old links —
// including the `?reviewId=` shape the coach-notification emails used before.
function MonthlyReviewsRedirect() {
  const router = useRouter();
  const searchParams = useSearchParams();
  useEffect(() => {
    const reviewId = searchParams.get("reviewId") || searchParams.get("review");
    const target = new URLSearchParams({ tab: "monthly" });
    if (reviewId) target.set("review", reviewId);
    router.replace(`/coach/updates?${target}`);
  }, [router, searchParams]);
  return null;
}

export default function CoachMonthlyReviewsInboxPage() {
  return <ProtectedRoute allow="coach"><MonthlyReviewsRedirect /></ProtectedRoute>;
}
