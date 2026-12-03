import {
  LayoutDashboard,
  Users,
  Dumbbell,
  BarChart3,
  Bell,
  Settings,
  MessageCircle,
  Tag,
  Palette,
  Shield,
  Home,
  Salad,
  TrendingUp,
  CreditCard,
  MessageCircleMore,
  LayoutTemplate,
  Apple,
  Pill,
  Images,
  LayoutGrid,
  HelpCircle,
  ClipboardList,
  ClipboardCheck,
  Clock,
  Target,
  ReceiptText,
  Ticket,
  FileText,
  Megaphone,
  type LucideIcon,
} from "lucide-react";

export interface CoachNavChild {
  key: string;
  label: string;
  path?: string;
  icon?: LucideIcon;
  adminOnly?: boolean;
}

export interface CoachNavSection {
  key: string;
  label: string;
  path?: string;
  icon?: LucideIcon;
  spacerBefore?: boolean;
  coachOrAdminOnly?: boolean;
  adminOnly?: boolean;
  children?: CoachNavChild[];
}

// Single source of truth for the coach/admin nav — every page used to keep its own copy of this,
// which had drifted out of sync (different ordering, wrong page marked active, AdminDashboard had
// none at all). `active` is derived from the route, not hardcoded per page.
export const coachNavSections: CoachNavSection[] = [
  { key: "dashboard", label: "Dashboard", path: "/dashboard", icon: LayoutDashboard },
  { key: "clients", label: "Πελάτες", path: "/clients", icon: Users },
  { key: "updates", label: "Updates & ανασκοπήσεις", path: "/coach/updates", icon: ClipboardList },
  { key: "messages", label: "Μηνύματα", path: "/coach/messages", icon: MessageCircleMore },
  { key: "exercises", label: "Βιβλιοθήκη Ασκήσεων", path: "/exercises", icon: Dumbbell },
  {
    key: "templates",
    label: "Πρότυπα Πλάνων",
    icon: LayoutTemplate,
    coachOrAdminOnly: true,
    children: [
      { key: "templates-training", label: "Πρότυπα Προπόνησης", path: "/coach/templates/training", icon: Dumbbell },
      { key: "templates-nutrition", label: "Πρότυπα Διατροφής", path: "/coach/templates/nutrition", icon: Salad },
      { key: "templates-supplements", label: "Πρότυπα Συμπληρωμάτων", path: "/coach/templates/supplements", icon: Pill },
    ],
  },
  { key: "foods", label: "Τρόφιμα & Συμπληρώματα", path: "/coach/foods", icon: Apple, coachOrAdminOnly: true },
  { key: "exercise-media", label: "Media", path: "/coach/media", icon: Images, coachOrAdminOnly: true },
  { key: "analytics", label: "Analytics", path: "/analytics", icon: BarChart3 },
  { key: "marketing", label: "Marketing", path: "/coach/marketing", icon: Megaphone, coachOrAdminOnly: true },
  { key: "notifications", label: "Ειδοποιήσεις", path: "/notifications", icon: Bell, spacerBefore: true },
  {
    key: "settings",
    label: "Ρυθμίσεις",
    icon: Settings,
    coachOrAdminOnly: true,
    children: [
      { key: "discord", label: "Discord", path: "/coach/discord", icon: MessageCircle },
      { key: "pricing-plans", label: "Πλάνα & Τιμές", path: "/coach/pricing", icon: Tag },
      { key: "coupons", label: "Κουπόνια", path: "/coach/coupons", icon: Ticket },
      { key: "questionnaire", label: "Ερωτηματολόγιο Εγγραφής", path: "/coach/questionnaire", icon: HelpCircle },
      { key: "update-questionnaire", label: "Ερωτηματολόγιο Update", path: "/coach/update-questionnaire", icon: ClipboardList },
      { key: "monthly-review-questionnaire", label: "Μηνιαία ανασκόπηση", path: "/coach/monthly-review-questionnaire", icon: ClipboardCheck },
      { key: "branding", label: "Branding", path: "/coach/branding", icon: Palette },
      { key: "automations", label: "Emails & Αυτοματισμοί", path: "/coach/automations", icon: Clock },
      { key: "points", label: "Πόντοι & Rewards", path: "/coach/points", icon: Target },
      { key: "receipts", label: "Αποδείξεις", path: "/coach/receipts", icon: ReceiptText, adminOnly: true },
      { key: "legal", label: "Νομικά κείμενα", path: "/coach/legal", icon: FileText, adminOnly: true },
    ],
  },
  {
    key: "management",
    label: "Διαχείριση",
    icon: Shield,
    coachOrAdminOnly: true,
    spacerBefore: true,
    children: [
      { key: "admin-panel", label: "Admin Panel", path: "/admin", adminOnly: true },
      { key: "manual-notifications", label: "Ειδοποιήσεις Manual", path: "/manual-notifications", adminOnly: true },
      { key: "pages", label: "Σελίδες", path: "/coach/pages" },
    ],
  },
];

export interface ClientNavSection {
  key: string;
  label: string;
  path?: string;
  icon?: LucideIcon;
  locked?: boolean;
  spacerBefore?: boolean;
}

export const clientNavSections: ClientNavSection[] = [
  { label: "Αρχική", path: "/client-dashboard", key: "dashboard", icon: Home },
  { label: "Πρόγραμμα", path: "/client-program", locked: true, key: "training", icon: Dumbbell },
  { label: "Διατροφή", path: "/client-nutrition", locked: true, key: "nutrition", icon: Salad },
  { label: "Progress", path: "/client-progress", locked: true, key: "progress", icon: TrendingUp },
  { label: "Πόντοι & Rewards", path: "/client-points", key: "points", icon: Target },
  { label: "Μηνύματα", path: "/client-messages", locked: true, key: "messages", icon: MessageCircleMore },
  { label: "Ειδοποιήσεις", path: "/client-notifications", key: "notifications", icon: Bell },
  { label: "Πληρωμές και Συνδρομή", path: "/client-billing", key: "billing", icon: CreditCard },
];

export function isActivePath(pathname: string, path?: string): boolean {
  if (!path) return false;
  return pathname === path || pathname.startsWith(`${path}/`);
}
