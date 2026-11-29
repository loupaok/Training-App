"use client";

import { useState, type FormEvent } from "react";
import Link from "next/link";
import { ArrowLeft, KeyRound, Mail } from "lucide-react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { api } from "@/lib/api/client";

export default function ForgotPasswordPage() {
  const [email, setEmail] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");
  const [sent, setSent] = useState(false);

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    setError("");
    setSubmitting(true);
    try {
      await api.post("/auth/forgot-password", { email });
      setSent(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Κάτι πήγε στραβά.");
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <main className="flex min-h-screen items-center justify-center bg-black px-6 py-12 text-white">
      <div className="w-full max-w-[400px]">
        <div className="mb-6 flex items-center gap-3">
          <span className="grid h-11 w-11 shrink-0 place-items-center rounded-full bg-[#b0f90c] text-[#0b0b0b]">
            <KeyRound className="h-5 w-5" />
          </span>
          <div>
            <h1 className="text-xl font-extrabold">Ξέχασες τον κωδικό;</h1>
            <p className="text-sm text-[#9a9a9a]">Στείλε μας το email σου και θα λάβεις σύνδεσμο επαναφοράς.</p>
          </div>
        </div>

        {sent ? (
          <Alert className="border-[#b0f90c]/40 bg-[#b0f90c]/10 text-white [&_svg]:text-[#b0f90c]">
            <Mail className="h-4 w-4" />
            <AlertDescription className="text-[#d0d0d0]">
              Αν υπάρχει λογαριασμός με το email <b className="text-white">{email}</b>, θα λάβεις σύντομα οδηγίες επαναφοράς κωδικού. Ο σύνδεσμος ισχύει για 1 ώρα.
            </AlertDescription>
          </Alert>
        ) : (
          <form onSubmit={handleSubmit} className="flex flex-col gap-4">
            {error && <Alert variant="destructive"><AlertDescription>{error}</AlertDescription></Alert>}
            <div className="flex flex-col gap-2">
              <Label htmlFor="email" className="text-[13px] font-bold">Email</Label>
              <Input
                id="email"
                type="email"
                autoComplete="email"
                placeholder="το email σου"
                value={email}
                onChange={(event) => setEmail(event.target.value)}
                required
                className="h-[52px] rounded-xl border-[#2a2a2a] bg-[#161616] px-4 text-white placeholder:text-[#777] focus-visible:border-[#b0f90c] focus-visible:ring-2 focus-visible:ring-[#b0f90c]/30"
              />
            </div>
            <Button type="submit" variant="lime" disabled={submitting} style={{ height: "54px", borderRadius: "999px" }} className="w-full bg-[#b0f90c] font-extrabold text-[#0b0b0b] hover:bg-[#c4ff3c]">
              {submitting ? "Αποστολή..." : "Αποστολή συνδέσμου"}
            </Button>
          </form>
        )}

        <Link href="/login" className="mt-6 flex items-center gap-1.5 text-[13px] font-semibold text-[#9a9a9a] hover:text-white">
          <ArrowLeft className="h-3.5 w-3.5" /> Πίσω στη σύνδεση
        </Link>
      </div>
    </main>
  );
}
