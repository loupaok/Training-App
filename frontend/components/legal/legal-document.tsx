"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { AppCopyright } from "@/components/shared/app-copyright";
import { api } from "@/lib/api/client";

type LegalKey = "privacy" | "terms";
type LegalDocumentData = { key: LegalKey; title: string; content: string; updatedAt: string | null };

export function LegalDocument({ type }: { type: LegalKey }) {
  const fallbackTitle = type === "privacy" ? "Πολιτική Απορρήτου" : "Όροι Χρήσης";
  const [document, setDocument] = useState<LegalDocumentData | null>(null);
  const [error, setError] = useState(false);

  useEffect(() => {
    api.get<LegalDocumentData>(`/settings/legal/${type}`).then(setDocument).catch(() => setError(true));
  }, [type]);

  const updatedAt = document?.updatedAt
    ? new Intl.DateTimeFormat("el-GR", { dateStyle: "long" }).format(new Date(document.updatedAt))
    : null;

  return (
    <main className="min-h-screen bg-muted/30 px-4 py-10 sm:px-6 lg:py-16">
      <article className="mx-auto max-w-3xl rounded-[20px] border border-border bg-card p-6 shadow-none sm:p-10">
        <Link href="/register" className="text-sm font-extrabold text-primary hover:underline">Επιστροφή στην εγγραφή</Link>
        <h1 className="mt-6 text-3xl font-extrabold tracking-[-.4px]">{document?.title || fallbackTitle}</h1>
        {updatedAt && <p className="mt-2 text-sm text-muted-foreground">Τελευταία ενημέρωση: {updatedAt}</p>}
        {document ? <div className="mt-8 text-sm leading-7 text-muted-foreground [&_a]:font-bold [&_a]:text-primary [&_a]:underline [&_h2]:mt-7 [&_h2]:text-xl [&_h2]:font-extrabold [&_h3]:mt-6 [&_h3]:text-lg [&_h3]:font-extrabold [&_ol]:my-4 [&_ol]:list-decimal [&_ol]:pl-6 [&_p]:my-4 [&_ul]:my-4 [&_ul]:list-disc [&_ul]:pl-6" dangerouslySetInnerHTML={{ __html: document.content }} /> : <p className="mt-8 text-sm text-muted-foreground">{error ? "Δεν ήταν δυνατή η φόρτωση του κειμένου." : "Φόρτωση..."}</p>}
        <footer className="mt-10 border-t border-border pt-6"><AppCopyright className="text-xs text-muted-foreground" /></footer>
      </article>
    </main>
  );
}
