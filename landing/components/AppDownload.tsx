"use client";

import { useEffect, useState } from "react";
import { ArrowRight } from "./icons";

export function AppDownload({ appUrl }: { appUrl: string }) {
  const [ios, setIos] = useState(false);

  useEffect(() => {
    setIos(/iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1));
  }, []);

  return (
    <section id="app" className="bg-[#f8f8f5] py-16 sm:py-24">
      <div className="container-x">
        <div className="overflow-hidden rounded-[28px] bg-[#0b0b0b] p-6 text-white sm:p-10 lg:flex lg:items-center lg:justify-between lg:gap-12">
          <div className="max-w-2xl"><span className="grid size-11 place-items-center rounded-[13px] bg-lime text-[22px] text-[#0b0b0b]">⌄</span><p className="mt-5 text-eyebrow uppercase text-lime">SP TEAM APP</p><h2 className="mt-3 text-3xl font-extrabold italic tracking-[-.7px] sm:text-4xl">Το coaching σου, πάντα μαζί σου.</h2><p className="mt-3 text-base leading-7 text-white/65">Βάλε την εφαρμογή στην αρχική οθόνη για άμεση πρόσβαση σε πρόγραμμα, διατροφή, updates και ειδοποιήσεις.</p></div>
          <div className="mt-7 shrink-0 lg:mt-0"><a href={`${appUrl.replace(/\/$/, "")}/install`} className="btn-primary w-full bg-lime text-[#0b0b0b] sm:w-auto">{ios ? "Οδηγίες για iPhone" : "Εγκατάσταση app"}<ArrowRight className="size-5" /></a><p className="mt-3 text-center text-xs text-white/55">iPhone, iPad, Android και desktop</p></div>
        </div>
      </div>
    </section>
  );
}
