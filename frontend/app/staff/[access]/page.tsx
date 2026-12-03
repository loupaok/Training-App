import LoginScreen from "@/components/auth/login-screen";
import { notFound } from "next/navigation";

export const dynamic = "force-dynamic";

const backendOrigin = process.env.BACKEND_ORIGIN || "http://localhost:5000";

export default async function StaffLoginPage({ params }: { params: Promise<{ access: string }> }) {
  const { access } = await params;
  let isConfiguredStaffPath = false;

  try {
    const response = await fetch(`${backendOrigin}/api/auth/staff-login/${encodeURIComponent(access)}`, {
      cache: "no-store",
    });
    isConfiguredStaffPath = response.status === 204;
  } catch {
    isConfiguredStaffPath = false;
  }

  if (!isConfiguredStaffPath) notFound();
  return <LoginScreen staffPath={`/staff/${access}`} />;
}
