import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { useEffect } from "react";
import { Loader2, Users, Music } from "lucide-react";
import { useJoinPlaylist } from "@/components/playlists/collaboration";
import { loginRedirect } from "~/lib/auth/login-redirect";
import { usePageTitle } from "@/lib/hooks/useDocumentTitle";

export const Route = createFileRoute("/playlists/join/$shareCode")({
  component: JoinPlaylistPage,
  // Invite links are opened by people who may not be logged in yet: log in, then join (#341).
  // Without this the join mutation fired logged-out and showed a 401 error.
  beforeLoad: async ({ context, location }) => {
    if (!context.user) throw loginRedirect(location);
  },
});

function JoinPlaylistPage() {
  const { shareCode } = Route.useParams();
  const navigate = useNavigate();
  const joinMutation = useJoinPlaylist();
  // The name is only known once the join answers (there is no preview endpoint);
  // until then the route label "Join Playlist" shows.
  const joinedName: string | undefined = joinMutation.data?.data?.playlist?.name;
  usePageTitle(joinedName ? `Join ${joinedName}` : joinMutation.isError ? "Couldn't join playlist" : undefined);

  useEffect(() => {
    if (shareCode) {
      joinMutation.mutate(shareCode, {
        onSuccess: (data) => {
          // Navigate to the joined playlist
          navigate({
            to: "/playlists/$id",
            params: { id: data.data.playlist.id },
          });
        },
      });
    }
  }, [shareCode]);

  if (joinMutation.isPending) {
    return (
      <div className="min-h-screen flex items-center justify-center">
        <div className="text-center space-y-4">
          <Loader2 className="h-12 w-12 animate-spin mx-auto text-primary" />
          <h1 className="text-2xl font-bold">Joining Playlist...</h1>
          <p className="text-muted-foreground">Please wait while we add you to the playlist</p>
        </div>
      </div>
    );
  }

  if (joinMutation.isError) {
    return (
      <div className="min-h-screen flex items-center justify-center">
        <div className="text-center space-y-4 max-w-md">
          <Users className="h-12 w-12 mx-auto text-destructive" />
          <h1 className="text-2xl font-bold">Unable to Join</h1>
          <p className="text-muted-foreground">
            {joinMutation.error instanceof Error
              ? joinMutation.error.message
              : "Invalid or expired share link"}
          </p>
          <button
            onClick={() => navigate({ to: "/playlists" })}
            className="text-primary hover:underline"
          >
            Go to My Playlists
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-screen flex items-center justify-center">
      <div className="text-center space-y-4">
        <Music className="h-12 w-12 mx-auto text-muted-foreground" />
        <h1 className="text-2xl font-bold">Ready to Join</h1>
        <p className="text-muted-foreground">Click below to join this collaborative playlist</p>
      </div>
    </div>
  );
}
