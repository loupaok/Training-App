"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { CheckCircle2, Shield, Star, Users, type LucideIcon } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Separator } from "@/components/ui/separator";
import { Accordion, AccordionItem, AccordionTrigger, AccordionContent } from "@/components/ui/accordion";
import { RegistrationClosedDialog } from "@/components/registration/registration-closed-dialog";
import { useRegistrationAccess } from "@/hooks/use-registration-access";
import { api } from "@/lib/api/client";

// Public marketing page — no auth, no ProtectedRoute. Fetches the same
// pricing_plans data the coach manages at /coach/pricing.

interface PlanFeature {
  text: string;
  included: boolean;
}

interface PricingPlan {
  id: number | string;
  name: string;
  badge?: string;
  description?: string;
  price: number | string;
  currency: string;
  period: string;
  features: PlanFeature[];
  isActive: boolean;
  isPopular: boolean;
  sortOrder: number;
}

const faqs = [
  {
    question: "Πότε ξεκινά το πρόγραμμά μου;",
    answer: "Μόλις επιβεβαιωθεί η πληρωμή σου, ο coach θα επικοινωνήσει μαζί σου εντός 24 ωρών για να ξεκινήσετε.",
  },
  {
    question: "Μπορώ να αλλάξω πλάνο;",
    answer: "Ναι, μπορείς να αναβαθμίσεις ή υποβαθμίσεις το πλάνο σου οποιαδήποτε στιγμή επικοινωνώντας με τον coach σου.",
  },
  {
    question: "Πώς γίνεται η πληρωμή;",
    answer: "Με τραπεζικό έμβασμα ή κάρτα μέσω Stripe (σύντομα).",
  },
  {
    question: "Υπάρχει δέσμευση συμβολαίου;",
    answer: "Όχι, μπορείς να ακυρώσεις οποιαδήποτε στιγμή χωρίς επιπλέον χρεώσεις.",
  },
];

function formatPeriodLabel(period: string): string {
  const normalized = (period || "").toLowerCase();
  if (normalized.includes("μηνια") || normalized.includes("monthly")) return "μήνα";
  return period;
}

export default function PricingPlansPage() {
  const [plans, setPlans] = useState<PricingPlan[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [waitlistOpen, setWaitlistOpen] = useState(false);
  const { access, isClosed } = useRegistrationAccess();

  useEffect(() => {
    api
      .get<PricingPlan[]>("/pricing-plans")
      .then((rows) => setPlans(rows.filter((plan) => plan.isActive).sort((a, b) => a.sortOrder - b.sortOrder)))
      .catch(() => setError("Δεν φορτώθηκαν τα πλάνα. Δοκίμασε ξανά αργότερα."))
      .finally(() => setLoading(false));
  }, []);

  return (
    <div className="min-h-screen bg-gradient-to-b from-background to-muted/30">
      <div className="px-6 py-16 sm:py-24">
        {/* Hero */}
        <div className="text-center">
          <Badge variant="outline" className="mx-auto mb-5 h-auto w-fit gap-1.5 rounded-full px-4 py-1.5 text-sm font-bold">
            Online Personal Training
          </Badge>
          <h1 className="text-5xl font-bold tracking-tight text-slate-950 dark:text-slate-50">Ξεκίνα το Ταξίδι σου</h1>
          <p className="mx-auto mt-4 max-w-2xl text-xl text-muted-foreground">
            Εξατομικευμένη προπόνηση και διατροφή για τους στόχους σου
          </p>
        </div>

        {/* Pricing cards */}
        <div className="mx-auto mt-16 max-w-7xl">
          <h2 className="mb-12 text-center text-3xl font-bold text-slate-950 dark:text-slate-50">Επέλεξε το Πλάνο σου</h2>

          {loading && <p className="mt-8 text-center text-sm font-semibold text-slate-500 dark:text-slate-400">Φόρτωση πλάνων...</p>}
          {error && <p className="mt-8 text-center text-sm font-semibold text-red-600 dark:text-red-400">{error}</p>}

          {!loading && !error && (
            <div className="grid grid-cols-1 gap-6 md:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
              {plans.map((plan) => (
                <PlanCard key={plan.id} plan={plan} registrationClosed={isClosed} onRegistrationClosedClick={() => setWaitlistOpen(true)} />
              ))}
              {!plans.length && (
                <p className="col-span-full text-center text-sm font-semibold text-slate-500 dark:text-slate-400">
                  Δεν υπάρχουν διαθέσιμα πλάνα αυτή τη στιγμή.
                </p>
              )}
            </div>
          )}
        </div>

        {/* Trust signals */}
        <div className="mx-auto mt-20 grid max-w-4xl grid-cols-1 gap-10 sm:grid-cols-3">
          <TrustSignal icon={Shield} title="Ασφαλής Πληρωμή" subtitle="256-bit κρυπτογράφηση" />
          <TrustSignal icon={Users} title="100+ Ικανοποιημένοι Πελάτες" subtitle="Μέση απώλεια 8kg/3μήνες" />
          <TrustSignal icon={Star} title="4.9/5 Αξιολόγηση" subtitle="Από πελάτες μας" />
        </div>

        {/* FAQ */}
        <div className="mx-auto mt-20 max-w-2xl">
          <h2 className="text-center text-2xl font-bold text-slate-950 dark:text-slate-50">Συχνές Ερωτήσεις</h2>
          <Accordion className="mt-8">
            {faqs.map((faq, index) => (
              <AccordionItem key={index} value={index}>
                <AccordionTrigger className="text-base font-bold text-slate-950 dark:text-slate-50">{faq.question}</AccordionTrigger>
                <AccordionContent className="text-slate-600 dark:text-slate-400">{faq.answer}</AccordionContent>
              </AccordionItem>
            ))}
          </Accordion>
        </div>
      </div>
      <RegistrationClosedDialog open={waitlistOpen} onOpenChange={setWaitlistOpen} message={access?.message} />
    </div>
  );
}

function TrustSignal({ icon: Icon, title, subtitle }: { icon: LucideIcon; title: string; subtitle: string }) {
  return (
    <div className="flex flex-col items-center text-center">
      <div className="rounded-full bg-primary/10 p-3">
        <Icon className="h-6 w-6 text-primary" />
      </div>
      <h3 className="mt-4 font-semibold text-slate-950 dark:text-slate-50">{title}</h3>
      <p className="mt-1 text-sm text-muted-foreground">{subtitle}</p>
    </div>
  );
}

function PlanCard({
  plan,
  registrationClosed,
  onRegistrationClosedClick,
}: {
  plan: PricingPlan;
  registrationClosed: boolean;
  onRegistrationClosedClick: () => void;
}) {
  const isPopular = plan.isPopular;
  const price = Number(plan.price);

  return (
    <Card
      className={
        isPopular
          ? "relative flex h-full scale-105 flex-col rounded-2xl border-primary bg-primary p-8 text-primary-foreground shadow-xl ring-2 ring-primary ring-offset-2"
          : "relative flex h-full flex-col rounded-2xl border border-border p-8 transition-shadow hover:shadow-lg"
      }
    >
      {isPopular && (
        <Badge className="absolute -top-3 left-1/2 h-auto -translate-x-1/2 rounded-full bg-white/20 px-3 py-1 text-xs font-bold text-white hover:bg-white/20">
          ⭐ Δημοφιλές
        </Badge>
      )}

      <h3 className="text-xl font-semibold">{plan.name}</h3>
      <div className="mt-5 flex items-end gap-2">
        <span className="text-5xl font-bold">€{price.toFixed(0)}</span>
        <span className={isPopular ? "pb-1 text-sm text-white/70" : "pb-1 text-sm text-muted-foreground"}>/{formatPeriodLabel(plan.period)}</span>
      </div>

      <Separator className={isPopular ? "my-6 bg-white/20" : "my-6"} />

      <ul className="space-y-3">
        {plan.features
          .filter((feature) => feature.included)
          .map((feature, index) => (
            <li key={index} className={isPopular ? "flex items-start gap-2 text-sm text-white/90" : "flex items-start gap-2 text-sm text-slate-700 dark:text-slate-200"}>
              <CheckCircle2 className={isPopular ? "mt-0.5 h-4 w-4 shrink-0 text-white" : "mt-0.5 h-4 w-4 shrink-0 text-primary"} />
              {feature.text}
            </li>
          ))}
      </ul>

      {registrationClosed ? (
        <Button
          type="button"
          variant={isPopular ? "secondary" : "outline"}
          className={isPopular ? "mt-auto h-11 w-full bg-white font-bold text-primary hover:bg-white/90" : "mt-auto h-11 w-full font-bold"}
          onClick={onRegistrationClosedClick}
        >
          {isPopular ? "Ξεκίνα Τώρα" : "Επέλεξε Πλάνο"}
        </Button>
      ) : (
        <Button
          type="button"
          variant={isPopular ? "secondary" : "outline"}
          className={isPopular ? "mt-auto h-11 w-full bg-white font-bold text-primary hover:bg-white/90" : "mt-auto h-11 w-full font-bold"}
          nativeButton={false}
          render={<Link href={`/register?plan=${plan.id}`} />}
        >
          {isPopular ? "Ξεκίνα Τώρα" : "Επέλεξε Πλάνο"}
        </Button>
      )}
    </Card>
  );
}
