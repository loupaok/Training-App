import { NextResponse, type NextRequest } from "next/server";
import { SESSION_COOKIE, verifySessionToken } from "@/lib/auth";
import { reader } from "@/lib/keystatic/reader";

// Same backend the client app already talks to — one "Συντήρηση" switch in
// its admin panel gates both sites together (business-wide maintenance).
const BACKEND_API_BASE = process.env.NEXT_PUBLIC_API_BASE_URL || "http://localhost:5000/api";

// Keystatic's own login must always stay reachable, maintenance mode or not
// — otherwise nobody could ever get back in to turn it off again.
const ALWAYS_ALLOWED = [/^\/login(\/|$)/, /^\/api\/login(\/|$)/, /^\/api\/logout(\/|$)/, /^\/_next\//, /^\/maintenance(\/|$)/];
const HAS_EXTENSION = /\.[a-zA-Z0-9]+$/;

let maintenanceCache: { enabled: boolean; expiresAt: number } | null = null;

async function isBusinessWideMaintenanceEnabled(): Promise<boolean> {
  if (maintenanceCache && maintenanceCache.expiresAt > Date.now()) return maintenanceCache.enabled;
  try {
    const response = await fetch(`${BACKEND_API_BASE}/settings/maintenance`, { cache: "no-store" });
    const enabled = response.ok && (await response.json())?.enabled === true;
    maintenanceCache = { enabled, expiresAt: Date.now() + 5000 };
    return enabled;
  } catch {
    // Fail open: a backend hiccup must never brick the whole site.
    return false;
  }
}

// This site's own switch — set from its own /keystatic dashboard, a plain
// local file under content/, with no dependency on the app's backend/DB.
async function isLandingOnlyMaintenanceEnabled(): Promise<boolean> {
  try {
    const settings = await reader.singletons.maintenance.read();
    return settings?.enabled === true;
  } catch {
    return false;
  }
}

async function isMaintenanceEnabled(): Promise<boolean> {
  const [businessWide, landingOnly] = await Promise.all([
    isBusinessWideMaintenanceEnabled(),
    isLandingOnlyMaintenanceEnabled(),
  ]);
  return businessWide || landingOnly;
}

export async function proxy(request: NextRequest) {
  const { pathname } = request.nextUrl;
  const secret = process.env.ADMIN_SESSION_SECRET;
  const token = request.cookies.get(SESSION_COOKIE)?.value;
  const authenticated = secret ? await verifySessionToken(token, secret) : false;

  // Keystatic's own gate: unrelated to maintenance mode, protects the CMS.
  if (pathname.startsWith("/keystatic") || pathname.startsWith("/api/keystatic")) {
    if (authenticated) return NextResponse.next();
    if (pathname.startsWith("/api/keystatic")) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }
    const loginUrl = new URL("/login", request.url);
    loginUrl.searchParams.set("from", pathname);
    return NextResponse.redirect(loginUrl);
  }

  if (pathname === "/favicon.ico" || HAS_EXTENSION.test(pathname) || ALWAYS_ALLOWED.some((pattern) => pattern.test(pathname))) {
    return NextResponse.next();
  }

  // An authenticated keystatic admin is this site's only "staff" — same role
  // the staff portal plays for maintenance mode on the client app.
  if (authenticated) return NextResponse.next();

  if (!(await isMaintenanceEnabled())) {
    return NextResponse.next();
  }

  return NextResponse.rewrite(new URL("/maintenance/index.html", request.url));
}

export const config = {
  matcher: "/:path*",
};
