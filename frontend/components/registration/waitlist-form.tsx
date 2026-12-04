"use client";

import { useState, type FormEvent } from "react";
import Link from "next/link";
import { CheckCircle2, LoaderCircle } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Checkbox } from "@/components/ui/checkbox";
import { api } from "@/lib/api/client";

export function WaitlistForm({ onSuccess }: { onSuccess?: () => void }) {
  const [firstName, setFirstName] = useState("");
  const [email, setEmail] = useState("");
  const [phone, setPhone] = useState("");
  const [consent, setConsent] = useState(false);
  const [marketingOptin, setMarketingOptin] = useState(false);
  // Honeypot: never rendered visibly, real visitors never fill it in.
  const [website, setWebsite] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [submitted, setSubmitted] = useState(false);
  const [error, setError] = useState("");

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!consent) {
      setError("Χρειαζόμαστε τη συγκατάθεσή σου για να κρατήσουμε τα στοιχεία σου.");
      return;
    }
    setSubmitting(true);
    setError("");
    try {
      await api.post("/waitlist", { firstName, email, phone: phone || undefined, consent, marketingOptin, website });
      setSubmitted(true);
      onSuccess?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Δεν ήταν δυνατή η καταχώριση. Δοκίμασε ξανά.");
    } finally {
      setSubmitting(false);
    }
  };

  if (submitted) {
    return (
      <div className="flex flex-col items-center gap-3 py-4 text-center">
        <span className="grid h-12 w-12 place-items-center rounded-full bg-accent text-accent-foreground">
          <CheckCircle2 className="h-6 w-6" />
        </span>
        <p className="text-[15px] font-extrabold">Ευχαριστούμε!</p>
        <p className="max-w-sm text-sm leading-6 text-muted-foreground">Θα σε ειδοποιήσουμε μόλις ανοίξουν οι εγγραφές.</p>
      </div>
    );
  }

  return (
    <form onSubmit={submit} className="space-y-4">
      <input
        type="text"
        name="website"
        value={website}
        onChange={(event) => setWebsite(event.target.value)}
        tabIndex={-1}
        autoComplete="off"
        aria-hidden="true"
        className="absolute left-[-9999px] h-0 w-0 opacity-0"
      />
      <div className="grid gap-3 sm:grid-cols-2">
        <Label className="space-y-1.5 text-[13px] font-extrabold">
          Όνομα
          <Input value={firstName} onChange={(event) => setFirstName(event.target.value)} placeholder="Το όνομά σου" required className="h-11" />
        </Label>
        <Label className="space-y-1.5 text-[13px] font-extrabold">
          Email
          <Input type="email" value={email} onChange={(event) => setEmail(event.target.value)} placeholder="email@domain.gr" required className="h-11" />
        </Label>
      </div>
      <Label className="space-y-1.5 text-[13px] font-extrabold">
        Κινητό <span className="font-medium text-muted-foreground">(προαιρετικό)</span>
        <Input type="tel" value={phone} onChange={(event) => setPhone(event.target.value)} placeholder="69XXXXXXXX" className="h-11" />
      </Label>
      <label className="flex cursor-pointer items-start gap-2.5 text-[13px] leading-5">
        <Checkbox checked={consent} onCheckedChange={(value) => setConsent(value === true)} className="mt-0.5" />
        <span>
          Συμφωνώ να κρατηθούν τα στοιχεία μου για να ειδοποιηθώ όταν ανοίξουν οι εγγραφές{" "}
          <Link href="/privacy" target="_blank" className="font-extrabold underline underline-offset-2">Απόρρητο</Link>
        </span>
      </label>
      <label className="flex cursor-pointer items-start gap-2.5 text-[13px] leading-5">
        <Checkbox checked={marketingOptin} onCheckedChange={(value) => setMarketingOptin(value === true)} className="mt-0.5" />
        <span>Θέλω να λαμβάνω νέα και προσφορές από την SP Team</span>
      </label>
      {error && <p className="text-[12px] font-semibold text-destructive">{error}</p>}
      <Button type="submit" disabled={submitting} className="h-11 w-full rounded-full bg-foreground font-extrabold text-background hover:bg-foreground/90">
        {submitting && <LoaderCircle className="mr-2 h-4 w-4 animate-spin" />}
        Ειδοποίησέ με
      </Button>
      <p className="text-center text-[13px] text-muted-foreground">
        Είσαι ήδη πελάτης; <Link href="/login" className="font-extrabold underline underline-offset-2">Σύνδεση</Link>
      </p>
    </form>
  );
}
