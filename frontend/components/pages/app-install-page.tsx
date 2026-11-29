"use client";

import { useEffect, useState } from "react";
import { Download, MonitorSmartphone, Share, Smartphone, SquarePlus } from "lucide-react";
import { Button } from "@/components/ui/button";

type InstallPromptEvent = Event & {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: "accepted" | "dismissed" }>;
};

function isIosDevice() {
  return /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
}

export default function AppInstallPage() {
  const [installPrompt, setInstallPrompt] = useState<InstallPromptEvent | null>(null);
  const [ios, setIos] = useState(false);
  const [mobile, setMobile] = useState<boolean | null>(null);
  const [standalone, setStandalone] = useState(false);

  useEffect(() => {
    const isIos = isIosDevice();
    setIos(isIos);
    setMobile(isIos || /Android/i.test(navigator.userAgent));
    setStandalone(window.matchMedia("(display-mode: standalone)").matches || (window.navigator as Navigator & { standalone?: boolean }).standalone === true);
    const onBeforeInstall = (event: Event) => {
      event.preventDefault();
      setInstallPrompt(event as InstallPromptEvent);
    };
    window.addEventListener("beforeinstallprompt", onBeforeInstall);
    return () => window.removeEventListener("beforeinstallprompt", onBeforeInstall);
  }, []);

  const install = async () => {
    if (!installPrompt) return;
    await installPrompt.prompt();
    await installPrompt.userChoice;
    setInstallPrompt(null);
  };

  return (
    <main className="mx-auto flex min-h-[100dvh] max-w-[680px] items-center p-4 sm:p-6 lg:p-8">
        <section className="w-full overflow-hidden rounded-[28px] border border-border bg-card shadow-none">
          <div className="bg-[#0b0b0b] px-6 py-8 text-white sm:px-9">
            <span className="grid size-12 place-items-center rounded-[15px] bg-accent text-accent-foreground"><MonitorSmartphone className="size-6" /></span>
            <div className="mt-6 flex flex-wrap items-center gap-2"><p className="text-[11px] font-extrabold tracking-[1px] text-[#d4d4d4]">SP TEAM COACHING</p><span className="rounded-full border border-white/30 bg-white/10 px-2 py-1 text-[9px] font-extrabold tracking-[.7px] text-white">ΜΟΝΟ ΓΙΑ ΚΙΝΗΤΟ</span></div>
            <h1 className="mt-2 text-[30px] font-extrabold italic tracking-[-.6px] text-white">Βάλε το app στην αρχική οθόνη.</h1>
            <p className="mt-3 max-w-xl text-sm leading-6 text-[#e0e0e0]">Γρήγορη πρόσβαση στο πλάνο, τα updates και τις ειδοποιήσεις σου — σαν κανονική εφαρμογή.</p>
          </div>
          <div className="space-y-5 p-6 sm:p-9">
            {mobile === false ? (
              <div className="rounded-[18px] border border-border bg-muted/50 p-5 text-center">
                <span className="mx-auto grid size-11 place-items-center rounded-[13px] bg-card text-foreground"><Smartphone className="size-5" /></span>
                <p className="mt-3 text-[15px] font-extrabold">Άνοιξέ το από το κινητό σου</p>
                <p className="mx-auto mt-1 max-w-sm text-[13px] leading-5 text-muted-foreground">Η εγκατάσταση του SP Team app γίνεται μόνο από iPhone, iPad ή Android κινητό.</p>
              </div>
            ) : standalone ? <p className="rounded-[14px] bg-[var(--sp-lime-soft)] p-4 text-sm font-extrabold text-[#2f5200]">Το SP Team είναι ήδη εγκατεστημένο στη συσκευή σου.</p> : ios ? (
              <div className="space-y-4">
                <p className="text-sm leading-6 text-muted-foreground">Στο iPhone ή iPad η εγκατάσταση γίνεται από το Safari:</p>
                <ol className="space-y-3 text-sm font-bold">
                  <li className="flex gap-3"><span className="grid size-7 shrink-0 place-items-center rounded-full bg-foreground text-xs text-accent">1</span><span>Πάτησε το <b className="inline-flex items-center gap-1">Κοινοποίηση <Share className="size-4" /></b> στο Safari.</span></li>
                  <li className="flex gap-3"><span className="grid size-7 shrink-0 place-items-center rounded-full bg-foreground text-xs text-accent">2</span><span>Διάλεξε <b className="inline-flex items-center gap-1">Προσθήκη στην Αρχική οθόνη <SquarePlus className="size-4" /></b>.</span></li>
                  <li className="flex gap-3"><span className="grid size-7 shrink-0 place-items-center rounded-full bg-foreground text-xs text-accent">3</span><span>Πάτησε <b>Προσθήκη</b>.</span></li>
                </ol>
              </div>
            ) : installPrompt ? (
              <div className="space-y-3"><p className="text-sm leading-6 text-muted-foreground">Η εφαρμογή είναι έτοιμη για εγκατάσταση σε αυτή τη συσκευή.</p><Button onClick={() => void install()} className="h-12 rounded-full bg-accent px-6 text-[14px] font-extrabold text-accent-foreground hover:bg-accent/85"><Download className="mr-2 size-4" />Εγκατάσταση εφαρμογής</Button></div>
            ) : (
              <div className="rounded-[16px] border border-border bg-muted/40 p-4"><p className="text-sm font-extrabold">Άνοιξε το με Chrome στο κινητό σου</p><p className="mt-1 text-[13px] leading-5 text-muted-foreground">Από το μενού ⋮ διάλεξε «Εγκατάσταση εφαρμογής» ή «Προσθήκη στην αρχική οθόνη».</p></div>
            )}
          </div>
        </section>
    </main>
  );
}
