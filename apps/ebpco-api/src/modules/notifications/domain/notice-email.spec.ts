import { CATALOG, entryFor } from './catalog';
import {
  EMAILED_NOTICE_TYPES, MAX_EMAIL_ATTEMPTS, NoticeRecipient, citizenPortalLink, decideNoticeEmail,
  describeSendFailure, noticeEmail, retryDelayMinutes,
} from './notice-email';

const PORTAL = 'https://citizen.castilla-ebpco.online';
const APP = '7d1c2c4e-6f0a-4f43-9d0c-3c1d2f7d9a10';

const citizen = (overrides: Partial<NoticeRecipient> = {}): NoticeRecipient => ({
  kind: 'applicant', address: 'maria@example.ph', verified: true, disabled: false, mutedCategories: [],
  ...overrides,
});

const decide = (type: string, recipient: NoticeRecipient, testInboxConfigured = false) =>
  decideNoticeEmail({ entry: entryFor(type), recipient, testInboxConfigured });

describe('who gets a notice email', () => {
  it('sends to a verified citizen address', () => {
    expect(decide('order-of-payment-issued', citizen())).toEqual({ send: true });
  });

  it('never sends to an address the citizen has not verified', () => {
    // A typo'd or borrowed address would receive a stranger's permit notice.
    expect(decide('order-of-payment-issued', citizen({ verified: false })))
      .toEqual({ send: false, reason: 'email address not verified' });
  });

  it('never sends to a disabled (archived) account or a non-citizen one', () => {
    expect(decide('rejected', citizen({ disabled: true }))).toEqual({ send: false, reason: 'account is disabled' });
    expect(decide('rejected', citizen({ kind: 'staff' }))).toEqual({ send: false, reason: 'not a citizen account' });
  });

  it('skips a type outside the catalog', () => {
    expect(decide('made-up-type', citizen())).toEqual({ send: false, reason: 'not a catalogued notice type' });
  });

  it('sends a .test address only when a test inbox will catch it', () => {
    const tester = citizen({ address: 'live.update.check@castilla.test' });
    expect(decide('ready-for-release', tester, false))
      .toEqual({ send: false, reason: 'test address and no test inbox configured' });
    expect(decide('ready-for-release', tester, true)).toEqual({ send: true });
  });

  it('never puts the address in a reason', () => {
    const cases: Array<[string, NoticeRecipient]> = [
      ['rejected', citizen({ verified: false })], ['rejected', citizen({ disabled: true })],
      ['approved', citizen()], ['rejected', citizen({ address: 'x@castilla.test' })],
    ];
    for (const [type, recipient] of cases) {
      const decision = decide(type, recipient);
      expect(decision.send).toBe(false);
      if (!decision.send) expect(decision.reason).not.toMatch(/@|maria|castilla\.test/);
    }
  });
});

describe('only the six must-act notices are emailed (owner, 19 Nov 2026)', () => {
  const LISTED = ['order-of-payment-issued', 'revision-required', 'payment-reversed', 'payment-refunded',
    'rejected', 'ready-for-release'];

  it('lists exactly the six, each a catalogued, server-sent, statutory notice', () => {
    expect([...EMAILED_NOTICE_TYPES].sort()).toEqual([...LISTED].sort());
    for (const type of LISTED) {
      expect(entryFor(type)).toMatchObject({ serverGenerated: true, statutory: true, requiresAction: true });
    }
  });

  it('skips every other notice type: bell and push only', () => {
    const others = CATALOG.filter((entry) => entry.serverGenerated && !EMAILED_NOTICE_TYPES.has(entry.type));
    expect(others.length).toBeGreaterThan(0);
    for (const entry of others) {
      expect(decide(entry.type, citizen()))
        .toEqual({ send: false, reason: 'not an emailed notice type (bell and push only)' });
    }
  });

  it('emails a listed notice even when the citizen switched its category off', () => {
    // Owner: a notice that needs the citizen to act is emailed whatever the
    // switches say; the portal says so beside them.
    const everyCategory = [...new Set(CATALOG.map((entry) => entry.category))];
    for (const type of LISTED) {
      expect(decide(type, citizen({ mutedCategories: everyCategory }))).toEqual({ send: true });
    }
  });

  it('decides the type before anything about the person', () => {
    // A bell-only notice to an unverified address says why it was not emailed
    // in the terms that matter: it was never going to be.
    expect(decide('approved', citizen({ verified: false })))
      .toEqual({ send: false, reason: 'not an emailed notice type (bell and push only)' });
  });
});

describe('the link to the Citizen Portal', () => {
  it('opens the payment page for a notice that asks the citizen to pay', () => {
    for (const type of ['order-of-payment-issued', 'payment-overdue', 'payment-reversed', 'payment-refunded']) {
      expect(citizenPortalLink(PORTAL, entryFor(type), APP)).toBe(`${PORTAL}/payments/${APP}`);
    }
  });

  it('opens the application for every other notice about one', () => {
    for (const type of ['payment-received', 'payment-verified', 'revision-required', 'rejected',
      'ready-for-release', 'released', 'application-submitted', 'permit-delivered']) {
      expect(citizenPortalLink(PORTAL, entryFor(type), APP)).toBe(`${PORTAL}/applications/${APP}`);
    }
  });

  it('falls back to the dashboard when the notice has no application', () => {
    expect(citizenPortalLink(PORTAL, entryFor('account-update'), null)).toBe(`${PORTAL}/dashboard`);
  });

  it('never links a route the portal does not have', () => {
    // The mobile deep links /pay and /outcome do not exist on the portal.
    for (const entry of CATALOG) {
      const link = citizenPortalLink(PORTAL, entry, APP);
      expect(link).toMatch(new RegExp(`^${PORTAL}/(applications|payments)/${APP}$`));
    }
  });

  it('tolerates a trailing slash on the configured base', () => {
    expect(citizenPortalLink(`${PORTAL}/`, entryFor('approved'), APP)).toBe(`${PORTAL}/applications/${APP}`);
  });
});

describe('when sending fails', () => {
  it('retries with a growing wait, then stops', () => {
    expect([1, 2, 3, 4].map(retryDelayMinutes)).toEqual([5, 30, 120, 360]);
    expect(retryDelayMinutes(9)).toBe(360);
    expect(MAX_EMAIL_ATTEMPTS).toBe(5);
  });

  it('treats a 5xx rejection as permanent and a 4xx or a dropped connection as worth retrying', () => {
    expect(describeSendFailure({ code: 'EENVELOPE', responseCode: 550 }))
      .toEqual({ detail: 'rejected by the mail server (SMTP 550, EENVELOPE)', permanent: true });
    expect(describeSendFailure({ code: 'EENVELOPE', responseCode: 451 }))
      .toEqual({ detail: 'send failed (SMTP 451, EENVELOPE)', permanent: false });
    expect(describeSendFailure({ code: 'ECONNECTION' }))
      .toEqual({ detail: 'send failed (ECONNECTION)', permanent: false });
  });

  it('keeps retrying an authentication failure: the service credentials, not this message', () => {
    expect(describeSendFailure({ code: 'EAUTH', responseCode: 535 }).permanent).toBe(false);
  });

  it('never copies the error message, which quotes the recipient', () => {
    const error = Object.assign(
      new Error('550 5.1.1 <maria@example.ph>: Recipient address rejected'),
      { code: 'EENVELOPE', responseCode: 550, response: '550 5.1.1 <maria@example.ph>' },
    );
    expect(JSON.stringify(describeSendFailure(error))).not.toContain('maria');
    expect(describeSendFailure(new Error('maria@example.ph'))).toEqual({
      detail: 'send failed (no error code)', permanent: false,
    });
    // A code that is not a code is not copied either.
    expect(describeSendFailure({ code: 'maria@example.ph' }).detail).toBe('send failed (no error code)');
  });
});

describe('the email itself', () => {
  const content = {
    to: 'maria@example.ph',
    title: 'Order of Payment ready',
    body: 'Fees have been assessed. Open the application to see the breakdown and how to pay.',
    firstName: 'Maria Clara',
    referenceNumber: 'E-BPCO-2026-000031',
    link: `${PORTAL}/payments/${APP}`,
    aboutApplication: true,
  };

  it('uses the notice title as the subject and its text, reference and link as the body', () => {
    const email = noticeEmail(content);
    expect(email.to).toBe('maria@example.ph');
    expect(email.subject).toBe('Order of Payment ready');
    expect(email.text).toBe(
      'Hi Maria Clara,\n\n'
      + 'Fees have been assessed. Open the application to see the breakdown and how to pay.\n\n'
      + 'Application E-BPCO-2026-000031\n\n'
      + `Open it on the E-BPCO Citizen Portal:\n${PORTAL}/payments/${APP}\n\n`
      + 'We email only notices that need you to act, and always send them. '
      + 'Your other updates are under Notifications on the Citizen Portal.',
    );
    expect(email.html).toContain(`href="${PORTAL}/payments/${APP}"`);
    expect(email.html).toContain('Open Application');
  });

  it('greets plainly when no name is on record, and leaves out a missing reference', () => {
    const email = noticeEmail({ ...content, firstName: null, referenceNumber: null, aboutApplication: false });
    expect(email.text.startsWith('Hello,\n\n')).toBe(true);
    expect(email.text).not.toContain('Application ');
    expect(email.html).toContain('Open the Citizen Portal');
  });

  it('escapes what a notice body carries into the HTML, and keeps line breaks out of the subject', () => {
    const email = noticeEmail({
      ...content, title: 'Permit on its way\r\nBcc: x@y.z', body: 'Courier <b>LBC</b> & Co, tracking "123"',
    });
    expect(email.subject).toBe('Permit on its way Bcc: x@y.z');
    expect(email.html).toContain('Courier &lt;b&gt;LBC&lt;/b&gt; &amp; Co, tracking &quot;123&quot;');
    expect(email.html).not.toContain('<b>LBC</b>');
  });
});
