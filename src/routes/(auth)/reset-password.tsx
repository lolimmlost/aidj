import { createFileRoute, Link, useSearch } from "@tanstack/react-router";
import { LoaderCircle, ArrowLeft } from "lucide-react";
import { AuthError, AuthHeading } from "~/components/auth/auth-ui";
import { useState } from "react";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { Label } from "~/components/ui/label";

export const Route = createFileRoute("/(auth)/reset-password")({
  validateSearch: (search: Record<string, unknown>) => ({
    token: (search.token as string) || "",
  }),
  component: ResetPasswordForm,
});

function ResetPasswordForm() {
  const { token } = useSearch({ from: "/(auth)/reset-password" });
  const [isLoading, setIsLoading] = useState(false);
  const [errorMessage, setErrorMessage] = useState("");
  const [success, setSuccess] = useState(false);

  if (!token) {
    return (
      <div>
        <AuthHeading title="This link has expired">
          This password reset link is invalid or has expired. Request a new one.
        </AuthHeading>
        <Button asChild variant="outline" className="w-full">
          <Link to="/forgot-password">Request a new link</Link>
        </Button>
      </div>
    );
  }

  const handleSubmit = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (isLoading) return;

    const formData = new FormData(e.currentTarget);
    const newPassword = formData.get("password") as string;
    const confirmPassword = formData.get("confirmPassword") as string;

    if (!newPassword || !confirmPassword) return;

    if (newPassword !== confirmPassword) {
      setErrorMessage("Passwords do not match");
      return;
    }

    if (newPassword.length < 8) {
      setErrorMessage("Password must be at least 8 characters");
      return;
    }

    setIsLoading(true);
    setErrorMessage("");

    try {
      const res = await fetch("/api/auth/reset-password", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify({ newPassword, token }),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => null);
        throw new Error(
          data?.message || "Failed to reset password. The link may have expired."
        );
      }
      setSuccess(true);
    } catch (err) {
      setErrorMessage(
        err instanceof Error ? err.message : "Something went wrong"
      );
    } finally {
      setIsLoading(false);
    }
  };

  if (success) {
    return (
      <div>
        <AuthHeading title="Password changed">You can sign in with your new password now.</AuthHeading>
        <Button asChild className="w-full" size="lg">
          <Link to="/login">
            <ArrowLeft className="h-4 w-4" />
            Go to sign in
          </Link>
        </Button>
      </div>
    );
  }

  return (
    <div>
      <AuthHeading title="Set a new password">At least 8 characters.</AuthHeading>
      <form onSubmit={handleSubmit} className="space-y-4">
        <div className="space-y-1.5">
          <Label htmlFor="password">New password</Label>
          <Input id="password" name="password" type="password" autoComplete="new-password" placeholder="Min 8 characters" readOnly={isLoading} required minLength={8} />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="confirmPassword">Confirm password</Label>
          <Input id="confirmPassword" name="confirmPassword" type="password" autoComplete="new-password" placeholder="Re-enter password" readOnly={isLoading} required minLength={8} />
        </div>
        {errorMessage && <AuthError>{errorMessage}</AuthError>}
        <Button type="submit" className="w-full" size="lg" disabled={isLoading}>
          {isLoading && <LoaderCircle className="animate-spin" />}
          {isLoading ? "Saving..." : "Save new password"}
        </Button>
      </form>
    </div>
  );
}
