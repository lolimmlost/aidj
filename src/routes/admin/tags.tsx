import { createFileRoute, redirect } from '@tanstack/react-router';
import { Tags } from 'lucide-react';
import { FixTags } from '@/components/admin/FixTags';
import { DeletedSongs, NewDownloads } from '@/components/admin/NewDownloads';
import { PageLayout } from '@/components/ui/page-layout';
import { loginRedirect } from '~/lib/auth/login-redirect';

export const Route = createFileRoute('/admin/tags')({
  beforeLoad: async ({ context, location }) => {
    if (!context.user) throw loginRedirect(location);
    if (context.user.role !== 'admin') throw redirect({ to: '/dashboard' });
  },
  component: () => (
    <PageLayout title="Fix tags" description="Say what a song really is, or delete it" icon={<Tags className="h-5 w-5" />} backLink="/admin" backLabel="Admin">
      <div className="space-y-4">
        <NewDownloads />
        <FixTags />
        <DeletedSongs />
      </div>
    </PageLayout>
  ),
});
