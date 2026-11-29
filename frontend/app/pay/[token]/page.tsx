import PublicPaymentPage from "@/components/pages/public-payment-page";

export default async function Page({ params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  return <PublicPaymentPage token={token} />;
}
