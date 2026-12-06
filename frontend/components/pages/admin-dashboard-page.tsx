"use client";

import { useEffect, useMemo, useState, type FormEvent, type ReactNode } from "react";
import { CoachShell } from "@/components/shell/coach-shell";
import { ProtectedRoute } from "@/components/auth/protected-route";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Label } from "@/components/ui/label";
import { Card, CardLabel, CardValue } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Checkbox } from "@/components/ui/checkbox";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogFooter } from "@/components/ui/dialog";
import { Trash2, Undo2 } from "lucide-react";
import { useAuth } from "@/lib/auth/auth-context";
import { api } from "@/lib/api/client";

interface AdminUser {
  id: number | string;
  full_name?: string;
  email?: string;
  role: string;
  is_active?: boolean;
  specializations?: string;
  permissions?: string[];
  [key: string]: unknown;
}

interface TrashedAdminUser extends AdminUser {
  deleted_at?: string;
  deleted_by_name?: string;
}

interface AdminStats {
  admins?: number;
  moderators?: number;
  coaches?: number;
  totalTeamMembers?: number;
  [key: string]: unknown;
}

interface AdminForm {
  firstName: string;
  lastName: string;
  email: string;
  password: string;
  role: string;
  specializations: string;
  permissions: string[];
}

interface StaffLoginSettings {
  slug: string;
  path: string;
}

interface RegistrationAccessSettings {
  mode: "open" | "invite_only" | "closed";
  message: string;
  inviteEmails: string[];
}

interface MaintenanceSettings {
  enabled: boolean;
  message: string;
  mode: "strict" | "clients_allowed";
}

const roleOptions = [
  { value: "admin", label: "Admin", description: "Πλήρης πρόσβαση σε όλη την πλατφόρμα." },
  { value: "moderator", label: "Moderator", description: "Βλέπει πελάτες και updates. Παίρνει έξτρα πρόσβαση μόνο όταν τη χρειάζεται." },
  { value: "coach", label: "Coach", description: "Διαχειρίζεται πελάτες, προγράμματα, updates και καθημερινή επικοινωνία." },
];

const emptyForm: AdminForm = {
  firstName: "",
  lastName: "",
  email: "",
  password: "",
  role: "moderator",
  specializations: "",
  permissions: [],
};

const permissionOptions = [
  { value: "messages", label: "Μηνύματα", description: "Προβολή και απάντηση σε συνομιλίες πελατών." },
  { value: "view_payments", label: "Πληρωμές", description: "Προβολή ιστορικού πληρωμών πελατών." },
  { value: "approve_payments", label: "Εγκρίσεις πληρωμών", description: "Έγκριση ή απόρριψη τραπεζικών πληρωμών." },
  { value: "send_announcements", label: "Ανακοινώσεις", description: "Αποστολή ανακοινώσεων σε πελάτες ή coaches." },
];

function AdminDashboardContent() {
  const { user, logout } = useAuth();
  const [users, setUsers] = useState<AdminUser[]>([]);
  const [stats, setStats] = useState<AdminStats | null>(null);
  const [showAddUser, setShowAddUser] = useState(false);
  const [formData, setFormData] = useState<AdminForm>(emptyForm);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const [roleFilter, setRoleFilter] = useState("all");
  const [resetTarget, setResetTarget] = useState<AdminUser | null>(null);
  const [resetPassword, setResetPassword] = useState("");
  const [resetConfirm, setResetConfirm] = useState("");
  const [resetSaving, setResetSaving] = useState(false);
  const [resetError, setResetError] = useState("");
  const [permissionTarget, setPermissionTarget] = useState<AdminUser | null>(null);
  const [permissionDraft, setPermissionDraft] = useState<string[]>([]);
  const [trashedUsers, setTrashedUsers] = useState<TrashedAdminUser[]>([]);
  const [showTrash, setShowTrash] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<AdminUser | null>(null);
  const [permanentTarget, setPermanentTarget] = useState<TrashedAdminUser | null>(null);
  const [staffLogin, setStaffLogin] = useState<StaffLoginSettings | null>(null);
  const [staffLoginSlug, setStaffLoginSlug] = useState("");
  const [staffLoginSaving, setStaffLoginSaving] = useState(false);
  const [registrationAccess, setRegistrationAccess] = useState<RegistrationAccessSettings | null>(null);
  const [registrationAccessSaving, setRegistrationAccessSaving] = useState(false);
  const [maintenance, setMaintenance] = useState<MaintenanceSettings | null>(null);
  const [maintenanceSaving, setMaintenanceSaving] = useState(false);

  useEffect(() => {
    fetchData();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const fetchData = async () => {
    try {
      setLoading(true);
      const [usersData, statsData, staffLoginData, registrationAccessData, maintenanceData] = await Promise.all([api.get<AdminUser[]>("/admin/users"), api.get<AdminStats>("/admin/stats"), api.get<StaffLoginSettings>("/settings/staff-login"), api.get<RegistrationAccessSettings>("/settings/registration-access"), api.get<MaintenanceSettings>("/settings/maintenance")]);
      setUsers(usersData);
      setStats(statsData);
      setStaffLogin(staffLoginData);
      setStaffLoginSlug(staffLoginData.slug);
      setRegistrationAccess(registrationAccessData);
      setMaintenance(maintenanceData);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Δεν φορτώθηκαν οι χρήστες.");
    } finally {
      setLoading(false);
    }
  };

  const saveRegistrationAccess = async () => {
    if (!registrationAccess) return;
    setError("");
    setMessage("");
    setRegistrationAccessSaving(true);
    try {
      const saved = await api.put<RegistrationAccessSettings>("/settings/registration-access", { ...registrationAccess, inviteEmails: registrationAccess.inviteEmails.join("\n") });
      setRegistrationAccess(saved);
      setMessage("Οι ρυθμίσεις νέων εγγραφών αποθηκεύτηκαν.");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Δεν αποθηκεύτηκαν οι ρυθμίσεις νέων εγγραφών.");
    } finally {
      setRegistrationAccessSaving(false);
    }
  };

  const saveMaintenance = async () => {
    if (!maintenance) return;
    setError("");
    setMessage("");
    setMaintenanceSaving(true);
    try {
      const saved = await api.put<MaintenanceSettings>("/settings/maintenance", maintenance);
      setMaintenance(saved);
      setMessage(saved.enabled ? "Η λειτουργία συντήρησης είναι ενεργή." : "Η λειτουργία συντήρησης απενεργοποιήθηκε.");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Δεν αποθηκεύτηκαν οι ρυθμίσεις συντήρησης.");
    } finally {
      setMaintenanceSaving(false);
    }
  };

  const saveStaffLogin = async () => {
    setError("");
    setMessage("");
    setStaffLoginSaving(true);
    try {
      const saved = await api.put<StaffLoginSettings>("/settings/staff-login", { slug: staffLoginSlug });
      setStaffLogin(saved);
      setStaffLoginSlug(saved.slug);
      setMessage("Το ιδιωτικό login προσωπικού αποθηκεύτηκε.");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Δεν αποθηκεύτηκε το ιδιωτικό login προσωπικού.");
    } finally {
      setStaffLoginSaving(false);
    }
  };

  const filteredUsers = useMemo(() => {
    if (roleFilter === "all") return users;
    return users.filter((row) => row.role === roleFilter);
  }, [roleFilter, users]);

  const loadTrash = async () => {
    try {
      setTrashedUsers(await api.get<TrashedAdminUser[]>("/admin/users/trash"));
    } catch (err) {
      setError(err instanceof Error ? err.message : "Δεν φορτώθηκε ο κάδος χρηστών.");
    }
  };

  const moveToTrash = async () => {
    if (!deleteTarget) return;
    try {
      await api.delete(`/admin/users/${deleteTarget.id}`);
      setDeleteTarget(null);
      setMessage("Ο χρήστης μεταφέρθηκε στον Κάδο.");
      await Promise.all([fetchData(), loadTrash()]);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Δεν έγινε διαγραφή χρήστη.");
    }
  };

  const restoreUser = async (targetUser: TrashedAdminUser) => {
    try {
      await api.put(`/admin/users/${targetUser.id}/restore`);
      setMessage("Ο χρήστης επαναφέρθηκε.");
      await Promise.all([fetchData(), loadTrash()]);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Δεν έγινε επαναφορά χρήστη.");
    }
  };

  const permanentlyDeleteUser = async () => {
    if (!permanentTarget) return;
    try {
      await api.delete(`/admin/users/${permanentTarget.id}/permanent`);
      setPermanentTarget(null);
      setMessage("Ο χρήστης διαγράφηκε οριστικά.");
      await loadTrash();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Δεν έγινε οριστική διαγραφή χρήστη.");
    }
  };

  const handleAddUser = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setError("");
    setMessage("");

    try {
      const fullName = [formData.firstName.trim(), formData.lastName.trim()].filter(Boolean).join(" ");
      await api.post("/admin/users", {
        fullName,
        email: formData.email,
        password: formData.password,
        role: formData.role,
        specializations: formData.specializations,
        permissions: formData.permissions,
      });

      setMessage("Ο χρήστης δημιουργήθηκε.");
      setFormData(emptyForm);
      setShowAddUser(false);
      fetchData();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Δεν έγινε δημιουργία.");
    }
  };

  const updateUser = async (targetUser: AdminUser, changes: Record<string, unknown>) => {
    setError("");
    setMessage("");

    try {
      await api.put(`/admin/users/${targetUser.id}`, changes);
      setMessage("Ο χρήστης ενημερώθηκε.");
      fetchData();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Δεν έγινε ενημέρωση.");
    }
  };

  const openResetDialog = (targetUser: AdminUser) => {
    setResetTarget(targetUser);
    setResetPassword("");
    setResetConfirm("");
    setResetError("");
  };

  const openPermissionsDialog = (targetUser: AdminUser) => {
    setPermissionTarget(targetUser);
    setPermissionDraft(targetUser.permissions || []);
  };

  const togglePermission = (permission: string, checked: boolean) => {
    setPermissionDraft((current) => checked ? [...new Set([...current, permission])] : current.filter((item) => item !== permission));
  };

  const savePermissions = async () => {
    if (!permissionTarget) return;
    await updateUser(permissionTarget, { permissions: permissionDraft });
    setPermissionTarget(null);
  };

  const submitResetPassword = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!resetTarget) return;
    setResetError("");

    if (resetPassword.length < 6) {
      setResetError("Ο κωδικός πρέπει να έχει τουλάχιστον 6 χαρακτήρες.");
      return;
    }
    if (resetPassword !== resetConfirm) {
      setResetError("Οι κωδικοί δεν ταιριάζουν.");
      return;
    }

    setResetSaving(true);
    try {
      await api.put(`/admin/users/${resetTarget.id}/reset-password`, { newPassword: resetPassword });
      setMessage(`Ο κωδικός για τον χρήστη ${resetTarget.full_name || resetTarget.email} άλλαξε.`);
      setResetTarget(null);
    } catch (err) {
      setResetError(err instanceof Error ? err.message : "Δεν έγινε αλλαγή κωδικού.");
    } finally {
      setResetSaving(false);
    }
  };

  if (user?.role !== "admin") {
    return (
      <div className="flex min-h-screen items-center justify-center bg-slate-50 dark:bg-slate-950">
        <div className="rounded-lg border border-slate-200 bg-white p-8 text-center shadow-sm dark:border-slate-800 dark:bg-slate-900">
          <h1 className="text-2xl font-bold text-red-600">Access Denied</h1>
          <p className="mt-2 text-slate-600 dark:text-slate-400">Δεν έχεις δικαίωμα πρόσβασης σε αυτή τη σελίδα.</p>
        </div>
      </div>
    );
  }

  return (
    <CoachShell title="Admin Panel" user={user} logout={logout}>
      {error && <Alert tone="red">{error}</Alert>}
      {message && <Alert tone="green">{message}</Alert>}

      {stats && (
        <div className="mb-8 grid grid-cols-1 gap-4 md:grid-cols-4">
          <StatCard title="Admins" value={stats.admins || 0} />
          <StatCard title="Moderators" value={stats.moderators || 0} />
          <StatCard title="Coaches" value={stats.coaches || 0} />
          <StatCard title="Σύνολο Ομάδας" value={stats.totalTeamMembers || 0} />
        </div>
      )}

      <section className="mb-8 rounded-[20px] border border-border bg-card p-5 shadow-none sm:p-6">
        <div className="flex flex-col gap-5 lg:flex-row lg:items-end lg:justify-between">
          <div className="max-w-2xl">
            <p className="text-[11px] font-extrabold tracking-[1px] text-muted-foreground">ΑΣΦΑΛΕΙΑ ΠΡΟΣΩΠΙΚΟΥ</p>
            <h2 className="mt-1 text-xl font-extrabold">Ιδιωτικό login για την ομάδα</h2>
            <p className="mt-2 text-sm leading-6 text-muted-foreground">Admin, Coach και Moderator συνδέονται μόνο από αυτό το URL. Το κανονικό login πελατών τους απορρίπτει.</p>
          </div>
          <div className="flex w-full flex-col gap-2 sm:max-w-xl sm:flex-row">
            <div className="flex h-11 min-w-0 flex-1 items-center rounded-xl border border-input bg-muted/40 px-3 text-sm font-bold text-muted-foreground">
              <span className="shrink-0">/staff/</span>
              <Input aria-label="Ιδιωτικό URL προσωπικού" minLength={3} maxLength={80} placeholder="π.χ. ομάδα-2026" value={staffLoginSlug} onChange={(event) => setStaffLoginSlug(event.target.value)} className="h-auto min-w-0 border-0 bg-transparent p-0 font-mono text-foreground shadow-none focus-visible:ring-0" />
            </div>
            <Button type="button" onClick={() => void saveStaffLogin()} disabled={staffLoginSaving || !staffLoginSlug.trim()} className="h-11 rounded-full bg-foreground px-5 font-extrabold text-background hover:bg-foreground/90">
              {staffLoginSaving ? "Αποθήκευση…" : "Αποθήκευση"}
            </Button>
          </div>
        </div>
        {staffLogin && <p className="mt-4 text-xs text-muted-foreground">Ιδιωτική διεύθυνση: <span className="font-mono font-bold text-foreground">{staffLogin.path}</span> · Μπορείς να γράψεις δικό σου όνομα ή να επικολλήσεις πλήρες <span className="font-mono">/staff/…</span>. Δεν εμφανίζεται σε μενού ή αναζήτηση.</p>}
      </section>

      {maintenance && <section className="mb-8 rounded-[20px] border border-border bg-card p-5 shadow-none sm:p-6">
        <div className="flex flex-col gap-5 lg:flex-row lg:items-start lg:justify-between">
          <div className="max-w-2xl">
            <p className="text-[11px] font-extrabold tracking-[1px] text-muted-foreground">ΛΕΙΤΟΥΡΓΙΑ ΣΥΝΤΗΡΗΣΗΣ</p>
            <h2 className="mt-1 text-xl font-extrabold">Συντήρηση</h2>
            <p className="mt-2 text-sm leading-6 text-muted-foreground">Όταν είναι ενεργή, κάθε άλλος επισκέπτης βλέπει μόνο τη σελίδα coming-soon. Η ομάδα (admin, coach, moderator) μπαίνει πάντα κανονικά από το ιδιωτικό login προσωπικού από πάνω.</p>
          </div>
          <div className="flex items-center gap-3">
            <span className="text-sm font-bold">{maintenance.enabled ? "Ενεργή" : "Ανενεργή"}</span>
            <Checkbox checked={maintenance.enabled} onCheckedChange={(checked) => setMaintenance((current) => current ? { ...current, enabled: Boolean(checked) } : current)} />
          </div>
        </div>
        <div className="mt-5 flex flex-col gap-5 lg:flex-row lg:items-start lg:justify-between">
          <div className="max-w-2xl">
            <Label>Πελάτες</Label>
            <p className="mt-1 text-sm leading-6 text-muted-foreground">
              {maintenance.mode === "clients_allowed"
                ? "Όσοι πελάτες έχουν ήδη λογαριασμό μπαίνουν κανονικά από το login. Νέες εγγραφές ελέγχονται ξεχωριστά από την ΠΡΟΣΒΑΣΗ ΠΕΛΑΤΩΝ παρακάτω, όπως πάντα."
                : "Κανένας πελάτης δεν μπαίνει, χωρίς εξαιρέσεις — ούτε για login, ούτε για εγγραφή."}
            </p>
          </div>
          <Select items={[{ value: "strict", label: "Κανένας πελάτης" }, { value: "clients_allowed", label: "Πελάτες με λογαριασμό" }]} value={maintenance.mode} onValueChange={(value) => value && setMaintenance((current) => current ? { ...current, mode: value as MaintenanceSettings["mode"] } : current)}>
            <SelectTrigger className="h-11 w-full font-extrabold lg:w-[230px]"><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="strict">Κανένας πελάτης</SelectItem>
              <SelectItem value="clients_allowed">Πελάτες με λογαριασμό</SelectItem>
            </SelectContent>
          </Select>
        </div>
        <div className="mt-5 max-w-3xl">
          <Label htmlFor="maintenance-message">Μήνυμα στη σελίδα coming-soon (προαιρετικό)</Label>
          <Textarea id="maintenance-message" value={maintenance.message} onChange={(event) => setMaintenance((current) => current ? { ...current, message: event.target.value } : current)} className="mt-2 min-h-24 resize-y" />
        </div>
        <div className="mt-5">
          <Button type="button" onClick={() => void saveMaintenance()} disabled={maintenanceSaving} className="h-11 rounded-full bg-foreground px-5 font-extrabold text-background hover:bg-foreground/90">{maintenanceSaving ? "Αποθήκευση…" : "Αποθήκευση"}</Button>
        </div>
      </section>}

      {registrationAccess && <section className="mb-8 rounded-[20px] border border-border bg-card p-5 shadow-none sm:p-6">
        <div className="flex flex-col gap-5 lg:flex-row lg:items-start lg:justify-between">
          <div className="max-w-2xl">
            <p className="text-[11px] font-extrabold tracking-[1px] text-muted-foreground">ΠΡΟΣΒΑΣΗ ΠΕΛΑΤΩΝ</p>
            <h2 className="mt-1 text-xl font-extrabold">Νέες εγγραφές</h2>
            <p className="mt-2 text-sm leading-6 text-muted-foreground">Οι υπάρχοντες πελάτες μπαίνουν πάντα κανονικά. Η επιλογή ελέγχει μόνο τη δημιουργία νέου λογαριασμού από το δημόσιο register.</p>
          </div>
          <Select items={[{ value: "open", label: "Ανοιχτές εγγραφές" }, { value: "invite_only", label: "Μόνο με πρόσκληση" }, { value: "closed", label: "Κλειστές εγγραφές" }]} value={registrationAccess.mode} onValueChange={(value) => value && setRegistrationAccess((current) => current ? { ...current, mode: value as RegistrationAccessSettings["mode"] } : current)}>
            <SelectTrigger className="h-11 w-full font-extrabold lg:w-[230px]"><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="open">Ανοιχτές εγγραφές</SelectItem>
              <SelectItem value="invite_only">Μόνο με πρόσκληση</SelectItem>
              <SelectItem value="closed">Κλειστές εγγραφές</SelectItem>
            </SelectContent>
          </Select>
        </div>
        {registrationAccess.mode !== "open" && <div className="mt-5 max-w-3xl">
          <Label htmlFor="registration-closed-message">Μήνυμα στη σελίδα εγγραφής</Label>
          <Textarea id="registration-closed-message" value={registrationAccess.message} onChange={(event) => setRegistrationAccess((current) => current ? { ...current, message: event.target.value } : current)} className="mt-2 min-h-24 resize-y" />
        </div>}
        {registrationAccess.mode === "invite_only" && <div className="mt-5 max-w-3xl">
          <Label htmlFor="registration-invite-emails">Emails με πρόσκληση</Label>
          <Textarea id="registration-invite-emails" value={registrationAccess.inviteEmails.join("\n")} onChange={(event) => setRegistrationAccess((current) => current ? { ...current, inviteEmails: event.target.value.split(/[\s,;]+/).filter(Boolean) } : current)} placeholder="name@example.com&#10;another@example.com" className="mt-2 min-h-28 resize-y font-mono text-sm" />
          <p className="mt-2 text-xs text-muted-foreground">Ένα email ανά γραμμή. Μόνο αυτά τα emails θα μπορούν να υποβάλουν την εγγραφή.</p>
        </div>}
        <div className="mt-5 flex flex-wrap items-center gap-3">
          <Button type="button" onClick={() => void saveRegistrationAccess()} disabled={registrationAccessSaving} className="h-11 rounded-full bg-foreground px-5 font-extrabold text-background hover:bg-foreground/90">{registrationAccessSaving ? "Αποθήκευση…" : "Αποθήκευση"}</Button>
          <p className="text-xs text-muted-foreground">Στο «Μόνο με πρόσκληση» δημιουργείς εσύ τον πελάτη και του δίνεις πρόσβαση. Στις «Κλειστές» εμφανίζεται το μήνυμά σου.</p>
        </div>
      </section>}

      <section className="mb-8 rounded-lg border border-slate-200 bg-white shadow-sm dark:border-slate-800 dark:bg-slate-900">
        <div className="flex items-center justify-between border-b border-slate-200 p-6 dark:border-slate-800">
          <div>
            <h2 className="text-xl font-bold">Προσθήκη ατόμου</h2>
            <p className="mt-1 text-sm text-slate-500 dark:text-slate-400">Ο διαχειριστής ορίζει από εδώ μόνο την εσωτερική ομάδα. Οι πελάτες μπαίνουν από τη σελίδα Πελάτες.</p>
          </div>
          <Button onClick={() => setShowAddUser((value) => !value)} className="px-5 py-3 font-bold">
            {showAddUser ? "Κλείσιμο" : "Προσθήκη Χρήστη"}
          </Button>
        </div>

        {showAddUser && (
          <form onSubmit={handleAddUser} className="grid grid-cols-1 gap-4 bg-slate-50 p-6 md:grid-cols-2 dark:bg-slate-800">
            <FormField label="Όνομα">
              <Input value={formData.firstName} onChange={(event) => setFormData({ ...formData, firstName: event.target.value })} required />
            </FormField>
            <FormField label="Επώνυμο">
              <Input value={formData.lastName} onChange={(event) => setFormData({ ...formData, lastName: event.target.value })} required />
            </FormField>
            <FormField label="Email">
              <Input type="email" value={formData.email} onChange={(event) => setFormData({ ...formData, email: event.target.value })} required />
            </FormField>
            <FormField label="Password">
              <Input
                type="password"
                autoComplete="new-password"
                value={formData.password}
                onChange={(event) => setFormData({ ...formData, password: event.target.value })}
                required
              />
            </FormField>
            <FormField label="Ρόλος">
              <Select items={roleOptions} value={formData.role} onValueChange={(value) => value && setFormData({ ...formData, role: value })}>
                <SelectTrigger className="h-11 w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {roleOptions.map((role) => (
                    <SelectItem key={role.value} value={role.value}>
                      {role.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </FormField>
            <FormField label="Specializations / σημείωση">
              <Input value={formData.specializations} onChange={(event) => setFormData({ ...formData, specializations: event.target.value })} />
            </FormField>
            {formData.role !== "admin" && <div className="rounded-lg border border-slate-200 bg-white p-4 md:col-span-2 dark:border-slate-700 dark:bg-slate-900">
              <p className="font-semibold">Επιπλέον δικαιώματα</p>
              <p className="mt-1 text-sm text-slate-500 dark:text-slate-400">Προαιρετικά. Ο Admin έχει πάντα πλήρη πρόσβαση.</p>
              <div className="mt-4 grid gap-3 md:grid-cols-2">
                {permissionOptions.map((permission) => (
                  <label key={permission.value} className="flex cursor-pointer items-start gap-3 rounded-md border border-slate-200 p-3 hover:bg-slate-50 dark:border-slate-700 dark:hover:bg-slate-800">
                    <Checkbox
                      checked={formData.permissions.includes(permission.value)}
                      onCheckedChange={(checked) => setFormData((current) => ({
                        ...current,
                        permissions: checked ? [...new Set([...current.permissions, permission.value])] : current.permissions.filter((item) => item !== permission.value),
                      }))}
                    />
                    <span><span className="block text-sm font-medium">{permission.label}</span><span className="block text-xs text-slate-500 dark:text-slate-400">{permission.description}</span></span>
                  </label>
                ))}
              </div>
            </div>}
            <div className="md:col-span-2">
              <Button type="submit" className="bg-slate-950 px-5 py-3 font-bold text-white hover:bg-slate-800">
                Δημιουργία Χρήστη
              </Button>
            </div>
          </form>
        )}
      </section>

      <section className="mb-8 grid grid-cols-1 gap-4 md:grid-cols-4">
        {roleOptions.map((role) => (
          <div key={role.value} className="rounded-lg border border-slate-200 bg-white p-5 shadow-sm dark:border-slate-800 dark:bg-slate-900">
            <div className="text-lg font-bold">{role.label}</div>
            <p className="mt-2 text-sm leading-6 text-slate-500 dark:text-slate-400">{role.description}</p>
          </div>
        ))}
      </section>

      <section className="rounded-lg border border-slate-200 bg-white shadow-sm dark:border-slate-800 dark:bg-slate-900">
        <div className="flex items-center justify-between border-b border-slate-200 p-6 dark:border-slate-800">
          <h2 className="text-xl font-bold">Όλοι οι χρήστες</h2>
          <div className="flex items-center gap-2">
          <Button variant="outline" onClick={() => { setShowTrash((current) => !current); if (!showTrash) void loadTrash(); }}>
            <Trash2 className="mr-2 h-4 w-4" /> Κάδος
          </Button>
          <Select
            items={[{ value: "all", label: "Όλοι οι χρήστες" }, ...roleOptions]}
            value={roleFilter}
            onValueChange={(value) => value && setRoleFilter(value)}
          >
            <SelectTrigger className="h-11 font-semibold">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">Όλοι οι χρήστες</SelectItem>
              {roleOptions.map((role) => (
                <SelectItem key={role.value} value={role.value}>
                  {role.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          </div>
        </div>

        <Table>
          <TableHeader className="bg-slate-50 dark:bg-slate-800">
            <TableRow>
              <TableHead className="px-5 py-4">Όνομα</TableHead>
              <TableHead className="px-5 py-4">Email</TableHead>
              <TableHead className="px-5 py-4">Ρόλος</TableHead>
              <TableHead className="px-5 py-4">Status</TableHead>
              <TableHead className="px-5 py-4">Specializations</TableHead>
              <TableHead className="px-5 py-4">Ενέργειες</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {loading && (
              <TableRow>
                <TableCell colSpan={6} className="px-5 py-8 text-center font-semibold text-slate-500 dark:text-slate-400">
                  Φόρτωση...
                </TableCell>
              </TableRow>
            )}
            {!loading &&
              filteredUsers.map((row) => (
                <TableRow key={row.id}>
                  <TableCell className="px-5 py-4 font-bold">{row.full_name}</TableCell>
                  <TableCell className="px-5 py-4 text-slate-600 dark:text-slate-400">{row.email}</TableCell>
                  <TableCell className="px-5 py-4">
                    <Select items={roleOptions} value={row.role} onValueChange={(value) => value && updateUser(row, { role: value })}>
                      <SelectTrigger className="h-10 font-bold">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {roleOptions.map((role) => (
                          <SelectItem key={role.value} value={role.value}>
                            {role.label}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </TableCell>
                  <TableCell className="px-5 py-4">
                    <Badge className={row.is_active ? "bg-green-50 text-green-700 dark:bg-green-500/10 dark:text-green-400" : "bg-red-50 text-red-700 dark:bg-red-500/10 dark:text-red-400"}>
                      {row.is_active ? "Active" : "Inactive"}
                    </Badge>
                  </TableCell>
                  <TableCell className="px-5 py-4 text-slate-600 dark:text-slate-400">{row.specializations || "-"}</TableCell>
                  <TableCell className="px-5 py-4">
                    <div className="flex flex-wrap gap-2">
                      <Button
                        variant="outline"
                        className="font-bold text-slate-700 hover:border-red-200 hover:text-red-600 dark:text-slate-200"
                        onClick={() => updateUser(row, { isActive: !row.is_active })}
                      >
                        {row.is_active ? "Deactivate" : "Activate"}
                      </Button>
                      <Button variant="outline" className="font-bold text-slate-700 dark:text-slate-200" onClick={() => openResetDialog(row)}>
                        Reset Password
                      </Button>
                      <Button variant="outline" className="font-bold text-destructive hover:border-destructive hover:bg-destructive hover:text-white" onClick={() => setDeleteTarget(row)} disabled={row.id === user?.id}>
                        <Trash2 className="mr-2 h-4 w-4" /> Διαγραφή
                      </Button>
                      {row.role !== "admin" && (
                        <Button variant="outline" className="font-bold text-slate-700 dark:text-slate-200" onClick={() => openPermissionsDialog(row)}>
                          Πρόσβαση
                        </Button>
                      )}
                    </div>
                  </TableCell>
                </TableRow>
              ))}
            {!loading && filteredUsers.length === 0 && (
              <TableRow>
                <TableCell colSpan={6} className="px-5 py-8 text-center font-semibold text-slate-500 dark:text-slate-400">
                  Δεν βρέθηκαν χρήστες.
                </TableCell>
              </TableRow>
            )}
          </TableBody>
        </Table>
      </section>

      {showTrash && (
        <section className="mt-6 overflow-x-auto rounded-lg border border-slate-200 bg-white shadow-sm dark:border-slate-800 dark:bg-slate-900">
          <div className="flex items-center justify-between border-b p-5"><div><h2 className="text-lg font-bold">Κάδος χρηστών</h2><p className="text-sm text-muted-foreground">Επαναφορά ή οριστική διαγραφή χρηστών.</p></div><Badge variant="secondary">{trashedUsers.length}</Badge></div>
          <Table>
            <TableHeader><TableRow><TableHead>Χρήστης</TableHead><TableHead>Ρόλος</TableHead><TableHead>Διαγράφηκε</TableHead><TableHead>Από</TableHead><TableHead className="text-right">Ενέργειες</TableHead></TableRow></TableHeader>
            <TableBody>
              {trashedUsers.map((row) => <TableRow key={row.id}><TableCell><p className="font-medium">{row.full_name || "-"}</p><p className="text-sm text-muted-foreground">{row.email}</p></TableCell><TableCell><Badge variant="outline">{roleOptions.find((role) => role.value === row.role)?.label || row.role}</Badge></TableCell><TableCell>{row.deleted_at ? new Intl.DateTimeFormat("el-GR", { dateStyle: "medium", timeStyle: "short" }).format(new Date(row.deleted_at)) : "-"}</TableCell><TableCell>{row.deleted_by_name || "-"}</TableCell><TableCell><div className="flex justify-end gap-2"><Button size="sm" variant="outline" onClick={() => void restoreUser(row)}><Undo2 className="mr-2 h-4 w-4" />Επαναφορά</Button><Button size="sm" variant="outline" className="text-destructive" onClick={() => setPermanentTarget(row)}><Trash2 className="mr-2 h-4 w-4" />Μόνιμη διαγραφή</Button></div></TableCell></TableRow>)}
              {!trashedUsers.length && <TableRow><TableCell colSpan={5} className="py-12 text-center text-muted-foreground">Ο κάδος είναι άδειος.</TableCell></TableRow>}
            </TableBody>
          </Table>
        </section>
      )}

      <Dialog open={Boolean(deleteTarget)} onOpenChange={(open) => !open && setDeleteTarget(null)}>
        <DialogContent className="sm:max-w-md"><DialogHeader><DialogTitle>Μεταφορά στον Κάδο;</DialogTitle><DialogDescription>Ο χρήστης {deleteTarget?.full_name || deleteTarget?.email} θα απενεργοποιηθεί και θα μπορεί να επαναφερθεί από τον Κάδο.</DialogDescription></DialogHeader><DialogFooter><Button variant="outline" onClick={() => setDeleteTarget(null)}>Ακύρωση</Button><Button variant="destructive" onClick={() => void moveToTrash()}>Μεταφορά στον Κάδο</Button></DialogFooter></DialogContent>
      </Dialog>

      <Dialog open={Boolean(permanentTarget)} onOpenChange={(open) => !open && setPermanentTarget(null)}>
        <DialogContent className="sm:max-w-md"><DialogHeader><DialogTitle>Οριστική διαγραφή;</DialogTitle><DialogDescription>Αυτή η ενέργεια δεν αναιρείται. Ο χρήστης και τα δεδομένα του θα διαγραφούν οριστικά.</DialogDescription></DialogHeader><DialogFooter><Button variant="outline" onClick={() => setPermanentTarget(null)}>Ακύρωση</Button><Button variant="destructive" onClick={() => void permanentlyDeleteUser()}>Μόνιμη διαγραφή</Button></DialogFooter></DialogContent>
      </Dialog>

      <Dialog open={Boolean(resetTarget)} onOpenChange={(open) => !open && setResetTarget(null)}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>Επαναφορά Κωδικού</DialogTitle>
            <DialogDescription>
              Ορίζεις νέο κωδικό για τον χρήστη {resetTarget?.full_name || resetTarget?.email}. Δεν απαιτείται ο τρέχων κωδικός.
            </DialogDescription>
          </DialogHeader>
          <form onSubmit={submitResetPassword} className="space-y-4">
            {resetError && (
              <div className="rounded-md border border-red-200 bg-red-50 px-4 py-3 text-sm font-bold text-red-700 dark:border-red-900 dark:bg-red-950/50 dark:text-red-200">
                {resetError}
              </div>
            )}
            <FormField label="Νέος κωδικός">
              <Input
                type="password"
                autoComplete="new-password"
                value={resetPassword}
                onChange={(event) => setResetPassword(event.target.value)}
                minLength={6}
                required
              />
            </FormField>
            <FormField label="Επιβεβαίωση νέου κωδικού">
              <Input
                type="password"
                autoComplete="new-password"
                value={resetConfirm}
                onChange={(event) => setResetConfirm(event.target.value)}
                minLength={6}
                required
              />
            </FormField>
            <DialogFooter>
              <Button type="submit" disabled={resetSaving}>
                {resetSaving ? "Αποθήκευση..." : "Αλλαγή Κωδικού"}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
      <Dialog open={Boolean(permissionTarget)} onOpenChange={(open) => !open && setPermissionTarget(null)}>
        <DialogContent className="sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>Δικαιώματα πρόσβασης</DialogTitle>
            <DialogDescription>Επιπλέον πρόσβαση για τον χρήστη {permissionTarget?.full_name || permissionTarget?.email}.</DialogDescription>
          </DialogHeader>
          <div className="space-y-3">
            {permissionOptions.map((permission) => (
              <label key={permission.value} className="flex cursor-pointer items-start gap-3 rounded-lg border p-3 hover:bg-muted/50">
                <Checkbox checked={permissionDraft.includes(permission.value)} onCheckedChange={(checked) => togglePermission(permission.value, Boolean(checked))} />
                <span><span className="block text-sm font-medium">{permission.label}</span><span className="block text-xs text-muted-foreground">{permission.description}</span></span>
              </label>
            ))}
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setPermissionTarget(null)}>Ακύρωση</Button>
            <Button onClick={() => void savePermissions()}>Αποθήκευση</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </CoachShell>
  );
}

function Alert({ children, tone }: { children: ReactNode; tone: "red" | "green" }) {
  const className =
    tone === "red"
      ? "border-red-200 bg-red-50 text-red-700 dark:border-red-500/20 dark:bg-red-500/10 dark:text-red-400"
      : "border-green-200 bg-green-50 text-green-700 dark:border-green-500/20 dark:bg-green-500/10 dark:text-green-400";
  return <div className={`mb-5 rounded-lg border px-5 py-4 text-sm font-bold ${className}`}>{children}</div>;
}

function StatCard({ title, value }: { title: string; value: number }) {
  return (
    <Card variant="stat" className="p-5">
      <CardLabel>{title}</CardLabel>
      <CardValue className="mt-2 text-3xl">{value}</CardValue>
    </Card>
  );
}

function FormField({ label, children }: { label: string; children: ReactNode }) {
  return (
    <Label className="flex flex-col items-start gap-2 text-sm font-bold text-slate-700 dark:text-slate-200">
      {label}
      {children}
    </Label>
  );
}

export default function AdminDashboardPage() {
  return (
    <ProtectedRoute>
      <AdminDashboardContent />
    </ProtectedRoute>
  );
}
