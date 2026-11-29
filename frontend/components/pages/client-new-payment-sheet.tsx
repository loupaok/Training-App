"use client";

import { useEffect, useMemo, useState } from "react";
import { Radio as RadioPrimitive } from "@base-ui/react/radio";
import { RadioGroup as RadioGroupPrimitive } from "@base-ui/react/radio-group";
import {
  AlertTriangle,
  ArrowLeft,
  Banknote,
  Calendar as CalendarIcon,
  Check,
  Copy,
  CreditCard,
  Landmark,
  Loader2,
  Mail,
  Paperclip,
  Plus,
  X,
} from "lucide-react";
import { toast } from "sonner";
import { Sheet, SheetContent, SheetHeader, SheetTitle, SheetDescription, SheetFooter } from "@/components/ui/sheet";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Checkbox } from "@/components/ui/checkbox";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Calendar } from "@/components/ui/calendar";
import { useIsMobile } from "@/hooks/use-mobile";
import { api } from "@/lib/api/client";
import { cn } from "@/lib/utils";

// --- Types ------------------------------------------------------------------

interface PackageOffer {
  id: number;
  months: number;
  priceCents: number;
  isActive: boolean;
}
interface CoachingPackage {
  id: number;
  key: string;
  name: string;
  label?: string | null;
  sortOrder: number;
  isVisible: boolean;
  offers?: PackageOffer[];
}
interface PackageCatalog {
  packages: CoachingPackage[];
  durations: { months: number; isActive: boolean }[];
  pointsPerEuro: number;
}
interface PointsSettings {
  cashback_percent?: number | string;
  early_renewal_days?: number | string;
  early_renewal_points?: number | string;
}
interface CurrentSubscription {
  plan_name?: string | null;
  status?: string | null;
  end_date?: string | null;
  package_id?: number | null;
  duration_months?: number | null;
}
interface PendingPaymentInfo {
  amount?: number | string | null;
  method?: string | null;
  created_at?: string | null;
}

export interface NewPaymentSheetProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  clientId: string;
  clientName?: string | null;
  currentSubscription?: CurrentSubscription | null;
  pendingPayment?: PendingPaymentInfo | null;
  onCreated: () => void;
}

// --- Small date helpers (calendar-month-correct, no JS Date/UTC round-trip) --

function todayIso(): string {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
}

// The API serializes DATE columns as full ISO datetimes (e.g.
// "2026-11-29T22:00:00.000Z"), not plain dates. Every helper below takes the
// first 10 characters so it works the same whether it's handed that or an
// already-plain 'YYYY-MM-DD' string (as produced by todayIso()/addMonthsClamped()).
function toDateOnly(value: string): string {
  return String(value).slice(0, 10);
}

function addMonthsClamped(dateStr: string, months: number): string {
  const [y, m, d] = toDateOnly(dateStr).split("-").map(Number);
  const total = (m - 1) + months;
  const targetYear = y + Math.floor(total / 12);
  const targetMonth = ((total % 12) + 12) % 12;
  const daysInTargetMonth = new Date(Date.UTC(targetYear, targetMonth + 1, 0)).getUTCDate();
  const targetDay = Math.min(d, daysInTargetMonth);
  return `${targetYear}-${String(targetMonth + 1).padStart(2, "0")}-${String(targetDay).padStart(2, "0")}`;
}

function periodLabel(dateStr: string): string {
  const date = new Date(`${toDateOnly(dateStr)}T00:00:00`);
  if (Number.isNaN(date.getTime())) return "-";
  const sameYear = date.getFullYear() === new Date().getFullYear();
  return date.toLocaleDateString("el-GR", { day: "numeric", month: "short", year: sameYear ? undefined : "numeric" });
}

function daysBetween(fromIso: string, toIso: string): number {
  const from = new Date(`${toDateOnly(fromIso)}T00:00:00`).getTime();
  const to = new Date(`${toDateOnly(toIso)}T00:00:00`).getTime();
  return Math.floor((to - from) / 86400000);
}

const paymentMethodLabels: Record<string, string> = { cash: "μετρητά", bank_transfer: "τραπεζικό έμβασμα", bank: "τραπεζικό έμβασμα" };

export function NewPaymentSheet({
  open,
  onOpenChange,
  clientId,
  clientName,
  currentSubscription,
  pendingPayment,
  onCreated,
}: NewPaymentSheetProps) {
  const isMobile = useIsMobile();
  const [catalog, setCatalog] = useState<PackageCatalog | null>(null);
  const [pointsSettings, setPointsSettings] = useState<PointsSettings | null>(null);
  const hasActiveSubscription = currentSubscription?.status === "active" || currentSubscription?.status === "expiring_soon";

  const [durationMonths, setDurationMonths] = useState(3);
  const [packageId, setPackageId] = useState<number | null>(null);
  const [customAmountOpen, setCustomAmountOpen] = useState(false);
  const [customAmount, setCustomAmount] = useState("");
  const [customReason, setCustomReason] = useState("");
  const [startMode, setStartMode] = useState<"after_current" | "from_today">("after_current");
  const [payMode, setPayMode] = useState<"paid" | "link">("paid");
  const [method, setMethod] = useState<"cash" | "bank">("cash");
  const [paidAt, setPaidAt] = useState(todayIso());
  const [note, setNote] = useState("");
  const [proofFile, setProofFile] = useState<File | null>(null);
  const [channels, setChannels] = useState({ email: true, notification: true });
  const [idempotencyKey, setIdempotencyKey] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [createdLink, setCreatedLink] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  // Reset to a clean, freshly-defaulted form every time the sheet is opened.
  useEffect(() => {
    if (!open) return;
    setDurationMonths(currentSubscription?.duration_months || 3);
    setPackageId(currentSubscription?.package_id || null);
    setCustomAmountOpen(false);
    setCustomAmount("");
    setCustomReason("");
    setStartMode(hasActiveSubscription ? "after_current" : "from_today");
    setPayMode("paid");
    setMethod("cash");
    setPaidAt(todayIso());
    setNote("");
    setProofFile(null);
    setChannels({ email: true, notification: true });
    setIdempotencyKey(typeof crypto !== "undefined" && crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random()}`);
    setCreatedLink(null);
    setCopied(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  useEffect(() => {
    if (!open || catalog) return;
    let active = true;
    Promise.all([
      api.get<PackageCatalog>("/pricing-plans/packages"),
      api.get<PointsSettings>("/points/settings"),
    ])
      .then(([packageCatalog, settings]) => {
        if (!active) return;
        setCatalog(packageCatalog);
        setPointsSettings(settings);
        setPackageId((current) => current || packageCatalog.packages.find((pkg) => pkg.isVisible)?.id || packageCatalog.packages[0]?.id || null);
      })
      .catch(() => {
        if (active) toast.error("Δεν φορτώθηκαν τα πακέτα.");
      });
    return () => {
      active = false;
    };
  }, [open, catalog]);

  const visiblePackages = useMemo(() => (catalog?.packages || []).filter((pkg) => pkg.isVisible).sort((a, b) => a.sortOrder - b.sortOrder), [catalog]);
  const durations = useMemo(() => (catalog?.durations || []).filter((d) => d.isActive).map((d) => d.months).sort((a, b) => a - b), [catalog]);
  const selectedPackage = visiblePackages.find((pkg) => pkg.id === packageId) || null;
  const selectedOffer = selectedPackage?.offers?.find((offer) => offer.months === durationMonths && offer.isActive !== false);
  const basePrice = selectedOffer ? selectedOffer.priceCents / 100 : 0;
  const hasCustomAmount = customAmountOpen && customAmount.trim() !== "";
  const amount = hasCustomAmount ? Number(customAmount) || 0 : basePrice;

  const startDate = startMode === "from_today" || !hasActiveSubscription || !currentSubscription?.end_date
    ? todayIso()
    : currentSubscription.end_date;
  const endDate = addMonthsClamped(startDate, durationMonths);

  const earlyRenewalDays = Number(pointsSettings?.early_renewal_days ?? 7);
  const earlyRenewalPoints = Number(pointsSettings?.early_renewal_points ?? 1000);
  const cashbackPercent = Number(pointsSettings?.cashback_percent ?? 5);
  const pointsPreview = Math.round(amount * cashbackPercent);
  const daysEarly = startMode === "after_current" && hasActiveSubscription && currentSubscription?.end_date ? daysBetween(todayIso(), currentSubscription.end_date) : 0;
  const showEarlyBonus = startMode === "after_current" && daysEarly >= earlyRenewalDays;

  const canSubmit = Boolean(packageId && (hasCustomAmount ? amount > 0 && customReason.trim() : selectedOffer));

  const resetSubmitError = () => {
    if (hasCustomAmount && !customReason.trim()) {
      toast.error("Χρειάζεται αιτιολογία για το άλλο ποσό.");
      return false;
    }
    if (!canSubmit) {
      toast.error("Επίλεξε πακέτο και διάρκεια.");
      return false;
    }
    return true;
  };

  const submitPaid = async () => {
    if (!resetSubmitError()) return;
    setSubmitting(true);
    try {
      const formData = new FormData();
      formData.append("packageId", String(packageId));
      formData.append("months", String(durationMonths));
      formData.append("startMode", startMode);
      formData.append("method", method);
      formData.append("paidAt", paidAt);
      if (note.trim()) formData.append("note", note.trim());
      if (hasCustomAmount) {
        formData.append("customAmount", customAmount);
        formData.append("reason", customReason.trim());
      }
      formData.append("idempotencyKey", idempotencyKey);
      if (proofFile) formData.append("proof", proofFile);
      await api.upload(`/clients/${clientId}/payments/manual`, formData);
      toast.success("Η πληρωμή καταχωρήθηκε");
      onCreated();
      onOpenChange(false);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Δεν καταχωρήθηκε η πληρωμή.");
    } finally {
      setSubmitting(false);
    }
  };

  const submitLink = async () => {
    if (!resetSubmitError()) return;
    setSubmitting(true);
    try {
      const channelList = [...(channels.email ? ["email"] : []), ...(channels.notification ? ["notification"] : [])];
      const response = await api.post<{ linkUrl: string }>(`/clients/${clientId}/payments/link`, {
        packageId,
        months: durationMonths,
        startMode,
        channels: channelList,
        ...(hasCustomAmount ? { customAmount: amount, reason: customReason.trim() } : {}),
        idempotencyKey,
      });
      setCreatedLink(response.linkUrl);
      toast.success("Το link στάλθηκε");
      onCreated();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Δεν δημιουργήθηκε το link.");
    } finally {
      setSubmitting(false);
    }
  };

  const copyLink = async () => {
    if (!createdLink) return;
    try {
      await navigator.clipboard.writeText(createdLink);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2000);
    } catch {
      toast.error("Δεν αντιγράφηκε το link.");
    }
  };

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent
        side={isMobile ? "bottom" : "right"}
        showCloseButton={!isMobile}
        className="flex w-full flex-col gap-0 p-0 data-[side=right]:sm:max-w-[540px] data-[side=bottom]:h-[100dvh] data-[side=bottom]:max-h-[100dvh] data-[side=bottom]:rounded-t-none"
      >
        <SheetHeader className={cn("gap-1 border-b border-border px-6 py-5", isMobile && "flex-row items-center gap-3 space-y-0")}>
          {isMobile && (
            <Button type="button" variant="outline" size="icon-sm" onClick={() => onOpenChange(false)} className="shrink-0 rounded-full" aria-label="Πίσω">
              <ArrowLeft className="size-4" />
            </Button>
          )}
          <div className="min-w-0">
            <SheetTitle className="text-xl font-extrabold">Νέα πληρωμή</SheetTitle>
            <SheetDescription className="text-xs">
              {clientName || "Πελάτης"}
              {currentSubscription?.plan_name ? ` · τώρα ${currentSubscription.plan_name}` : ""}
              {currentSubscription?.end_date ? `, λήγει ${periodLabel(currentSubscription.end_date)}` : ""}
            </SheetDescription>
          </div>
        </SheetHeader>

        <div className="flex-1 space-y-5 overflow-y-auto px-6 py-5">
          {pendingPayment && (
            <div className="flex gap-2 rounded-xl bg-[#fff4dc] px-3 py-2.5 text-[12px] leading-[1.4] text-[#5c3c00]">
              <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
              <p>
                Υπάρχει ήδη <b>εκκρεμής πληρωμή {Number(pendingPayment.amount || 0).toFixed(2)} €</b>
                {pendingPayment.method ? ` (${paymentMethodLabels[pendingPayment.method] || pendingPayment.method}` : ""}
                {pendingPayment.created_at ? `, ${periodLabel(pendingPayment.created_at.slice(0, 10))})` : pendingPayment.method ? ")" : ""}. Αν την παρέλαβες, πάτα «Παρελήφθη» εκεί αντί για νέα πληρωμή.
              </p>
            </div>
          )}

          {/* Step 1 — Package */}
          <section className="space-y-2.5">
            <StepHeading number={1} title="Πακέτο" />
            <ToggleGroup
              spacing={0}
              value={[String(durationMonths)]}
              onValueChange={(value: string[]) => {
                if (!value[0]) return;
                setDurationMonths(Number(value[0]));
                setCustomAmountOpen(false);
              }}
              className="flex w-full rounded-xl bg-muted p-[3px]"
            >
              {durations.map((months) => (
                <ToggleGroupItem
                  key={months}
                  value={String(months)}
                  className="h-8 flex-1 rounded-[9px] border-0 bg-transparent text-[13px] font-extrabold text-muted-foreground data-[pressed]:bg-card data-[pressed]:text-foreground data-[pressed]:shadow-sm"
                >
                  {months === 1 ? "1 μήνας" : `${months} μήνες`}
                </ToggleGroupItem>
              ))}
            </ToggleGroup>

            <RadioGroupPrimitive
              value={packageId != null ? String(packageId) : ""}
              onValueChange={(value) => {
                setPackageId(Number(value));
                setCustomAmountOpen(false);
              }}
              className="grid grid-cols-1 gap-2 sm:grid-cols-2"
            >
              {!catalog ? (
                <p className="col-span-2 py-4 text-center text-xs text-muted-foreground">Φόρτωση πακέτων…</p>
              ) : (
                visiblePackages.map((pkg) => {
                  const offer = pkg.offers?.find((item) => item.months === durationMonths && item.isActive !== false);
                  const isCurrent = pkg.id === currentSubscription?.package_id && durationMonths === currentSubscription?.duration_months;
                  return (
                    <RadioPrimitive.Root
                      key={pkg.id}
                      value={String(pkg.id)}
                      disabled={!offer}
                      render={
                        <div
                          className={cn(
                            "group flex cursor-pointer items-center gap-2.5 rounded-2xl border bg-card p-3 transition-colors",
                            "data-[checked]:border-2 data-[checked]:border-foreground data-[checked]:p-[11px]",
                            !offer && "cursor-not-allowed opacity-40",
                          )}
                        />
                      }
                    >
                      <span className="flex size-[18px] shrink-0 items-center justify-center rounded-full border-[1.5px] border-muted-foreground/40 group-data-[checked]:border-[5px] group-data-[checked]:border-foreground" />
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-1.5">
                          <span className="truncate text-[13px] font-extrabold">{pkg.name}</span>
                          {isCurrent && <Badge className="h-[22px] rounded-full bg-[var(--sp-lime-soft)] px-2 text-[10px] font-extrabold text-[#2f5200] hover:bg-[var(--sp-lime-soft)]">τρέχον</Badge>}
                        </div>
                        <span className="text-[11px] text-muted-foreground">{offer ? `${(offer.priceCents / durationMonths / 100).toFixed(0)} € / μήνα` : "Μη διαθέσιμο"}</span>
                      </div>
                      <b className="shrink-0 text-base font-extrabold italic">{offer ? `${(offer.priceCents / 100).toFixed(0)} €` : "—"}</b>
                    </RadioPrimitive.Root>
                  );
                })
              )}
            </RadioGroupPrimitive>

            {!customAmountOpen ? (
              <button type="button" onClick={() => setCustomAmountOpen(true)} className="flex items-center gap-1 text-xs font-extrabold text-foreground">
                <Plus className="size-3.5" /> Έκπτωση ή άλλο ποσό
              </button>
            ) : (
              <div className="space-y-2 rounded-xl bg-muted/60 p-3">
                <div className="flex items-center justify-between gap-2">
                  <Label className="text-xs font-bold">Άλλο ποσό (EUR)</Label>
                  <button type="button" onClick={() => { setCustomAmountOpen(false); setCustomAmount(""); setCustomReason(""); }} className="text-muted-foreground hover:text-foreground"><X className="size-3.5" /></button>
                </div>
                <Input type="number" inputMode="decimal" min={0} step="0.01" value={customAmount} onChange={(event) => setCustomAmount(event.target.value)} className="h-9 text-sm" placeholder={basePrice ? basePrice.toFixed(2) : "0.00"} />
                <Input value={customReason} onChange={(event) => setCustomReason(event.target.value)} className="h-9 text-sm" placeholder="Αιτιολογία (υποχρεωτική) π.χ. έκπτωση φίλου" />
              </div>
            )}
          </section>

          {/* Step 2 — Start date */}
          <section className="space-y-2.5 border-t border-border pt-5">
            <StepHeading number={2} title="Πότε ξεκινά" />
            <RadioGroupPrimitive value={startMode} onValueChange={(value) => setStartMode(value as "after_current" | "from_today")} className="space-y-2">
              <RadioPrimitive.Root
                value="after_current"
                render={<div className="group flex cursor-pointer items-center gap-2.5 rounded-2xl border bg-card p-3 data-[checked]:border-2 data-[checked]:border-foreground data-[checked]:p-[11px]" />}
              >
                <span className="flex size-[18px] shrink-0 items-center justify-center rounded-full border-[1.5px] border-muted-foreground/40 group-data-[checked]:border-[5px] group-data-[checked]:border-foreground" />
                <div className="min-w-0 flex-1">
                  <p className="text-[13px] font-extrabold">Μετά τη λήξη της τρέχουσας</p>
                  <p className="text-xs text-muted-foreground">{hasActiveSubscription && currentSubscription?.end_date ? `${periodLabel(currentSubscription.end_date)} → ${periodLabel(addMonthsClamped(currentSubscription.end_date, durationMonths))}` : "Δεν υπάρχει ενεργή συνδρομή · ξεκινά σήμερα"}</p>
                </div>
                {showEarlyBonus && <Badge className="h-[22px] shrink-0 rounded-full bg-[var(--sp-lime-soft)] px-2 text-[10px] font-extrabold text-[#2f5200] hover:bg-[var(--sp-lime-soft)]">+{earlyRenewalPoints.toLocaleString("el-GR")} πρόωρη</Badge>}
              </RadioPrimitive.Root>
              <RadioPrimitive.Root
                value="from_today"
                render={<div className="group flex cursor-pointer items-center gap-2.5 rounded-2xl border bg-card p-3 data-[checked]:border-2 data-[checked]:border-foreground data-[checked]:p-[11px]" />}
              >
                <span className="flex size-[18px] shrink-0 items-center justify-center rounded-full border-[1.5px] border-muted-foreground/40 group-data-[checked]:border-[5px] group-data-[checked]:border-foreground" />
                <div className="min-w-0 flex-1">
                  <p className="text-[13px] font-extrabold">Από σήμερα</p>
                  <p className="text-xs text-muted-foreground">{periodLabel(todayIso())} → {periodLabel(addMonthsClamped(todayIso(), durationMonths))}{hasActiveSubscription ? " · οι μέρες που μένουν χάνονται" : ""}</p>
                </div>
              </RadioPrimitive.Root>
            </RadioGroupPrimitive>
          </section>

          {/* Step 3 — How they pay */}
          <section className="space-y-2.5 border-t border-border pt-5">
            <StepHeading number={3} title="Πώς πληρώνει" />
            <RadioGroupPrimitive value={payMode} onValueChange={(value) => setPayMode(value as "paid" | "link")} className="grid grid-cols-2 gap-2">
              <RadioPrimitive.Root
                value="paid"
                render={<div className="group flex min-w-0 flex-col gap-1.5 rounded-2xl border bg-card p-3 data-[checked]:border-2 data-[checked]:border-foreground data-[checked]:p-[11px]" />}
              >
                <div className="flex items-center justify-between">
                  <span className="grid size-8 place-items-center rounded-[10px] bg-muted group-data-[checked]:bg-accent"><Banknote className="size-4" /></span>
                  <span className="flex size-[18px] shrink-0 items-center justify-center rounded-full border-[1.5px] border-muted-foreground/40 group-data-[checked]:border-[5px] group-data-[checked]:border-foreground" />
                </div>
                <p className="text-[13px] font-extrabold">Πληρώθηκε ήδη</p>
                <p className="text-[11px] leading-snug text-muted-foreground">Μετρητά ή κατάθεση · ενεργή αμέσως</p>
              </RadioPrimitive.Root>
              <RadioPrimitive.Root
                value="link"
                render={<div className="group flex min-w-0 flex-col gap-1.5 rounded-2xl border bg-card p-3 data-[checked]:border-2 data-[checked]:border-foreground data-[checked]:p-[11px]" />}
              >
                <div className="flex items-center justify-between">
                  <span className="grid size-8 place-items-center rounded-[10px] bg-muted group-data-[checked]:bg-accent"><CreditCard className="size-4" /></span>
                  <span className="flex size-[18px] shrink-0 items-center justify-center rounded-full border-[1.5px] border-muted-foreground/40 group-data-[checked]:border-[5px] group-data-[checked]:border-foreground" />
                </div>
                <p className="text-[13px] font-extrabold">Στείλε link πληρωμής</p>
                <p className="text-[11px] leading-snug text-muted-foreground">Κάρτα ή PayPal · ενεργή όταν πληρώσει</p>
              </RadioPrimitive.Root>
            </RadioGroupPrimitive>

            {payMode === "paid" ? (
              <div className="space-y-3">
                <div className="flex gap-2">
                  <Button type="button" variant={method === "cash" ? "default" : "outline"} onClick={() => setMethod("cash")} className="h-9 flex-1 text-xs"><Banknote className="mr-1.5 size-3.5" />Μετρητά</Button>
                  <Button type="button" variant={method === "bank" ? "default" : "outline"} onClick={() => setMethod("bank")} className="h-9 flex-1 text-xs"><Landmark className="mr-1.5 size-3.5" />Κατάθεση</Button>
                </div>
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <div>
                    <Label className="text-xs font-bold text-muted-foreground">Ημερομηνία παραλαβής</Label>
                    <Popover>
                      <PopoverTrigger render={<Button type="button" variant="outline" className="mt-1 h-9 w-full justify-start text-xs font-bold" />}>
                        <CalendarIcon className="mr-1.5 size-3.5" />{periodLabel(paidAt)}
                      </PopoverTrigger>
                      <PopoverContent className="w-auto p-0" align="start">
                        <Calendar mode="single" selected={new Date(`${paidAt}T00:00:00`)} endMonth={new Date()} onSelect={(date) => date && setPaidAt(`${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`)} />
                      </PopoverContent>
                    </Popover>
                  </div>
                  <div>
                    <Label className="text-xs font-bold text-muted-foreground">Σημείωση (προαιρετικό)</Label>
                    <Input value={note} onChange={(event) => setNote(event.target.value)} className="mt-1 h-9 text-xs" placeholder="π.χ. στο γυμναστήριο" />
                  </div>
                </div>
                {method === "bank" && (
                  <div>
                    <input id="payment-proof-input" type="file" accept="image/png,image/jpeg,application/pdf" className="hidden" onChange={(event) => setProofFile(event.target.files?.[0] || null)} />
                    <label htmlFor="payment-proof-input" className="flex cursor-pointer items-center gap-2 rounded-xl border border-dashed border-muted-foreground/40 px-3 py-2.5 text-xs font-bold text-muted-foreground hover:border-foreground hover:text-foreground">
                      <Paperclip className="size-3.5 shrink-0" />
                      <span className="min-w-0 flex-1 truncate">{proofFile ? proofFile.name : "Ανέβασμα αποδεικτικού (προαιρετικό)"}</span>
                      {proofFile && <button type="button" onClick={(event) => { event.preventDefault(); event.stopPropagation(); setProofFile(null); }} className="shrink-0"><X className="size-3.5" /></button>}
                    </label>
                  </div>
                )}
              </div>
            ) : (
              <div className="space-y-3">
                <div className="flex gap-4 text-xs font-bold">
                  <label className="flex items-center gap-1.5"><Checkbox checked={channels.email} onCheckedChange={(checked) => setChannels((current) => ({ ...current, email: checked === true }))} /><Mail className="size-3.5" />Email</label>
                  <label className="flex items-center gap-1.5"><Checkbox checked={channels.notification} onCheckedChange={(checked) => setChannels((current) => ({ ...current, notification: checked === true }))} />Ειδοποίηση στην εφαρμογή</label>
                </div>
                {createdLink ? (
                  <div className="flex items-center gap-2 rounded-xl border border-border px-3 py-2.5">
                    <span className="min-w-0 flex-1 truncate font-mono text-xs">{createdLink}</span>
                    <Button type="button" size="sm" onClick={copyLink} className="h-7 shrink-0 rounded-full px-2.5 text-[11px]">
                      {copied ? <Check className="mr-1 size-3" /> : <Copy className="mr-1 size-3" />}{copied ? "Έγινε" : "Αντιγραφή"}
                    </Button>
                  </div>
                ) : (
                  <div className="rounded-xl border border-dashed border-muted-foreground/40 px-3 py-2.5 text-xs text-muted-foreground">Το link θα δημιουργηθεί κατά την αποστολή.</div>
                )}
                <div className="flex gap-2 rounded-xl bg-muted/60 px-3 py-2.5 text-[11px] leading-[1.4] text-muted-foreground">
                  <span>Ο πελάτης πληρώνει με κάρτα ή PayPal. Η συνδρομή ενεργοποιείται αυτόματα όταν ολοκληρωθεί η πληρωμή. Το link λήγει σε 7 ημέρες.</span>
                </div>
              </div>
            )}
          </section>

          {/* Summary */}
          <div className="space-y-2 rounded-2xl bg-foreground p-4 text-background">
            <div className="flex items-baseline justify-between gap-2">
              <span className="text-[15px] font-extrabold">{selectedPackage?.name || "—"} · {durationMonths === 1 ? "1 μήνας" : `${durationMonths} μήνες`}</span>
              <span className="text-xl font-extrabold italic text-accent">{amount.toFixed(2)} €</span>
            </div>
            <div className="flex justify-between gap-2 text-xs"><span className="text-muted-foreground">Περίοδος</span><b className="text-right">{periodLabel(startDate)} → {periodLabel(endDate)}</b></div>
            <div className="flex justify-between gap-2 text-xs"><span className="text-muted-foreground">Πόντοι πελάτη</span><b className="text-right text-accent">+{pointsPreview.toLocaleString("el-GR")} ({cashbackPercent}%){showEarlyBonus ? ` +${earlyRenewalPoints.toLocaleString("el-GR")} πρόωρη` : ""}</b></div>
            <div className="flex justify-between gap-2 text-xs"><span className="text-muted-foreground">Μετά την καταχώριση</span><b className="text-right">{payMode === "paid" ? `Εγκεκριμένη · ξεκινά ${periodLabel(startDate)}` : "Σε αναμονή πληρωμής"}</b></div>
          </div>
        </div>

        <SheetFooter className="flex-row border-t border-border px-6 py-4">
          {!isMobile && <Button type="button" variant="outline" onClick={() => onOpenChange(false)} className="h-11">Ακύρωση</Button>}
          {payMode === "paid" ? (
            <Button type="button" onClick={submitPaid} disabled={submitting || !canSubmit} variant="lime" className="h-11 flex-1">
              {submitting ? <Loader2 className="mr-1.5 size-4 animate-spin" /> : <Check className="mr-1.5 size-4" />}
              {submitting ? "Καταχώριση..." : `Καταχώριση ${amount.toFixed(2)} €`}
            </Button>
          ) : createdLink ? (
            <Button type="button" onClick={() => onOpenChange(false)} variant="lime" className="h-11 flex-1">Κλείσιμο</Button>
          ) : (
            <Button type="button" onClick={submitLink} disabled={submitting || !canSubmit} variant="lime" className="h-11 flex-1">
              {submitting ? <Loader2 className="mr-1.5 size-4 animate-spin" /> : <Mail className="mr-1.5 size-4" />}
              {submitting ? "Αποστολή..." : `Αποστολή link · ${amount.toFixed(2)} €`}
            </Button>
          )}
        </SheetFooter>
      </SheetContent>
    </Sheet>
  );
}

function StepHeading({ number, title }: { number: number; title: string }) {
  return (
    <div className="flex items-center gap-2">
      <span className="grid size-5 shrink-0 place-items-center rounded-full bg-foreground text-[11px] font-extrabold text-background">{number}</span>
      <span className="text-[15px] font-extrabold">{title}</span>
    </div>
  );
}
