"use client";

import { useEffect, useMemo, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { toast } from "sonner";
import {
  AlertTriangle, Calendar as CalendarIcon, Check, ChevronLeft, ChevronRight,
  Download, Target, TrendingUp, Trophy, Users, Wallet, X,
} from "lucide-react";
import { ProtectedRoute } from "@/components/auth/protected-route";
import { CoachShell } from "@/components/shell/coach-shell";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Calendar } from "@/components/ui/calendar";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { Switch } from "@/components/ui/switch";
import { api, API_BASE_URL } from "@/lib/api/client";
import { useAuth } from "@/lib/auth/auth-context";
import { cn } from "cn";
import type { DateRange } from "react-day-picker";

// ---------------------------------------------------------------------------
// Types (mirror backend/src/routes/analytics.js response shape)
// ---------------------------------------------------------------------------
interface KpiValue { value: number; diff?: number | null; diffPercent?: number | null; diffPoints?: number | null }
interface AnalyticsKpis {
  revenue: KpiValue; activeClients: KpiValue; newClients: KpiValue;
  renewalRate: KpiValue; updatesOnTime: KpiValue; avgWeeklyScore: KpiValue;
}
interface RevenueBucket { label: string; total: number; byPackage: Record<string, number> }
interface PackageStat { label: string; color: string; clients: number; revenue: number; percentOfRevenue: number }
interface PaymentMethodStat { label: string; amount: number; percent: number }
interface FunnelStage { key: string; label: string; count: number; percentOfFirst: number }
interface SatisfactionBar { label: string; average: number }
interface FocusItem { label: string; count: number }
interface PointsSource { label: string; percent: number }
interface AnalyticsResponse {
  meta: {
    from: string; to: string; compareFrom: string; compareTo: string;
    compareEnabled: boolean; isAdmin: boolean; coachId: number | null;
    coachList: { id: number; name: string }[] | null;
  };
  kpis: AnalyticsKpis;
  revenueSeries: RevenueBucket[];
  packages: PackageStat[];
  avgDurationMonths: number;
  avgPaymentAmount: number;
  paymentMethods: PaymentMethodStat[];
  pending: { count: number; amount: number };
  funnel: FunnelStage[];
  consistency: { onTimePercent: number; latePercent: number; missedPercent: number };
  scoreSeries: (number | null)[];
  satisfaction: { responses: number; bars: SatisfactionBar[]; topFocus: FocusItem[] };
  points: {
    given: number; givenEuro: number; redeemedPoints: number; redeemedCoupons: number;
    expiredPoints: number; expiredCoupons: number; sourceBreakdown: PointsSource[];
  };
}
interface AttentionItem {
  clientId: number; name: string; photo: string | null; plan: string | null;
  level: "red" | "amber"; reason: string; action: "message" | "reminder" | "renew";
}
interface ExpirationItem { clientId: number; name: string; plan: string | null; daysUntil: number; amount: number; hasNextPayment: boolean }

// ---------------------------------------------------------------------------
// Formatting (per spec section 0 — Intl.NumberFormat, Europe/Athens dates)
// ---------------------------------------------------------------------------
const currencyFmt = new Intl.NumberFormat("el-GR", { style: "currency", currency: "EUR", maximumFractionDigits: 0 });
const dateFmt = new Intl.DateTimeFormat("el-GR", { day: "numeric", month: "short", timeZone: "Europe/Athens" });
const dateFmtYear = new Intl.DateTimeFormat("el-GR", { day: "numeric", month: "short", year: "numeric", timeZone: "Europe/Athens" });
function euro(n: number) { return currencyFmt.format(Math.round(n || 0)); }
function toISO(d: Date) { return d.toISOString().slice(0, 10); }
function parseISO(s: string) { const [y, m, d] = s.split("-").map(Number); return new Date(Date.UTC(y, m - 1, d)); }
function addDays(d: Date, n: number) { return new Date(d.getTime() + n * 86400000); }
function fmtRangeLabel(from: string, to: string) {
  const a = parseISO(from); const b = parseISO(to);
  return `${dateFmt.format(a)} – ${dateFmtYear.format(b)}`;
}
function diffBadge(diff: number | null | undefined, suffix = "", goodWhenPositive = true) {
  if (diff === null || diff === undefined) return null;
  const positive = diff >= 0;
  const good = goodWhenPositive ? positive : !positive;
  const sign = positive ? "+" : "";
  return (
    <span className={cn("font-extrabold", good ? "text-emerald-600" : "text-red-600")}>
      {sign}{diff}{suffix}
    </span>
  );
}

const PACKAGE_FALLBACK_COLORS = ["#A3A3A0", "#8FB300", "#4D7A00", "#3A3A3A"];
function colorFor(label: string, index: number, explicit?: string) {
  if (explicit) return explicit;
  return PACKAGE_FALLBACK_COLORS[index % PACKAGE_FALLBACK_COLORS.length];
}

type QuickRange = "7d" | "30d" | "3m" | "12m" | "custom";

function quickRangeToDates(key: QuickRange): { from: string; to: string } {
  const today = new Date(); today.setUTCHours(0, 0, 0, 0);
  const to = toISO(today);
  if (key === "7d") return { from: toISO(addDays(today, -6)), to };
  if (key === "3m") return { from: toISO(addDays(today, -89)), to };
  if (key === "12m") return { from: toISO(addDays(today, -364)), to };
  return { from: toISO(addDays(today, -29)), to };
}

export default function AnalyticsPage() {
  const { user, logout } = useAuth();
  return (
    <ProtectedRoute allow="coach">
      <CoachShell title="Analytics" user={user} logout={logout}>
        <AnalyticsBody />
      </CoachShell>
    </ProtectedRoute>
  );
}

function AnalyticsBody() {
  const { user } = useAuth();
  const isAdmin = user?.role === "admin";
  const router = useRouter();
  const searchParams = useSearchParams();

  const [quickRange, setQuickRange] = useState<QuickRange>("30d");
  const [customFrom, setCustomFrom] = useState<string | null>(null);
  const [customTo, setCustomTo] = useState<string | null>(null);
  const [compareEnabled, setCompareEnabled] = useState(true);
  const [coachId, setCoachId] = useState<string>("all");
  const [calendarOpen, setCalendarOpen] = useState(false);

  const [data, setData] = useState<AnalyticsResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [attention, setAttention] = useState<AttentionItem[] | null>(null);
  const [expirations, setExpirations] = useState<{ count: number; potentialRevenue: number; items: ExpirationItem[] } | null>(null);

  // Initialize from URL on first mount.
  useEffect(() => {
    const from = searchParams.get("from");
    const to = searchParams.get("to");
    const range = searchParams.get("range");
    const compare = searchParams.get("compare");
    const coach = searchParams.get("coachId");
    if (from && to) { setCustomFrom(from); setCustomTo(to); setQuickRange("custom"); }
    else if (range === "7d" || range === "3m" || range === "12m") setQuickRange(range);
    if (compare === "0") setCompareEnabled(false);
    if (coach) setCoachId(coach);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const resolved = useMemo(() => {
    if (quickRange === "custom" && customFrom && customTo) return { from: customFrom, to: customTo };
    return quickRangeToDates(quickRange);
  }, [quickRange, customFrom, customTo]);

  useEffect(() => {
    const params = new URLSearchParams();
    if (quickRange === "custom") { params.set("from", resolved.from); params.set("to", resolved.to); }
    else params.set("range", quickRange);
    if (!compareEnabled) params.set("compare", "0");
    if (isAdmin && coachId !== "all") params.set("coachId", coachId);
    router.replace(`/analytics?${params.toString()}`, { scroll: false });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [quickRange, resolved.from, resolved.to, compareEnabled, coachId]);

  useEffect(() => {
    setLoading(true);
    const params = new URLSearchParams({ from: resolved.from, to: resolved.to, compare: compareEnabled ? "1" : "0" });
    if (isAdmin && coachId !== "all") params.set("coachId", coachId);
    api.get<AnalyticsResponse>(`/analytics?${params.toString()}`)
      .then(setData)
      .catch(() => toast.error("Αποτυχία φόρτωσης analytics."))
      .finally(() => setLoading(false));
  }, [resolved.from, resolved.to, compareEnabled, coachId, isAdmin]);

  useEffect(() => {
    const coachParam = isAdmin && coachId !== "all" ? `?coachId=${coachId}` : "";
    api.get<{ items: AttentionItem[] }>(`/analytics/attention${coachParam}`).then((r) => setAttention(r.items)).catch(() => setAttention([]));
    api.get<{ count: number; potentialRevenue: number; items: ExpirationItem[] }>(`/analytics/expirations?days=14${coachParam ? `&coachId=${coachId}` : ""}`)
      .then(setExpirations).catch(() => setExpirations({ count: 0, potentialRevenue: 0, items: [] }));
  }, [coachId, isAdmin]);

  const applyCustomRange = (range: DateRange | undefined) => {
    if (range?.from && range?.to) {
      setCustomFrom(toISO(range.from));
      setCustomTo(toISO(range.to));
      setQuickRange("custom");
    }
  };

  const exportUrl = () => {
    const params = new URLSearchParams({ from: resolved.from, to: resolved.to, compare: compareEnabled ? "1" : "0" });
    if (isAdmin && coachId !== "all") params.set("coachId", coachId);
    return `${API_BASE_URL}/analytics/export?${params.toString()}`;
  };

  const compareLabel = data ? `vs ${fmtRangeLabel(data.meta.compareFrom, data.meta.compareTo)}` : "";

  return (
    <div className="flex flex-col gap-5 p-4 md:p-8">
      <div className="flex flex-col gap-4 md:flex-row md:items-end md:justify-between">
        <div>
          <h1 className="text-2xl font-extrabold tracking-tight md:text-3xl">Analytics</h1>
          <p className="text-sm text-muted-foreground">Έσοδα, πελάτες, συνέπεια και ποιοι χρειάζονται προσοχή.</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {isAdmin && data?.meta.coachList && (
            <Select value={coachId} onValueChange={setCoachId}>
              <SelectTrigger className="w-44"><SelectValue placeholder="Coach" /></SelectTrigger>
              <SelectContent>
                <SelectItem value="all">Coach: Όλοι</SelectItem>
                {data.meta.coachList.map((c) => <SelectItem key={c.id} value={String(c.id)}>{c.name}</SelectItem>)}
              </SelectContent>
            </Select>
          )}
          <div className="hidden items-center gap-1 rounded-xl bg-muted p-1 md:flex">
            {([["7d", "7 ημέρες"], ["30d", "30 ημέρες"], ["3m", "3 μήνες"], ["12m", "12 μήνες"]] as const).map(([key, label]) => (
              <button
                key={key}
                onClick={() => setQuickRange(key)}
                className={cn(
                  "rounded-lg px-3 py-1.5 text-xs font-bold whitespace-nowrap",
                  quickRange === key ? "bg-background shadow-xs" : "text-muted-foreground"
                )}
              >
                {label}
              </button>
            ))}
          </div>
          <div className="md:hidden w-40">
            <Select value={quickRange} onValueChange={(v) => setQuickRange(v as QuickRange)}>
              <SelectTrigger><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="7d">7 ημέρες</SelectItem>
                <SelectItem value="30d">30 ημέρες</SelectItem>
                <SelectItem value="3m">3 μήνες</SelectItem>
                <SelectItem value="12m">12 μήνες</SelectItem>
              </SelectContent>
            </Select>
          </div>
          <Popover open={calendarOpen} onOpenChange={setCalendarOpen}>
            <PopoverTrigger
              render={
                <Button variant={quickRange === "custom" ? "default" : "outline"} className="gap-2" type="button" />
              }
            >
              <CalendarIcon className="size-4" />
              {quickRange === "custom" ? fmtRangeLabel(resolved.from, resolved.to) : "Ημερολόγιο"}
              {quickRange === "custom" && (
                <X className="size-3.5" onClick={(e) => { e.stopPropagation(); setQuickRange("30d"); }} />
              )}
            </PopoverTrigger>
            <PopoverContent className="w-auto p-4" align="end">
              <CalendarRangePicker
                initialFrom={resolved.from}
                initialTo={resolved.to}
                compareEnabled={compareEnabled}
                onCompareChange={setCompareEnabled}
                onApply={(r) => { applyCustomRange(r); setCalendarOpen(false); }}
                onCancel={() => setCalendarOpen(false)}
              />
            </PopoverContent>
          </Popover>
          <Button variant="outline" className="gap-2" onClick={() => window.open(exportUrl(), "_blank")}>
            <Download className="size-4" /> Export CSV
          </Button>
        </div>
      </div>

      {loading || !data ? <AnalyticsSkeleton /> : (
        <>
          <KpiRow kpis={data.kpis} quickRange={quickRange} compareEnabled={compareEnabled} compareLabel={compareLabel} isCustomPeriod={quickRange === "custom"} />

          <div className="grid gap-4 lg:grid-cols-[1.55fr_1fr]">
            <RevenueCard revenueSeries={data.revenueSeries} />
            <div className="flex flex-col gap-4">
              <PackagesCard packages={data.packages} avgDurationMonths={data.avgDurationMonths} avgPaymentAmount={data.avgPaymentAmount} />
              <PaymentMethodsCard methods={data.paymentMethods} pending={data.pending} />
            </div>
          </div>

          <div className="grid gap-4 lg:grid-cols-3">
            <FunnelCard funnel={data.funnel} />
            <ConsistencyCard consistency={data.consistency} scoreSeries={data.scoreSeries} />
            <SatisfactionCard satisfaction={data.satisfaction} />
          </div>

          <div className="grid gap-4 lg:grid-cols-3">
            <AttentionCard items={attention} />
            <ExpirationsCard data={expirations} />
            <PointsCard points={data.points} />
          </div>

          <span className="text-xs text-muted-foreground">
            Περίοδος: {fmtRangeLabel(data.meta.from, data.meta.to)}{compareEnabled ? ` · ${compareLabel}` : ""}
          </span>
        </>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Calendar popover body: quick picks + from/to inputs + range calendar + compare switch
// ---------------------------------------------------------------------------
function CalendarRangePicker({
  initialFrom, initialTo, compareEnabled, onCompareChange, onApply, onCancel,
}: {
  initialFrom: string; initialTo: string; compareEnabled: boolean;
  onCompareChange: (v: boolean) => void; onApply: (r: DateRange) => void; onCancel: () => void;
}) {
  const [range, setRange] = useState<DateRange | undefined>({ from: parseISO(initialFrom), to: parseISO(initialTo) });
  const today = new Date(); today.setUTCHours(0, 0, 0, 0);

  const quickPicks: { label: string; range: () => DateRange }[] = [
    { label: "Σήμερα", range: () => ({ from: today, to: today }) },
    { label: "Χθες", range: () => ({ from: addDays(today, -1), to: addDays(today, -1) }) },
    { label: "Αυτή η εβδομάδα", range: () => { const day = today.getUTCDay() || 7; return { from: addDays(today, 1 - day), to: today }; } },
    { label: "Προηγ. εβδομάδα", range: () => { const day = today.getUTCDay() || 7; const start = addDays(today, 1 - day - 7); return { from: start, to: addDays(start, 6) }; } },
    { label: "Αυτός ο μήνας", range: () => ({ from: new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), 1)), to: today }) },
    { label: "Προηγ. μήνας", range: () => { const start = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth() - 1, 1)); const end = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), 0)); return { from: start, to: end }; } },
    { label: "Τελευταίες 90 ημέρες", range: () => ({ from: addDays(today, -89), to: today }) },
    { label: "Φέτος", range: () => ({ from: new Date(Date.UTC(today.getUTCFullYear(), 0, 1)), to: today }) },
    { label: "Πέρσι", range: () => ({ from: new Date(Date.UTC(today.getUTCFullYear() - 1, 0, 1)), to: new Date(Date.UTC(today.getUTCFullYear() - 1, 11, 31)) }) },
  ];

  const isActiveQuick = (r: DateRange) => range?.from && range?.to && toISO(range.from) === toISO(r.from!) && toISO(range.to) === toISO(r.to!);
  const daysSelected = range?.from && range?.to ? Math.round((range.to.getTime() - range.from.getTime()) / 86400000) + 1 : 0;
  const compareRange = range?.from && range?.to
    ? { from: addDays(range.from, -daysSelected), to: addDays(range.from, -1) }
    : null;

  return (
    <div className="flex w-[min(90vw,760px)] gap-5">
      <div className="hidden w-44 flex-col gap-1 border-r pr-3 sm:flex">
        {quickPicks.map((q) => {
          const r = q.range();
          const active = isActiveQuick(r);
          return (
            <button
              key={q.label}
              onClick={() => setRange(r)}
              className={cn("rounded-lg px-2 py-2 text-left text-sm font-semibold", active ? "bg-accent text-accent-foreground" : "hover:bg-muted")}
            >
              {q.label}
            </button>
          );
        })}
      </div>
      <div className="flex flex-1 flex-col gap-3">
        <div className="flex items-end gap-2">
          <div className="flex flex-1 flex-col gap-1">
            <span className="text-xs font-bold text-muted-foreground">Από</span>
            <Input value={range?.from ? toISO(range.from) : ""} readOnly className="font-mono text-sm" />
          </div>
          <span className="pb-2 text-muted-foreground">→</span>
          <div className="flex flex-1 flex-col gap-1">
            <span className="text-xs font-bold text-muted-foreground">Έως</span>
            <Input value={range?.to ? toISO(range.to) : ""} readOnly className="font-mono text-sm" />
          </div>
        </div>
        <Calendar
          mode="range"
          numberOfMonths={2}
          selected={range}
          onSelect={setRange}
          disabled={{ after: today }}
          defaultMonth={range?.from}
        />
        <div className="flex items-center gap-3 rounded-xl bg-muted p-3">
          <Switch checked={compareEnabled} onCheckedChange={onCompareChange} />
          <div className="flex flex-col">
            <span className="text-sm font-bold">Σύγκριση με προηγούμενη περίοδο</span>
            {compareRange && (
              <span className="text-xs text-muted-foreground">
                {fmtRangeLabel(toISO(compareRange.from), toISO(compareRange.to))} (ίδια διάρκεια, {daysSelected} ημέρες)
              </span>
            )}
          </div>
        </div>
        <div className="flex items-center justify-between">
          <span className="text-xs text-muted-foreground">{daysSelected} ημέρες επιλεγμένες</span>
          <div className="flex gap-2">
            <Button variant="ghost" onClick={onCancel}>Ακύρωση</Button>
            <Button disabled={!range?.from || !range?.to} onClick={() => range && onApply(range)} className="gap-1.5">
              <Check className="size-4" /> Εφαρμογή
            </Button>
          </div>
        </div>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// KPI row
// ---------------------------------------------------------------------------
function KpiRow({ kpis, compareEnabled, compareLabel, isCustomPeriod }: {
  kpis: AnalyticsKpis; quickRange: QuickRange; compareEnabled: boolean; compareLabel: string; isCustomPeriod: boolean;
}) {
  const cards: { label: string; value: string; diffNode: React.ReactNode }[] = [
    { label: isCustomPeriod ? "Έσοδα περιόδου" : "Έσοδα 30 ημερών", value: euro(kpis.revenue.value), diffNode: diffBadge(kpis.revenue.diffPercent, "%") },
    { label: "Ενεργοί πελάτες", value: String(kpis.activeClients.value), diffNode: diffBadge(kpis.activeClients.diff) },
    { label: "Νέοι πελάτες", value: String(kpis.newClients.value), diffNode: diffBadge(kpis.newClients.diff) },
    { label: "Ανανεώσεις", value: `${kpis.renewalRate.value}%`, diffNode: diffBadge(kpis.renewalRate.diffPoints, " μον.") },
    { label: "Updates εγκαίρως", value: `${kpis.updatesOnTime.value}%`, diffNode: diffBadge(kpis.updatesOnTime.diffPoints, " μον.") },
    { label: "Μ.ό. σκορ εβδομάδας", value: String(kpis.avgWeeklyScore.value), diffNode: diffBadge(kpis.avgWeeklyScore.diff) },
  ];
  return (
    <div className="grid grid-cols-2 gap-3 md:grid-cols-3 lg:grid-cols-6">
      {cards.map((c, i) => (
        <Card key={c.label} className={cn("flex flex-col gap-1 p-4", i === 0 && "bg-foreground text-background")}>
          <span className={cn("text-xs font-bold", i === 0 ? "text-background/60" : "text-muted-foreground")}>{c.label}</span>
          <span className="text-2xl font-black italic tracking-tight">{c.value}</span>
          {compareEnabled && c.diffNode && <span className="text-xs">{c.diffNode} <span className="text-muted-foreground font-normal">{compareLabel}</span></span>}
        </Card>
      ))}
    </div>
  );
}

function AnalyticsSkeleton() {
  return (
    <div className="flex flex-col gap-4">
      <div className="grid grid-cols-2 gap-3 md:grid-cols-6">
        {Array.from({ length: 6 }).map((_, i) => <Skeleton key={i} className="h-24 rounded-2xl" />)}
      </div>
      <Skeleton className="h-96 rounded-2xl" />
      <div className="grid gap-4 lg:grid-cols-3">
        {Array.from({ length: 3 }).map((_, i) => <Skeleton key={i} className="h-64 rounded-2xl" />)}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Revenue chart (inline SVG, stacked bars by package)
// ---------------------------------------------------------------------------
function RevenueCard({ revenueSeries }: { revenueSeries: RevenueBucket[] }) {
  const packageLabels = useMemo(() => {
    const set = new Set<string>();
    revenueSeries.forEach((b) => Object.keys(b.byPackage).forEach((k) => set.add(k)));
    return [...set];
  }, [revenueSeries]);
  const max = Math.max(1, ...revenueSeries.map((b) => b.total));
  const width = 660; const height = 360; const padLeft = 44; const padBottom = 28;
  const chartHeight = height - padBottom - 20;
  const barWidth = Math.min(56, (width - padLeft - 20) / Math.max(1, revenueSeries.length) - 16);
  const gap = (width - padLeft - 20 - barWidth * revenueSeries.length) / Math.max(1, revenueSeries.length);

  return (
    <Card className="flex flex-col gap-4 p-5">
      <div className="flex items-center gap-2">
        <span className="flex size-8 items-center justify-center rounded-lg bg-foreground text-accent"><TrendingUp className="size-4" /></span>
        <div className="flex flex-col">
          <span className="text-sm font-extrabold">Έσοδα ανά περίοδο</span>
          <span className="text-xs text-muted-foreground">εγκεκριμένες πληρωμές ανά πακέτο</span>
        </div>
      </div>
      <div className="flex flex-wrap gap-3 text-xs text-muted-foreground">
        {packageLabels.map((label, i) => (
          <span key={label} className="flex items-center gap-1.5">
            <span className="size-2.5 rounded-sm" style={{ background: colorFor(label, i) }} />{label}
          </span>
        ))}
      </div>
      {revenueSeries.length === 0 ? (
        <EmptyState text="Δεν υπάρχουν δεδομένα για αυτή την περίοδο." />
      ) : (
        <svg viewBox={`0 0 ${width} ${height}`} width="100%" height={360}>
          {[0, 0.25, 0.5, 0.75, 1].map((f) => (
            <g key={f}>
              <line x1={padLeft} x2={width} y1={chartHeight - chartHeight * f + 10} y2={chartHeight - chartHeight * f + 10} stroke="#f0f0ee" />
              <text x={0} y={chartHeight - chartHeight * f + 13} fontSize={10} fill="#9a9a9a">{Math.round(max * f).toLocaleString("el-GR")}</text>
            </g>
          ))}
          {revenueSeries.map((bucket, i) => {
            let yCursor = chartHeight + 10;
            const x = padLeft + i * (barWidth + gap) + gap / 2;
            return (
              <g key={bucket.label + i}>
                {packageLabels.map((label, pi) => {
                  const v = bucket.byPackage[label] || 0;
                  if (v <= 0) return null;
                  const h = (v / max) * chartHeight;
                  yCursor -= h;
                  return <rect key={label} x={x} y={yCursor} width={barWidth} height={h} fill={colorFor(label, pi)} />;
                })}
                <text x={x + barWidth / 2} y={yCursor - 6} fontSize={11} fontWeight={800} textAnchor="middle">{bucket.total > 0 ? euro(bucket.total) : ""}</text>
                <text x={x + barWidth / 2} y={height - 6} fontSize={11} fill="#6a6a6a" textAnchor="middle">{bucket.label}</text>
              </g>
            );
          })}
        </svg>
      )}
    </Card>
  );
}

function EmptyState({ text }: { text: string }) {
  return <div className="flex h-40 items-center justify-center rounded-xl bg-muted/40 text-sm text-muted-foreground">{text}</div>;
}

// ---------------------------------------------------------------------------
// Packages card
// ---------------------------------------------------------------------------
function PackagesCard({ packages, avgDurationMonths, avgPaymentAmount }: { packages: PackageStat[]; avgDurationMonths: number; avgPaymentAmount: number }) {
  return (
    <Card className="flex flex-col gap-3 p-5">
      <div className="flex items-center gap-2">
        <span className="flex size-8 items-center justify-center rounded-lg bg-foreground text-accent"><Trophy className="size-4" /></span>
        <div className="flex flex-col"><span className="text-sm font-extrabold">Πακέτα</span><span className="text-xs text-muted-foreground">ενεργοί πελάτες · % εσόδων</span></div>
      </div>
      {packages.length === 0 ? <EmptyState text="Δεν υπάρχουν δεδομένα." /> : packages.map((p) => (
        <div key={p.label} className="flex flex-col gap-1">
          <div className="flex justify-between text-sm"><b>{p.label}</b><span className="text-muted-foreground">{p.clients} πελάτες · {p.percentOfRevenue}%</span></div>
          <div className="h-2.5 overflow-hidden rounded-full bg-muted"><div className="h-full rounded-full" style={{ width: `${p.percentOfRevenue}%`, background: p.color }} /></div>
        </div>
      ))}
      <div className="flex gap-2 pt-1">
        <div className="flex flex-1 flex-col rounded-xl bg-muted p-2.5"><span className="text-[11px] font-bold text-muted-foreground">Μ.ό. διάρκεια</span><b>{avgDurationMonths} μήνες</b></div>
        <div className="flex flex-1 flex-col rounded-xl bg-muted p-2.5"><span className="text-[11px] font-bold text-muted-foreground">Μ.ό. πληρωμή</span><b>{euro(avgPaymentAmount)}</b></div>
      </div>
    </Card>
  );
}

function PaymentMethodsCard({ methods, pending }: { methods: PaymentMethodStat[]; pending: { count: number; amount: number } }) {
  return (
    <Card className="flex flex-col gap-3 p-5">
      <div className="flex items-center gap-2">
        <span className="flex size-8 items-center justify-center rounded-lg bg-foreground text-accent"><Wallet className="size-4" /></span>
        <div className="flex flex-col"><span className="text-sm font-extrabold">Τρόποι πληρωμής</span></div>
      </div>
      {methods.every((m) => m.amount === 0) ? <EmptyState text="Δεν υπάρχουν δεδομένα." /> : methods.map((m) => (
        <div key={m.label} className="flex flex-col gap-1">
          <div className="flex justify-between text-sm"><b>{m.label}</b><span className="text-muted-foreground">{euro(m.amount)} · {m.percent}%</span></div>
          <div className="h-2.5 overflow-hidden rounded-full bg-muted"><div className="h-full rounded-full bg-foreground" style={{ width: `${m.percent}%` }} /></div>
        </div>
      ))}
      {pending.count > 0 && (
        <div className="flex items-center gap-2 rounded-xl bg-amber-50 p-3 text-sm text-amber-900">
          <AlertTriangle className="size-4 shrink-0" />
          <span className="flex-1"><b>{pending.count} πληρωμές σε εκκρεμότητα</b> · {euro(pending.amount)} (κατάθεση / μετρητά)</span>
        </div>
      )}
    </Card>
  );
}

function FunnelCard({ funnel }: { funnel: FunnelStage[] }) {
  const colors = ["#B0F90C", "#0B0B0B", "#D9F39A", "#D9F39A", "#B0F90C"];
  return (
    <Card className="flex flex-col gap-4 p-5">
      <div className="flex items-center gap-2">
        <span className="flex size-8 items-center justify-center rounded-lg bg-foreground text-accent"><Target className="size-4" /></span>
        <div className="flex flex-col"><span className="text-sm font-extrabold">Από την εγγραφή στην ανανέωση</span><span className="text-xs text-muted-foreground">πελάτες που γράφτηκαν στην περίοδο</span></div>
      </div>
      {funnel[0]?.count === 0 ? <EmptyState text="Δεν υπάρχουν εγγραφές σε αυτή την περίοδο." /> : (
        <>
          <div className="flex h-40 items-end gap-2">
            {funnel.map((stage, i) => (
              <div key={stage.key} className="flex flex-1 flex-col items-stretch gap-1.5">
                <b className="text-center text-base italic">{stage.count}</b>
                <div className="rounded-t-lg" style={{ height: `${Math.max(4, stage.percentOfFirst)}%`, background: colors[i] }} />
              </div>
            ))}
          </div>
          <div className="flex gap-2">
            {funnel.map((stage) => (
              <div key={stage.key} className="flex flex-1 flex-col items-center text-center">
                <span className="text-[11px] font-bold">{stage.label}</span>
                <span className="text-[11px] text-muted-foreground">{stage.percentOfFirst}%</span>
              </div>
            ))}
          </div>
        </>
      )}
    </Card>
  );
}

function ConsistencyCard({ consistency, scoreSeries }: { consistency: { onTimePercent: number; latePercent: number; missedPercent: number }; scoreSeries: (number | null)[] }) {
  const points = scoreSeries.map((v, i) => ({ x: i, y: v }));
  const defined = points.filter((p) => p.y !== null) as { x: number; y: number }[];
  const first = defined[0]?.y ?? null; const last = defined[defined.length - 1]?.y ?? null;
  const w = 420; const h = 100;
  const toXY = (p: { x: number; y: number }) => [ (p.x / 11) * (w - 20) + 10, h - 20 - ((p.y) / 100) * (h - 30) ];
  const linePath = defined.map((p, i) => `${i === 0 ? "M" : "L"}${toXY(p).join(",")}`).join(" ");

  return (
    <Card className="flex flex-col gap-3 p-5">
      <div className="flex items-center gap-2">
        <span className="flex size-8 items-center justify-center rounded-lg bg-foreground text-accent"><TrendingUp className="size-4" /></span>
        <div className="flex flex-col"><span className="text-sm font-extrabold">Συνέπεια πελατών</span><span className="text-xs text-muted-foreground">εβδομαδιαία updates</span></div>
      </div>
      <div className="flex gap-2">
        <div className="flex flex-1 flex-col rounded-xl bg-accent p-2.5"><span className="text-[11px] font-bold">Στην ώρα τους</span><b className="text-xl italic">{consistency.onTimePercent}%</b></div>
        <div className="flex flex-1 flex-col rounded-xl bg-muted p-2.5"><span className="text-[11px] font-bold text-muted-foreground">Εκπρόθεσμα</span><b className="text-xl italic">{consistency.latePercent}%</b></div>
        <div className="flex flex-1 flex-col rounded-xl bg-red-50 p-2.5"><span className="text-[11px] font-bold text-red-700">Χάθηκαν</span><b className="text-xl italic">{consistency.missedPercent}%</b></div>
      </div>
      <div className="flex justify-between text-xs"><b>Μ.ό. σκορ εβδομάδας</b>{first !== null && last !== null && <span className="font-extrabold text-emerald-600">{first} → {last}</span>}</div>
      {defined.length < 2 ? <EmptyState text="Δεν υπάρχουν αρκετά δεδομένα." /> : (
        <svg viewBox={`0 0 ${w} ${h}`} width="100%" height={100}>
          <polyline points={defined.map((p) => toXY(p).join(",")).join(" ")} fill="none" stroke="#0B0B0B" strokeWidth={2} />
          {defined.length > 0 && <circle cx={toXY(defined[defined.length - 1])[0]} cy={toXY(defined[defined.length - 1])[1]} r={4} fill="#B0F90C" stroke="#0B0B0B" />}
          <text x={10} y={h - 4} fontSize={10} fill="#9a9a9a">12 εβδ. πριν</text>
          <text x={w - 10} y={h - 4} fontSize={10} fill="#9a9a9a" textAnchor="end">τώρα</text>
        </svg>
      )}
    </Card>
  );
}

function SatisfactionCard({ satisfaction }: { satisfaction: { responses: number; bars: SatisfactionBar[]; topFocus: FocusItem[] } }) {
  return (
    <Card className="flex flex-col gap-3 p-5">
      <div className="flex items-center gap-2">
        <span className="flex size-8 items-center justify-center rounded-lg bg-foreground text-accent"><Users className="size-4" /></span>
        <div className="flex flex-col"><span className="text-sm font-extrabold">Ικανοποίηση</span><span className="text-xs text-muted-foreground">{satisfaction.responses} απαντήσεις</span></div>
      </div>
      {satisfaction.responses === 0 ? <EmptyState text="Δεν υπάρχουν απαντήσεις σε αυτή την περίοδο." /> : (
        <>
          {satisfaction.bars.map((bar) => (
            <div key={bar.label} className="flex items-center gap-3">
              <span className="w-32 shrink-0 text-xs font-bold">{bar.label}</span>
              <div className="h-2.5 flex-1 overflow-hidden rounded-full bg-muted"><div className="h-full rounded-full" style={{ width: `${(bar.average / 5) * 100}%`, background: bar.average >= 4 ? "#B0F90C" : "#F2CF7A" }} /></div>
              <b className="w-9 text-right text-xs">{bar.average.toFixed(1)}</b>
            </div>
          ))}
          {satisfaction.topFocus.length > 0 && (
            <span className="text-xs text-muted-foreground">
              Συχνότερη εστίαση: {satisfaction.topFocus.map((f) => <b key={f.label} className="text-foreground"> {f.label} ({f.count})</b>).reduce((p, c) => <>{p} · {c}</>)}
            </span>
          )}
        </>
      )}
    </Card>
  );
}

function AttentionCard({ items }: { items: AttentionItem[] | null }) {
  return (
    <Card className="flex flex-col gap-1 p-5">
      <div className="mb-2 flex items-center gap-2">
        <span className="flex size-8 items-center justify-center rounded-lg bg-foreground text-accent"><AlertTriangle className="size-4" /></span>
        <span className="text-sm font-extrabold">Χρειάζονται προσοχή</span>
      </div>
      {items === null ? <Skeleton className="h-32" /> : items.length === 0 ? <EmptyState text="Όλα καλά — κανείς δεν χρειάζεται προσοχή αυτή τη στιγμή." /> : (
        <>
          {items.slice(0, 4).map((item, i) => (
            <div key={item.clientId + item.reason} className={cn("flex items-center gap-2 py-2", i > 0 && "border-t")}>
              <span className="flex size-8 shrink-0 items-center justify-center rounded-full bg-foreground text-xs font-extrabold text-accent">{item.name.slice(0, 2).toUpperCase()}</span>
              <div className="flex min-w-0 flex-1 flex-col">
                <b className="truncate text-sm">{item.name}{item.plan && <span className="font-medium text-muted-foreground"> · {item.plan}</span>}</b>
                <span className={cn("text-xs font-bold", item.level === "red" ? "text-red-700" : "text-amber-700")}>{item.reason}</span>
              </div>
              <Badge variant="outline" className="shrink-0">{item.action === "message" ? "Μήνυμα" : item.action === "reminder" ? "Υπενθύμιση" : "Ανανέωση"}</Badge>
            </div>
          ))}
          {items.length > 4 && <span className="pt-1 text-xs font-bold text-muted-foreground">Όλοι ({items.length})</span>}
        </>
      )}
    </Card>
  );
}

function ExpirationsCard({ data }: { data: { count: number; potentialRevenue: number; items: ExpirationItem[] } | null }) {
  return (
    <Card className="flex flex-col gap-1 p-5">
      <div className="mb-2 flex items-center gap-2">
        <span className="flex size-8 items-center justify-center rounded-lg bg-foreground text-accent"><CalendarIcon className="size-4" /></span>
        <div className="flex flex-col">
          <span className="text-sm font-extrabold">Λήξεις επόμενων 14 ημερών</span>
          {data && <span className="text-xs text-muted-foreground">{data.count} συνδρομές · {euro(data.potentialRevenue)} δυνητικά έσοδα</span>}
        </div>
      </div>
      {data === null ? <Skeleton className="h-32" /> : data.items.length === 0 ? <EmptyState text="Καμία λήξη τις επόμενες 14 ημέρες." /> : data.items.map((item, i) => (
        <div key={item.clientId} className={cn("flex items-center gap-2 py-2 text-sm", i > 0 && "border-t")}>
          <div className="flex min-w-0 flex-1 flex-col"><b className="truncate">{item.name}</b><span className="text-xs text-muted-foreground">{item.plan}</span></div>
          <span className={cn("text-xs font-bold", item.daysUntil <= 4 ? "text-red-700" : "text-muted-foreground")}>σε {item.daysUntil} ημέρες</span>
          <b className="w-16 text-right">{euro(item.amount)}</b>
          <Badge className={item.hasNextPayment ? "bg-emerald-100 text-emerald-800" : "bg-amber-100 text-amber-800"}>{item.hasNextPayment ? "✓" : "εκκρεμεί"}</Badge>
        </div>
      ))}
    </Card>
  );
}

function PointsCard({ points }: { points: AnalyticsResponse["points"] }) {
  return (
    <Card className="flex flex-col gap-3 p-5">
      <div className="flex items-center gap-2">
        <span className="flex size-8 items-center justify-center rounded-lg bg-foreground text-accent"><Trophy className="size-4" /></span>
        <span className="text-sm font-extrabold">Πόντοι & κουπόνια</span>
      </div>
      <div className="flex gap-2">
        <div className="flex flex-1 flex-col rounded-xl bg-muted p-2.5"><span className="text-[11px] font-bold text-muted-foreground">Δόθηκαν</span><b className="italic">{points.given.toLocaleString("el-GR")}</b><span className="text-[11px] text-muted-foreground">≈ {euro(points.givenEuro)}</span></div>
        <div className="flex flex-1 flex-col rounded-xl bg-accent p-2.5"><span className="text-[11px] font-bold">Εξαργυρώθηκαν</span><b className="italic">{points.redeemedPoints.toLocaleString("el-GR")}</b><span className="text-[11px]">{points.redeemedCoupons} κουπόνια</span></div>
        <div className="flex flex-1 flex-col rounded-xl bg-muted p-2.5"><span className="text-[11px] font-bold text-muted-foreground">Έληξαν</span><b className="italic">{points.expiredPoints.toLocaleString("el-GR")}</b><span className="text-[11px] text-muted-foreground">{points.expiredCoupons} κουπόνια</span></div>
      </div>
      {points.sourceBreakdown.length > 0 && (
        <span className="text-xs text-muted-foreground">Από πού: {points.sourceBreakdown.map((s) => `${s.label} ${s.percent}%`).join(" · ")}</span>
      )}
    </Card>
  );
}
