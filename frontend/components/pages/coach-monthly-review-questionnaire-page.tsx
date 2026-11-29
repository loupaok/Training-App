"use client";

import { ProtectedRoute } from "@/components/auth/protected-route";
import { CoachUpdateFormBuilder } from "@/components/pages/coach-update-form-builder";
import { CoachShell } from "@/components/shell/coach-shell";
import { useAuth } from "@/lib/auth/auth-context";

function MonthlyReviewQuestionnaireContent() {
  const { user, logout } = useAuth();
  return <CoachShell title="Μηνιαία ανασκόπηση" user={user} logout={logout}><main className="mx-auto max-w-[var(--container-7xl)] p-4 sm:p-6 lg:p-8"><CoachUpdateFormBuilder kind="monthly" /></main></CoachShell>;
}

export default function CoachMonthlyReviewQuestionnairePage() {
  return <ProtectedRoute allow="coach"><MonthlyReviewQuestionnaireContent /></ProtectedRoute>;
}
