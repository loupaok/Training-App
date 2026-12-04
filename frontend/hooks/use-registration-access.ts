import { useEffect, useState } from "react";
import { api } from "@/lib/api/client";

export type RegistrationAccess = {
  mode: "open" | "invite_only" | "closed";
  message: string;
};

// Public endpoint — no auth needed. The same setting the admin Marketing
// page's "Εγγραφές νέων πελατών" switch controls (/settings/registration-access).
export function useRegistrationAccess() {
  const [access, setAccess] = useState<RegistrationAccess | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    api
      .get<RegistrationAccess>("/settings/registration-access")
      .then(setAccess)
      .catch(() => setAccess(null))
      .finally(() => setLoading(false));
  }, []);

  return { access, loading, isClosed: access?.mode === "closed" };
}
