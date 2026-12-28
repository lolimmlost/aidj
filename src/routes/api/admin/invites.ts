/**
 * Who may create an account while sign-up is by invitation. Admins only; the iPhone app and the Admin page use it.
 *
 * GET                 { data: { inviteOnly, invites } }
 * POST   { email }    invites somebody, and mails them the link: { data: { emailed, link } }
 * DELETE ?id=         takes an invite back; an account made with it stays
 */
import { createFileRoute } from '@tanstack/react-router';
import { auth } from '~/lib/auth/auth';
import { inviteOnlyEnabled } from '~/lib/auth/invite-only';
import { addInvite, cleanEmail, inviteLink, isEmail, listInvites, removeInvite } from '~/lib/auth/invites';
import { sendInviteEmail } from '~/lib/email/auth-emails';

const no = (status: number, message: string) => Response.json({ message }, { status });

async function admin(request: Request) {
  const session = await auth.api.getSession({ headers: request.headers });
  if (!session) return no(401, 'Sign in first.');
  if (session.user.role !== 'admin') return no(403, 'Only an admin can invite people.');
  return session.user;
}

async function GET({ request }: { request: Request }) {
  const who = await admin(request);
  if (who instanceof Response) return who;
  return Response.json({ data: { inviteOnly: inviteOnlyEnabled(process.env), invites: await listInvites(process.env) } });
}

async function POST({ request }: { request: Request }) {
  const who = await admin(request);
  if (who instanceof Response) return who;
  // The session cookie is sent along from other sites too, but they can't send JSON without being allowed to.
  if (!/^application\/json\b/i.test(request.headers.get('content-type') ?? '')) return no(415, 'Send JSON.');
  const body = (await request.json().catch(() => null)) as { email?: unknown } | null;
  const email = cleanEmail(body?.email);
  if (!isEmail(email)) return no(400, "That isn't an email address.");
  if (!(await addInvite(email, who.id))) return no(409, 'There is an account with this email already.');
  const link = inviteLink(email);
  const { success } = await sendInviteEmail({ email, from: who.name, link });
  return Response.json({ data: { emailed: success, link } });
}

async function DELETE({ request }: { request: Request }) {
  const who = await admin(request);
  if (who instanceof Response) return who;
  const id = new URL(request.url).searchParams.get('id');
  if (!id || !(await removeInvite(id))) return no(404, 'That invite is gone already.');
  return Response.json({ data: { removed: true } });
}

export const Route = createFileRoute('/api/admin/invites')({ server: { handlers: { GET, POST, DELETE } } });
export { GET, POST, DELETE };
