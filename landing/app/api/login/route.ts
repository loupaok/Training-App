import { NextResponse } from "next/server";
import { SESSION_COOKIE, createSessionToken } from "@/lib/auth";

function getApiBaseUrl() {
  return (process.env.APP_API_URL || process.env.NEXT_PUBLIC_API_BASE_URL || "http://localhost:5000")
    .replace(/\/+$/, "")
    .replace(/\/api$/, "");
}

export async function POST(request: Request) {
  const secret = process.env.ADMIN_SESSION_SECRET;
  if (!secret) {
    return NextResponse.json({ error: "Το login δεν έχει ρυθμιστεί στον server." }, { status: 500 });
  }

  let email = "";
  let password = "";
  try {
    const body = await request.json();
    email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
    password = typeof body.password === "string" ? body.password : "";
  } catch {
    return NextResponse.json({ error: "Μη έγκυρο αίτημα." }, { status: 400 });
  }

  if (!email || !password) {
    return NextResponse.json({ error: "Συμπλήρωσε email και κωδικό." }, { status: 400 });
  }

  try {
    const authResponse = await fetch(`${getApiBaseUrl()}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        email,
        password,
        remember: false,
        staffPortal: true,
        staffPath: process.env.STAFF_LOGIN_PATH || "login",
      }),
      cache: "no-store",
    });

    if (!authResponse.ok) {
      return NextResponse.json({ error: "Λάθος στοιχεία σύνδεσης. Προσπάθησε ξανά." }, { status: 401 });
    }
  } catch (error) {
    console.error("Landing staff login verification failed:", error);
    return NextResponse.json({ error: "Η υπηρεσία σύνδεσης δεν είναι διαθέσιμη. Προσπάθησε ξανά." }, { status: 503 });
  }

  const token = await createSessionToken(secret);
  const response = NextResponse.json({ ok: true });
  response.cookies.set(SESSION_COOKIE, token, {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    path: "/",
    maxAge: 60 * 60 * 24 * 7,
  });
  return response;
}
