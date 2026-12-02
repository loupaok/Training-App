import { LoginScreen } from "@/app/(auth)/login/page";

export default async function StaffLoginPage({ params }: { params: Promise<{ access: string }> }) {
  const { access } = await params;
  return <LoginScreen staffPath={`/staff/${access}`} />;
}
