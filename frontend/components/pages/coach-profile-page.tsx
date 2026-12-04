"use client";

import { useEffect, useRef, useState, type ChangeEvent, type FormEvent } from "react";
import { Camera } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { ProtectedRoute } from "@/components/auth/protected-route";
import { CoachShell } from "@/components/shell/coach-shell";
import { UserAvatar } from "@/components/shared/user-avatar";
import { ChangePasswordCard } from "@/components/shared/change-password-card";
import { PushNotificationsCard } from "@/components/shared/push-notifications-card";
import { useFontSize, type FontSize } from "@/components/shell/font-size-context";
import { useAuth } from "@/lib/auth/auth-context";
import { api } from "@/lib/api/client";
import { getInitials } from "@/lib/media";
import { cropAndCompressImage } from "@/lib/image-compression";
import type { AuthUser } from "@/types/auth";

function getErrorMessage(error: unknown, fallback: string): string {
  return error instanceof Error ? error.message : fallback;
}

function CoachProfileContent() {
  const { user, logout, updateUser } = useAuth();
  const { fontSize, setFontSize } = useFontSize();
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [form, setForm] = useState({ firstName: "", lastName: "", profileTitle: "" });
  const [saving, setSaving] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [deletingPhoto, setDeletingPhoto] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");

  useEffect(() => {
    const nameParts = (user?.fullName || "").trim().split(/\s+/).filter(Boolean);
    setForm({
      firstName: nameParts[0] || "",
      lastName: nameParts.slice(1).join(" "),
      profileTitle: user?.profileTitle || "",
    });
  }, [user?.fullName, user?.profileTitle]);

  const saveProfile = async (event: FormEvent) => {
    event.preventDefault();
    setSaving(true);
    setError("");
    setMessage("");

    try {
      const fullName = [form.firstName.trim(), form.lastName.trim()].filter(Boolean).join(" ");
      const data = await api.put<{ user: AuthUser }>("/auth/profile", { ...form, fullName });
      updateUser({ ...(user as AuthUser), ...data.user });
      setMessage("Το προφίλ ενημερώθηκε.");
    } catch (err) {
      setError(getErrorMessage(err, "Δεν έγινε αποθήκευση."));
    } finally {
      setSaving(false);
    }
  };

  const uploadPhoto = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    if (!file) return;

    setUploading(true);
    setError("");
    setMessage("");

    try {
      const compressedBlob = await cropAndCompressImage(file);
      const formData = new FormData();
      formData.append("photo", compressedBlob, "profile-photo.jpg");
      const data = await api.upload<{ user: AuthUser }>("/auth/profile-photo", formData);
      updateUser({ ...(user as AuthUser), ...data.user });
      setMessage("Η φωτογραφία προφίλ ανέβηκε.");
    } catch (err) {
      setError(getErrorMessage(err, "Δεν ανέβηκε η φωτογραφία."));
    } finally {
      setUploading(false);
      event.target.value = "";
    }
  };

  const deletePhoto = async () => {
    setDeletingPhoto(true);
    setError("");
    setMessage("");

    try {
      const data = await api.delete<{ user: AuthUser }>("/auth/profile-photo");
      updateUser({ ...(user as AuthUser), ...data.user, profilePhoto: undefined });
      setMessage("Η φωτογραφία προφίλ διαγράφηκε.");
    } catch (err) {
      setError(getErrorMessage(err, "Δεν διαγράφηκε η φωτογραφία."));
    } finally {
      setDeletingPhoto(false);
    }
  };

  return (
    <CoachShell title="Προφίλ" user={user} logout={logout}>
      <div className="mb-6">
        <h1 className="text-3xl font-bold dark:text-slate-50">Το προφίλ μου</h1>
        <p className="mt-2 text-sm font-semibold text-slate-500 dark:text-slate-400">
          Διαχειρίσου τα προσωπικά σου στοιχεία και τη φωτογραφία προφίλ.
        </p>
      </div>

      {error && (
        <div className="mb-5 rounded-lg border border-red-200 bg-red-50 px-5 py-4 text-sm font-bold text-red-700 dark:border-red-900 dark:bg-red-950/50 dark:text-red-200">
          {error}
        </div>
      )}
      {message && (
        <div className="mb-5 rounded-lg border border-green-200 bg-green-50 px-5 py-4 text-sm font-bold text-green-700 dark:border-emerald-900 dark:bg-emerald-950/50 dark:text-emerald-200">
          {message}
        </div>
      )}

      <div className="grid gap-6 lg:grid-cols-[280px_1fr]">
        <Card>
          <CardContent className="flex flex-col items-center gap-4 p-6 text-center">
            <UserAvatar
              initials={getInitials(user?.fullName || user?.email)}
              tone="bg-primary"
              size="h-24 w-24"
              photoUrl={user?.profilePhoto}
            />
            <div>
              <div className="font-bold">{user?.fullName}</div>
              <div className="text-sm text-slate-500 dark:text-slate-400">{user?.email}</div>
            </div>
            <div className="flex flex-wrap justify-center gap-2">
              <Button
                type="button"
                variant="outline"
                onClick={() => fileInputRef.current?.click()}
                disabled={uploading || Boolean(user?.profilePhoto)}
                title={user?.profilePhoto ? "Διάγραψε πρώτα την τρέχουσα φωτογραφία" : undefined}
              >
                <Camera className="h-4 w-4" />
                {uploading ? "Ανέβασμα..." : "Ανέβασμα φωτογραφίας"}
              </Button>
              {user?.profilePhoto && (
                <Button type="button" variant="outline" className="text-red-600 hover:bg-red-50 dark:hover:bg-red-950/30" onClick={() => void deletePhoto()} disabled={deletingPhoto}>
                  {deletingPhoto ? "Διαγραφή..." : "Διαγραφή"}
                </Button>
              )}
            </div>
            {user?.profilePhoto && (
              <p className="text-xs text-slate-500 dark:text-slate-400">Για να βάλεις άλλη φωτογραφία, διάγραψε πρώτα την τρέχουσα.</p>
            )}
            <input ref={fileInputRef} type="file" accept="image/*" onChange={uploadPhoto} className="hidden" />
          </CardContent>
        </Card>

        <div className="space-y-6">
          <Card>
            <CardHeader>
              <CardTitle>Προσωπικά στοιχεία</CardTitle>
            </CardHeader>
            <CardContent>
              <form onSubmit={saveProfile} className="space-y-4">
                <div className="grid gap-4 sm:grid-cols-2">
                  <div className="space-y-2">
                    <Label htmlFor="firstName">Όνομα</Label>
                    <Input
                      id="firstName"
                      value={form.firstName}
                      onChange={(event) => setForm((current) => ({ ...current, firstName: event.target.value }))}
                      required
                    />
                  </div>
                  <div className="space-y-2">
                    <Label htmlFor="lastName">Επώνυμο</Label>
                    <Input
                      id="lastName"
                      value={form.lastName}
                      onChange={(event) => setForm((current) => ({ ...current, lastName: event.target.value }))}
                      required
                    />
                  </div>
                </div>
                <div className="space-y-2">
                  <Label htmlFor="email">Email</Label>
                  <Input id="email" value={user?.email || ""} disabled />
                </div>
                <div className="space-y-2">
                  <Label htmlFor="profileTitle">Τίτλος</Label>
                  <Input
                    id="profileTitle"
                    value={form.profileTitle}
                    onChange={(event) => setForm((current) => ({ ...current, profileTitle: event.target.value }))}
                    placeholder="π.χ. Head Coach"
                  />
                </div>
                <Button type="submit" disabled={saving}>
                  {saving ? "Αποθήκευση..." : "Αποθήκευση"}
                </Button>
              </form>
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle>Εμφάνιση</CardTitle>
              <CardDescription>Προτίμηση μεγέθους γραμματοσειράς για το περιεχόμενο του λογαριασμού.</CardDescription>
            </CardHeader>
            <CardContent>
              <ToggleGroup
                value={[fontSize]}
                onValueChange={(value) => value[0] && setFontSize(value[0] as FontSize)}
              >
                <ToggleGroupItem value="small">Μικρό</ToggleGroupItem>
                <ToggleGroupItem value="medium">Κανονικό</ToggleGroupItem>
                <ToggleGroupItem value="large">Μεγάλο</ToggleGroupItem>
              </ToggleGroup>
            </CardContent>
          </Card>

          <PushNotificationsCard />

          <ChangePasswordCard />
        </div>
      </div>
    </CoachShell>
  );
}

export default function CoachProfilePage() {
  return (
    <ProtectedRoute>
      <CoachProfileContent />
    </ProtectedRoute>
  );
}
