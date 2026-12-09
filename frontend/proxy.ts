import { NextResponse, type NextRequest } from "next/server";

const BACKEND_ORIGIN = process.env.BACKEND_ORIGIN || "http://localhost:5000";

// Paths that must always stay reachable, even while maintenance mode is on:
// - /staff/* is the private staff login portal (otherwise an admin could never
//   log back in to turn maintenance mode off again).
// - /_next, /api and the maintenance assets themselves are infrastructure.
//   The backend enforces maintenance on /api itself.
// - anything with a file extension is a static public/ asset (favicon,
//   robots.txt, manifest, …).
const ALWAYS_ALLOWED = [/^\/staff(\/|$)/, /^\/_next\//, /^\/api(\/|$)/, /^\/maintenance(\/|$)/];

// Only reachable in 'clients_allowed' mode: lets a client who already has an
// account sign in, and lets a new visitor reach the registration form —
// whether that registration actually succeeds is still entirely up to
// ΠΡΟΣΒΑΣΗ ΠΕΛΑΤΩΝ (registration-access-settings), unrelated to this gate.
const CLIENT_LOGIN_PATHS = [/^\/login(\/|$)/, /^\/register(\/|$)/, /^\/forgot-password(\/|$)/, /^\/reset-password(\/|$)/];

const HAS_EXTENSION = /\.[a-zA-Z0-9]+$/;

type MaintenanceStatus = { enabled: boolean; mode: "strict" | "clients_allowed" };

let statusCache: { status: MaintenanceStatus; expiresAt: number } | null = null;

async function getMaintenanceStatus(): Promise<MaintenanceStatus> {
  if (statusCache && statusCache.expiresAt > Date.now()) return statusCache.status;
  try {
    const response = await fetch(`${BACKEND_ORIGIN}/api/settings/maintenance`, { cache: "no-store" });
    const data = response.ok ? await response.json() : null;
    const status: MaintenanceStatus = {
      enabled: data?.enabled === true,
      mode: data?.mode === "clients_allowed" ? "clients_allowed" : "strict",
    };
    statusCache = { status, expiresAt: Date.now() + 5000 };
    return status;
  } catch {
    // Fail open: a backend hiccup must never brick the whole site.
    return { enabled: false, mode: "strict" };
  }
}

// The backend decides from the visitor's own session cookies. Asked only
// while maintenance is on, so normal traffic pays nothing for it.
async function isVisitorAllowed(request: NextRequest): Promise<boolean> {
  const cookie = request.headers.get("cookie");
  if (!cookie) return false;
  try {
    const response = await fetch(`${BACKEND_ORIGIN}/api/settings/maintenance/access`, {
      cache: "no-store",
      headers: { cookie },
    });
    return response.ok && (await response.json())?.allowed === true;
  } catch {
    return false;
  }
}

export async function proxy(request: NextRequest) {
  const { pathname } = request.nextUrl;

  if (pathname === "/favicon.ico" || HAS_EXTENSION.test(pathname) || ALWAYS_ALLOWED.some((pattern) => pattern.test(pathname))) {
    return NextResponse.next();
  }

  const { enabled, mode } = await getMaintenanceStatus();
  if (!enabled) {
    return NextResponse.next();
  }

  if (mode === "clients_allowed" && CLIENT_LOGIN_PATHS.some((pattern) => pattern.test(pathname))) {
    return NextResponse.next();
  }

  if (await isVisitorAllowed(request)) {
    return NextResponse.next();
  }

  return NextResponse.rewrite(new URL("/maintenance/index.html", request.url));
}

export const config = {
  matcher: "/:path*",
};
