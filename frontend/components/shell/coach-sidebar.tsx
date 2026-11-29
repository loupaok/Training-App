"use client";

import { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { ChevronDown, PanelLeftClose, PanelLeftOpen } from "lucide-react";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { api } from "@/lib/api/client";
import { SidebarUserMenu } from "@/components/shell/sidebar-user-menu";
import { coachNavSections, isActivePath, type CoachNavSection } from "@/lib/nav-config";
import type { AuthUser } from "@/types/auth";

interface CoachSidebarProps {
  user: AuthUser | null;
  logout: () => Promise<void>;
  collapsed: boolean;
  onToggle: () => void;
}

type MenuSettingsResponse = { items: string[] };

// A saved custom order predates any nav item added since — naively appending
// those at the very end would bury a brand-new item (e.g. a new sibling added
// right after Updates) at the bottom of the whole sidebar. Instead, each
// missing key is slotted in next to its nearest default-order neighbor that's
// still present, so it shows up roughly where it would in a fresh menu.
function orderSections(items: string[]): CoachNavSection[] {
  const sectionsByKey = new Map(coachNavSections.map((section) => [section.key, section]));
  const defaultKeys = coachNavSections.map((section) => section.key);
  const savedSet = new Set(items);
  const inserted = new Set<string>();
  const result: CoachNavSection[] = [];

  const insertKey = (key: string) => {
    if (inserted.has(key)) return;
    const section = sectionsByKey.get(key);
    if (!section) return;
    result.push(section);
    inserted.add(key);
  };

  let defaultIndex = 0;
  for (const key of items) {
    if (!sectionsByKey.has(key)) continue;
    const keyDefaultIndex = defaultKeys.indexOf(key);
    for (let i = defaultIndex; i < keyDefaultIndex; i++) {
      if (!savedSet.has(defaultKeys[i])) insertKey(defaultKeys[i]);
    }
    insertKey(key);
    defaultIndex = Math.max(defaultIndex, keyDefaultIndex + 1);
  }
  for (let i = defaultIndex; i < defaultKeys.length; i++) insertKey(defaultKeys[i]);

  return result;
}

export function CoachSidebar({ user, logout, collapsed, onToggle }: CoachSidebarProps) {
  const pathname = usePathname();
  const canSeeCoachSettings = user?.role === "admin" || user?.role === "coach";
  const isAdmin = user?.role === "admin";
  const canUseMessages = user?.role === "admin" || user?.role === "coach" || Boolean(user?.permissions?.includes("messages"));
  const canSendAnnouncements = isAdmin || Boolean(user?.permissions?.includes("send_announcements"));
  const [menuItems, setMenuItems] = useState(() => coachNavSections.map((section) => section.key));
  const orderedSections = useMemo(() => orderSections(menuItems), [menuItems]);
  // Each expandable section (Ρυθμίσεις, Πρότυπα Πλάνων, ...) tracks its own open state,
  // starting open if the current route is one of its children.
  const [openSections, setOpenSections] = useState<Set<string>>(() => {
    const initial = new Set<string>();
    for (const section of coachNavSections) {
      if (section.children?.some((child) => isActivePath(pathname, child.path))) {
        initial.add(section.key);
      }
    }
    return initial;
  });
  const toggleSection = (key: string) => {
    setOpenSections((current) => {
      const next = new Set(current);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const [unreadUpdates, setUnreadUpdates] = useState(0);
  const [pendingMonthlyReviews, setPendingMonthlyReviews] = useState(0);
  const [unreadMessages, setUnreadMessages] = useState(0);
  useEffect(() => {
    const loadUnreadUpdates = () => api
      .get<{ totalUnread: number }>("/updates/stats")
      .then((data) => setUnreadUpdates(Number(data.totalUnread || 0)))
      .catch(() => {});
    const loadMonthlyReviewCounts = () => api
      .get<{ pending: number }>("/updates/monthly-reviews/counts")
      .then((data) => setPendingMonthlyReviews(Number(data.pending || 0)))
      .catch(() => {});

    void loadUnreadUpdates();
    void loadMonthlyReviewCounts();
    const interval = window.setInterval(() => { void loadUnreadUpdates(); void loadMonthlyReviewCounts(); }, 10000);
    window.addEventListener("coach-updates-read", loadUnreadUpdates);
    window.addEventListener("focus", loadUnreadUpdates);
    window.addEventListener("focus", loadMonthlyReviewCounts);
    return () => {
      window.clearInterval(interval);
      window.removeEventListener("coach-updates-read", loadUnreadUpdates);
      window.removeEventListener("focus", loadUnreadUpdates);
      window.removeEventListener("focus", loadMonthlyReviewCounts);
    };
  }, []);

  useEffect(() => {
    if (!canUseMessages) {
      setUnreadMessages(0);
      return;
    }
    const loadUnreadMessages = () => api
      .get<Array<{ unread_count?: number }>>("/clients/messages/inbox")
      .then((items) => setUnreadMessages(items.reduce((total, item) => total + Number(item.unread_count || 0), 0)))
      .catch(() => {});
    void loadUnreadMessages();
    const interval = window.setInterval(() => void loadUnreadMessages(), 10000);
    return () => window.clearInterval(interval);
  }, [canUseMessages]);

  useEffect(() => {
    const loadMenuOrder = () => {
      api.get<MenuSettingsResponse>("/settings/menu")
        .then((data) => setMenuItems(data.items))
        .catch(() => setMenuItems(coachNavSections.map((section) => section.key)));
    };

    loadMenuOrder();
    window.addEventListener("coach-menu-updated", loadMenuOrder);
    return () => window.removeEventListener("coach-menu-updated", loadMenuOrder);
  }, [user?.id]);

  return (
    <aside
      className={cn(
        "fixed inset-y-0 left-0 z-40 hidden flex-col border-r border-transparent bg-[var(--sp-sidebar)] text-white will-change-[width] transition-[width] duration-200 dark:border-[#232323] lg:flex",
        collapsed ? "w-16" : "w-[248px]",
      )}
    >
      <div className={cn("flex h-16 items-center border-b border-white/10 dark:border-[#232323]", collapsed ? "justify-center px-2" : "justify-between px-4")}>
        {!collapsed && (
          // eslint-disable-next-line @next/next/no-img-element
          <img src="/brand/sp-team-logo-white.svg" alt="SP Team" className="h-7 w-auto max-w-32 object-contain" />
        )}
        <Button
          variant="ghost"
          size="icon-sm"
          onClick={onToggle}
          className="text-white hover:bg-white/10 hover:text-white"
          aria-label={collapsed ? "Expand sidebar" : "Collapse sidebar"}
        >
          {collapsed ? <PanelLeftOpen className="size-4" /> : <PanelLeftClose className="size-4" />}
        </Button>
      </div>

      <nav className="flex min-h-0 flex-1 flex-col gap-1 overflow-y-auto px-3 py-4">
        {orderedSections
          .filter((section) =>
            (!section.coachOrAdminOnly || canSeeCoachSettings || (section.key === "management" && canSendAnnouncements)) &&
            (!section.adminOnly || isAdmin) &&
            (section.key !== "messages" || canUseMessages),
          )
          .map((section) => {
            const active = isActivePath(pathname, section.path);
            const Icon = section.icon;

            if (section.children) {
              if (!canSeeCoachSettings && !(section.key === "management" && canSendAnnouncements)) return null;
              const isOpen = openSections.has(section.key);
              return (
                <div key={section.key}>
                  <button
                    type="button"
                    onClick={() => toggleSection(section.key)}
                    title={collapsed ? section.label : undefined}
                    className={cn(
                      "flex h-11 w-full items-center gap-3 rounded-xl px-3 text-sm font-semibold text-[#c8c8c8] transition-colors hover:bg-[var(--sp-black-2)] hover:text-white",
                      collapsed && "justify-center px-0",
                    )}
                  >
                    {Icon && <Icon className="size-4 shrink-0" />}
                    {!collapsed && <span className="flex-1 truncate text-left">{section.label}</span>}
                    {!collapsed && (
                      <ChevronDown className={cn("size-4 shrink-0 transition-transform", isOpen && "rotate-180")} />
                    )}
                  </button>
                  {!collapsed && isOpen && (
                    <div className="ml-4 mt-1 flex flex-col gap-1 border-l border-white/10 pl-3">
                      {section.children
                        .filter((child) => !child.adminOnly || isAdmin || (child.key === "manual-notifications" && canSendAnnouncements))
                        .map((child) =>
                        child.path ? (
                          <Link
                            key={child.key}
                            href={child.path}
                            className={cn(
                              "rounded-xl px-3 py-2 text-sm font-semibold text-[#c8c8c8] hover:bg-[var(--sp-black-2)] hover:text-white",
                              isActivePath(pathname, child.path) && "bg-accent text-accent-foreground",
                            )}
                          >
                            {child.label}
                          </Link>
                        ) : (
                          <span key={child.key} className="rounded-md px-3 py-1.5 text-sm text-slate-400">
                            {child.label}
                          </span>
                        ),
                      )}
                    </div>
                  )}
                </div>
              );
            }

            return (
              <Link
                key={section.key}
                href={section.path || "#"}
                title={collapsed ? section.label : undefined}
                className={cn(
                  "flex h-11 items-center gap-3 rounded-xl px-3 text-sm font-semibold transition-colors",
                  collapsed && "justify-center px-0",
                  active ? "bg-accent text-accent-foreground" : "text-[#c8c8c8] hover:bg-[var(--sp-black-2)] hover:text-white",
                )}
              >
                {Icon && <Icon className="size-4 shrink-0" />}
                {!collapsed && <span className="flex-1 truncate">{section.label}</span>}
                {!collapsed && section.key === "updates" && (unreadUpdates + pendingMonthlyReviews) > 0 && (
                  <Badge className="h-5 min-w-5 shrink-0 justify-center rounded-full bg-accent px-1.5 text-[10px] font-bold text-accent-foreground hover:bg-accent">
                    {unreadUpdates + pendingMonthlyReviews}
                  </Badge>
                )}
                {collapsed && section.key === "updates" && (unreadUpdates + pendingMonthlyReviews) > 0 && (
                  <span className="absolute right-1 top-1 h-2.5 w-2.5 rounded-full border-2 border-[var(--sp-black)] bg-accent" aria-label={`${unreadUpdates + pendingMonthlyReviews} unread updates`} />
                )}
                {!collapsed && section.key === "messages" && unreadMessages > 0 && (
                  <Badge className="h-5 min-w-5 shrink-0 justify-center rounded-full bg-accent px-1.5 text-[10px] font-bold text-accent-foreground hover:bg-accent">
                    {unreadMessages > 99 ? "99+" : unreadMessages}
                  </Badge>
                )}
              </Link>
            );
          })}
      </nav>

      <div className="border-t border-white/10 p-3 dark:border-[#232323]">
        <SidebarUserMenu
          user={user}
          logout={logout}
          profileHref="/coach-profile"
          notificationsHref="/notifications"
          collapsed={collapsed}
        />
      </div>
    </aside>
  );
}
