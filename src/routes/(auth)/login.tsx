import { createFileRoute, Link, useRouter } from "@tanstack/react-router";
import { useQueryClient } from "@tanstack/react-query";
import { LoaderCircle, Eye, EyeOff } from "lucide-react";
import { useState } from "react";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { Label } from "~/components/ui/label";
import { AuthError, AuthHeading, SocialSignIn } from "~/components/auth/auth-ui";
import { DemoGuestSignIn } from "~/components/demo/DemoGuestSignIn";
import authClient from "~/lib/auth/auth-client";
import { withRedirectParam } from "~/lib/auth/safe-redirect";
import { getLinkPreview } from "~/lib/link-preview/get-link-preview";
import { linkPreviewMeta } from "~/lib/link-preview/link-preview";

export const Route = createFileRoute("/(auth)/login")({
  // A shared album/artist link sends logged-out visitors and preview bots here with ?redirect=<link>:
  // the head describes that item, so the link unfurls as the album, not the generic AIDJ card (#361).
  loaderDeps: ({ search }) => ({ redirect: search.redirect }),
  loader: ({ deps }) => (deps.redirect ? getLinkPreview({ data: deps.redirect }).catch(() => null) : null),
  head: ({ loaderData }) => (loaderData ? { meta: linkPreviewMeta(loaderData) } : {}),
  component: LoginForm,
});

function LoginForm() {
  const { redirectUrl } = Route.useRouteContext();
  const _router = useRouter();
  const queryClient = useQueryClient();

  const [isLoading, setIsLoading] = useState(false);
  const [errorMessage, setErrorMessage] = useState("");
  const [showPassword, setShowPassword] = useState(false);

  const handleSubmit = (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (isLoading) return;

    const formData = new FormData(e.currentTarget);
    const email = formData.get("email") as string;
    const password = formData.get("password") as string;
    if (!email || !password) return;

    setIsLoading(true);
    setErrorMessage("");

    authClient.signIn.email(
      {
        email,
        password,
        callbackURL: redirectUrl,
      },
      {
        onError: (ctx) => {
          const msg = ctx.error.message;
          // better-auth returns vague errors — make them user-friendly
          if (msg.toLowerCase().includes('invalid') || msg.toLowerCase().includes('credential') || msg.toLowerCase().includes('unauthorized') || msg.toLowerCase().includes('not found')) {
            setErrorMessage('Invalid email or password. Please try again.');
          } else {
            setErrorMessage(msg || 'Something went wrong. Please try again.');
          }
          setIsLoading(false);
        },
        onSuccess: async (ctx) => {
          // With 2FA on, the password step returns no session — just a
          // challenge. Without this the redirect bounced back to /login (#299).
          if ((ctx.data as { twoFactorRedirect?: boolean } | null)?.twoFactorRedirect) {
            window.location.href = withRedirectParam("/two-factor", redirectUrl); // keep the return path through 2FA (#341)
            return;
          }
          queryClient.removeQueries({ queryKey: ["user"] });
          window.location.href = redirectUrl;
        },
      },
    );
  };

  return (
    <div>
      <AuthHeading title="Welcome back">Sign in to your library.</AuthHeading>

      <DemoGuestSignIn redirectUrl={redirectUrl} />

      <form method="post" onSubmit={handleSubmit} className="space-y-4">
        <div className="space-y-1.5">
          <Label htmlFor="email">Email</Label>
          <Input id="email" name="email" type="email" autoComplete="email" placeholder="hello@example.com" readOnly={isLoading} required />
        </div>

        <div className="space-y-1.5">
          <Label htmlFor="password">Password</Label>
          <div className="relative">
            <Input
              id="password"
              name="password"
              type={showPassword ? "text" : "password"}
              autoComplete="current-password"
              placeholder="Your password"
              readOnly={isLoading}
              required
              className="pr-11"
            />
            <button
              type="button"
              onClick={() => setShowPassword(!showPassword)}
              className="absolute right-3 top-1/2 -translate-y-1/2 text-muted-foreground transition-colors hover:text-foreground"
              aria-label={showPassword ? "Hide password" : "Show password"}
              tabIndex={-1}
            >
              {showPassword ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
            </button>
          </div>
          <div className="flex justify-end pt-0.5">
            <Link to="/forgot-password" className="text-[13px] text-muted-foreground underline underline-offset-4 transition-colors hover:text-foreground">
              Forgot password?
            </Link>
          </div>
        </div>

        {errorMessage && <AuthError>{errorMessage}</AuthError>}

        <Button type="submit" className="w-full" size="lg" disabled={isLoading}>
          {isLoading && <LoaderCircle className="animate-spin" />}
          {isLoading ? "Signing in..." : "Start listening"}
        </Button>
      </form>

      <SocialSignIn
        redirectUrl={redirectUrl}
        disabled={isLoading}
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
        Don&apos;t have an account?{" "}
        <Link to="/signup" search={true} className="font-medium text-primary underline underline-offset-4 transition-colors hover:text-primary/80">
          Sign up
        </Link>
      </p>
    </div>
  );
}
