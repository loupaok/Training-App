"use client";

import { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { toast } from "sonner";
import {
  AlertTriangle, Calendar as CalendarIcon, Check, ChevronLeft, ChevronRight,
  Flag, Star, TrendingUp, Trophy, Wallet, X,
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
import { api } from "@/lib/api/client";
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
  clientId: number; name: string; photo: string | null; plan: string | null; months: number | null;
  level: "red" | "amber"; reason: string; action: "message" | "reminder" | "renew";
}
interface ExpirationItem { clientId: number; name: string; plan: string | null; months: number | null; daysUntil: number; amount: number; hasNextPayment: boolean }

// ---------------------------------------------------------------------------
// Formatting (per spec section 0 — Intl.NumberFormat, Europe/Athens dates)
// ---------------------------------------------------------------------------
const currencyFmt = new Intl.NumberFormat("el-GR", { style: "currency", currency: "EUR", maximumFractionDigits: 0 });
const dateFmt = new Intl.DateTimeFormat("el-GR", { day: "numeric", month: "short", timeZone: "Europe/Athens" });
const dateFmtYear = new Intl.DateTimeFormat("el-GR", { day: "numeric", month: "short", year: "numeric", timeZone: "Europe/Athens" });
const monthNameFmt = new Intl.DateTimeFormat("el-GR", { month: "long", timeZone: "Europe/Athens" });
function euro(n: number) { return currencyFmt.format(Math.round(n || 0)); }
function toISO(d: Date) { return d.toISOString().slice(0, 10); }
function parseISO(s: string) { const [y, m, d] = s.split("-").map(Number); return new Date(Date.UTC(y, m - 1, d)); }
function addDays(d: Date, n: number) { return new Date(d.getTime() + n * 86400000); }
function fmtRangeLabel(from: string, to: string) {
  const a = parseISO(from); const b = parseISO(to);
  return `${dateFmt.format(a)} – ${dateFmtYear.format(b)}`;
}
const MONTH_SHORT = ["Ιαν", "Φεβ", "Μαρ", "Απρ", "Μαι", "Ιουν", "Ιουλ", "Αυγ", "Σεπ", "Οκτ", "Νοε", "Δεκ"];
// Compact "D–D Mon" when the compare range sits inside a single month (matches
// the mockup's "vs 1–31 Οκτ"); falls back to the fuller dated label otherwise.
function fmtCompareRangeCompact(from: string, to: string) {
  const a = parseISO(from); const b = parseISO(to);
  if (a.getUTCFullYear() === b.getUTCFullYear() && a.getUTCMonth() === b.getUTCMonth()) {
    return `${a.getUTCDate()}–${b.getUTCDate()} ${MONTH_SHORT[a.getUTCMonth()]}`;
  }
  return `${dateFmt.format(a)} – ${dateFmtYear.format(b)}`;
}
// `variant` picks the diff color scheme: "dark" = lime-for-positive (used on
// the black revenue card), "light" = green/red (every other KPI card).
function diffBadge(diff: number | null | undefined, suffix = "", variant: "dark" | "light" = "light") {
  if (diff === null || diff === undefined) return null;
  const positive = diff >= 0;
  const colorClass = variant === "dark"
    ? (positive ? "text-[#b0f90c]" : "text-[#ff6b6b]")
    : (positive ? "text-[#2f7a00]" : "text-[#b42318]");
  const sign = positive ? "+" : "−";
  return (
    <b className={cn("font-extrabold", colorClass)}>
      {sign}{Math.abs(diff)}{suffix}
    </b>
  );
}

const PACKAGE_FALLBACK_COLORS = ["#A3A3A0", "#8FB300", "#4D7A00", "#3A3A3A"];
// Canonical package colors/order per spec section 0 — used wherever the
// frontend picks its own color (the backend already sends `color` on
// `packages[]`, so this only matters for the revenue chart + its legend).
const PACKAGE_ORDER = ["Βασικό", "Plus", "Premium", "Direct"];
const PACKAGE_COLOR_MAP: Record<string, string> = { "Βασικό": "#D9D9D4", "Plus": "#B0F90C", "Premium": "#6FA300", "Direct": "#0B0B0B" };
function colorFor(label: string, index: number, explicit?: string) {
  if (explicit) return explicit;
  return PACKAGE_COLOR_MAP[label] || PACKAGE_FALLBACK_COLORS[index % PACKAGE_FALLBACK_COLORS.length];
}
function sortPackageLabels(labels: string[]) {
  return [...labels].sort((a, b) => {
    const ia = PACKAGE_ORDER.indexOf(a); const ib = PACKAGE_ORDER.indexOf(b);
    if (ia === -1 && ib === -1) return 0;
    if (ia === -1) return 1;
    if (ib === -1) return -1;
    return ia - ib;
  });
}
// Largest "nice" axis max (>= the real data max) so gridlines land on clean
// thousands, with the top gridline's reserved headroom handled separately.
function niceAxisMax(value: number) {
  if (value <= 0) return 4;
  const roughStep = value / 4;
  const exp = Math.floor(Math.log10(roughStep));
  const base = Math.pow(10, exp);
  const fraction = roughStep / base;
  const niceFraction = fraction <= 1 ? 1 : fraction <= 2 ? 2 : fraction <= 5 ? 5 : 10;
  return niceFraction * base * 4;
}

type QuickRange = "7d" | "30d" | "3m" | "12m" | "custom";

const PRESET_PERIOD_LABEL: Record<Exclude<QuickRange, "custom">, string> = {
  "7d": "7 ημέρες", "30d": "30 ημέρες", "3m": "3 μήνες", "12m": "12 μήνες",
};
const PRESET_REVENUE_LABEL: Record<Exclude<QuickRange, "custom">, string> = {
  "7d": "Έσοδα 7 ημερών", "30d": "Έσοδα 30 ημερών", "3m": "Έσοδα 3 μηνών", "12m": "Έσοδα 12 μηνών",
};
const PRESET_COMPARE_LABEL: Record<Exclude<QuickRange, "custom">, string> = {
  "7d": "προηγ. 7 ημ.", "30d": "προηγ. 30 ημ.", "3m": "προηγ. 3 μήνες", "12m": "προηγ. 12 μήνες",
};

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

  // Preset ranges show relative compare text ("vs προηγ. 30 ημ."); a custom
  // range shows the literal previous dates ("vs 1–31 Οκτ") — per spec section 1.
  const compareLabel = data
    ? `vs ${quickRange === "custom" ? fmtCompareRangeCompact(data.meta.compareFrom, data.meta.compareTo) : PRESET_COMPARE_LABEL[quickRange]}`
    : "";
  const periodLabel = quickRange === "custom" ? fmtRangeLabel(resolved.from, resolved.to) : PRESET_PERIOD_LABEL[quickRange];
  const satisfactionMonthLabel = data ? monthNameFmt.format(parseISO(data.meta.to)) : "";

  return (
    <div className="flex flex-col gap-5 p-4 md:p-8">
      <div className="flex flex-col gap-4 md:flex-row md:items-end md:justify-between">
        <div>
          <h1 className="text-2xl font-extrabold tracking-tight md:text-3xl">Analytics</h1>
          <p className="text-sm text-muted-foreground">Έσοδα, πελάτες, συνέπεια και ποιοι χρειάζονται προσοχή.</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {isAdmin && data?.meta.coachList && (
            <Select
              value={coachId}
              onValueChange={setCoachId}
              items={[{ value: "all", label: "Coach: Όλοι" }, ...data.meta.coachList.map((c) => ({ value: String(c.id), label: c.name }))]}
            >
              <SelectTrigger className="w-44"><SelectValue placeholder="Coach" /></SelectTrigger>
              <SelectContent>
                <SelectItem value="all">Coach: Όλοι</SelectItem>
                {data.meta.coachList.map((c) => <SelectItem key={c.id} value={String(c.id)}>{c.name}</SelectItem>)}
              </SelectContent>
            </Select>
          )}
          <div className="md:hidden w-40">
            <Select
              value={quickRange}
              onValueChange={(v) => setQuickRange(v as QuickRange)}
              items={[
                { value: "7d", label: "7 ημέρες" }, { value: "30d", label: "30 ημέρες" },
                { value: "3m", label: "3 μήνες" }, { value: "12m", label: "12 μήνες" },
              ]}
            >
              <SelectTrigger><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="7d">7 ημέρες</SelectItem>
                <SelectItem value="30d">30 ημέρες</SelectItem>
                <SelectItem value="3m">3 μήνες</SelectItem>
                <SelectItem value="12m">12 μήνες</SelectItem>
              </SelectContent>
            </Select>
          </div>
          <div className="hidden items-center gap-0.5 rounded-[12px] bg-[#ececea] p-1 md:flex">
            {([["7d", "7 ημέρες"], ["30d", "30 ημέρες"], ["3m", "3 μήνες"], ["12m", "12 μήνες"]] as const).map(([key, label]) => (
              <button
                key={key}
                onClick={() => setQuickRange(key)}
                className={cn(
                  "flex h-[34px] items-center whitespace-nowrap rounded-[9px] px-[11px] text-[13px] font-extrabold",
                  quickRange === key ? "bg-white shadow-[0_1px_2px_rgba(0,0,0,0.08)]" : "text-[#6a6a6a]"
                )}
              >
                {label}
              </button>
            ))}
            <Popover open={calendarOpen} onOpenChange={setCalendarOpen}>
              <PopoverTrigger
                render={
                  <button
                    type="button"
                    className={cn(
                      "flex h-[34px] items-center gap-[7px] whitespace-nowrap rounded-[9px] px-3 text-[13px] font-extrabold text-[#3a3a3a]",
                      quickRange === "custom" && "bg-white shadow-[0_1px_2px_rgba(0,0,0,0.08)]"
                    )}
                  />
                }
              >
                <CalendarIcon className="size-[15px] stroke-[2.2]" />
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
          </div>
        </div>
      </div>

      {loading || !data ? <AnalyticsSkeleton /> : (
        <>
          <KpiRow kpis={data.kpis} quickRange={quickRange} compareEnabled={compareEnabled} compareLabel={compareLabel} />

          <div className="grid gap-4 lg:grid-cols-[1.55fr_1fr]">
            <RevenueCard revenueSeries={data.revenueSeries} />
            <div className="flex flex-col gap-4">
              <PackagesCard packages={data.packages} avgDurationMonths={data.avgDurationMonths} avgPaymentAmount={data.avgPaymentAmount} />
              <PaymentMethodsCard methods={data.paymentMethods} pending={data.pending} periodLabel={periodLabel} />
            </div>
          </div>

          <div className="grid items-start gap-[18px] lg:grid-cols-3">
            <FunnelCard funnel={data.funnel} />
            <ConsistencyCard consistency={data.consistency} scoreSeries={data.scoreSeries} periodLabel={periodLabel} />
            <SatisfactionCard satisfaction={data.satisfaction} monthLabel={satisfactionMonthLabel} />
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
function KpiRow({ kpis, quickRange, compareEnabled, compareLabel }: {
  kpis: AnalyticsKpis; quickRange: QuickRange; compareEnabled: boolean; compareLabel: string;
}) {
  const cards: { label: string; value: string; diffValue: number | null | undefined; diffSuffix: string }[] = [
    { label: quickRange === "custom" ? "Έσοδα περιόδου" : PRESET_REVENUE_LABEL[quickRange], value: euro(kpis.revenue.value), diffValue: kpis.revenue.diffPercent, diffSuffix: "%" },
    { label: "Ενεργοί πελάτες", value: String(kpis.activeClients.value), diffValue: kpis.activeClients.diff, diffSuffix: "" },
    { label: "Νέοι πελάτες", value: String(kpis.newClients.value), diffValue: kpis.newClients.diff, diffSuffix: "" },
    { label: "Ανανεώσεις", value: `${kpis.renewalRate.value}%`, diffValue: kpis.renewalRate.diffPoints, diffSuffix: " μον." },
    { label: "Updates εγκαίρως", value: `${kpis.updatesOnTime.value}%`, diffValue: kpis.updatesOnTime.diffPoints, diffSuffix: " μον." },
    { label: "Μ.ό. σκορ εβδομάδας", value: String(kpis.avgWeeklyScore.value), diffValue: kpis.avgWeeklyScore.diff, diffSuffix: "" },
  ];
  return (
    <div className="grid grid-cols-2 gap-3 md:grid-cols-3 lg:flex">
      {cards.map((c, i) => {
        const dark = i === 0;
        return (
          <Card
            key={c.label}
            className={cn(
              "flex min-w-0 flex-col gap-1 rounded-[18px] px-[18px] py-4 lg:flex-1",
              dark ? "border-transparent bg-[#0b0b0b] text-white" : "border-[#e6e6e2] bg-white"
            )}
          >
            <span className={cn("text-xs font-bold", dark ? "text-[#9a9a9a]" : "text-[#6a6a6a]")}>{c.label}</span>
            <span className="text-[28px] leading-[1.1] font-black whitespace-nowrap italic tracking-[-0.6px]">{c.value}</span>
            {compareEnabled && c.diffValue !== null && c.diffValue !== undefined && (
              <span className="text-xs whitespace-nowrap">
                {diffBadge(c.diffValue, c.diffSuffix, dark ? "dark" : "light")} <span className="font-normal text-[#8a8a8a]">{compareLabel}</span>
              </span>
            )}
          </Card>
        );
      })}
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
    return sortPackageLabels([...set]);
  }, [revenueSeries]);
  const isWeekly = /\d+\/\d+/.test(revenueSeries[0]?.label ?? "");
  const max = Math.max(1, ...revenueSeries.map((b) => b.total));
  const axisMax = niceAxisMax(max);

  // Layout tuned for the 6-bucket monthly case (bar 56px wide, 110px pitch,
  // first left edge at x=52) — fewer buckets (weekly) just use fewer slots.
  const width = 660; const height = 420;
  const BAR_W = 56; const PITCH = 110; const PAD_LEFT = 52;
  // Baseline (value=0) and reserved top margin: the tallest possible bar
  // (axisMax, by construction >= any real total) tops out at TOP_MARGIN,
  // leaving room above it for the value label so it never clips at y=0.
  const BASE_Y = 390; const TOP_MARGIN = 26;
  const plotHeight = BASE_Y - TOP_MARGIN;

  return (
    <Card className="flex flex-col gap-[14px] rounded-[20px] border border-[#e6e6e2] bg-white p-[22px]">
      <div className="flex items-center gap-2.5">
        <span className="flex size-8 shrink-0 items-center justify-center rounded-[10px] bg-[#0b0b0b] text-[#b0f90c]"><TrendingUp className="size-4" /></span>
        <div className="flex min-w-0 flex-col">
          <span className="text-[15px] font-extrabold">{isWeekly ? "Έσοδα ανά εβδομάδα" : "Έσοδα ανά μήνα"}</span>
          <span className="text-xs text-[#6a6a6a]">εγκεκριμένες πληρωμές ανά πακέτο</span>
        </div>
      </div>
      <div className="flex flex-wrap gap-[14px] text-xs text-[#555555]">
        {packageLabels.map((label, i) => (
          <span key={label} className="flex items-center gap-1.5">
            <span
              className={cn("size-2.5 rounded-[3px]", label === "Βασικό" && "border border-[#c8c8c4]")}
              style={{ background: colorFor(label, i) }}
            />
            {label}
          </span>
        ))}
      </div>
      {revenueSeries.length === 0 ? (
        <EmptyState text="Δεν υπάρχουν δεδομένα για αυτή την περίοδο." />
      ) : (
        <svg viewBox={`0 0 ${width} ${height}`} width="100%" height={420} className="block">
          {[0, 0.25, 0.5, 0.75, 1].map((f) => {
            const y = BASE_Y - f * plotHeight;
            return (
              <g key={f}>
                <line x1={PAD_LEFT} x2={width} y1={y} y2={y} stroke="#f0f0ee" />
                <text x={0} y={y + 3} fontSize={10} fill="#9a9a9a">{Math.round(axisMax * f).toLocaleString("el-GR")}</text>
              </g>
            );
          })}
          {revenueSeries.map((bucket, i) => {
            let yCursor = BASE_Y;
            const x = PAD_LEFT + i * PITCH;
            return (
              <g key={bucket.label + i}>
                {packageLabels.map((label, pi) => {
                  const v = bucket.byPackage[label] || 0;
                  if (v <= 0) return null;
                  const h = (v / axisMax) * plotHeight;
                  yCursor -= h;
                  return <rect key={label} x={x} y={yCursor} width={BAR_W} height={h} fill={colorFor(label, pi)} />;
                })}
                <text x={x + BAR_W / 2} y={yCursor - 6} fontSize={11} fontWeight={800} textAnchor="middle">{bucket.total > 0 ? euro(bucket.total) : ""}</text>
                <text x={x + BAR_W / 2} y={412} fontSize={11} fill="#6a6a6a" textAnchor="middle">{bucket.label}</text>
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

function PaymentMethodsCard({ methods, pending, periodLabel }: { methods: PaymentMethodStat[]; pending: { count: number; amount: number }; periodLabel: string }) {
  return (
    <Card className="flex flex-col gap-3 p-5">
      <div className="flex items-center gap-2">
        <span className="flex size-8 items-center justify-center rounded-lg bg-foreground text-accent"><Wallet className="size-4" /></span>
        <div className="flex flex-col"><span className="text-sm font-extrabold">Τρόποι πληρωμής</span><span className="text-xs text-muted-foreground">{periodLabel}</span></div>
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
          <Link href="/clients?status=pending" className="shrink-0 font-bold underline-offset-2 hover:underline">Δες τις ›</Link>
        </div>
      )}
    </Card>
  );
}

function FunnelCard({ funnel }: { funnel: FunnelStage[] }) {
  const colors = ["#b0f90c", "#0b0b0b", "#d9f39a", "#d9f39a", "#b0f90c"];
  // Bars scale relative to the tallest stage (not percentOfFirst, which would
  // flatten later stages) with headroom so the tallest bar isn't flush at 100%.
  const maxCount = Math.max(1, ...funnel.map((s) => s.count));
  const scaleBase = maxCount / 0.78;
  return (
    <Card className="flex min-w-0 flex-col gap-[14px] rounded-[20px] border border-[#e6e6e2] bg-white p-[22px]">
      <div className="flex items-center gap-2.5">
        <span className="flex size-8 shrink-0 items-center justify-center rounded-[10px] bg-[#0b0b0b] text-[#b0f90c]"><Flag className="size-4" /></span>
        <div className="flex flex-col"><span className="text-[15px] font-extrabold">Από την εγγραφή στην ανανέωση</span><span className="text-xs text-[#6a6a6a]">πελάτες που γράφτηκαν τους τελευταίους 3 μήνες</span></div>
      </div>
      {funnel[0]?.count === 0 ? <EmptyState text="Δεν υπάρχουν εγγραφές τους τελευταίους 3 μήνες." /> : (
        <>
          <div className="flex h-[170px] items-end gap-2">
            {funnel.map((stage, i) => (
              <div key={stage.key} className="flex h-full flex-1 flex-col items-stretch justify-end gap-1.5">
                <b className="text-center text-[18px] italic">{stage.count}</b>
                <div className="rounded-t-[10px] rounded-b-[4px]" style={{ height: `${Math.max(4, (stage.count / scaleBase) * 100)}%`, background: colors[i] }} />
              </div>
            ))}
          </div>
          <div className="flex gap-2">
            {funnel.map((stage) => (
              <div key={stage.key} className="flex flex-1 flex-col items-center text-center">
                <span className="text-[11px] font-bold">{stage.label}</span>
                <span className="text-[11px] text-[#8a8a8a]">{stage.percentOfFirst}%</span>
              </div>
            ))}
          </div>
        </>
      )}
    </Card>
  );
}

function ConsistencyCard({ consistency, scoreSeries, periodLabel }: { consistency: { onTimePercent: number; latePercent: number; missedPercent: number }; scoreSeries: (number | null)[]; periodLabel: string }) {
  const n = scoreSeries.length;
  const stepX = n > 1 ? (410 - 10) / (n - 1) : 0;
  const toX = (i: number) => 10 + i * stepX;
  const toY = (score: number) => 106 - (score / 100) * 96;

  // Null weeks are gaps, not zero-score points: group consecutive defined
  // scores into runs and draw/fill each run separately.
  const runs: { x: number; y: number }[][] = [];
  let current: { x: number; y: number }[] = [];
  scoreSeries.forEach((v, i) => {
    if (v === null) {
      if (current.length) runs.push(current);
      current = [];
    } else {
      current.push({ x: toX(i), y: toY(v) });
    }
  });
  if (current.length) runs.push(current);
  const lastRun = runs[runs.length - 1];
  const lastPoint = lastRun ? lastRun[lastRun.length - 1] : null;

  const definedValues = scoreSeries.filter((v): v is number => v !== null);
  const first = definedValues[0] ?? null;
  const last = definedValues[definedValues.length - 1] ?? null;
  const trendUp = first !== null && last !== null && last >= first;

  return (
    <Card className="flex min-w-0 flex-col gap-3 rounded-[20px] border border-[#e6e6e2] bg-white p-[22px]">
      <div className="flex items-center gap-2.5">
        <span className="flex size-8 shrink-0 items-center justify-center rounded-[10px] bg-[#0b0b0b] text-[#b0f90c]"><TrendingUp className="size-4" /></span>
        <div className="flex flex-col"><span className="text-[15px] font-extrabold">Συνέπεια πελατών</span><span className="text-xs text-[#6a6a6a]">εβδομαδιαία updates · {periodLabel}</span></div>
      </div>
      <div className="flex gap-2">
        <div className="flex flex-1 flex-col gap-0.5 rounded-[12px] bg-[#b0f90c] px-3 py-[10px]">
          <span className="text-[11px] font-bold text-[#0b0b0b]">Στην ώρα τους</span>
          <b className="text-[20px] italic">{consistency.onTimePercent}%</b>
        </div>
        <div className="flex flex-1 flex-col gap-0.5 rounded-[12px] bg-[#f6f6f3] px-3 py-[10px]">
          <span className="text-[11px] font-bold text-[#8a8a8a]">Εκπρόθεσμα</span>
          <b className="text-[20px] italic">{consistency.latePercent}%</b>
        </div>
        <div className="flex flex-1 flex-col gap-0.5 rounded-[12px] bg-[#fdecec] px-3 py-[10px]">
          <span className="text-[11px] font-bold text-[#b42318]">Χάθηκαν</span>
          <b className="text-[20px] italic">{consistency.missedPercent}%</b>
        </div>
      </div>
      {first !== null && last !== null && (
        <div className="flex items-baseline justify-between">
          <b className="text-[13px]">Μ.ό. σκορ εβδομάδας</b>
          <span className={cn("text-xs font-extrabold", trendUp ? "text-[#2f7a00]" : "text-[#b42318]")}>{first} → {last}</span>
        </div>
      )}
      {definedValues.length < 2 ? <EmptyState text="Δεν υπάρχουν αρκετά δεδομένα." /> : (
        <svg viewBox="0 0 420 120" width="100%" height={120} className="block">
          {runs.map((run, i) => (
            <path
              key={`area-${i}`}
              d={`M${run[0].x},106 ${run.map((p) => `L${p.x},${p.y}`).join(" ")} L${run[run.length - 1].x},106 Z`}
              fill="#b0f90c" opacity={0.25}
            />
          ))}
          {runs.map((run, i) => (
            <polyline key={`line-${i}`} points={run.map((p) => `${p.x},${p.y}`).join(" ")} fill="none" stroke="#0b0b0b" strokeWidth={2} />
          ))}
          {lastPoint && <circle cx={lastPoint.x} cy={lastPoint.y} r={4} fill="#b0f90c" stroke="#0b0b0b" strokeWidth={1.5} />}
          <text x={10} y={118} fontSize={10} fill="#9a9a9a">12 εβδ. πριν</text>
          <text x={410} y={118} fontSize={10} fill="#9a9a9a" textAnchor="end">τώρα</text>
        </svg>
      )}
    </Card>
  );
}

function SatisfactionCard({ satisfaction, monthLabel }: { satisfaction: { responses: number; bars: SatisfactionBar[]; topFocus: FocusItem[] }; monthLabel: string }) {
  return (
    <Card className="flex min-w-0 flex-col gap-3 rounded-[20px] border border-[#e6e6e2] bg-white p-[22px]">
      <div className="flex items-center gap-2.5">
        <span className="flex size-8 shrink-0 items-center justify-center rounded-[10px] bg-[#0b0b0b] text-[#b0f90c]"><Star className="size-4" /></span>
        <div className="flex flex-col"><span className="text-[15px] font-extrabold">Ικανοποίηση</span><span className="text-xs text-[#6a6a6a]">μηνιαίες ανασκοπήσεις · {monthLabel} ({satisfaction.responses} απαντήσεις)</span></div>
      </div>
      {satisfaction.responses === 0 ? <EmptyState text="Δεν υπάρχουν απαντήσεις σε αυτή την περίοδο." /> : (
        <>
          {satisfaction.bars.map((bar) => (
            <div key={bar.label} className="flex items-center gap-3">
              <span className="w-[150px] shrink-0 text-[13px] font-bold">{bar.label}</span>
              <div className="h-[10px] flex-1 overflow-hidden rounded-[5px] bg-[#f0f0ee]"><div className="h-full rounded-[5px]" style={{ width: `${Math.round((bar.average / 5) * 100)}%`, background: bar.average >= 4.2 ? "#b0f90c" : "#f2cf7a" }} /></div>
              <b className="w-[34px] text-right text-[13px]">{bar.average.toFixed(1).replace(".", ",")}</b>
            </div>
          ))}
          {satisfaction.topFocus.length > 0 && (
            <span className="text-xs text-[#6a6a6a]">
              Συχνότερη εστίαση: {satisfaction.topFocus.map((f, i) => (
                <span key={f.label}>{i > 0 && " · "}<b className="text-foreground">{f.label} ({f.count})</b></span>
              ))}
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
      <div className="mb-1 flex items-center gap-2">
        <span className="flex size-8 items-center justify-center rounded-lg bg-foreground text-accent"><AlertTriangle className="size-4" /></span>
        <span className="text-sm font-extrabold">Χρειάζονται προσοχή</span>
      </div>
      <span className="mb-1 text-xs text-muted-foreground">χαμένα updates, χαμηλό σκορ ή λήξη χωρίς ανανέωση</span>
      {items === null ? <Skeleton className="h-32" /> : items.length === 0 ? <EmptyState text="Όλα καλά — κανείς δεν χρειάζεται προσοχή αυτή τη στιγμή." /> : (
        <div className="-mt-1.5 flex flex-col">
          {items.slice(0, 4).map((item, i) => (
            <div key={`${item.clientId}-${i}`} className={cn("flex items-center gap-[10px] py-[10px]", i > 0 && "border-t border-[#f3f3f1]")}>
              <span className="flex size-[34px] shrink-0 items-center justify-center rounded-full bg-foreground text-xs font-extrabold text-accent">{item.name.slice(0, 2).toUpperCase()}</span>
              <div className="flex min-w-0 flex-1 flex-col">
                <b className="truncate text-sm">
                  {item.name}
                  {item.plan && <span className="font-medium text-muted-foreground"> · {item.plan}{item.months != null && ` · ${item.months}μ`}</span>}
                </b>
                <span className={cn("text-xs font-bold", item.level === "red" ? "text-[#b42318]" : "text-[#8a5a00]")}>{item.reason}</span>
              </div>
              <Link
                href={`/clients/${item.clientId}?tab=${item.action === "renew" ? "payments" : "messages"}`}
                className="flex h-8 shrink-0 items-center justify-center rounded-full border border-[#d6d6d2] bg-white px-4 text-[13px] font-extrabold text-[#0b0b0b] hover:bg-muted"
              >
                {item.action === "message" ? "Μήνυμα" : item.action === "reminder" ? "Υπενθύμιση" : "Ανανέωση"}
              </Link>
            </div>
          ))}
          {items.length > 4 && <span className="pt-1 text-xs font-bold text-muted-foreground">Όλοι ({items.length})</span>}
        </div>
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
        <div key={`${item.clientId}-${i}`} className={cn("flex items-center gap-2 py-2 text-sm", i > 0 && "border-t")}>
          <div className="flex min-w-0 flex-1 flex-col"><b className="truncate">{item.name}</b><span className="text-xs text-muted-foreground">{item.plan}{item.months != null && ` · ${item.months}μ`}</span></div>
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
