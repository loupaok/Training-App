"use client";

import { useEffect, useMemo, useState } from "react";
import { Dices, ExternalLink, Gift, LoaderCircle, Megaphone, Pencil, Percent, Plus, Tag, Ticket, Trash2, Users } from "lucide-react";
import { toast } from "sonner";
import { CoachShell } from "@/components/shell/coach-shell";
import { ProtectedRoute } from "@/components/auth/protected-route";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Card, CardContent } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Switch } from "@/components/ui/switch";
import { Checkbox } from "@/components/ui/checkbox";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Sheet, SheetContent, SheetFooter, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { useAuth } from "@/lib/auth/auth-context";
import { api } from "@/lib/api/client";

type DiscountType = "percent" | "fixed";
type Audience = "all" | "new" | "existing" | "client";

type OfferAudience = "all" | "new" | "existing";

type Offer = {
  id: number;
  name: string;
  description: string | null;
  discountType: DiscountType;
  discountValue: number;
  startsAt: string | null;
  endsAt: string | null;
  packageIds: number[];
  durationMonths: number[];
  audience: OfferAudience;
  maxRedemptions: number | null;
  redemptionsCount: number;
  stackWithCoupons: boolean;
  notifyClients: boolean;
  showCountdown: boolean;
  closeRegistrationsOnEnd: boolean;
  isActive: boolean;
};

type Coupon = {
  id: number;
  name: string;
  code: string;
  discount_type: DiscountType;
  discountValue: number;
  startsAt: string | null;
  expires_at: string | null;
  usageLimit: number;
  usageCount: number;
  packageIds: number[];
  durationMonths: number[];
  audience: Audience;
  clientEmail: string | null;
  perClientLimit: number | null;
  stackWithOffer: boolean;
  source: string | null;
  isActive: boolean;
};

type AdminPackage = { id: number; name: string };
type PackageDuration = { id: number; months: number; label?: string | null };
type PackageCatalog = { packages: AdminPackage[]; durations: PackageDuration[] };

type RegistrationAccess = { mode: "open" | "invite_only" | "closed"; message: string; inviteEmails: string[] };
type WaitlistStats = { count: number | null; listUrl: string | null; convertedCount: number };

type Automations = {
  winBackEnabled: boolean;
  abandonedCheckoutEnabled: boolean;
  offerStartNotifyEnabled: boolean;
  doublePointsEnabled: boolean;
};

type OfferDraft = {
  id?: number;
  name: string;
  description: string;
  discountType: DiscountType;
  discountValue: string;
  startsAt: string;
  endsAt: string;
  packageIds: number[];
  durationMonths: number[];
  audience: OfferAudience;
  maxRedemptions: string;
  stackWithCoupons: boolean;
  notifyClients: boolean;
  showCountdown: boolean;
  closeRegistrationsOnEnd: boolean;
  isActive: boolean;
};

type CouponDraft = {
  id?: number;
  name: string;
  code: string;
  discountType: DiscountType;
  discountValue: string;
  usageLimit: string;
  startsAt: string;
  expiresAt: string;
  audience: Audience;
  clientEmail: string;
  perClientLimit: string;
  stackWithOffer: boolean;
  source: string;
  packageIds: number[];
  durationMonths: number[];
  isActive: boolean;
};

const AUDIENCE_LABEL: Record<Audience, string> = {
  all: "Όλοι οι πελάτες",
  new: "Νέοι πελάτες",
  existing: "Υπάρχοντες πελάτες",
  client: "Συγκεκριμένος πελάτης",
};

const OFFER_AUDIENCE_LABEL: Record<OfferAudience, string> = {
  all: "Όλους",
  new: "Νέους πελάτες",
  existing: "Υπάρχοντες πελάτες",
};

function blankOffer(): OfferDraft {
  return {
    name: "",
    description: "",
    discountType: "percent",
    discountValue: "10",
    startsAt: "",
    endsAt: "",
    packageIds: [],
    durationMonths: [],
    audience: "all",
    maxRedemptions: "",
    stackWithCoupons: false,
    notifyClients: true,
    showCountdown: true,
    closeRegistrationsOnEnd: true,
    isActive: true,
  };
}

function blankCoupon(): CouponDraft {
  return {
    name: "",
    code: "",
    discountType: "percent",
    discountValue: "10",
    usageLimit: "1",
    startsAt: "",
    expiresAt: "",
    audience: "all",
    clientEmail: "",
    perClientLimit: "",
    stackWithOffer: false,
    source: "",
    packageIds: [],
    durationMonths: [],
    isActive: true,
  };
}

function offerToDraft(offer: Offer): OfferDraft {
  return {
    id: offer.id,
    name: offer.name,
    description: offer.description || "",
    discountType: offer.discountType,
    discountValue: String(offer.discountValue),
    startsAt: offer.startsAt ? offer.startsAt.slice(0, 10) : "",
    endsAt: offer.endsAt ? offer.endsAt.slice(0, 10) : "",
    packageIds: offer.packageIds,
    durationMonths: offer.durationMonths,
    audience: offer.audience,
    maxRedemptions: offer.maxRedemptions ? String(offer.maxRedemptions) : "",
    stackWithCoupons: offer.stackWithCoupons,
    notifyClients: offer.notifyClients,
    showCountdown: offer.showCountdown,
    closeRegistrationsOnEnd: offer.closeRegistrationsOnEnd,
    isActive: offer.isActive,
  };
}

function couponToDraft(coupon: Coupon): CouponDraft {
  return {
    id: coupon.id,
    name: coupon.name,
    code: coupon.code,
    discountType: coupon.discount_type,
    discountValue: String(coupon.discountValue),
    usageLimit: String(coupon.usageLimit),
    startsAt: coupon.startsAt ? coupon.startsAt.slice(0, 10) : "",
    expiresAt: coupon.expires_at ? coupon.expires_at.slice(0, 10) : "",
    audience: coupon.audience,
    clientEmail: coupon.clientEmail || "",
    perClientLimit: coupon.perClientLimit ? String(coupon.perClientLimit) : "",
    stackWithOffer: coupon.stackWithOffer,
    source: coupon.source || "",
    packageIds: coupon.packageIds,
    durationMonths: coupon.durationMonths,
    isActive: coupon.isActive,
  };
}

function randomCode(): string {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let code = "";
  for (let index = 0; index < 8; index += 1) code += alphabet[Math.floor(Math.random() * alphabet.length)];
  return code;
}

function isOfferLive(offer: Offer): boolean {
  if (!offer.isActive) return false;
  const now = Date.now();
  if (offer.startsAt && new Date(offer.startsAt).getTime() > now) return false;
  if (offer.endsAt && new Date(offer.endsAt).getTime() < now) return false;
  return true;
}

function couponStatus(coupon: Coupon): "active" | "exhausted" | "expired" | "inactive" {
  if (!coupon.isActive) return "inactive";
  if (coupon.usageCount >= coupon.usageLimit) return "exhausted";
  if (coupon.expires_at && new Date(coupon.expires_at).getTime() < Date.now()) return "expired";
  return "active";
}

const COUPON_STATUS_LABEL: Record<ReturnType<typeof couponStatus>, string> = {
  active: "Ενεργό",
  exhausted: "Εξαντλημένο",
  expired: "Έληξε",
  inactive: "Ανενεργό",
};

const COUPON_STATUS_CLASS: Record<ReturnType<typeof couponStatus>, string> = {
  active: "bg-foreground text-accent",
  exhausted: "bg-muted text-muted-foreground",
  expired: "bg-red-100 text-red-700 dark:bg-red-950/40 dark:text-red-300",
  inactive: "bg-muted text-muted-foreground",
};

function StatCard({ icon, label, value }: { icon: React.ReactNode; label: string; value: string }) {
  return (
    <Card className="rounded-[18px] border-border shadow-none">
      <CardContent className="flex items-center gap-3 p-4">
        <span className="grid h-10 w-10 shrink-0 place-items-center rounded-[12px] bg-foreground text-accent">{icon}</span>
        <div className="min-w-0">
          <p className="text-[20px] font-extrabold leading-none">{value}</p>
          <p className="mt-1 truncate text-[12px] text-muted-foreground">{label}</p>
        </div>
      </CardContent>
    </Card>
  );
}

function SegmentedToggle({ value, onChange, options }: { value: string; onChange: (value: string) => void; options: { value: string; label: string }[] }) {
  return (
    <div className="grid grid-cols-2 rounded-[14px] bg-muted p-1">
      {options.map((option) => (
        <button
          key={option.value}
          type="button"
          className={`h-10 rounded-[11px] text-[14px] font-extrabold transition-colors ${
            value === option.value ? "bg-foreground text-background" : "text-muted-foreground"
          }`}
          onClick={() => onChange(option.value)}
        >
          {option.label}
        </button>
      ))}
    </div>
  );
}

function CheckboxChips<T>({
  items,
  selected,
  onToggle,
  getKey,
  getLabel,
}: {
  items: T[];
  selected: number[];
  onToggle: (key: number) => void;
  getKey: (item: T) => number;
  getLabel: (item: T) => string;
}) {
  return (
    <div className="flex flex-wrap gap-2">
      {items.map((item) => {
        const key = getKey(item);
        const checked = selected.includes(key);
        return (
          <label
            key={key}
            className={`flex cursor-pointer items-center gap-2 rounded-[12px] border px-3 py-2 text-[13px] font-semibold transition-colors ${
              checked ? "border-foreground bg-foreground text-background" : "border-border bg-card"
            }`}
          >
            <Checkbox checked={checked} onCheckedChange={() => onToggle(key)} className="data-checked:border-background data-checked:bg-background data-checked:text-foreground" />
            {getLabel(item)}
          </label>
        );
      })}
    </div>
  );
}

function CoachMarketingContent() {
  const { user, logout } = useAuth();
  const isAdmin = user?.role === "admin";

  const [offers, setOffers] = useState<Offer[]>([]);
  const [coupons, setCoupons] = useState<Coupon[]>([]);
  const [catalog, setCatalog] = useState<PackageCatalog>({ packages: [], durations: [] });
  const [registrationAccess, setRegistrationAccess] = useState<RegistrationAccess | null>(null);
  const [automations, setAutomations] = useState<Automations | null>(null);
  const [waitlistStats, setWaitlistStats] = useState<WaitlistStats | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");

  const [offerDraft, setOfferDraft] = useState<OfferDraft | null>(null);
  const [savingOffer, setSavingOffer] = useState(false);
  const [couponDraft, setCouponDraft] = useState<CouponDraft | null>(null);
  const [savingCoupon, setSavingCoupon] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<{ type: "offer" | "coupon"; id: number; label: string } | null>(null);
  const [deleting, setDeleting] = useState(false);

  async function loadAll() {
    setLoading(true);
    setError("");
    try {
      const [offersResult, couponsResult, catalogResult, accessResult, automationsResult, waitlistResult] = await Promise.all([
        api.get<Offer[]>("/offers"),
        api.get<Coupon[]>("/coupons"),
        api.get<PackageCatalog>("/pricing-plans/packages/manage"),
        api.get<RegistrationAccess>("/settings/registration-access"),
        api.get<Automations>("/marketing/automations"),
        api.get<WaitlistStats>("/marketing/waitlist-stats").catch(() => null),
      ]);
      setOffers(offersResult);
      setCoupons(couponsResult);
      setCatalog(catalogResult);
      setRegistrationAccess(accessResult);
      setAutomations(automationsResult);
      setWaitlistStats(waitlistResult);
    } catch {
      setError("Δεν ήταν δυνατή η φόρτωση των δεδομένων marketing.");
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void loadAll();
  }, []);

  const packageName = (id: number) => catalog.packages.find((item) => item.id === id)?.name || `#${id}`;
  const durationLabel = (months: number) => {
    const duration = catalog.durations.find((item) => item.months === months);
    return duration?.label ? `${months} μήνες · ${duration.label}` : `${months} ${months === 1 ? "μήνας" : "μήνες"}`;
  };

  const activeOffer = useMemo(() => offers.find((offer) => isOfferLive(offer)) || null, [offers]);
  const otherOffers = useMemo(() => offers.filter((offer) => offer.id !== activeOffer?.id), [offers, activeOffer]);

  const stats = useMemo(
    () => ({
      activeOffers: offers.filter((offer) => isOfferLive(offer)).length,
      activeCoupons: coupons.filter((coupon) => couponStatus(coupon) === "active").length,
      redemptions: coupons.reduce((sum, coupon) => sum + coupon.usageCount, 0),
    }),
    [offers, coupons],
  );

  async function toggleRegistration(open: boolean) {
    if (!registrationAccess) return;
    const nextMode = open ? "open" : "closed";
    const previous = registrationAccess;
    setRegistrationAccess({ ...registrationAccess, mode: nextMode });
    try {
      const saved = await api.put<RegistrationAccess>("/settings/registration-access", {
        mode: nextMode,
        message: registrationAccess.message,
        inviteEmails: registrationAccess.inviteEmails.join("\n"),
      });
      setRegistrationAccess(saved);
      toast.success(open ? "Οι εγγραφές άνοιξαν." : "Οι εγγραφές έκλεισαν.");
    } catch {
      setRegistrationAccess(previous);
      toast.error("Δεν ενημερώθηκε η κατάσταση εγγραφών.");
    }
  }

  async function toggleAutomation(key: keyof Automations, value: boolean) {
    if (!automations) return;
    const previous = automations;
    const next = { ...automations, [key]: value };
    setAutomations(next);
    try {
      const saved = await api.put<Automations>("/marketing/automations", next);
      setAutomations(saved);
    } catch {
      setAutomations(previous);
      toast.error("Δεν αποθηκεύτηκε ο αυτοματισμός.");
    }
  }

  function validateOfferDraft(draft: OfferDraft): string | null {
    if (!draft.name.trim()) return "Συμπλήρωσε όνομα προσφοράς.";
    const value = Number(draft.discountValue);
    if (!(value > 0)) return "Η έκπτωση πρέπει να είναι μεγαλύτερη από 0.";
    if (draft.discountType === "percent" && value > 90) return "Η μέγιστη έκπτωση προσφοράς είναι 90%.";
    if (draft.startsAt && draft.endsAt && new Date(draft.endsAt) <= new Date(draft.startsAt)) return "Η λήξη πρέπει να είναι μετά την έναρξη.";
    if (!draft.packageIds.length) return "Επίλεξε τουλάχιστον ένα πακέτο.";
    if (!draft.durationMonths.length) return "Επίλεξε τουλάχιστον μία διάρκεια.";
    if (draft.maxRedemptions.trim() && !(Number(draft.maxRedemptions) > 0)) return "Ο αριθμός θέσεων πρέπει να είναι μεγαλύτερος από 0.";
    return null;
  }

  async function saveOffer() {
    if (!offerDraft) return;
    const validationError = validateOfferDraft(offerDraft);
    if (validationError) {
      toast.error(validationError);
      return;
    }
    setSavingOffer(true);
    try {
      const payload = {
        name: offerDraft.name.trim(),
        description: offerDraft.description.trim() || null,
        discountType: offerDraft.discountType,
        discountValue: Number(offerDraft.discountValue),
        startsAt: offerDraft.startsAt || null,
        endsAt: offerDraft.endsAt || null,
        packageIds: offerDraft.packageIds,
        durationMonths: offerDraft.durationMonths,
        audience: offerDraft.audience,
        maxRedemptions: offerDraft.maxRedemptions.trim() ? Number(offerDraft.maxRedemptions) : null,
        stackWithCoupons: offerDraft.stackWithCoupons,
        notifyClients: offerDraft.notifyClients,
        showCountdown: offerDraft.showCountdown,
        closeRegistrationsOnEnd: offerDraft.closeRegistrationsOnEnd,
        isActive: offerDraft.isActive,
      };
      if (offerDraft.id) {
        await api.put(`/offers/${offerDraft.id}`, payload);
        toast.success("Η προσφορά ενημερώθηκε.");
      } else {
        await api.post("/offers", payload);
        toast.success("Η προσφορά δημιουργήθηκε.");
      }
      setOfferDraft(null);
      await loadAll();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Δεν αποθηκεύτηκε η προσφορά.");
    } finally {
      setSavingOffer(false);
    }
  }

  function validateCouponDraft(draft: CouponDraft): string | null {
    if (!draft.name.trim()) return "Συμπλήρωσε όνομα κουπονιού.";
    if (!/^[A-Za-z0-9_-]{3,64}$/.test(draft.code.trim())) return "Ο κωδικός πρέπει να έχει 3-64 χαρακτήρες (γράμματα, αριθμούς, - ή _).";
    const value = Number(draft.discountValue);
    if (!(value > 0)) return "Η έκπτωση πρέπει να είναι μεγαλύτερη από 0.";
    if (draft.discountType === "percent" && value > 100) return "Η μέγιστη έκπτωση είναι 100%.";
    const usageLimit = Number(draft.usageLimit);
    if (!Number.isInteger(usageLimit) || usageLimit < 1) return "Οι συνολικές χρήσεις πρέπει να είναι τουλάχιστον 1.";
    if (draft.audience === "client" && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(draft.clientEmail.trim())) return "Δώσε έγκυρο email πελάτη.";
    return null;
  }

  async function saveCoupon() {
    if (!couponDraft) return;
    const validationError = validateCouponDraft(couponDraft);
    if (validationError) {
      toast.error(validationError);
      return;
    }
    setSavingCoupon(true);
    try {
      const payload = {
        name: couponDraft.name.trim(),
        code: couponDraft.code.trim(),
        discountType: couponDraft.discountType,
        discountValue: Number(couponDraft.discountValue),
        usageLimit: Number(couponDraft.usageLimit),
        startsAt: couponDraft.startsAt || null,
        expiresAt: couponDraft.expiresAt || null,
        audience: couponDraft.audience,
        clientEmail: couponDraft.audience === "client" ? couponDraft.clientEmail.trim() : null,
        perClientLimit: couponDraft.perClientLimit ? Number(couponDraft.perClientLimit) : null,
        stackWithOffer: couponDraft.stackWithOffer,
        source: couponDraft.source.trim() || null,
        packageIds: couponDraft.packageIds,
        durationMonths: couponDraft.durationMonths,
        isActive: couponDraft.isActive,
      };
      if (couponDraft.id) {
        await api.put(`/coupons/${couponDraft.id}`, payload);
        toast.success("Το κουπόνι ενημερώθηκε.");
      } else {
        await api.post("/coupons", payload);
        toast.success("Το κουπόνι δημιουργήθηκε.");
      }
      setCouponDraft(null);
      await loadAll();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Δεν αποθηκεύτηκε το κουπόνι.");
    } finally {
      setSavingCoupon(false);
    }
  }

  async function confirmDelete() {
    if (!deleteTarget) return;
    setDeleting(true);
    try {
      if (deleteTarget.type === "offer") {
        await api.delete(`/offers/${deleteTarget.id}`);
        setOffers((prev) => prev.filter((offer) => offer.id !== deleteTarget.id));
      } else {
        await api.delete(`/coupons/${deleteTarget.id}`);
        setCoupons((prev) => prev.filter((coupon) => coupon.id !== deleteTarget.id));
      }
      toast.success("Διαγράφηκε.");
      setDeleteTarget(null);
    } catch {
      toast.error("Δεν ήταν δυνατή η διαγραφή.");
    } finally {
      setDeleting(false);
    }
  }

  return (
    <CoachShell title="Marketing" user={user} logout={logout}>
      <main className="mx-auto max-w-[1100px] space-y-6 p-4 pb-24 sm:p-6">
        <header className="flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between">
          <div>
            <h1 className="flex items-center gap-2 text-[28px] font-extrabold tracking-[-.5px]">
              <Megaphone className="h-6 w-6" /> Marketing
            </h1>
            <p className="mt-1 text-[14px] text-muted-foreground">Προσφορές, κουπόνια και εγγραφές νέων πελατών.</p>
          </div>
          <div className="flex flex-wrap gap-2">
            <Button variant="outline" className="rounded-full" onClick={() => setCouponDraft(blankCoupon())}>
              <Ticket className="h-4 w-4" /> Νέο κουπόνι
            </Button>
            <Button variant="lime" className="rounded-full" onClick={() => setOfferDraft(blankOffer())}>
              <Plus className="h-4 w-4" /> Νέα προσφορά
            </Button>
          </div>
        </header>

        {error && <div className="rounded-[14px] border border-red-200 bg-red-50 p-3 text-[13px] font-semibold text-red-700 dark:border-red-900 dark:bg-red-950/40 dark:text-red-300">{error}</div>}

        {loading ? (
          <div className="grid place-items-center py-16 text-muted-foreground">
            <LoaderCircle className="h-6 w-6 animate-spin" />
          </div>
        ) : (
          <>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
              <StatCard icon={<Gift className="h-[18px] w-[18px]" />} label="Ενεργές προσφορές" value={String(stats.activeOffers)} />
              <StatCard icon={<Ticket className="h-[18px] w-[18px]" />} label="Ενεργά κουπόνια" value={String(stats.activeCoupons)} />
              <StatCard icon={<Users className="h-[18px] w-[18px]" />} label="Χρήσεις κουπονιών" value={String(stats.redemptions)} />
            </div>

            <Card className="rounded-[20px] border-border shadow-none">
              <CardContent className="flex flex-col gap-3 p-[22px] sm:flex-row sm:items-center sm:justify-between">
                <div className="flex items-center gap-3">
                  <span className="grid h-10 w-10 place-items-center rounded-[12px] bg-foreground text-accent">
                    <Users className="h-[18px] w-[18px]" />
                  </span>
                  <div>
                    <h2 className="text-[17px] font-extrabold">Εγγραφές νέων πελατών</h2>
                    <p className="text-[12px] text-muted-foreground">
                      {registrationAccess?.mode === "open" ? "Οι εγγραφές είναι ανοιχτές." : registrationAccess?.mode === "closed" ? "Οι εγγραφές είναι κλειστές." : "Μόνο με πρόσκληση."}
                    </p>
                  </div>
                </div>
                <label className="flex items-center gap-2.5 text-[13px] font-extrabold">
                  {registrationAccess?.mode === "open" ? "Ανοιχτές" : "Κλειστές"}
                  <Switch
                    checked={registrationAccess?.mode === "open"}
                    disabled={!isAdmin}
                    onCheckedChange={(value) => void toggleRegistration(value)}
                  />
                </label>
              </CardContent>
              {waitlistStats && (
                <CardContent className="flex flex-wrap items-center gap-3 border-t border-border p-[22px] pt-4 text-[13px]">
                  <span className="font-bold text-muted-foreground">
                    Λίστα αναμονής: <b className="text-foreground">{waitlistStats.count === null ? "—" : waitlistStats.count}</b> άτομα
                  </span>
                  <span className="font-bold text-muted-foreground">
                    Έγιναν πελάτες από λίστα αναμονής: <b className="text-foreground">{waitlistStats.convertedCount}</b>
                  </span>
                  {waitlistStats.listUrl && (
                    <Button variant="outline" size="sm" className="ml-auto rounded-full" render={<a href={waitlistStats.listUrl} target="_blank" rel="noreferrer" />}>
                      <ExternalLink className="h-3.5 w-3.5" /> Άνοιγμα στο Brevo
                    </Button>
                  )}
                </CardContent>
              )}
            </Card>

            <Card className="rounded-[20px] border-border shadow-none">
              <CardContent className="p-[22px]">
                <div className="mb-4 flex items-center gap-3">
                  <span className="grid h-10 w-10 place-items-center rounded-[12px] bg-foreground text-accent">
                    <Gift className="h-[18px] w-[18px]" />
                  </span>
                  <h2 className="text-[17px] font-extrabold">Ενεργή προσφορά</h2>
                </div>
                {activeOffer ? (
                  <OfferRow offer={activeOffer} packageName={packageName} durationLabel={durationLabel} onEdit={() => setOfferDraft(offerToDraft(activeOffer))} onDelete={() => setDeleteTarget({ type: "offer", id: activeOffer.id, label: activeOffer.name })} highlighted />
                ) : (
                  <p className="text-[13px] text-muted-foreground">Δεν υπάρχει ενεργή προσφορά αυτή τη στιγμή.</p>
                )}
              </CardContent>
            </Card>

            {otherOffers.length > 0 && (
              <Card className="rounded-[20px] border-border shadow-none">
                <CardContent className="p-[22px]">
                  <h2 className="mb-4 text-[17px] font-extrabold">Άλλες προσφορές</h2>
                  <div className="divide-y divide-border">
                    {otherOffers.map((offer) => (
                      <OfferRow key={offer.id} offer={offer} packageName={packageName} durationLabel={durationLabel} onEdit={() => setOfferDraft(offerToDraft(offer))} onDelete={() => setDeleteTarget({ type: "offer", id: offer.id, label: offer.name })} />
                    ))}
                  </div>
                </CardContent>
              </Card>
            )}

            <Card className="rounded-[20px] border-border shadow-none">
              <CardContent className="p-[22px]">
                <div className="mb-4 flex items-center gap-3">
                  <span className="grid h-10 w-10 place-items-center rounded-[12px] bg-foreground text-accent">
                    <Ticket className="h-[18px] w-[18px]" />
                  </span>
                  <h2 className="text-[17px] font-extrabold">Κουπόνια</h2>
                </div>
                {coupons.length === 0 ? (
                  <p className="text-[13px] text-muted-foreground">Δεν υπάρχουν κουπόνια ακόμα.</p>
                ) : (
                  <div className="divide-y divide-border">
                    {coupons.map((coupon) => {
                      const status = couponStatus(coupon);
                      return (
                        <div key={coupon.id} className="flex flex-wrap items-center gap-3 py-3">
                          <span className="grid h-9 w-9 shrink-0 place-items-center rounded-[10px] bg-muted">
                            {coupon.discount_type === "percent" ? <Percent className="h-4 w-4" /> : <Tag className="h-4 w-4" />}
                          </span>
                          <div className="min-w-0 flex-1">
                            <p className="truncate text-[14px] font-extrabold">{coupon.name}</p>
                            <p className="truncate font-mono text-[12px] text-muted-foreground">{coupon.code} · {AUDIENCE_LABEL[coupon.audience]}</p>
                          </div>
                          <span className="text-[13px] font-extrabold">{coupon.discount_type === "percent" ? `${coupon.discountValue}%` : `${coupon.discountValue.toFixed(2)}€`}</span>
                          <span className="text-[12px] text-muted-foreground">{coupon.usageCount}/{coupon.usageLimit}</span>
                          <Badge className={`${COUPON_STATUS_CLASS[status]} rounded-full border-0 px-2.5 py-1 text-[11px] font-extrabold`}>{COUPON_STATUS_LABEL[status]}</Badge>
                          <div className="flex items-center gap-1">
                            <Button variant="ghost" size="icon-sm" onClick={() => setCouponDraft(couponToDraft(coupon))}>
                              <Pencil className="h-4 w-4" />
                            </Button>
                            <Button variant="ghost" size="icon-sm" className="text-destructive hover:text-destructive" onClick={() => setDeleteTarget({ type: "coupon", id: coupon.id, label: coupon.name })}>
                              <Trash2 className="h-4 w-4" />
                            </Button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </CardContent>
            </Card>

            {automations && (
              <Card className="rounded-[20px] border-border shadow-none">
                <CardContent className="space-y-3 p-[22px]">
                  <h2 className="text-[17px] font-extrabold">Αυτόματα</h2>
                  <p className="text-[12px] text-muted-foreground">Θα ενεργοποιηθούν σε επόμενη φάση· προς το παρόν αποθηκεύεται μόνο η προτίμηση.</p>
                  {([
                    ["winBackEnabled", "Κουπόνι win-back σε πελάτες που έφυγαν"],
                    ["abandonedCheckoutEnabled", "Υπενθύμιση για εγκαταλελειμμένο checkout"],
                    ["offerStartNotifyEnabled", "Ειδοποίηση όταν ξεκινά προσφορά"],
                    ["doublePointsEnabled", "Διπλοί πόντοι σε προσφορές"],
                  ] as [keyof Automations, string][]).map(([key, label]) => (
                    <label key={key} className="flex items-center justify-between gap-3 rounded-[14px] bg-muted p-3 text-[13px] font-semibold">
                      {label}
                      <Switch checked={automations[key]} onCheckedChange={(value) => void toggleAutomation(key, value)} />
                    </label>
                  ))}
                </CardContent>
              </Card>
            )}
          </>
        )}
      </main>

      <Sheet open={Boolean(offerDraft)} onOpenChange={(open) => !open && setOfferDraft(null)}>
        <SheetContent className="w-full overflow-y-auto sm:max-w-[520px]">
          <SheetHeader>
            <SheetTitle>{offerDraft?.id ? "Επεξεργασία προσφοράς" : "Νέα προσφορά"}</SheetTitle>
          </SheetHeader>
          {offerDraft && (
            <div className="space-y-5 px-6 py-6">
              <Label className="space-y-1.5 text-[13px] font-extrabold">
                Όνομα
                <Input value={offerDraft.name} onChange={(event) => setOfferDraft({ ...offerDraft, name: event.target.value })} placeholder="π.χ. Black Week" />
              </Label>
              <Label className="space-y-1.5 text-[13px] font-extrabold">
                Περιγραφή
                <Textarea value={offerDraft.description} onChange={(event) => setOfferDraft({ ...offerDraft, description: event.target.value })} rows={2} />
              </Label>
              <div className="space-y-1.5">
                <p className="text-[13px] font-extrabold">Τύπος έκπτωσης</p>
                <SegmentedToggle
                  value={offerDraft.discountType}
                  onChange={(value) => setOfferDraft({ ...offerDraft, discountType: value as DiscountType })}
                  options={[{ value: "percent", label: "Ποσοστό %" }, { value: "fixed", label: "Σταθερό €" }]}
                />
              </div>
              <Label className="space-y-1.5 text-[13px] font-extrabold">
                Έκπτωση
                <div className="flex h-12 items-center rounded-xl border border-input bg-card">
                  <Input type="number" min="0" step="0.01" value={offerDraft.discountValue} onChange={(event) => setOfferDraft({ ...offerDraft, discountValue: event.target.value })} className="h-full border-0 bg-transparent shadow-none focus-visible:ring-0" />
                  <span className="pr-3 text-[13px] text-muted-foreground">{offerDraft.discountType === "percent" ? "%" : "€"}</span>
                </div>
              </Label>
              <div className="grid grid-cols-2 gap-3">
                <Label className="space-y-1.5 text-[13px] font-extrabold">
                  Από
                  <Input type="date" value={offerDraft.startsAt} onChange={(event) => setOfferDraft({ ...offerDraft, startsAt: event.target.value })} />
                </Label>
                <Label className="space-y-1.5 text-[13px] font-extrabold">
                  Έως
                  <Input type="date" value={offerDraft.endsAt} onChange={(event) => setOfferDraft({ ...offerDraft, endsAt: event.target.value })} />
                </Label>
              </div>
              <div className="space-y-1.5">
                <p className="text-[13px] font-extrabold">Πακέτα</p>
                <CheckboxChips
                  items={catalog.packages}
                  selected={offerDraft.packageIds}
                  getKey={(item) => item.id}
                  getLabel={(item) => item.name}
                  onToggle={(id) => setOfferDraft({ ...offerDraft, packageIds: offerDraft.packageIds.includes(id) ? offerDraft.packageIds.filter((item) => item !== id) : [...offerDraft.packageIds, id] })}
                />
              </div>
              <div className="space-y-1.5">
                <p className="text-[13px] font-extrabold">Διάρκειες</p>
                <CheckboxChips
                  items={catalog.durations}
                  selected={offerDraft.durationMonths}
                  getKey={(item) => item.months}
                  getLabel={(item) => durationLabel(item.months)}
                  onToggle={(months) => setOfferDraft({ ...offerDraft, durationMonths: offerDraft.durationMonths.includes(months) ? offerDraft.durationMonths.filter((item) => item !== months) : [...offerDraft.durationMonths, months] })}
                />
              </div>
              <Label className="space-y-1.5 text-[13px] font-extrabold">
                Κοινό
                <Select items={(Object.keys(OFFER_AUDIENCE_LABEL) as OfferAudience[]).map((value) => ({ value, label: OFFER_AUDIENCE_LABEL[value] }))} value={offerDraft.audience} onValueChange={(value) => value && setOfferDraft({ ...offerDraft, audience: value as OfferAudience })}>
                  <SelectTrigger className="h-12 w-full rounded-[14px] bg-muted"><SelectValue /></SelectTrigger>
                  <SelectContent>
                    {(Object.keys(OFFER_AUDIENCE_LABEL) as OfferAudience[]).map((value) => (
                      <SelectItem key={value} value={value}>{OFFER_AUDIENCE_LABEL[value]}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </Label>
              <Label className="space-y-1.5 text-[13px] font-extrabold">
                Μόνο οι πρώτοι [Ν] πελάτες
                <Input type="number" min="1" value={offerDraft.maxRedemptions} onChange={(event) => setOfferDraft({ ...offerDraft, maxRedemptions: event.target.value })} placeholder="χωρίς όριο" />
              </Label>
              <label className="flex items-center justify-between rounded-[14px] bg-muted p-3 text-[13px] font-extrabold">
                Συνδυάζεται με κουπόνια
                <Switch checked={offerDraft.stackWithCoupons} onCheckedChange={(value) => setOfferDraft({ ...offerDraft, stackWithCoupons: value })} />
              </label>
              <label className="flex items-center justify-between rounded-[14px] bg-muted p-3 text-[13px] font-extrabold">
                Αντίστροφη μέτρηση στο site
                <Switch checked={offerDraft.showCountdown} onCheckedChange={(value) => setOfferDraft({ ...offerDraft, showCountdown: value })} />
              </label>
              <label className="flex items-center justify-between rounded-[14px] bg-muted p-3 text-[13px] font-extrabold">
                Ειδοποίηση πελατών όταν ξεκινά
                <Switch checked={offerDraft.notifyClients} onCheckedChange={(value) => setOfferDraft({ ...offerDraft, notifyClients: value })} />
              </label>
              <label className="flex items-center justify-between rounded-[14px] bg-muted p-3 text-[13px] font-extrabold">
                Κλείσιμο εγγραφών στη λήξη
                <Switch checked={offerDraft.closeRegistrationsOnEnd} onCheckedChange={(value) => setOfferDraft({ ...offerDraft, closeRegistrationsOnEnd: value })} />
              </label>
              <label className="flex items-center justify-between rounded-[14px] bg-muted p-3 text-[13px] font-extrabold">
                Ενεργή προσφορά
                <Switch checked={offerDraft.isActive} onCheckedChange={(value) => setOfferDraft({ ...offerDraft, isActive: value })} />
              </label>
            </div>
          )}
          <SheetFooter>
            <Button variant="outline" className="rounded-full" onClick={() => setOfferDraft(null)}>Ακύρωση</Button>
            <Button variant="lime" className="rounded-full" disabled={savingOffer} onClick={() => void saveOffer()}>
              {savingOffer && <LoaderCircle className="mr-2 h-4 w-4 animate-spin" />}
              Αποθήκευση
            </Button>
          </SheetFooter>
        </SheetContent>
      </Sheet>

      <Dialog open={Boolean(couponDraft)} onOpenChange={(open) => !open && setCouponDraft(null)}>
        <DialogContent className="max-h-[85vh] max-w-[560px] overflow-y-auto rounded-[24px] p-[26px]">
          <DialogHeader>
            <DialogTitle className="text-[20px] font-extrabold">{couponDraft?.id ? "Επεξεργασία κουπονιού" : "Νέο κουπόνι"}</DialogTitle>
            <DialogDescription className="sr-only">Φόρμα δημιουργίας ή επεξεργασίας κουπονιού.</DialogDescription>
          </DialogHeader>
          {couponDraft && (
            <div className="space-y-4">
              <Label className="space-y-1.5 text-[13px] font-extrabold">
                Ονομασία
                <Input value={couponDraft.name} onChange={(event) => setCouponDraft({ ...couponDraft, name: event.target.value })} placeholder="π.χ. Καλωσόρισμα" />
              </Label>
              <Label className="space-y-1.5 text-[13px] font-extrabold">
                Κωδικός
                <div className="flex gap-2">
                  <Input value={couponDraft.code} onChange={(event) => setCouponDraft({ ...couponDraft, code: event.target.value.toUpperCase() })} className="font-mono" placeholder="WELCOME10" />
                  <Button type="button" variant="outline" size="icon" onClick={() => setCouponDraft({ ...couponDraft, code: randomCode() })}>
                    <Dices className="h-4 w-4" />
                  </Button>
                </div>
              </Label>
              <div className="space-y-1.5">
                <p className="text-[13px] font-extrabold">Τύπος έκπτωσης</p>
                <SegmentedToggle
                  value={couponDraft.discountType}
                  onChange={(value) => setCouponDraft({ ...couponDraft, discountType: value as DiscountType })}
                  options={[{ value: "percent", label: "Ποσοστό %" }, { value: "fixed", label: "Σταθερό €" }]}
                />
              </div>
              <div className="grid grid-cols-2 gap-3">
                <Label className="space-y-1.5 text-[13px] font-extrabold">
                  Έκπτωση
                  <div className="flex h-12 items-center rounded-xl border border-input bg-card">
                    <Input type="number" min="0" step="0.01" value={couponDraft.discountValue} onChange={(event) => setCouponDraft({ ...couponDraft, discountValue: event.target.value })} className="h-full border-0 bg-transparent shadow-none focus-visible:ring-0" />
                    <span className="pr-3 text-[13px] text-muted-foreground">{couponDraft.discountType === "percent" ? "%" : "€"}</span>
                  </div>
                </Label>
                <Label className="space-y-1.5 text-[13px] font-extrabold">
                  Συνολικές χρήσεις
                  <Input type="number" min="1" value={couponDraft.usageLimit} onChange={(event) => setCouponDraft({ ...couponDraft, usageLimit: event.target.value })} />
                </Label>
              </div>
              <div className="grid grid-cols-2 gap-3">
                <Label className="space-y-1.5 text-[13px] font-extrabold">
                  Από
                  <Input type="date" value={couponDraft.startsAt} onChange={(event) => setCouponDraft({ ...couponDraft, startsAt: event.target.value })} />
                </Label>
                <Label className="space-y-1.5 text-[13px] font-extrabold">
                  Λήξη
                  <Input type="date" value={couponDraft.expiresAt} onChange={(event) => setCouponDraft({ ...couponDraft, expiresAt: event.target.value })} />
                </Label>
              </div>
              <Label className="space-y-1.5 text-[13px] font-extrabold">
                Κοινό
                <Select items={(Object.keys(AUDIENCE_LABEL) as Audience[]).map((value) => ({ value, label: AUDIENCE_LABEL[value] }))} value={couponDraft.audience} onValueChange={(value) => value && setCouponDraft({ ...couponDraft, audience: value as Audience })}>
                  <SelectTrigger className="h-12 w-full rounded-[14px] bg-muted"><SelectValue /></SelectTrigger>
                  <SelectContent>
                    {(Object.keys(AUDIENCE_LABEL) as Audience[]).map((value) => (
                      <SelectItem key={value} value={value}>{AUDIENCE_LABEL[value]}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </Label>
              {couponDraft.audience === "client" && (
                <Label className="space-y-1.5 text-[13px] font-extrabold">
                  Email πελάτη
                  <Input type="email" value={couponDraft.clientEmail} onChange={(event) => setCouponDraft({ ...couponDraft, clientEmail: event.target.value })} placeholder="client@example.com" />
                </Label>
              )}
              <div className="grid grid-cols-2 gap-3">
                <Label className="space-y-1.5 text-[13px] font-extrabold">
                  Όριο ανά πελάτη
                  <Input type="number" min="1" value={couponDraft.perClientLimit} onChange={(event) => setCouponDraft({ ...couponDraft, perClientLimit: event.target.value })} placeholder="χωρίς όριο" />
                </Label>
                <Label className="space-y-1.5 text-[13px] font-extrabold">
                  Πηγή / συνεργάτης
                  <Input value={couponDraft.source} onChange={(event) => setCouponDraft({ ...couponDraft, source: event.target.value })} placeholder="π.χ. influencer" />
                </Label>
              </div>
              <div className="space-y-1.5">
                <p className="text-[13px] font-extrabold">Πακέτα (προαιρετικό)</p>
                <CheckboxChips
                  items={catalog.packages}
                  selected={couponDraft.packageIds}
                  getKey={(item) => item.id}
                  getLabel={(item) => item.name}
                  onToggle={(id) => setCouponDraft({ ...couponDraft, packageIds: couponDraft.packageIds.includes(id) ? couponDraft.packageIds.filter((item) => item !== id) : [...couponDraft.packageIds, id] })}
                />
              </div>
              <div className="space-y-1.5">
                <p className="text-[13px] font-extrabold">Διάρκειες (προαιρετικό)</p>
                <CheckboxChips
                  items={catalog.durations}
                  selected={couponDraft.durationMonths}
                  getKey={(item) => item.months}
                  getLabel={(item) => durationLabel(item.months)}
                  onToggle={(months) => setCouponDraft({ ...couponDraft, durationMonths: couponDraft.durationMonths.includes(months) ? couponDraft.durationMonths.filter((item) => item !== months) : [...couponDraft.durationMonths, months] })}
                />
              </div>
              <label className="flex items-center justify-between rounded-[14px] bg-muted p-3 text-[13px] font-extrabold">
                Συνδυάζεται με ενεργή προσφορά
                <Switch checked={couponDraft.stackWithOffer} onCheckedChange={(value) => setCouponDraft({ ...couponDraft, stackWithOffer: value })} />
              </label>
              <label className="flex items-center justify-between rounded-[14px] bg-muted p-3 text-[13px] font-extrabold">
                Ενεργό κουπόνι
                <Switch checked={couponDraft.isActive} onCheckedChange={(value) => setCouponDraft({ ...couponDraft, isActive: value })} />
              </label>
            </div>
          )}
          <DialogFooter>
            <Button variant="outline" className="rounded-full" onClick={() => setCouponDraft(null)}>Ακύρωση</Button>
            <Button variant="lime" className="rounded-full" disabled={savingCoupon} onClick={() => void saveCoupon()}>
              {savingCoupon && <LoaderCircle className="mr-2 h-4 w-4 animate-spin" />}
              Αποθήκευση
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <AlertDialog open={Boolean(deleteTarget)} onOpenChange={(open) => !open && setDeleteTarget(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{deleteTarget?.type === "offer" ? "Διαγραφή προσφοράς" : "Διαγραφή κουπονιού"}</AlertDialogTitle>
            <AlertDialogDescription>Σίγουρα θέλεις να διαγράψεις το «{deleteTarget?.label}»; Η ενέργεια δεν αναιρείται.</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Ακύρωση</AlertDialogCancel>
            <AlertDialogAction className="bg-destructive text-white hover:bg-destructive/90" disabled={deleting} onClick={() => void confirmDelete()}>
              Ναι, διαγραφή
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </CoachShell>
  );
}

function OfferRow({
  offer,
  packageName,
  durationLabel,
  onEdit,
  onDelete,
  highlighted,
}: {
  offer: Offer;
  packageName: (id: number) => string;
  durationLabel: (months: number) => string;
  onEdit: () => void;
  onDelete: () => void;
  highlighted?: boolean;
}) {
  const live = isOfferLive(offer);
  return (
    <div className={`flex flex-wrap items-start gap-3 py-3 ${highlighted ? "" : ""}`}>
      <span className="grid h-9 w-9 shrink-0 place-items-center rounded-[10px] bg-muted">
        <Gift className="h-4 w-4" />
      </span>
      <div className="min-w-0 flex-1">
        <p className="truncate text-[14px] font-extrabold">{offer.name}</p>
        <p className="truncate text-[12px] text-muted-foreground">
          {offer.packageIds.map((id) => packageName(id)).join(", ")} · {offer.durationMonths.map((m) => durationLabel(m)).join(", ")}
          {offer.maxRedemptions !== null ? ` · ${offer.redemptionsCount}/${offer.maxRedemptions} θέσεις` : ""}
        </p>
      </div>
      <span className="text-[13px] font-extrabold">{offer.discountType === "percent" ? `${offer.discountValue}%` : `${offer.discountValue.toFixed(2)}€`}</span>
      <Badge className={`rounded-full border-0 px-2.5 py-1 text-[11px] font-extrabold ${live ? "bg-foreground text-accent" : "bg-muted text-muted-foreground"}`}>
        {live ? "Ενεργή" : offer.isActive ? "Προγραμματισμένη" : "Ανενεργή"}
      </Badge>
      <div className="flex items-center gap-1">
        <Button variant="ghost" size="icon-sm" onClick={onEdit}>
          <Pencil className="h-4 w-4" />
        </Button>
        <Button variant="ghost" size="icon-sm" className="text-destructive hover:text-destructive" onClick={onDelete}>
          <Trash2 className="h-4 w-4" />
        </Button>
      </div>
    </div>
  );
}

export default function CoachMarketingPage() {
  return (
    <ProtectedRoute allow="coach">
      <CoachMarketingContent />
    </ProtectedRoute>
  );
}
