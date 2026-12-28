import { useQueryClient } from "@tanstack/react-query";
import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { LoaderCircle } from "lucide-react";
import { useState } from "react";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { Label } from "~/components/ui/label";
import { AuthError, AuthHeading, SocialSignIn } from "~/components/auth/auth-ui";
import authClient from "~/lib/auth/auth-client";
import { authQueryOptions } from "~/lib/auth/queries";

export const Route = createFileRoute("/(auth)/signup")({
  // `?email=`: from an invite, which is only for that address.
  validateSearch: (search: Record<string, unknown>): { email?: string } =>
    typeof search.email === "string" ? { email: search.email } : {},
  component: SignupForm,
});

function SignupForm() {
  const { redirectUrl } = Route.useRouteContext();
  const { email: invited } = Route.useSearch();
  const queryClient = useQueryClient();
  const navigate = useNavigate();

  const [isLoading, setIsLoading] = useState(false);
  const [errorMessage, setErrorMessage] = useState("");

  const handleSubmit = (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (isLoading) return;

    const formData = new FormData(e.currentTarget);
    const name = formData.get("name") as string;
    const email = formData.get("email") as string;
    const password = formData.get("password") as string;
    const confirmPassword = formData.get("confirm_password") as string;

    if (!name || !email || !password || !confirmPassword) return;

    if (password !== confirmPassword) {
      setErrorMessage("Passwords do not match");
      return;
    }

    setIsLoading(true);
    setErrorMessage("");

    authClient.signUp.email(
      {
        name,
        email,
        password,
        callbackURL: redirectUrl,
      },
      {
        onError: (ctx) => {
          setErrorMessage(ctx.error.message);
          setIsLoading(false);
        },
        onSuccess: () => {
          queryClient.removeQueries({ queryKey: authQueryOptions().queryKey });
          navigate({ href: redirectUrl }); // may carry ?search from the original link (#341)
        },
      },
    );
  };

  return (
    <div>
      <AuthHeading title="Create your account">Sign up to start mixing your library.</AuthHeading>
      <form method="post" onSubmit={handleSubmit} className="space-y-4">
        <div className="space-y-1.5">
          <Label htmlFor="name">Name</Label>
          <Input id="name" name="name" type="text" autoComplete="name" placeholder="Your name" readOnly={isLoading} required />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="email">Email</Label>
          <Input id="email" name="email" type="email" autoComplete="email" placeholder="hello@example.com" defaultValue={invited} readOnly={isLoading} required />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="password">Password</Label>
          <Input id="password" name="password" type="password" autoComplete="new-password" placeholder="Password" readOnly={isLoading} required />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="confirm_password">Confirm password</Label>
          <Input id="confirm_password" name="confirm_password" type="password" autoComplete="new-password" placeholder="Confirm password" readOnly={isLoading} required />
        </div>
        {errorMessage && <AuthError>{errorMessage}</AuthError>}
        <Button type="submit" className="w-full" size="lg" disabled={isLoading}>
          {isLoading && <LoaderCircle className="animate-spin" />}
          {isLoading ? "Signing up..." : "Sign up"}
        </Button>
      </form>

      <SocialSignIn
        redirectUrl={redirectUrl}
        disabled={isLoading}
        divider="Or sign up with"
        onStart={() => {
          setIsLoading(true);
          setErrorMessage("");
        }}
        onError={(message) => {
          setIsLoading(false);
          setErrorMessage(message);
        }}
      />

      <p className="mt-6 text-center text-sm text-muted-foreground">
        Already have an account?{" "}
        <Link to="/login" search={true} className="font-medium text-primary underline underline-offset-4 transition-colors hover:text-primary/80">
          Sign in
        </Link>
      </p>
    </div>
  );
}
