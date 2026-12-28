/**
 * Every mail the app sends, through the real mail client up to its web request. That client loads the
 * renderer (@react-email/render) and with it packages that package.json holds at a newer version than
 * they ask for (domutils). If one doesn't fit, no mail goes out: no sign-in code, no password reset.
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const sent: Array<{ to: string; subject: string; html: string }> = [];
beforeEach(() => {
  sent.length = 0;
  vi.stubEnv('RESEND_API_KEY', 're_test');
  vi.stubGlobal('fetch', vi.fn(async (_url: string, init: { body: string }) => {
    sent.push(JSON.parse(init.body));
    return new Response(JSON.stringify({ id: 'm1' }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }));
});
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

const to = { email: 'ann@example.test', name: 'Ann' };
const url = 'https://aidj.example.test/go?token=abc';
type Mails = typeof import('../auth-emails');
const mails: Array<[string, (m: Mails) => Promise<{ success: boolean }>, string]> = [
  ['sign-in code', (m) => m.sendTwoFactorCodeEmail({ ...to, code: '482913' }), '482913'],
  ['verify address', (m) => m.sendVerificationEmail({ ...to, verificationUrl: url }), url],
  ['invite', (m) => m.sendInviteEmail({ email: to.email, from: 'Ann', link: url }), url],
  ['password reset', (m) => m.sendPasswordResetEmail({ ...to, resetUrl: url }), url],
  ['security alert', (m) => m.sendSecurityAlertEmail({ ...to, alertType: 'new-device', actionUrl: url }), url],
  ['welcome', (m) => m.sendWelcomeEmail({ ...to, dashboardUrl: url }), url],
];

it.each(mails)('%s', async (_name, send, holds) => {
  expect(await send(await import('../auth-emails'))).toMatchObject({ success: true });
  expect(sent).toHaveLength(1);
  expect(sent[0].to).toContain(to.email);
  expect(sent[0].html).toContain(holds);
  expect(sent[0].html).toContain('Ann');
});
