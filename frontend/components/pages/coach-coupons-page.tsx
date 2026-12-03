"use client";

import { useEffect, useMemo, useState } from "react";
import { Check, Copy, Gift, LoaderCircle, Percent, Plus, Tag, Trash2, Users, X } from "lucide-react";
import { toast } from "sonner";
import { CoachShell } from "@/components/shell/coach-shell";
import { ProtectedRoute } from "@/components/auth/protected-route";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Card, CardContent } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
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

type Coupon = {
  id: number;
  name: string;
  code: string;
  discount_type: "percent" | "fixed";
  discountValue: number;
  usageLimit: number;
  usageCount: number;
  is_active?: boolean | number;
  expires_at?: string | null;
};

type CouponStatus = "active" | "exhausted" | "expired";

const money = (value: number) => new Intl.NumberFormat("el-GR", { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(value);

function couponStatus(coupon: Coupon): CouponStatus {
  if (coupon.usageCount >= coupon.usageLimit) return "exhausted";
  if (coupon.expires_at && new Date(coupon.expires_at).getTime() < Date.now()) return "expired";
  return "active";
}

const STATUS_LABEL: Record<CouponStatus, string> = {
  active: "Ενεργό",
  exhausted: "Εξαντλημένο",
  expired: "Έληξε",
};

const STATUS_CLASS: Record<CouponStatus, string> = {
  active: "bg-foreground text-accent",
  exhausted: "bg-muted text-muted-foreground",
  expired: "bg-red-100 text-red-700 dark:bg-red-950/40 dark:text-red-300",
};

function StatCard({ icon, label, value }: { icon: React.ReactNode; label: string; value: string }) {
  return (
    <Card className="rounded-[18px] border-border shadow-none">
      <CardContent className="flex items-center gap-3 p-4">
        <span className="grid h-10 w-10 shrink-0 place-items-center rounded-[12px] bg-foreground text-accent">{icon}</span>
        <span className="min-w-0">
          <b className="block text-[20px] font-extrabold leading-none">{value}</b>
          <small className="mt-1 block text-[12px] text-muted-foreground">{label}</small>
        </span>
      </CardContent>
    </Card>
  );
}

function CoachCouponsContent() {
  const { user, logout } = useAuth();
  const [coupons, setCoupons] = useState<Coupon[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [createOpen, setCreateOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<Coupon | null>(null);
  const [deletingId, setDeletingId] = useState<number | null>(null);
  const [copiedId, setCopiedId] = useState<number | null>(null);

  const [name, setName] = useState("");
  const [code, setCode] = useState("");
  const [discountType, setDiscountType] = useState<"percent" | "fixed">("percent");
  const [discountValue, setDiscountValue] = useState("");
  const [usageLimit, setUsageLimit] = useState("1");

  const loadCoupons = async () => {
    try {
      setCoupons(await api.get<Coupon[]>("/coupons"));
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Δεν φορτώθηκαν τα κουπόνια.");
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadCoupons();
  }, []);

  const stats = useMemo(() => {
    const active = coupons.filter((coupon) => couponStatus(coupon) === "active").length;
    const uses = coupons.reduce((sum, coupon) => sum + coupon.usageCount, 0);
    return { total: coupons.length, active, uses };
  }, [coupons]);

  const resetForm = () => {
    setName("");
    setCode("");
    setDiscountType("percent");
    setDiscountValue("");
    setUsageLimit("1");
  };

  const createCoupon = async (event: React.FormEvent) => {
    event.preventDefault();
    setSaving(true);
    try {
      await api.post("/coupons", {
        name: name.trim(),
        code: code.trim(),
        discountType,
        discountValue: Number(discountValue),
        usageLimit: Number(usageLimit),
      });
      toast.success("Το κουπόνι δημιουργήθηκε.");
      resetForm();
      setCreateOpen(false);
      await loadCoupons();
    } catch (caught) {
      toast.error(caught instanceof Error ? caught.message : "Δεν αποθηκεύτηκε το κουπόνι.");
    } finally {
      setSaving(false);
    }
  };

  const deleteCoupon = async () => {
    if (!deleteTarget) return;
    setDeletingId(deleteTarget.id);
    try {
      await api.delete(`/coupons/${deleteTarget.id}`);
      setCoupons((current) => current.filter((item) => item.id !== deleteTarget.id));
      toast.success("Το κουπόνι διαγράφηκε.");
    } catch (caught) {
      toast.error(caught instanceof Error ? caught.message : "Δεν διαγράφηκε το κουπόνι.");
    } finally {
      setDeletingId(null);
      setDeleteTarget(null);
    }
  };

  const copyCode = async (coupon: Coupon) => {
    try {
      await navigator.clipboard.writeText(coupon.code);
      setCopiedId(coupon.id);
      window.setTimeout(() => setCopiedId((current) => (current === coupon.id ? null : current)), 1500);
    } catch {
      toast.error("Δεν ήταν δυνατή η αντιγραφή.");
    }
  };

  return (
    <CoachShell title="Κουπόνια" user={user} logout={logout}>
      <main className="mx-auto max-w-[1200px] space-y-[22px]">
        <header className="flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between">
          <div>
            <h1 className="text-[28px] font-extrabold tracking-[-.5px]">Κουπόνια</h1>
            <p className="mt-1 text-[14px] text-muted-foreground">Δημιούργησε και διαχειρίσου κωδικούς έκπτωσης για νέες εγγραφές.</p>
          </div>
          <Button variant="lime" className="h-[46px] rounded-full px-6 font-extrabold" onClick={() => setCreateOpen(true)}>
            <Plus className="mr-1 h-4 w-4" />
            Νέο κουπόνι
          </Button>
        </header>

        {error && (
          <div className="rounded-[14px] border border-red-300 bg-red-50 px-4 py-3 text-sm font-bold text-red-700 dark:bg-red-950/30 dark:text-red-300">
            {error}
            <button type="button" className="float-right" onClick={() => setError("")}>
              <X className="h-4 w-4" />
            </button>
          </div>
        )}

        {loading ? (
          <div className="h-[260px] animate-pulse rounded-[20px] bg-muted" />
        ) : (
          <>
            <div className="grid gap-4 sm:grid-cols-3">
              <StatCard icon={<Tag className="h-[18px] w-[18px]" />} label="Σύνολο κουπονιών" value={String(stats.total)} />
              <StatCard icon={<Check className="h-[18px] w-[18px]" />} label="Ενεργά" value={String(stats.active)} />
              <StatCard icon={<Users className="h-[18px] w-[18px]" />} label="Συνολικές χρήσεις" value={String(stats.uses)} />
            </div>

            <Card className="rounded-[20px] border-border shadow-none">
              <CardContent className="space-y-4 p-[22px]">
                <div className="flex items-center gap-3">
                  <span className="grid h-10 w-10 place-items-center rounded-[12px] bg-foreground text-accent">
                    <Gift className="h-[18px] w-[18px]" />
                  </span>
                  <div>
                    <h2 className="text-[17px] font-extrabold">Ιστορικό κουπονιών</h2>
                    <p className="text-[12px] text-muted-foreground">Κάθε κωδικός μπορεί να χρησιμοποιηθεί μέχρι το όριο χρήσεών του.</p>
                  </div>
                </div>

                {!coupons.length ? (
                  <p className="py-10 text-center text-sm font-semibold text-muted-foreground">Δεν υπάρχουν κουπόνια ακόμη.</p>
                ) : (
                  <>
                    <div className="hidden grid-cols-[1.4fr_1fr_1fr_1fr_100px] gap-3 border-b border-border px-1 pb-2 text-[10px] font-extrabold tracking-[.8px] text-muted-foreground lg:grid">
                      <span>ΚΟΥΠΟΝΙ</span>
                      <span>ΕΚΠΤΩΣΗ</span>
                      <span>ΧΡΗΣΕΙΣ</span>
                      <span>ΚΑΤΑΣΤΑΣΗ</span>
                      <span />
                    </div>
                    <div className="divide-y divide-border">
                      {coupons.map((coupon) => {
                        const status = couponStatus(coupon);
                        return (
                          <div
                            key={coupon.id}
                            className="grid gap-3 py-3 lg:grid-cols-[1.4fr_1fr_1fr_1fr_100px] lg:items-center"
                          >
                            <div className="flex min-w-0 items-center gap-2.5">
                              <span className="grid h-9 w-9 shrink-0 place-items-center rounded-full bg-foreground text-accent">
                                {coupon.discount_type === "percent" ? <Percent className="h-4 w-4" /> : <Tag className="h-4 w-4" />}
                              </span>
                              <span className="min-w-0">
                                <b className="block truncate text-[14px]">{coupon.name}</b>
                                <button
                                  type="button"
                                  onClick={() => void copyCode(coupon)}
                                  className="mt-0.5 inline-flex items-center gap-1 font-mono text-[12px] text-muted-foreground hover:text-foreground"
                                  aria-label={`Αντιγραφή κωδικού ${coupon.code}`}
                                >
                                  {coupon.code}
                                  {copiedId === coupon.id ? <Check className="h-3 w-3 text-[#3f6b00] dark:text-accent" /> : <Copy className="h-3 w-3" />}
                                </button>
                              </span>
                            </div>
                            <span className="font-extrabold">
                              {coupon.discount_type === "percent" ? `${coupon.discountValue}%` : `${money(coupon.discountValue)} €`}
                            </span>
                            <span className="text-muted-foreground">
                              {coupon.usageCount}/{coupon.usageLimit}
                            </span>
                            <span>
                              <Badge className={`rounded-full px-3 py-1 text-[11px] font-extrabold ${STATUS_CLASS[status]}`}>
                                {STATUS_LABEL[status]}
                              </Badge>
                            </span>
                            <span className="flex lg:justify-end">
                              <Button
                                type="button"
                                variant="outline"
                                size="icon-sm"
                                aria-label={`Διαγραφή κουπονιού ${coupon.code}`}
                                disabled={deletingId === coupon.id}
                                onClick={() => setDeleteTarget(coupon)}
                                className="border-destructive/40 text-destructive hover:bg-destructive hover:text-white"
                              >
                                {deletingId === coupon.id ? <LoaderCircle className="h-4 w-4 animate-spin" /> : <Trash2 className="h-4 w-4" />}
                              </Button>
                            </span>
                          </div>
                        );
                      })}
                    </div>
                  </>
                )}
              </CardContent>
            </Card>
          </>
        )}
      </main>

      <Dialog open={createOpen} onOpenChange={(open) => { setCreateOpen(open); if (!open) resetForm(); }}>
        <DialogContent className="max-w-[480px] rounded-[24px] p-[26px]">
          <DialogHeader>
            <DialogTitle className="text-[20px] font-extrabold">Νέο κουπόνι</DialogTitle>
            <DialogDescription className="sr-only">Δημιουργία κωδικού έκπτωσης.</DialogDescription>
          </DialogHeader>
          <form onSubmit={createCoupon} className="space-y-4">
            <Label className="space-y-1.5 text-[13px] font-extrabold">
              Ονομασία
              <Input value={name} onChange={(event) => setName(event.target.value)} placeholder="π.χ. Black Friday" required />
            </Label>
            <Label className="space-y-1.5 text-[13px] font-extrabold">
              Κωδικός
              <Input
                value={code}
                onChange={(event) => setCode(event.target.value.toUpperCase())}
                placeholder="π.χ. BF2026"
                className="font-mono"
                required
              />
            </Label>
            <div className="grid grid-cols-2 rounded-[14px] bg-muted p-1">
              <button
                type="button"
                className={`h-10 rounded-[11px] text-[14px] font-extrabold ${discountType === "percent" ? "bg-foreground text-background" : "text-muted-foreground"}`}
                onClick={() => setDiscountType("percent")}
              >
                Ποσοστό (%)
              </button>
              <button
                type="button"
                className={`h-10 rounded-[11px] text-[14px] font-extrabold ${discountType === "fixed" ? "bg-foreground text-background" : "text-muted-foreground"}`}
                onClick={() => setDiscountType("fixed")}
              >
                Σταθερό ποσό (€)
              </button>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <Label className="space-y-1.5 text-[13px] font-extrabold">
                Έκπτωση
                <div className="flex h-11 items-center rounded-xl border border-input bg-card">
                  <Input
                    type="number"
                    min="0.01"
                    step="0.01"
                    value={discountValue}
                    onChange={(event) => setDiscountValue(event.target.value)}
                    className="h-full border-0 bg-transparent font-extrabold shadow-none focus-visible:ring-0"
                    required
                  />
                  <span className="pr-3 text-[12px] text-muted-foreground">{discountType === "percent" ? "%" : "€"}</span>
                </div>
              </Label>
              <Label className="space-y-1.5 text-[13px] font-extrabold">
                Συνολικές χρήσεις
                <Input type="number" min="1" value={usageLimit} onChange={(event) => setUsageLimit(event.target.value)} required />
              </Label>
            </div>
            <DialogFooter>
              <Button type="button" variant="outline" className="rounded-full" onClick={() => setCreateOpen(false)}>
                Ακύρωση
              </Button>
              <Button type="submit" variant="lime" className="rounded-full" disabled={saving}>
                {saving && <LoaderCircle className="mr-2 h-4 w-4 animate-spin" />}
                Δημιουργία
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      <AlertDialog open={Boolean(deleteTarget)} onOpenChange={(open) => !open && setDeleteTarget(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Διαγραφή κουπονιού</AlertDialogTitle>
            <AlertDialogDescription>
              Θα διαγραφεί οριστικά το κουπόνι «{deleteTarget?.code}». Η ενέργεια δεν αναιρείται.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Ακύρωση</AlertDialogCancel>
            <AlertDialogAction
              className="bg-destructive text-white hover:bg-destructive/90"
              onClick={() => void deleteCoupon()}
            >
              Ναι, διαγραφή
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </CoachShell>
  );
}

export default function CoachCouponsPage() {
  return (
    <ProtectedRoute allow="coach">
      <CoachCouponsContent />
    </ProtectedRoute>
  );
}
