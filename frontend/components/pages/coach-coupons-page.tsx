"use client";

import { useEffect, useState } from "react";
import { Trash2 } from "lucide-react";
import { CoachShell } from "@/components/shell/coach-shell";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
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
};

export default function CoachCouponsPage() {
  const { user, logout } = useAuth();
  const [coupons, setCoupons] = useState<Coupon[]>([]);
  const [name, setName] = useState("");
  const [code, setCode] = useState("");
  const [discountType, setDiscountType] = useState<"percent" | "fixed">("percent");
  const [discountValue, setDiscountValue] = useState("");
  const [usageLimit, setUsageLimit] = useState("1");
  const [message, setMessage] = useState("");
  const [saving, setSaving] = useState(false);
  const [deletingId, setDeletingId] = useState<number | null>(null);

  const loadCoupons = async () => {
    try {
      setCoupons(await api.get<Coupon[]>("/coupons"));
    } catch {
      setMessage("Δεν φορτώθηκαν τα κουπόνια.");
    }
  };

  useEffect(() => {
    void loadCoupons();
  }, []);

  const createCoupon = async (event: React.FormEvent) => {
    event.preventDefault();
    setSaving(true);
    setMessage("");
    try {
      await api.post("/coupons", {
        name,
        code,
        discountType,
        discountValue: Number(discountValue),
        usageLimit: Number(usageLimit),
      });
      setName("");
      setCode("");
      setDiscountValue("");
      setUsageLimit("1");
      setMessage("Το κουπόνι δημιουργήθηκε.");
      await loadCoupons();
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Δεν αποθηκεύτηκε το κουπόνι.");
    } finally {
      setSaving(false);
    }
  };

  const deleteCoupon = async (coupon: Coupon) => {
    if (!window.confirm(`Να διαγραφεί οριστικά το κουπόνι «${coupon.code}»;`)) return;

    setDeletingId(coupon.id);
    setMessage("");
    try {
      await api.delete(`/coupons/${coupon.id}`);
      setCoupons((current) => current.filter((item) => item.id !== coupon.id));
      setMessage("Το κουπόνι διαγράφηκε.");
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Δεν διαγράφηκε το κουπόνι.");
    } finally {
      setDeletingId(null);
    }
  };

  return (
    <CoachShell title="Κουπόνια" user={user} logout={logout}>
      <main className="mx-auto max-w-5xl space-y-5 p-4 sm:p-6 lg:p-8">
        <div>
          <h1 className="text-3xl font-extrabold">Κουπόνια</h1>
          <p className="mt-1 text-sm text-muted-foreground">Δημιούργησε και διαχειρίσου κωδικούς έκπτωσης.</p>
        </div>

        <form onSubmit={createCoupon} className="grid gap-3 rounded-2xl border bg-card p-5 sm:grid-cols-2">
          <Input placeholder="Ονομασία" value={name} onChange={(event) => setName(event.target.value)} required />
          <Input placeholder="Κωδικός" value={code} onChange={(event) => setCode(event.target.value.toUpperCase())} required />
          <select
            className="h-11 rounded-xl border border-input bg-card px-3 text-sm font-semibold"
            value={discountType}
            onChange={(event) => setDiscountType(event.target.value as "percent" | "fixed")}
          >
            <option value="percent">Ποσοστό έκπτωσης (%)</option>
            <option value="fixed">Σταθερό ποσό (€)</option>
          </select>
          <Input type="number" min="0.01" step="0.01" placeholder="Έκπτωση" value={discountValue} onChange={(event) => setDiscountValue(event.target.value)} required />
          <Input type="number" min="1" placeholder="Συνολικές χρήσεις" value={usageLimit} onChange={(event) => setUsageLimit(event.target.value)} required />
          <Button type="submit" disabled={saving} className="h-11 rounded-full bg-foreground text-background">
            {saving ? "Δημιουργία…" : "Δημιουργία"}
          </Button>
          {message && <p className="text-sm font-bold sm:col-span-2">{message}</p>}
        </form>

        <section className="rounded-2xl border bg-card p-5">
          <h2 className="font-extrabold">Ιστορικό κουπονιών</h2>
          {!coupons.length && <p className="mt-3 text-sm text-muted-foreground">Δεν υπάρχουν κουπόνια ακόμη.</p>}
          {coupons.map((coupon) => (
            <div key={coupon.id} className="mt-3 flex items-center justify-between gap-4 border-t pt-3">
              <span className="min-w-0">
                <b className="block truncate">{coupon.name}</b>
                <small className="font-mono text-muted-foreground">{coupon.code}</small>
              </span>
              <span className="ml-auto whitespace-nowrap text-sm font-bold">
                {coupon.discount_type === "percent" ? `${coupon.discountValue}%` : `${coupon.discountValue} €`} · {coupon.usageCount}/{coupon.usageLimit}
              </span>
              <Button
                type="button"
                variant="outline"
                size="icon"
                aria-label={`Διαγραφή κουπονιού ${coupon.code}`}
                disabled={deletingId === coupon.id}
                onClick={() => void deleteCoupon(coupon)}
                className="size-9 rounded-full border-destructive/40 text-destructive hover:bg-destructive hover:text-destructive-foreground"
              >
                <Trash2 className="size-4" />
              </Button>
            </div>
          ))}
        </section>
      </main>
    </CoachShell>
  );
}
