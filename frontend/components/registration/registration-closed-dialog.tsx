"use client";

import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription } from "@/components/ui/dialog";
import { Sheet, SheetContent, SheetHeader, SheetTitle, SheetDescription } from "@/components/ui/sheet";
import { useIsMobile } from "@/hooks/use-mobile";
import { WaitlistForm } from "./waitlist-form";

const TITLE = "Οι εγγραφές είναι κλειστές";
const DEFAULT_MESSAGE = "Αυτή τη στιγμή δεν δεχόμαστε νέους πελάτες. Άφησε τα στοιχεία σου και θα σε ειδοποιήσουμε πρώτο μόλις ανοίξουν.";

export function RegistrationClosedDialog({
  open,
  onOpenChange,
  message,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  message?: string;
}) {
  const isMobile = useIsMobile();

  if (isMobile) {
    return (
      <Sheet open={open} onOpenChange={onOpenChange}>
        <SheetContent side="bottom" className="max-h-[90vh] overflow-y-auto px-5 pb-6 pt-5">
          <SheetHeader className="px-0 text-left">
            <SheetTitle className="text-[20px] font-extrabold">{TITLE}</SheetTitle>
            <SheetDescription className="text-[13px] leading-5">{message || DEFAULT_MESSAGE}</SheetDescription>
          </SheetHeader>
          <div className="mt-4">
            <WaitlistForm onSuccess={() => undefined} />
          </div>
        </SheetContent>
      </Sheet>
    );
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-[480px] rounded-[24px] p-[26px]">
        <DialogHeader>
          <DialogTitle className="text-[20px] font-extrabold">{TITLE}</DialogTitle>
          <DialogDescription className="text-[13px] leading-5">{message || DEFAULT_MESSAGE}</DialogDescription>
        </DialogHeader>
        <WaitlistForm onSuccess={() => undefined} />
      </DialogContent>
    </Dialog>
  );
}
