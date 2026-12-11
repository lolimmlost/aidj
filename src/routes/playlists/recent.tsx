import { createFileRoute } from '@tanstack/react-router';
import { loginRedirect } from '~/lib/auth/login-redirect';
import { GlassRecentlyAdded } from '@/components/playlists/GlassRecentlyAdded';

// Recently Added as a playlist-like page (pinnable on Library). A static route, so it wins over /playlists/$id.
export const Route = createFileRoute('/playlists/recent')({
  beforeLoad: async ({ context, location }) => {
    if (!context.user) {
      throw loginRedirect(location);
    }
  },
  component: GlassRecentlyAdded,
});
