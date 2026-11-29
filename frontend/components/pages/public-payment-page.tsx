"use client";

import { useEffect, useState } from "react";
import { Check, Clock, CreditCard, Wallet, XCircle } from "lucide-react";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { api } from "@/lib/api/client";

interface LinkSummary {
  status: "pending" | "completed" | "confirmed" | "failed" | "expired";
  amount: number;
  currency: string;
  clientName: string;
  planName: string | null;
  durationMonths: number | null;
  startDate: string | null;
  endDate: string | null;
  stripeEnabled: boolean;
  paypalEnabled: boolean;
}

const toDateOnly = (value: string | null) => (value ? String(value).slice(0, 10) : null);
const formatDate = (value: string | null) => {
  const iso = toDateOnly(value);
  if (!iso) return null;
  return new Date(`${iso}T00:00:00`).toLocaleDateString("el-GR", { day: "numeric", month: "long", year: "numeric" });
};
const amountText = (amount: number, currency: string) =>
  `${amount.toLocaleString("el-GR", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${currency === "EUR" || !currency ? "€" : currency}`;

export default function PublicPaymentPage({ token }: { token: string }) {
  const [summary, setSummary] = useState<LinkSummary | null>(null);
  const [notFound, setNotFound] = useState(false);
  const [notice, setNotice] = useState("");
  const [paying, setPaying] = useState<"stripe" | "paypal" | null>(null);
  const [error, setError] = useState("");

  const load = async () => {
    try {
      const data = await api.get<LinkSummary>(`/pay/${token}`);
      setSummary(data);
    } catch {
      setNotFound(true);
    }
  };

  useEffect(() => {
    let mounted = true;
    const params = new URLSearchParams(window.location.search);
    const stripeSessionId = params.get("stripe_session_id");
    const paypalOrderId = params.get("paypal") === "success" ? params.get("token") : null;
    const cancelled = params.get("payment") === "cancelled";

    const finish = async () => {
      try {
        if (stripeSessionId) {
          await api.post(`/pay/${token}/stripe-confirm`, { sessionId: stripeSessionId });
          if (mounted) setNotice("Η πληρωμή με κάρτα επιβεβαιώθηκε. Η συνδρομή ενεργοποιήθηκε.");
        } else if (paypalOrderId) {
          await api.post(`/pay/${token}/paypal-capture`, { orderId: paypalOrderId });
          if (mounted) setNotice("Η πληρωμή με PayPal επιβεβαιώθηκε. Η συνδρομή ενεργοποιήθηκε.");
        } else if (cancelled && mounted) {
          setNotice("Η πληρωμή ακυρώθηκε. Μπορείς να προσπαθήσεις ξανά παρακάτω.");
        }
      } catch (confirmError) {
        if (mounted) setError(confirmError instanceof Error ? confirmError.message : "Δεν ήταν δυνατή η επιβεβαίωση της πληρωμής.");
      } finally {
        if (stripeSessionId || paypalOrderId || cancelled) window.history.replaceState({}, "", `/pay/${token}`);
        if (mounted) await load();
      }
    };

    void finish();
    return () => { mounted = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [token]);

  const payWithStripe = async () => {
    setPaying("stripe");
    setError("");
    try {
      const { checkoutUrl } = await api.post<{ checkoutUrl: string }>(`/pay/${token}/stripe-checkout`, {});
      window.location.assign(checkoutUrl);
    } catch (checkoutError) {
      setError(checkoutError instanceof Error ? checkoutError.message : "Δεν ήταν δυνατή η έναρξη της πληρωμής.");
      setPaying(null);
    }
  };

  const payWithPaypal = async () => {
    setPaying("paypal");
    setError("");
    try {
      const { checkoutUrl } = await api.post<{ checkoutUrl: string }>(`/pay/${token}/paypal-order`, {});
      window.location.assign(checkoutUrl);
    } catch (checkoutError) {
      setError(checkoutError instanceof Error ? checkoutError.message : "Δεν ήταν δυνατή η έναρξη της πληρωμής.");
      setPaying(null);
    }
  };

  if (notFound) {
    return (
      <div className="flex min-h-dvh items-center justify-center bg-background p-4">
        <Card className="w-full max-w-md rounded-[22px] border-border bg-card shadow-none">
          <CardContent className="flex flex-col items-center gap-3 p-8 text-center">
            <XCircle className="h-10 w-10 text-muted-foreground" />
            <h1 className="text-lg font-extrabold">Το link δεν βρέθηκε</h1>
            <p className="text-sm text-muted-foreground">Ζήτησε από τον coach σου ένα νέο link πληρωμής.</p>
          </CardContent>
        </Card>
      </div>
    );
  }

  if (!summary) {
    return <div className="flex min-h-dvh items-center justify-center bg-background p-4"><Clock className="h-6 w-6 animate-pulse text-muted-foreground" /></div>;
  }

  const paidOut = summary.status === "completed" || summary.status === "confirmed";
  const expired = summary.status === "expired";
  const start = formatDate(summary.startDate);
  const end = formatDate(summary.endDate);

  return (
    <div className="flex min-h-dvh items-center justify-center bg-background p-4 sm:p-6">
      <div className="w-full max-w-md space-y-4">
        <section className="relative overflow-hidden rounded-[24px] bg-[#0b0b0b] p-6 text-white sm:p-[30px]">
          <span aria-hidden className="absolute right-10 -top-10 h-[220px] w-[14px] -skew-x-[18deg] bg-accent" />
          <div className="relative">
            <span className="inline-flex h-[26px] items-center gap-1.5 rounded-full bg-[#262626] px-2.5 text-[11px] font-extrabold text-accent">
              {paidOut ? <Check className="h-3 w-3" /> : <Clock className="h-3 w-3" />}
              {paidOut ? "Ολοκληρώθηκε" : expired ? "Έληξε" : "Εκκρεμεί πληρωμή"}
            </span>
            <h1 className="mt-3 text-[24px] font-extrabold tracking-[-.5px] text-white">
              {summary.clientName ? `Γεια σου, ${summary.clientName.split(" ")[0]}` : "Πληρωμή συνδρομής"}
            </h1>
            <p className="mt-2 text-[14px] leading-6 text-[#bdbdbd]">
              {paidOut
                ? "Η πληρωμή ολοκληρώθηκε και η συνδρομή σου είναι ενεργή."
                : expired
                ? "Αυτό το link πληρωμής έχει λήξει. Ζήτησε νέο link από τον coach σου."
                : "Ολοκλήρωσε την πληρωμή για να ενεργοποιηθεί η συνδρομή σου."}
            </p>
          </div>
        </section>

        <Card className="rounded-[22px] border-border bg-card shadow-none">
          <CardContent className="space-y-4 p-5 sm:p-6">
            <div className="flex items-baseline justify-between gap-3">
              <b className="text-[17px] font-extrabold">{summary.planName || "Πακέτο"}{summary.durationMonths ? ` · ${summary.durationMonths === 1 ? "1 μήνας" : `${summary.durationMonths} μήνες`}` : ""}</b>
              <b className="shrink-0 text-[24px] font-extrabold italic">{amountText(summary.amount, summary.currency)}</b>
            </div>
            {start && end && <p className="text-[13px] text-muted-foreground">Περίοδος: {start} – {end}</p>}

            {notice && <div className="rounded-[14px] border border-accent bg-[var(--sp-lime-soft)] px-4 py-3 text-[13px] font-semibold text-foreground">{notice}</div>}
            {error && <p className="text-[13px] font-semibold text-destructive">{error}</p>}

            {!paidOut && !expired && (
              <div className="space-y-2 border-t border-border pt-4">
                {summary.stripeEnabled && (
                  <Button onClick={payWithStripe} disabled={paying !== null} className="h-[46px] w-full rounded-full bg-foreground text-sm font-extrabold text-background hover:bg-foreground/90">
                    <CreditCard className="mr-2 h-4 w-4" />
                    {paying === "stripe" ? "Μεταφορά..." : "Πληρωμή με κάρτα"}
                  </Button>
                )}
                {summary.paypalEnabled && (
                  <Button onClick={payWithPaypal} disabled={paying !== null} variant="outline" className="h-[46px] w-full rounded-full text-sm font-extrabold">
                    <Wallet className="mr-2 h-4 w-4" />
                    {paying === "paypal" ? "Μεταφορά..." : "Πληρωμή με PayPal"}
                  </Button>
                )}
                {!summary.stripeEnabled && !summary.paypalEnabled && (
                  <p className="text-[13px] text-muted-foreground">Η online πληρωμή δεν είναι διαθέσιμη αυτή τη στιγμή. Επικοινώνησε με τον coach σου.</p>
                )}
              </div>
            )}
          </CardContent>
        </Card>
      </div>
    </div>
  );
}
