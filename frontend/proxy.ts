import { NextResponse, type NextRequest } from "next/server";

const BACKEND_ORIGIN = process.env.BACKEND_ORIGIN || "http://localhost:5000";
const BYPASS_COOKIE = "mx_bypass";

// Paths that must always stay reachable, even while maintenance mode is on:
// - /staff/* is the private staff login portal (otherwise an admin could never
//   log back in to turn maintenance mode off again).
// - /_next, /api and the maintenance assets themselves are infrastructure.
// - anything with a file extension is a static public/ asset (favicon,
//   robots.txt, manifest, …).
const ALWAYS_ALLOWED = [/^\/staff(\/|$)/, /^\/_next\//, /^\/api(\/|$)/, /^\/maintenance(\/|$)/];
const HAS_EXTENSION = /\.[a-zA-Z0-9]+$/;

let statusCache: { enabled: boolean; expiresAt: number } | null = null;

async function isMaintenanceEnabled(): Promise<boolean> {
  if (statusCache && statusCache.expiresAt > Date.now()) return statusCache.enabled;
  try {
    const response = await fetch(`${BACKEND_ORIGIN}/api/settings/maintenance`, { cache: "no-store" });
    const enabled = response.ok && (await response.json())?.enabled === true;
    statusCache = { enabled, expiresAt: Date.now() + 5000 };
    return enabled;
  } catch {
    // Fail open: a backend hiccup must never brick the whole site.
    return false;
  }
}

export async function proxy(request: NextRequest) {
  const { pathname } = request.nextUrl;

  if (pathname === "/favicon.ico" || HAS_EXTENSION.test(pathname) || ALWAYS_ALLOWED.some((pattern) => pattern.test(pathname))) {
    return NextResponse.next();
  }

  if (request.cookies.get(BYPASS_COOKIE)?.value === "1") {
    return NextResponse.next();
  }

  if (!(await isMaintenanceEnabled())) {
    return NextResponse.next();
  }

  return NextResponse.rewrite(new URL("/maintenance/index.html", request.url));
}

export const config = {
  matcher: "/:path*",
};
