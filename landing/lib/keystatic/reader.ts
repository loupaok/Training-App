import { createReader } from "@keystatic/core/reader";
import keystaticConfig from "../../keystatic.config";

export const reader = createReader(process.cwd(), keystaticConfig);

export async function getSiteContent() {
  const [
    settings,
    branding,
    seo,
    hero,
    featuresStrip,
    coachProfile,
    platformSection,
    planSection,
    pointsSection,
    servicesIntro,
    testimonialsIntro,
    faqSection,
    finalCta,
  ] = await Promise.all([
    reader.singletons.settings.read(),
    reader.singletons.branding.read(),
    reader.singletons.seo.read(),
    reader.singletons.hero.read(),
    reader.singletons.featuresStrip.read(),
    reader.singletons.coachProfile.read(),
    reader.singletons.platformSection.read(),
    reader.singletons.planSection.read(),
    reader.singletons.pointsSection.read(),
    reader.singletons.servicesIntro.read(),
    reader.singletons.testimonialsIntro.read(),
    reader.singletons.faqSection.read(),
    reader.singletons.finalCta.read(),
  ]);

  return {
    settings,
    branding,
    seo,
    hero,
    featuresStrip,
    coachProfile,
    platformSection,
    planSection,
    pointsSection,
    servicesIntro,
    testimonialsIntro,
    faqSection,
    finalCta,
  };
}

export async function getTestimonials() {
  const slugs = await reader.collections.testimonials.list();
  const entries = await Promise.all(
    slugs.map(async (slug) => ({ slug, ...(await reader.collections.testimonials.read(slug)) }))
  );
  return entries
    .filter((entry): entry is NonNullable<typeof entry> => Boolean(entry))
    .sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
}

export async function getTermsPage() {
  return reader.singletons.termsPage.read();
}

export async function getPrivacyPage() {
  return reader.singletons.privacyPage.read();
}

export async function getCookiesPage() {
  return reader.singletons.cookiesPage.read();
}

type AppPackageFeature = { text: string };
type AppPackageOffer = { months: number; priceCents: number; features?: string[]; isActive?: boolean };
type AppPackage = {
  key: string;
  name: string;
  label?: string | null;
  sortOrder?: number;
  features?: AppPackageFeature[];
  offers?: AppPackageOffer[];
};
type AppDuration = { months: number; title?: string | null; label?: string | null; sortOrder?: number };
type AppPackageCatalog = { packages?: AppPackage[]; durations?: AppDuration[] };

export type LandingPricingPlan = {
  slug: string;
  name: string;
  badge: string;
  description: string;
  price: number;
  currency: "EUR";
  period: string;
  themeColor: string;
  isPopular: boolean;
  order: number;
  photo: null;
  features: { text: string; included: boolean }[];
};

function pricingApiBaseUrl() {
  return (process.env.APP_API_URL || process.env.NEXT_PUBLIC_API_BASE_URL || "http://localhost:5000")
    .replace(/\/+$/, "")
    .replace(/\/api$/, "");
}

/**
 * Pricing has one source of truth: the package catalog managed by the coach
 * in the app. The marketing page deliberately has no local pricing fallback,
 * so a changed price cannot silently diverge between the two products.
 */
export async function getPricingPlans(): Promise<LandingPricingPlan[]> {
  try {
    const response = await fetch(`${pricingApiBaseUrl()}/api/pricing-plans/packages`, { cache: "no-store" });
    if (!response.ok) throw new Error(`Pricing catalog request failed (${response.status})`);

    const catalog = await response.json() as AppPackageCatalog;
    const durations = [...(catalog.durations || [])].sort((a, b) => (a.sortOrder || a.months) - (b.sortOrder || b.months));
    const preferredDuration = durations.find((duration) => duration.months === 1) || durations[0];
    if (!preferredDuration) return [];

    return (catalog.packages || [])
      .map((pkg) => {
        const activeOffers = (pkg.offers || []).filter((offer) => offer.isActive !== false);
        const offer = activeOffers.find((item) => item.months === preferredDuration.months)
          || [...activeOffers].sort((a, b) => a.months - b.months)[0];
        if (!offer) return null;

        const offerFeatures = offer.features?.filter(Boolean) || [];
        const features = (offerFeatures.length ? offerFeatures : (pkg.features || []).map((feature) => feature.text))
          .map((text) => ({ text, included: true }));
        const badge = pkg.label || "";
        return {
          slug: pkg.key,
          name: pkg.name,
          badge,
          description: "",
          price: offer.priceCents / 100,
          currency: "EUR" as const,
          period: preferredDuration.months === 1 ? "μήνα" : (preferredDuration.title || `${preferredDuration.months} μήνες`),
          themeColor: "#b0f90c",
          isPopular: /δημοφιλ|popular/i.test(badge),
          order: Number(pkg.sortOrder || 0),
          photo: null,
          features,
        } satisfies LandingPricingPlan;
      })
      .filter((plan): plan is LandingPricingPlan => Boolean(plan))
      .sort((a, b) => a.order - b.order);
  } catch (error) {
    console.error("Could not load the app pricing catalog:", error);
    return [];
  }
}
