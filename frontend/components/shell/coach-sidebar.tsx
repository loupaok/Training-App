"use client";

import { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { ChevronLeft, ChevronRight, PanelLeftClose, PanelLeftOpen } from "lucide-react";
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

function orderSections(items: string[]): CoachNavSection[] {
  const byKey = new Map(coachNavSections.map((section) => [section.key, section]));
  const defaultKeys = coachNavSections.map((section) => section.key);
  const saved = new Set(items);
  const inserted = new Set<string>();
  const result: CoachNavSection[] = [];
  const insert = (key: string) => {
    if (inserted.has(key)) return;
    const section = byKey.get(key);
    if (section) { result.push(section); inserted.add(key); }
  };
  let position = 0;
  for (const key of items) {
    if (!byKey.has(key)) continue;
    const defaultPosition = defaultKeys.indexOf(key);
    for (let index = position; index < defaultPosition; index += 1) if (!saved.has(defaultKeys[index])) insert(defaultKeys[index]);
    insert(key);
    position = Math.max(position, defaultPosition + 1);
  }
  for (let index = position; index < defaultKeys.length; index += 1) insert(defaultKeys[index]);
  return result;
}

export function CoachSidebar({ user, logout, collapsed, onToggle }: CoachSidebarProps) {
  const pathname = usePathname();
  const isAdmin = user?.role === "admin";
  const canSeeCoachSettings = isAdmin || user?.role === "coach";
  const canUseMessages = isAdmin || user?.role === "coach" || Boolean(user?.permissions?.includes("messages"));
  const canSendAnnouncements = isAdmin || Boolean(user?.permissions?.includes("send_announcements"));
  const [menuItems, setMenuItems] = useState(() => coachNavSections.map((section) => section.key));
  const [activeSubmenuKey, setActiveSubmenuKey] = useState<string | null>(null);
  const [unreadUpdates, setUnreadUpdates] = useState(0);
  const [pendingMonthlyReviews, setPendingMonthlyReviews] = useState(0);
  const [unreadMessages, setUnreadMessages] = useState(0);
  const orderedSections = useMemo(() => orderSections(menuItems), [menuItems]);

  useEffect(() => {
    const load = () => api.get<MenuSettingsResponse>("/settings/menu").then((data) => setMenuItems(data.items)).catch(() => setMenuItems(coachNavSections.map((section) => section.key)));
    load();
    window.addEventListener("coach-menu-updated", load);
    return () => window.removeEventListener("coach-menu-updated", load);
  }, [user?.id]);

  useEffect(() => {
    const loadUpdates = () => api.get<{ totalUnread: number }>("/updates/stats").then((data) => setUnreadUpdates(Number(data.totalUnread || 0))).catch(() => {});
    const loadReviews = () => api.get<{ pending: number }>("/updates/monthly-reviews/counts").then((data) => setPendingMonthlyReviews(Number(data.pending || 0))).catch(() => {});
    void loadUpdates(); void loadReviews();
    const interval = window.setInterval(() => { void loadUpdates(); void loadReviews(); }, 10_000);
    window.addEventListener("coach-updates-read", loadUpdates);
    return () => { window.clearInterval(interval); window.removeEventListener("coach-updates-read", loadUpdates); };
  }, []);

  useEffect(() => {
    if (!canUseMessages) { setUnreadMessages(0); return; }
    const load = () => api.get<Array<{ unread_count?: number }>>("/clients/messages/inbox").then((items) => setUnreadMessages(items.reduce((total, item) => total + Number(item.unread_count || 0), 0))).catch(() => {});
    void load();
    const interval = window.setInterval(load, 10_000);
    return () => window.clearInterval(interval);
  }, [canUseMessages]);

  const visibleSections = orderedSections.filter((section) =>
    (!section.coachOrAdminOnly || canSeeCoachSettings || (section.key === "management" && canSendAnnouncements)) &&
    (!section.adminOnly || isAdmin) &&
    (section.key !== "messages" || canUseMessages),
  );
  const activeSubmenu = visibleSections.find((section) => section.key === activeSubmenuKey && section.children);
  const openSubmenu = (section: CoachNavSection) => {
    if (collapsed) onToggle();
    setActiveSubmenuKey(section.key);
  };
  const badgeFor = (key: string) => key === "updates" ? unreadUpdates + pendingMonthlyReviews : key === "messages" ? unreadMessages : 0;

  return <aside className={cn("fixed inset-y-0 left-0 z-40 hidden flex-col border-r border-transparent bg-[var(--sp-sidebar)] text-white will-change-[width] transition-[width] duration-200 dark:border-[#232323] lg:flex", collapsed ? "w-16" : "w-[248px]")}>
    <div className={cn("flex h-16 items-center border-b border-white/10 dark:border-[#232323]", collapsed ? "justify-center px-2" : "justify-between px-4")}>
      {!collapsed && <img src="/brand/sp-team-logo-white.svg" alt="SP Team" className="h-7 w-auto max-w-32 object-contain" />}
      <Button variant="ghost" size="icon-sm" onClick={onToggle} className="text-white hover:bg-white/10 hover:text-white" aria-label={collapsed ? "Expand sidebar" : "Collapse sidebar"}>{collapsed ? <PanelLeftOpen className="size-4" /> : <PanelLeftClose className="size-4" />}</Button>
    </div>

    <nav className="min-h-0 flex-1 overflow-hidden" aria-label="Coach navigation">
      <div className={cn("flex h-full w-[200%] transition-transform duration-200 ease-out", activeSubmenu && !collapsed ? "-translate-x-1/2" : "translate-x-0")}>
        <div className="flex w-1/2 min-w-0 flex-col gap-1 overflow-y-auto px-3 py-4">
          {visibleSections.map((section) => {
            const Icon = section.icon;
            if (section.children) return <button key={section.key} type="button" onClick={() => openSubmenu(section)} title={collapsed ? section.label : undefined} className={cn("flex h-11 w-full items-center gap-3 rounded-xl px-3 text-sm font-semibold text-[#c8c8c8] transition-colors hover:bg-[var(--sp-black-2)] hover:text-white", collapsed && "justify-center px-0")}>
              {Icon && <Icon className="size-4 shrink-0" />}{!collapsed && <span className="flex-1 truncate text-left">{section.label}</span>}{!collapsed && <ChevronRight className="size-4 shrink-0" />}
            </button>;
            const count = badgeFor(section.key);
            return <Link key={section.key} href={section.path || "#"} title={collapsed ? section.label : undefined} className={cn("relative flex h-11 items-center gap-3 rounded-xl px-3 text-sm font-semibold transition-colors", collapsed && "justify-center px-0", isActivePath(pathname, section.path) ? "bg-accent text-accent-foreground" : "text-[#c8c8c8] hover:bg-[var(--sp-black-2)] hover:text-white")}>
              {Icon && <Icon className="size-4 shrink-0" />}{!collapsed && <span className="flex-1 truncate">{section.label}</span>}
              {!collapsed && count > 0 && <Badge className="h-5 min-w-5 shrink-0 justify-center rounded-full bg-accent px-1.5 text-[10px] font-bold text-accent-foreground hover:bg-accent">{count > 99 ? "99+" : count}</Badge>}
              {collapsed && count > 0 && <span className="absolute right-1 top-1 size-2.5 rounded-full border-2 border-[var(--sp-black)] bg-accent" aria-label={`${count} unread`} />}
            </Link>;
          })}
        </div>

        <div className="flex w-1/2 min-w-0 flex-col overflow-y-auto px-3 py-4">
          {activeSubmenu && <>
            <button type="button" onClick={() => setActiveSubmenuKey(null)} className="mb-3 flex h-10 w-full items-center gap-2 rounded-xl px-3 text-left text-sm font-extrabold text-white hover:bg-[var(--sp-black-2)]"><ChevronLeft className="size-4" />Πίσω</button>
            <p className="px-3 pb-2 text-[11px] font-extrabold tracking-[.9px] text-[#9a9a9a]">{activeSubmenu.label}</p>
            <div className="flex flex-col gap-1">
              {activeSubmenu.children?.filter((child) => !child.adminOnly || isAdmin || (child.key === "manual-notifications" && canSendAnnouncements)).map((child) => {
                const ChildIcon = child.icon;
                return child.path ? <Link key={child.key} href={child.path} onClick={() => setActiveSubmenuKey(null)} className={cn("flex min-h-11 items-center gap-3 rounded-xl px-3 py-2 text-sm font-semibold text-[#c8c8c8] hover:bg-[var(--sp-black-2)] hover:text-white", isActivePath(pathname, child.path) && "bg-accent text-accent-foreground")}>
                  {ChildIcon && <ChildIcon className="size-4 shrink-0" />}<span className="min-w-0 flex-1">{child.label}</span>
                </Link> : <span key={child.key} className="rounded-xl px-3 py-2 text-sm text-[#9a9a9a]">{child.label}</span>;
              })}
            </div>
          </>}
        </div>
      </div>
    </nav>

    <div className="border-t border-white/10 p-3 dark:border-[#232323]"><SidebarUserMenu user={user} logout={logout} profileHref="/coach-profile" notificationsHref="/notifications" collapsed={collapsed} /></div>
  </aside>;
}
