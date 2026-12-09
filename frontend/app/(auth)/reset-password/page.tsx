"use client";

import { useEffect, useState, type FormEvent } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { ArrowLeft, Check, Eye, EyeOff, KeyRound, XCircle } from "lucide-react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { api } from "@/lib/api/client";

type ValidityState = "checking" | "valid" | "invalid";

export default function ResetPasswordPage() {
  const router = useRouter();
  const [token, setToken] = useState("");
  const [validity, setValidity] = useState<ValidityState>("checking");
  const [password, setPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");
  const [done, setDone] = useState(false);

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const value = params.get("token") || "";
    setToken(value);
    if (!value) {
      setValidity("invalid");
      return;
    }
    api.get<{ valid: boolean }>(`/auth/reset-password?token=${encodeURIComponent(value)}`)
      .then((data) => setValidity(data.valid ? "valid" : "invalid"))
      .catch(() => setValidity("invalid"));
  }, []);

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    setError("");
    if (password.length < 8) {
      setError("Ο κωδικός πρέπει να έχει τουλάχιστον 8 χαρακτήρες.");
      return;
    }
    if (password !== confirmPassword) {
      setError("Οι κωδικοί δεν ταιριάζουν.");
      return;
    }
    setSubmitting(true);
    try {
      await api.post("/auth/reset-password", { token, newPassword: password });
      setDone(true);
      window.setTimeout(() => router.push("/login"), 2500);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Δεν ήταν δυνατή η αλλαγή του κωδικού.");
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
            <h1 className="text-xl font-extrabold">Νέος κωδικός</h1>
            <p className="text-sm text-[#9a9a9a]">Όρισε έναν νέο κωδικό για τον λογαριασμό σου.</p>
          </div>
        </div>

        {validity === "checking" && <p className="text-sm text-[#9a9a9a]">Έλεγχος συνδέσμου...</p>}

        {validity === "invalid" && (
          <Alert variant="destructive">
            <XCircle className="h-4 w-4" />
            <AlertDescription>
              Ο σύνδεσμος έχει λήξει ή δεν είναι έγκυρος.{" "}
              <Link href="/forgot-password" className="font-bold underline">Ζήτησε νέο σύνδεσμο</Link>.
            </AlertDescription>
          </Alert>
        )}

        {validity === "valid" && (done ? (
          <Alert className="border-[#b0f90c]/40 bg-[#b0f90c]/10 text-white [&_svg]:text-[#b0f90c]">
            <Check className="h-4 w-4" />
            <AlertDescription className="text-[#d0d0d0]">Ο κωδικός άλλαξε. Μεταφορά στη σύνδεση...</AlertDescription>
          </Alert>
        ) : (
          <form onSubmit={handleSubmit} className="flex flex-col gap-4">
            {error && <Alert variant="destructive"><AlertDescription>{error}</AlertDescription></Alert>}
            <div className="flex flex-col gap-2">
              <Label htmlFor="password" className="text-[13px] font-bold">Νέος κωδικός</Label>
              <div className="relative">
                <Input
                  id="password"
                  type={showPassword ? "text" : "password"}
                  autoComplete="new-password"
                  placeholder="τουλάχιστον 8 χαρακτήρες"
                  value={password}
                  onChange={(event) => setPassword(event.target.value)}
                  required
                  className="h-[52px] rounded-xl border-[#2a2a2a] bg-[#161616] px-4 pr-12 text-white placeholder:text-[#777] focus-visible:border-[#b0f90c] focus-visible:ring-2 focus-visible:ring-[#b0f90c]/30"
                />
                <Button type="button" variant="ghost" size="icon" onClick={() => setShowPassword((current) => !current)} className="absolute right-1.5 top-1/2 -translate-y-1/2 text-[#6a6a6a] hover:bg-transparent hover:text-white" aria-label={showPassword ? "Απόκρυψη κωδικού" : "Εμφάνιση κωδικού"}>
                  {showPassword ? <EyeOff /> : <Eye />}
                </Button>
              </div>
            </div>
            <div className="flex flex-col gap-2">
              <Label htmlFor="confirmPassword" className="text-[13px] font-bold">Επιβεβαίωση κωδικού</Label>
              <Input
                id="confirmPassword"
                type={showPassword ? "text" : "password"}
                autoComplete="new-password"
                placeholder="ξαναγράψε τον κωδικό"
                value={confirmPassword}
                onChange={(event) => setConfirmPassword(event.target.value)}
                required
                className="h-[52px] rounded-xl border-[#2a2a2a] bg-[#161616] px-4 text-white placeholder:text-[#777] focus-visible:border-[#b0f90c] focus-visible:ring-2 focus-visible:ring-[#b0f90c]/30"
              />
            </div>
            <Button type="submit" variant="lime" disabled={submitting} style={{ height: "54px", borderRadius: "999px" }} className="w-full bg-[#b0f90c] font-extrabold text-[#0b0b0b] hover:bg-[#c4ff3c]">
              {submitting ? "Αποθήκευση..." : "Αλλαγή κωδικού"}
            </Button>
          </form>
        ))}

        <Link href="/login" className="mt-6 flex items-center gap-1.5 text-[13px] font-semibold text-[#9a9a9a] hover:text-white">
          <ArrowLeft className="h-3.5 w-3.5" /> Πίσω στη σύνδεση
        </Link>
      </div>
    </main>
  );
}
