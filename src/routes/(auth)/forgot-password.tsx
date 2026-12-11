import { createFileRoute, Link } from "@tanstack/react-router";
import { LoaderCircle, ArrowLeft } from "lucide-react";
import { AuthError, AuthHeading } from "~/components/auth/auth-ui";
import { useState } from "react";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { Label } from "~/components/ui/label";

export const Route = createFileRoute("/(auth)/forgot-password")({
  component: ForgotPasswordForm,
});

function ForgotPasswordForm() {
  const [isLoading, setIsLoading] = useState(false);
  const [errorMessage, setErrorMessage] = useState("");
  const [success, setSuccess] = useState(false);

  const handleSubmit = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (isLoading) return;

    const formData = new FormData(e.currentTarget);
    const email = formData.get("email") as string;
    if (!email) return;

    setIsLoading(true);
    setErrorMessage("");

    try {
      // better-auth exposes POST /api/auth/request-password-reset
      const res = await fetch("/api/auth/request-password-reset", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify({
          email,
          redirectTo: "/reset-password",
        }),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => null);
        throw new Error(data?.message || "Failed to send reset email");
      }
      // Always show success to avoid email enumeration
      setSuccess(true);
    } catch (_err) {
      // Still show success to prevent email enumeration
      setSuccess(true);
    } finally {
      setIsLoading(false);
    }
  };

  if (success) {
    return (
      <div>
        <AuthHeading title="Check your email">
          If an account exists with that email, we&apos;ve sent a password reset link. Check your inbox and spam folder.
        </AuthHeading>
        <Button asChild variant="outline" className="w-full">
          <Link to="/login">
            <ArrowLeft className="h-4 w-4" />
            Back to sign in
          </Link>
        </Button>
      </div>
    );
  }

  return (
    <div>
      <AuthHeading title="Forgot your password?">Enter your email and we&apos;ll send you a link to reset it.</AuthHeading>
      <form onSubmit={handleSubmit} className="space-y-4">
        <div className="space-y-1.5">
          <Label htmlFor="email">Email</Label>
          <Input id="email" name="email" type="email" autoComplete="email" placeholder="hello@example.com" readOnly={isLoading} required />
        </div>
        {errorMessage && <AuthError>{errorMessage}</AuthError>}
        <Button type="submit" className="w-full" size="lg" disabled={isLoading}>
          {isLoading && <LoaderCircle className="animate-spin" />}
          {isLoading ? "Sending..." : "Send reset link"}
        </Button>
      </form>
      <p className="mt-6 text-center text-sm">
        <Link to="/login" className="text-muted-foreground underline underline-offset-4 hover:text-foreground">
          Back to sign in
        </Link>
      </p>
    </div>
  );
}
