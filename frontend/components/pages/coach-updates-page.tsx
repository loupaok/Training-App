// @ts-nocheck
"use client";
import { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { toast } from "sonner";
import { AlertTriangle, Check, CheckCircle2, ClipboardList, FileText, ImageIcon, Search, Send, Star, Weight } from "lucide-react";
import { CoachShell } from "@/components/shell/coach-shell";
import { MonthlyReviewsInbox } from "./coach-monthly-reviews-inbox-page";
import { ProtectedRoute } from "@/components/auth/protected-route";
import { UserAvatar } from "@/components/shared/user-avatar";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { Switch } from "@/components/ui/switch";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Textarea } from "@/components/ui/textarea";
import { useAuth } from "@/lib/auth/auth-context";
import { api } from "@/lib/api/client";
import { getInitials, resolveMediaUrl } from "@/lib/media";
import { cn } from "@/lib/utils";

interface UpdateAnswer { update_id: number; question_id: number | string; answer: unknown; question: string; short_label?: string; step?: string; type: string; standard_key: string | null; }
interface UpdateFile { update_id: number; question_id: number | null; file_url: string; file_type: "photo" | "pdf"; original_name: string; }
interface WeeklyUpdate { id: number; client_id: number; submitted_at: string; week_start: string; is_read: 0 | 1; score?: number | null; score_tier_title?: string | null; autoSnapshot?: Record<string, unknown>; client_name: string; client_email: string; client_photo: string | null; answers: UpdateAnswer[]; files: UpdateFile[]; }
interface PendingClient { id: number; fullName: string; email: string; dayOfWeek: number; }
interface StatsResponse { totalUnread: number; pendingClients: PendingClient[]; }

function weekStart() { const date = new Date(); const day = date.getDay(); date.setDate(date.getDate() - day + (day === 0 ? -6 : 1)); return date.toISOString().slice(0, 10); }
function formatDate(value: string) { return new Intl.DateTimeFormat("el-GR", { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" }).format(new Date(value)); }
function parseAnswer(answer: UpdateAnswer) { if (typeof answer.answer === "object") { const value = answer.answer as { chips?: string[]; text?: string }; return [value.chips?.join(", "), value.text].filter(Boolean).join(" · ") || "Συμπληρώθηκε"; } if (answer.type !== "multi_select") return String(answer.answer || "-"); try { const parsed = JSON.parse(String(answer.answer || "[]")); return Array.isArray(parsed) ? parsed.join(", ") : String(parsed); } catch { return String(answer.answer || "-"); } }
function quickStats(answers: UpdateAnswer[]) { return { weight: answers.find((answer) => answer.standard_key === "weight_kg")?.answer, ratings: answers.filter((answer) => answer.type === "rating").slice(0, 3), note: answers.find((answer) => answer.type === "textarea")?.answer }; }

function RatingValue({ value }: { value: string }) { const rating = Math.max(0, Math.min(5, Number(value) || 0)); return <span className="inline-flex gap-0.5" aria-label={`${rating} στα 5`}>{Array.from({ length: 5 }, (_, index) => <Star key={index} className={cn("h-3.5 w-3.5", index < rating ? "fill-primary text-primary" : "text-muted-foreground/30")} />)}</span>; }
function weekRangeLabel(weekStartValue: string) {
  const start = new Date(weekStartValue);
  const end = new Date(start);
  end.setDate(end.getDate() + 6);
  const formatter = new Intl.DateTimeFormat("el-GR", { day: "numeric", month: "short" });
  return `${formatter.format(start)} – ${formatter.format(end)}`;
}

function UpdateReplyBox({ item }: { item: WeeklyUpdate }) {
  const [message, setMessage] = useState("");
  const [sending, setSending] = useState(false);
  const send = async () => {
    const trimmed = message.trim();
    if (!trimmed) return;
    setSending(true);
    try {
      const body = `📝 Σχετικά με το εβδομαδιαίο update (εβδομάδα ${weekRangeLabel(item.week_start)}):\n\n${trimmed}`;
      await api.post(`/clients/${item.client_id}/messages`, { message: body });
      toast.success("Στάλθηκε το μήνυμα.");
      setMessage("");
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Δεν στάλθηκε το μήνυμα.");
    } finally { setSending(false); }
  };
  return <section className="space-y-2">
    <h3 className="text-sm font-extrabold">Απάντηση στον πελάτη</h3>
    <Textarea value={message} onChange={(event) => setMessage(event.target.value)} placeholder="Σχόλιο για αυτό το update..." className="min-h-24" />
    <p className="text-xs text-muted-foreground">Στέλνεται ως μήνυμα στον πελάτη, στα Μηνύματά του, με αναφορά σε αυτό το update.</p>
    <Button className="w-full" disabled={sending || !message.trim()} onClick={() => void send()}><Send className="mr-2 h-4 w-4" />Αποστολή</Button>
  </section>;
}

function CoachUpdatesContent() {
  const { user, logout } = useAuth();
  const [pageTab, setPageTab] = useState<"weekly" | "monthly">(() => (typeof window !== "undefined" && new URLSearchParams(window.location.search).get("tab") === "monthly" ? "monthly" : "weekly"));
  const [monthlyPending, setMonthlyPending] = useState(0);
  useEffect(() => { api.get<{ pending: number }>("/updates/monthly-reviews/counts").then((response) => setMonthlyPending(response.pending)).catch(() => {}); }, []);
  useEffect(() => {
    const url = new URL(window.location.href);
    if (pageTab === "monthly") url.searchParams.set("tab", "monthly"); else url.searchParams.delete("tab");
    window.history.replaceState(null, "", url.toString());
  }, [pageTab]);
  const [updates, setUpdates] = useState<WeeklyUpdate[]>([]);
  const [stats, setStats] = useState<StatsResponse>({ totalUnread: 0, pendingClients: [] });
  const [filter, setFilter] = useState<"all" | "unread">("all");
  const [lowScore, setLowScore] = useState(false);
  const [search, setSearch] = useState("");
  const [thisWeekOnly, setThisWeekOnly] = useState(false);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [page, setPage] = useState(1);
  const [totalPages, setTotalPages] = useState(1);
  const [total, setTotal] = useState(0);
  const [error, setError] = useState("");
  const [selectedUpdate, setSelectedUpdate] = useState<WeeklyUpdate | null>(null);

  const markAsRead = async (id: number) => {
    const wasUnread = updates.find((update) => update.id === id)?.is_read === 0 || selectedUpdate?.id === id && selectedUpdate.is_read === 0;
    setUpdates((current) => current.map((update) => update.id === id ? { ...update, is_read: 1 } : update));
    setSelectedUpdate((current) => current?.id === id ? { ...current, is_read: 1 } : current);
    if (wasUnread) setStats((current) => ({ ...current, totalUnread: Math.max(0, current.totalUnread - 1) }));
    try {
      await api.put(`/updates/${id}/read`, { isRead: true });
      window.dispatchEvent(new Event("coach-updates-read"));
    } catch { /* Optimistic UI is enough here. */ }
  };

  const loadPage = async (targetPage: number, append = false) => {
    append ? setLoadingMore(true) : setLoading(true); setError("");
    try {
      const query = new URLSearchParams({ page: String(targetPage), limit: "20" });
      if (filter === "unread") query.set("unreadOnly", "true");
      if (lowScore) query.set("scoreBelow", "60");
      const response = await api.get<{ updates: WeeklyUpdate[]; page: number; totalPages: number; total: number }>(`/updates?${query}`);
      setUpdates((current) => append ? [...current, ...response.updates] : response.updates);
      setPage(response.page); setTotalPages(response.totalPages); setTotal(response.total);
    } catch (loadError) { setError(loadError instanceof Error ? loadError.message : "Δεν φορτώθηκαν τα updates."); }
    finally { setLoading(false); setLoadingMore(false); }
  };

  useEffect(() => { api.get<StatsResponse>("/updates/stats").then(setStats).catch(() => {}); }, []);
  useEffect(() => { void loadPage(1); }, [filter, lowScore]);
  useEffect(() => {
    const id = Number(new URLSearchParams(window.location.search).get("id"));
    if (!id) return;
    api.get<WeeklyUpdate>(`/updates/${id}`).then((item) => {
      setUpdates((current) => current.some((update) => update.id === item.id) ? current : [item, ...current]);
      setSelectedUpdate(item);
      if (!item.is_read) void markAsRead(item.id);
    }).catch(() => {});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const visibleUpdates = useMemo(() => updates.filter((item) => {
    const matchesSearch = !search.trim() || `${item.client_name} ${item.client_email}`.toLocaleLowerCase("el-GR").includes(search.trim().toLocaleLowerCase("el-GR"));
    return matchesSearch && (!thisWeekOnly || item.week_start === weekStart());
  }), [updates, search, thisWeekOnly]);
  const thisWeekCount = updates.filter((item) => item.week_start === weekStart()).length;

  return <CoachShell title="Updates & ανασκοπήσεις" user={user} logout={logout}>
    <div className="mx-auto max-w-4xl space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3"><Tabs value={pageTab} onValueChange={(value) => setPageTab(value as "weekly" | "monthly")}><TabsList><TabsTrigger value="weekly">Εβδομαδιαία updates{stats.totalUnread > 0 && <Badge className={cn("ml-1.5 h-5 rounded-full px-1.5 text-[10px]", pageTab === "weekly" ? "bg-accent text-accent-foreground" : "bg-muted text-muted-foreground")}>{stats.totalUnread}</Badge>}</TabsTrigger><TabsTrigger value="monthly">Μηνιαίες ανασκοπήσεις{monthlyPending > 0 && <Badge className={cn("ml-1.5 h-5 rounded-full px-1.5 text-[10px]", pageTab === "monthly" ? "bg-accent text-accent-foreground" : "bg-muted text-muted-foreground")}>{monthlyPending}</Badge>}</TabsTrigger></TabsList></Tabs></div>

      {pageTab === "monthly" ? <MonthlyReviewsInbox /> : <>
        <header className="flex flex-wrap items-end justify-between gap-4"><div><h1 className="text-2xl font-bold">Εβδομαδιαία Updates</h1><p className="mt-1 text-sm text-muted-foreground">Δες τι χρειάζεται προσοχή και άνοιξε κάθε αναφορά για λεπτομέρειες.</p></div>{stats.totalUnread > 0 && <Badge className="h-auto rounded-full px-3 py-1">{stats.totalUnread} αδιάβαστα</Badge>}</header>
        <div className="grid gap-3 sm:grid-cols-3"><StatCard label="Αδιάβαστα" value={String(stats.totalUnread)} icon={ClipboardList} /><StatCard label="Αυτή την εβδομάδα" value={String(thisWeekCount)} icon={CheckCircle2} /><StatCard label="Αναμένονται" value={String(stats.pendingClients.length)} icon={AlertTriangle} /></div>
        {stats.pendingClients.length > 0 && <Card className="border-amber-200 bg-amber-50/60 dark:border-amber-900 dark:bg-amber-950/20"><CardContent className="flex flex-wrap items-center gap-3 p-4"><AlertTriangle className="h-4 w-4 shrink-0 text-amber-700" /><p className="mr-auto text-sm font-medium">{stats.pendingClients.length} πελάτες δεν έχουν στείλει update αυτή την εβδομάδα.</p><div className="flex flex-wrap gap-2">{stats.pendingClients.slice(0, 4).map((client) => <Button key={client.id} nativeButton={false} render={<Link href={`/clients/${client.id}`} />} size="sm" variant="outline" className="bg-background">{client.fullName || client.email}</Button>)}</div></CardContent></Card>}
        <div className="flex flex-wrap items-center gap-3 border-b pb-4"><Tabs value={filter} onValueChange={(value) => setFilter(value as "all" | "unread")}><TabsList><TabsTrigger value="all">Όλα</TabsTrigger><TabsTrigger value="unread">Αδιάβαστα</TabsTrigger></TabsList></Tabs><Button type="button" variant={lowScore ? "lime" : "outline"} className="h-9 rounded-full text-xs" onClick={() => setLowScore(value => !value)}>Σκορ &lt; 60</Button><div className="relative min-w-52 flex-1 sm:max-w-sm"><Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" /><Input value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Αναζήτηση πελάτη" className="h-9 pl-9" /></div><label className="flex items-center gap-2 text-sm font-medium"><Switch checked={thisWeekOnly} onCheckedChange={(checked) => setThisWeekOnly(checked === true)} />Αυτή την εβδομάδα</label></div>
        {error && <Card className="border-destructive/30"><CardContent className="p-4 text-sm text-destructive">{error}</CardContent></Card>}
        {loading ? <UpdatesLoading /> : visibleUpdates.length ? <div className="divide-y rounded-lg border bg-card">{visibleUpdates.map((item) => <UpdateRow key={item.id} item={item} onOpen={() => setSelectedUpdate(item)} />)}</div> : <EmptyUpdates />}
        {!loading && page < totalPages && <div className="flex justify-center"><Button variant="outline" onClick={() => void loadPage(page + 1, true)} disabled={loadingMore}>{loadingMore ? "Φόρτωση..." : "Δείτε περισσότερα"}</Button></div>}
        {!loading && total > 0 && <p className="text-center text-xs text-muted-foreground">{total} updates συνολικά</p>}
      </>}
    </div>
    <Sheet open={Boolean(selectedUpdate)} onOpenChange={(open) => !open && setSelectedUpdate(null)}><SheetContent className="w-full gap-0 overflow-y-auto sm:max-w-xl">{selectedUpdate && <UpdateDetails item={selectedUpdate} onMarkRead={() => void markAsRead(selectedUpdate.id)} />}</SheetContent></Sheet>
  </CoachShell>;
}

function StatCard({ label, value, icon: Icon }: { label: string; value: string; icon: typeof ClipboardList }) { return <Card><CardContent className="flex items-center gap-3 p-4"><span className="grid h-10 w-10 place-items-center rounded-lg bg-muted"><Icon className="h-5 w-5" /></span><div><p className="text-xs text-muted-foreground">{label}</p><p className="mt-0.5 text-2xl font-bold tabular-nums">{value}</p></div></CardContent></Card>; }
function UpdateRow({ item, onOpen }: { item: WeeklyUpdate; onOpen: () => void }) { const { weight, ratings, note } = quickStats(item.answers); const photos = item.files.filter((file) => file.file_type === "photo"); return <button type="button" onClick={onOpen} className={cn("flex w-full flex-wrap items-center gap-4 px-4 py-4 text-left transition-colors hover:bg-muted/50 sm:flex-nowrap sm:px-5", !item.is_read && "bg-primary/[0.035]")}><UserAvatar initials={getInitials(item.client_name || item.client_email)} photoUrl={item.client_photo ? resolveMediaUrl(item.client_photo) : undefined} /><div className="min-w-0 flex-1"><div className="flex items-center gap-2"><p className="truncate font-semibold">{item.client_name || item.client_email}</p>{!item.is_read && <span className="h-2 w-2 rounded-full bg-primary" aria-label="Αδιάβαστο" />}</div><p className="mt-0.5 text-xs text-muted-foreground">{formatDate(item.submitted_at)}</p>{note && <p className="mt-1 truncate text-sm text-muted-foreground">{note}</p>}</div><div className="flex items-center gap-3 text-sm"><div className="hidden items-center gap-1 sm:flex">{weight && <><Weight className="h-4 w-4 text-muted-foreground" />{weight} kg</>}</div>{item.score != null && <span className="rounded-full bg-foreground px-2.5 py-1 text-xs font-extrabold text-accent">{item.score}/100</span>}{ratings[0] && <RatingValue value={String(ratings[0].answer)} />}{photos.length > 0 && <span className="flex items-center gap-1 text-muted-foreground"><ImageIcon className="h-4 w-4" />{photos.length}</span>}</div></button>; }
function UpdateDetails({ item, onMarkRead }: { item: WeeklyUpdate; onMarkRead: () => void }) { const photos = item.files.filter((file) => file.file_type === "photo"); const documents = item.files.filter((file) => file.file_type === "pdf"); const groupedAnswers = item.answers.reduce<Record<string, UpdateAnswer[]>>((groups, answer) => { const key = answer.step || "Update"; (groups[key] ||= []).push(answer); return groups; }, {}); const snapshots = Object.entries(item.autoSnapshot || {}).filter(([, value]) => value !== null && value !== undefined && value !== ""); return <><SheetHeader className="border-b pr-14"><div className="flex items-center gap-3"><UserAvatar initials={getInitials(item.client_name || item.client_email)} photoUrl={item.client_photo ? resolveMediaUrl(item.client_photo) : undefined} /><div><SheetTitle>{item.client_name || item.client_email}</SheetTitle><SheetDescription>{formatDate(item.submitted_at)}</SheetDescription></div></div></SheetHeader><div className="space-y-6 p-4">{!item.is_read && <Button variant="outline" size="sm" onClick={onMarkRead}><Check className="mr-2 h-4 w-4" />Σημείωση ως διαβασμένο</Button>}{item.score != null && <div className="flex items-center gap-2"><Badge className="rounded-full bg-foreground text-accent">{item.score}/100</Badge>{item.score_tier_title && <Badge variant="outline" className="rounded-full">{item.score_tier_title}</Badge>}</div>}<div className="space-y-5">{Object.entries(groupedAnswers).map(([step, answers]) => <section key={step}><h3 className="mb-2 text-sm font-extrabold">{step}</h3><div className="divide-y rounded-xl border">{answers.map((answer) => <div key={String(answer.question_id)} className="p-3"><p className="text-sm font-medium text-muted-foreground">{answer.question}</p>{answer.type === "rating" ? <div className="mt-2"><RatingValue value={String(answer.answer)} /></div> : <p className="mt-2 whitespace-pre-wrap text-sm leading-6">{parseAnswer(answer)}</p>}</div>)}</div></section>)}</div>{snapshots.length > 0 && <section><h3 className="mb-2 text-sm font-extrabold">Στιγμιότυπο προόδου</h3><div className="grid grid-cols-2 gap-2">{snapshots.map(([key, value]) => <div key={key} className="rounded-lg bg-muted p-3"><p className="text-xs font-bold text-muted-foreground">{key}</p><p className="mt-1 text-sm font-bold">{typeof value === "object" ? "Συμπληρώθηκε" : String(value)}</p></div>)}</div></section>}{photos.length > 0 && <section><h3 className="mb-3 text-sm font-semibold">Φωτογραφίες</h3><div className="grid grid-cols-3 gap-2">{photos.map((file) => <a key={file.file_url} href={resolveMediaUrl(file.file_url)} target="_blank" rel="noreferrer" className="overflow-hidden rounded-md border"><img src={resolveMediaUrl(file.file_url)} alt={file.original_name || "Φωτογραφία update"} className="aspect-square w-full object-cover" /></a>)}</div></section>}{documents.length > 0 && <section className="space-y-2"><h3 className="text-sm font-semibold">Αρχεία</h3>{documents.map((file) => <a key={file.file_url} href={resolveMediaUrl(file.file_url)} target="_blank" rel="noreferrer" className="flex items-center gap-3 rounded-lg border p-3 text-sm font-medium hover:bg-muted"><FileText className="h-4 w-4" />{file.original_name || "PDF"}</a>)}</section>}<UpdateReplyBox item={item} /><Button nativeButton={false} render={<Link href={`/clients/${item.client_id}`} />} variant="outline" className="w-full">Άνοιγμα καρτέλας πελάτη</Button></div></>; }
function UpdatesLoading() { return <div className="space-y-2 rounded-lg border p-4">{Array.from({ length: 5 }, (_, index) => <div key={index} className="h-16 animate-pulse rounded-md bg-muted" />)}</div>; }
function EmptyUpdates() { return <div className="grid min-h-64 place-items-center rounded-lg border border-dashed text-center"><div><ClipboardList className="mx-auto h-9 w-9 text-muted-foreground" /><p className="mt-3 font-medium">Δεν υπάρχουν updates για προβολή</p><p className="mt-1 text-sm text-muted-foreground">Τα νέα check-ins των πελατών θα εμφανιστούν εδώ.</p></div></div>; }
export default function CoachUpdatesPage() { return <ProtectedRoute><CoachUpdatesContent /></ProtectedRoute>; }
