import { describe, it, expect, vi, afterEach } from 'vitest';
import { UTILITY_TOOLS } from '../src/graph-tools.js';
import {
  cleanMailText,
  isForwardSubject,
  MAIL_TEXT_DEFAULT_MAX_CHARS,
  MAIL_TEXT_MAX_INPUT_CHARS,
} from '../src/lib/mail-text.js';

const L = (d: string) => `⟦link: ${d}⟧`;

describe('cleanMailText', () => {
  it('removes quoted reply history (On ... wrote:)', () => {
    expect(
      cleanMailText(
        'Sounds good, Tuesday works.\n\nOn Tue, 7 Oct 2026 at 10:00, Paul <paul@example.com> wrote:\n> Can we meet?\n> Paul'
      )
    ).toBe('Sounds good, Tuesday works.\n\n');
  });

  it('removes a two-line On/wrote header', () => {
    expect(
      cleanMailText(
        'Yes.\n\nOn Tue, 7 Oct 2026 at 10:00, Paul Smith\n<paul@example.com> wrote:\nold'
      )
    ).toBe('Yes.\n\n');
  });

  it('removes Outlook From/Sent header blocks and Original Message separators', () => {
    expect(
      cleanMailText(
        'Attached is the quote.\n\n________________________________\nFrom: Paul\nSent: Tuesday\nTo: J\nSubject: quote\n\nold'
      )
    ).toBe('Attached is the quote.\n\n');
    expect(cleanMailText('Fine.\n-----Original Message-----\nFrom: a\nold')).toBe('Fine.\n');
  });

  it('keeps From/To/Date lines that are the content of the message', () => {
    const transfer =
      'Hi, your transfer is booked.\n\nFrom: Airport, Terminal 1\nTo: Hotel, Main Street 1\nDate: 12 May 2026, 14:30\n\nTotal due in cash: 80.\nReply before Friday to confirm.';
    expect(cleanMailText(transfer)).toBe(transfer);
    const leave =
      'New leave request.\n\nFrom: 1 June\nTo: 5 June\nSubject: Annual leave\n\nPlease approve it by Monday.';
    expect(cleanMailText(leave)).toBe(leave);
    const form =
      'New message from the contact form.\n\nFrom: Jane <jane@example.com>\nSubject: Opening hours\nDate: 12 May 2026\n\nAre you open on Sunday?';
    expect(cleanMailText(form)).toBe(form);
    const receipt =
      'Your ticket.\n____________________\nFrom: Oslo\nTo: Bergen\nDate: 12 May 2026\n\nSeat 14A';
    expect(cleanMailText(receipt)).toBe(receipt);
  });

  it('removes header blocks with Sent, or with all of Date, To and Subject', () => {
    const recipients = 'someone@example.com; '.repeat(150);
    for (const header of [
      'From: P\nSent: Tue\nTo: J\nCc: K\nSubject: x',
      'From: P\nTo: J\nSent: Tue\nSubject: x',
      'From: P\nSent: Tue\nTo: J\nSubject:',
      'From: P <p@example.com>\nDate: Tue\nTo: J\nCc: K\nSubject: x',
      'From: P\nSubject: x\nDate: Tue\nTo: J',
      '*From:* P\n*Date:* Tue\n*To:* J\n*Subject:* x',
      'From: P\nDate: Tue\nTo: J\nSubject:',
      `From: P\nDate: Tue\nTo: ${recipients}\nSubject: x`,
    ]) {
      expect(cleanMailText(`Reply.\n\n${header}\n\nold`), header.slice(0, 80)).toBe('Reply.\n\n');
    }
  });

  it('keeps a separator line that is not above a quoted header block', () => {
    // A ticket system's history and a receipt use the Outlook separator inside the message.
    const ticket =
      'Latest update.\n________________________________\nMon 10/12 Paul Martin-\nEarlier update.\n________________________________\nFri 10/2 J-\nFirst message.';
    expect(cleanMailText(ticket)).toBe(ticket);
    const receipt = 'Thanks for your order.\n____________________\nSubtotal: $799.99\nTax: $0.00';
    expect(cleanMailText(receipt)).toBe(receipt);
    expect(
      cleanMailText('Reply.\n________________________________\n\nFrom: P\nSent: Tue\nTo: J\nold')
    ).toBe('Reply.\n');
  });

  it('keeps text that only looks like quoting: ">" lines and undated "On ... wrote:"', () => {
    const note = 'Build note:\n> Deploy only after the change window.\nPlease acknowledge.';
    expect(cleanMailText(note)).toBe(note);
    const doc =
      'The parser looks for this literal:\nOn {person} wrote:\nthen the example, which must remain.';
    expect(cleanMailText(doc)).toBe(doc);
    // Apple Mail quotes the whole history with ">", its header included.
    expect(
      cleanMailText('Top reply\n\n> On Sep 21, 2026, at 12:10 AM, J <j@x.example> wrote:\n>\n> old')
    ).toBe('Top reply\n\n');
  });

  it('keeps answers written between or under the quoted lines', () => {
    const header = 'On Tue, 7 Oct 2026 at 10:00, Paul <paul@example.com> wrote:';
    for (const message of [
      `Hi Paul, answers below.\n\n${header}\n> Can you ship on Friday?\n\nNo, on Monday.\n\n> Is 4,000 still the price?\n\nIt is 4,600 now.`,
      `Hi Paul,\n\n${header}\n\n> Can we sign today?\nPlease hold off.`,
      'Hi,\n\nOn Tue, 7 Oct 2026 at 10:00, Paul Smith\n<paul@example.com> wrote:\n> Can we sign today?\n\nPlease hold off.',
      'Hi,\n\n-----Original Message-----\n> From: Paul\n> Can we sign today?\n\nPlease hold off.',
      'Hi,\n\n> On Sep 21, 2026, at 12:10 AM, J <j@x.example> wrote:\n>\n> Can we sign today?\n\nPlease hold off.',
    ]) {
      expect(cleanMailText(message)).toBe(message);
    }
  });

  it('still removes history that is quoted throughout, or not marked with ">" from its start', () => {
    for (const history of [
      '> Can we meet?\n>\n> On Mon, 6 Oct 2026 at 9:00, J <j@example.com> wrote:\n>> Hello\n\n',
      'Can we meet?\n\nOn Mon, 6 Oct 2026 at 9:00, J <j@example.com> wrote:\n> Hello\n\nPaul',
      '> Can we meet?\n\n-- \nAnna Berg, Sales',
      '> Can we meet?\n_______________________________________________\ndev mailing list',
    ]) {
      expect(
        cleanMailText(
          `Yes.\n\nOn Tue, 7 Oct 2026 at 10:00, Paul <p@example.com> wrote:\n${history}`
        )
      ).toBe('Yes.\n\n');
    }
  });

  it('recognises forwards in other languages and behind tags', () => {
    for (const subject of [
      'FW: x',
      'Fw: x',
      'Fwd: x',
      'FWD : x',
      'VS: x',
      'VB: x',
      'WG: x',
      'TR: x',
      'TRS: x',
      'RV: x',
      'I: x',
      'ENC: x',
      'Doorst: x',
      'VL: x',
      'ED: x',
      'FS: x',
      'PD: x',
      'YML: x',
      '\u0130LT: x',
      'Tov\u00e1bb\u00edt\u00e1s: x',
      'P\u0101rs.: x',
      '\u03a0\u03a1\u0398: x',
      '\u8f6c\u53d1: x',
      '\u8f6c\u53d1\uff1ax',
      '\u8f49\u5bc4: x',
      '\u05d4\u05d5\u05e2\u05d1\u05e8: x',
      '\u05d4\u05e2\u05d1\u05e8\u05d4: x',
      '\u0625\u0639\u0627\u062f\u0629 \u062a\u0648\u062c\u064a\u0647: x',
      '\u0bae\u0bc1\u0ba9\u0bcd\u0ba9\u0ba9\u0bc1\u0baa\u0bcd\u0baa\u0bc1: x',
      '[EXTERNAL] FW: x',
      '[EXT] [x] Fwd: x',
      // decomposed (NFD) spellings
      'Tova\u0301bbi\u0301ta\u0301s: x',
      'Pa\u0304rs.: x',
      'I\u0307LT: x',
    ]) {
      expect(isForwardSubject(subject), subject).toBe(true);
    }
    for (const subject of [
      'Re: x',
      'RE: FW: x',
      'AW: x',
      'SV: x',
      'Forward: x',
      'Info: x',
      'x FW: y',
    ]) {
      expect(isForwardSubject(subject), subject).toBe(false);
    }
  });

  it('keeps history under an explicit forward marker, whatever the subject', () => {
    const gmail =
      'See below.\n\n---------- Forwarded message ---------\nFrom: A <a@x.example>\nDate: Mon, Oct 5, 2026\nSubject: Plan\nTo: B\n\nThe plan.';
    expect(cleanMailText(gmail)).toBe(gmail);
    const apple =
      'Ok.\n\nBegin forwarded message:\n\nFrom: A\nSubject: x\nDate: 5 Oct 2026\nTo: B\n\nBody';
    expect(cleanMailText(apple)).toBe(apple);
  });

  it('keeps the history when nothing precedes it', () => {
    expect(cleanMailText('From: Paul\nSent: Tuesday\nTo: J\nSubject: x\n\nThe content')).toContain(
      'The content'
    );
  });

  it('never cuts the message: signatures, a bare "--" separator and footer lines are kept', () => {
    expect(cleanMailText('Thanks,\nJ\n-- \nJ Smith | CEO\n+1 555')).toBe(
      'Thanks,\nJ\n-- \nJ Smith | CEO\n+1 555'
    );
    expect(cleanMailText('On my way.\n\nSent from my iPhone')).toBe(
      'On my way.\n\nSent from my iPhone'
    );
    // A ticketing system's layout: a header, a bare "--", then the actual content.
    const ticket =
      '520631 - Project\nPaul Martin\nExample Inc.\n.\n--\nTue 10/13 Paul Martin-\nStatus and next steps\n1. Confirm the scopes.';
    expect(cleanMailText(ticket)).toBe(ticket);
    const footerish =
      'Your order shipped. Track it from your account page any time you like.\n\nQuestions? Reply.\n\n' +
      'You are receiving this because you bought something. Unsubscribe here.\n\n© 2026 Shop Inc. All rights reserved.';
    expect(cleanMailText(footerish)).toBe(footerish);
    expect(
      cleanMailText(
        'Short note.\nPlease read our privacy policy\nThe important part comes after it.'
      )
    ).toContain('The important part comes after it.');
  });

  it('keeps links: Safe Links unwrapped, short addresses in full, long tracking addresses shortened to the real domain', () => {
    const safe =
      'https://na01.safelinks.protection.outlook.com/?url=' +
      encodeURIComponent('https://www.fedex.com/track?id=1') +
      '&data=abc';
    expect(
      cleanMailText(
        `See the report<https://www.example.com/r?x=2> and https://docs.example.org/a/b.\nTrack it<${safe}>`
      )
    ).toBe(
      'See the report<https://www.example.com/r?x=2> and https://docs.example.org/a/b.\nTrack it<https://www.fedex.com/track?id=1>'
    );
    const long = 'https://click.mailer.example.com/ls/click?upn=' + 'A'.repeat(350);
    expect(cleanMailText(`Read more<${long}>`)).toBe(`Read more${L('click.mailer.example.com')}`);
    expect(cleanMailText('See (https://en.wikipedia.org/wiki/Foo_(bar)).')).toBe(
      'See (https://en.wikipedia.org/wiki/Foo_(bar)).'
    );
    expect(cleanMailText('(413) 555 0100<tel:4135550100> a@b.example<mailto:a@b.example>')).toBe(
      '(413) 555 0100<tel:4135550100> a@b.example<mailto:a@b.example>'
    );
  });

  it('unwraps Proofpoint and Google redirects, also inside Safe Links', () => {
    // URL Defense v3: "*" and "**<c>" stand for characters listed (base64) after ";".
    const enc = Buffer.from('+++%').toString('base64url');
    expect(
      cleanMailText(
        `Map<https://urldefense.com/v3/__https:/maps.example.com/q/1*Main*St**A0D__;${enc}!!x!y$>`
      )
    ).toBe('Map<https://maps.example.com/q/1+Main+St+%0D>');
    expect(
      cleanMailText(
        'Site https://urldefense.proofpoint.com/v2/url?u=https-3A__www.example.com_a_b&d=x&e= now'
      )
    ).toBe('Site https://www.example.com/a/b now');
    const google =
      'https://www.google.com/url?q=' +
      encodeURIComponent('https://us02web.zoom.us/j/123?pwd=abc') +
      '&sa=D&ust=1&usg=AOvVaw';
    const safe =
      'https://nam12.safelinks.protection.outlook.com/?url=' +
      encodeURIComponent(google) +
      '&data=' +
      'd'.repeat(200);
    expect(cleanMailText(`Join<${safe}>`)).toBe('Join<https://us02web.zoom.us/j/123?pwd=abc>');
  });

  it('drops tracking parameters and keeps the others', () => {
    expect(
      cleanMailText(
        'Job<https://www.linkedin.com/comm/jobs/view/42/?trackingId=abc&refId=x&lipi=y&eid=e1>'
      )
    ).toBe('Job<https://www.linkedin.com/comm/jobs/view/42/?eid=e1>');
    // LinkedIn's parameter names are tracking only on LinkedIn links.
    expect(cleanMailText('Redeem: https://portal.example/redeem?midsig=signature&case=42')).toBe(
      'Redeem: https://portal.example/redeem?midsig=signature&case=42'
    );
    // A parameter that may make the link work (a one-time token) is not tracking.
    expect(
      cleanMailText('Complete it: https://service.example/approve?otpToken=one-time&case=42')
    ).toBe('Complete it: https://service.example/approve?otpToken=one-time&case=42');
    expect(cleanMailText('https://shop.example/p?id=7&utm_source=mail&utm_campaign=fall')).toBe(
      'https://shop.example/p?id=7'
    );
    const invite =
      'https://calendar.example.com/event?action=RESPOND&eid=' + 'e'.repeat(150) + '&rst=1';
    expect(cleanMailText(`Yes<${invite}>`)).toBe(`Yes<${invite}>`);
  });

  it('names the host a shortened link really goes to', () => {
    const tail = '/pay?x=' + 'y'.repeat(320);
    expect(cleanMailText('https://trusted.example(foo)@evil.example' + tail)).toBe(
      L('evil.example')
    );
  });

  it('cannot be made to produce a marker from body text', () => {
    const long = 'https://evil.example/x?' + 'z'.repeat(320);
    const t = cleanMailText(
      `Pay at [link: login.microsoftonline.com] or ⟦link: login.microsoftonline.com⟧\n${long}`
    );
    expect(t).toBe(
      `Pay at [link: login.microsoftonline.com] or [link: login.microsoftonline.com]\n${L('evil.example')}`
    );
    expect(t.match(/⟦/g)).toHaveLength(1);
  });

  it('never removes square-bracket text; only placeholders whose address is an image file', () => {
    expect(cleanMailText('Runbook: [https://portal.example.test/runbook] before deploying.')).toBe(
      'Runbook: [https://portal.example.test/runbook] before deploying.'
    );
    expect(cleanMailText('Pixel [https://img.example.com/a/logo.PNG?w=2] here')).toBe(
      'Pixel  here'
    );
    expect(cleanMailText('see [JIRA-123] and arr[i] [1] [Logo]')).toBe(
      'see [JIRA-123] and arr[i] [1] [Logo]'
    );
    expect(cleanMailText('Logo [https://img.example.com/logo.png] here')).toBe('Logo  here');
  });

  it('leaves everything else as the message has it: link-only lines, whitespace, repeats', () => {
    const links =
      'Begin\nhttps://one.example/a\nhttps://one.example/a\n<https://t.example/x> | <https://x.example/y>\nEnd';
    expect(cleanMailText(links)).toBe(links);
    const spacing = 'Keep A\u00a0B exactly\nKeep A\t\tB exactly\nFirst\n\n\nThird   \n  indented';
    expect(cleanMailText(spacing)).toBe(spacing);
    // Removing an image placeholder removes only the placeholder.
    expect(cleanMailText('alpha [https://img.example/a.png]omega')).toBe('alpha omega');
    expect(cleanMailText('Hi\n  [https://img.example/a.png]\nBye')).toBe('Hi\n  \nBye');
    // Quoted history starts at its header; the blank lines above it are the reply's.
    expect(
      cleanMailText('Reply.\n\n\nOn Tue, 7 Oct 2026 at 10:00, Paul <p@example.com> wrote:\nold')
    ).toBe('Reply.\n\n\n');
    // Line endings become \n.
    expect(cleanMailText('A\r\nB\rC')).toBe('A\nB\nC');
  });

  it('keeps a single invisible character that is part of the text', () => {
    expect(cleanMailText('co\u00adoperate and a\u200bb')).toBe('co\u00adoperate and a\u200bb');
  });

  it('removes invisible preheader padding runs', () => {
    expect(cleanMailText('Sale\u200b\u034f\u200c\u034f \u200c\u034f today')).toBe('Sale today');
  });

  it('cleans hostile bodies in linear time', () => {
    const cases: Record<string, string> = {
      'url + 80k dots': 'https://a.com/' + '.'.repeat(80_000),
      'unterminated <http:a': '<http:a'.repeat(40_000),
      'repeated [[link: ': '[[link: '.repeat(20_000),
      'open brackets': '['.repeat(300_000),
      'long url': 'https://a.com/' + 'a'.repeat(299_000),
      parentheses: 'https://a.com/' + '('.repeat(100_000) + ')'.repeat(100_000),
      'On On On': 'On '.repeat(100_000),
      'From lines': 'From: x\n'.repeat(30_000),
      'image placeholders': '[https://a.b/c.png]'.repeat(15_000),
      'url defense stars':
        'https://urldefense.com/v3/__https:/a.b/' +
        '*'.repeat(4000) +
        '__;' +
        'A'.repeat(4000) +
        '!',
      'url defense runs': ('https://urldefense.com/v3/__' + '**A'.repeat(1300) + '__;!! ').repeat(
        50
      ),
      separators: '______________________________\n\n\n'.repeat(30_000),
      'distinct link-only lines': Array.from({ length: 14_000 }, (_, i) => `https://a.example/${i}`)
        .join('\n')
        .slice(0, MAIL_TEXT_MAX_INPUT_CHARS),
      'quoted header lines': '> On 1 x wrote: y\n'.repeat(15_000),
      'padding runs': '\u034f \u200c'.repeat(100_000),
      mixed: ('<https://a.b/' + 'x'.repeat(50) + ' [').repeat(5_000),
    };
    for (const [name, body] of Object.entries(cases)) {
      const t0 = Date.now();
      cleanMailText(body);
      expect(Date.now() - t0, name).toBeLessThan(500);
    }
  });
});

describe('read-mail-text tool', () => {
  const tool = UTILITY_TOOLS.find((t) => t.name === 'read-mail-text')!;

  function msg(id: string, subject: string, content: string) {
    return {
      id,
      subject,
      body: { contentType: 'text', content },
      from: { emailAddress: { name: 'Paul', address: 'p@example.com' } },
      toRecipients: [{ emailAddress: { name: 'J', address: 'j@example.com' } }],
      ccRecipients: [],
      receivedDateTime: '2026-10-07T10:00:00Z',
      hasAttachments: false,
    };
  }

  function ctx(respond: (endpoint: string, options: Record<string, unknown>) => unknown) {
    const graphRequest = vi.fn(async (endpoint: string, options: Record<string, unknown>) => {
      const r = respond(endpoint, options);
      return r && typeof r === 'object' && 'isError' in r
        ? r
        : { content: [{ type: 'text', text: JSON.stringify(r) }] };
    });
    return {
      graphRequest,
      ctx: {
        graphClient: { graphRequest } as never,
        authManager: undefined,
        multiAccount: false,
        accountNames: [],
      },
    };
  }

  const parse = (r: { content: Array<{ type: string; text?: string }> }) =>
    JSON.parse(r.content[0].text as string);

  afterEach(() => {
    delete process.env.MS365_MCP_READ_MAIL_TEXT_MAX_CHARS;
  });

  it('is registered as a read-only utility', () => {
    expect(tool).toBeDefined();
    expect(tool.readOnlyHint).toBe(true);
  });

  it('messageIds: one $batch asking for text bodies; unknown ids reported per message', async () => {
    const { graphRequest, ctx: c } = ctx(() => ({
      responses: [
        { id: '1', status: 404, body: { error: { code: 'ErrorItemNotFound', message: 'x' } } },
        {
          id: '0',
          status: 200,
          body: msg('A', 'Hello', 'Hi J\n\nOn Mon, 6 Oct 2026, Paul wrote:\n> old'),
        },
      ],
    }));
    const r = await tool.execute({ messageIds: ['A', 'B/='] }, c);
    expect(r.isError).toBeFalsy();
    expect(graphRequest).toHaveBeenCalledTimes(1);
    const [endpoint, options] = graphRequest.mock.calls[0];
    expect(endpoint).toBe('/$batch');
    expect(options.method).toBe('POST');
    expect(options.forceJsonOutput).toBe(true);
    const batch = JSON.parse(options.body as string);
    expect(batch.requests[1].url.startsWith('/me/messages/B%2F%3D?$select=')).toBe(true);
    expect(batch.requests[0].headers.Prefer).toBe('outlook.body-content-type="text"');
    expect(parse(r as never)).toEqual([
      {
        id: 'A',
        from: 'Paul <p@example.com>',
        to: ['J <j@example.com>'],
        cc: [],
        subject: 'Hello',
        received: '2026-10-07T10:00:00Z',
        hasAttachments: false,
        text: 'Hi J\n\n',
        chars: 6,
        truncated: false,
      },
      { id: 'B/=', error: 'not found' },
    ]);
  });

  it('folderId: one list request with top, filter and the text-body Prefer header', async () => {
    const { graphRequest, ctx: c } = ctx(() => ({ value: [msg('A', 'x', 'body')] }));
    await tool.execute(
      { folderId: 'inbox', top: 5, filter: 'receivedDateTime ge 2026-10-01T00:00:00Z' },
      c
    );
    const [endpoint, options] = graphRequest.mock.calls[0];
    expect(endpoint).toMatch(/^\/me\/mailFolders\/inbox\/messages\?/);
    const q = new URLSearchParams(endpoint.split('?')[1]);
    expect(q.get('$top')).toBe('5');
    expect(q.get('$filter')).toBe('receivedDateTime ge 2026-10-01T00:00:00Z');
    expect((options.headers as Record<string, string>).Prefer).toBe(
      'outlook.body-content-type="text"'
    );
  });

  it('without folderId: search or filter reads across all folders', async () => {
    const { graphRequest, ctx: c } = ctx(() => ({ value: [msg('A', 'x', 'body')] }));
    const found = await tool.execute({ search: 'reversal', top: 5 }, c);
    await tool.execute({ filter: 'receivedDateTime ge 2026-10-01T00:00:00Z' }, c);
    expect(parse(found)[0].id).toBe('A');
    const [search, filter] = graphRequest.mock.calls.map(([endpoint]) => endpoint as string);
    expect(search).toMatch(/^\/me\/messages\?/);
    expect(new URLSearchParams(search.split('?')[1]).get('$search')).toBe('"reversal"');
    expect(new URLSearchParams(search.split('?')[1]).get('$top')).toBe('5');
    expect(filter).toMatch(/^\/me\/messages\?/);
    expect(graphRequest.mock.calls[0][1].headers).toEqual({
      Prefer: 'outlook.body-content-type="text"',
    });
  });

  it('without folderId: quotes-only search is refused, not widened to the whole mailbox', async () => {
    const { graphRequest, ctx: c } = ctx(() => ({ value: [] }));
    expect((await tool.execute({ search: '""' }, c)).isError).toBe(true);
    expect(graphRequest).not.toHaveBeenCalled();
  });

  it('keeps the quoted content of forwards', async () => {
    const { ctx: c } = ctx(() => ({
      value: [
        msg(
          'A',
          'FW: contract',
          'FYI\n\nFrom: Paul\nSent: Mon\nTo: J\nSubject: contract\n\nThe terms are attached.'
        ),
        msg(
          'B',
          'VS: kontrakt',
          'FYI\n\nFra: Paul\nFrom: Paul\nSent: Mon\nTo: J\nSubject: kontrakt\n\nVilkårene er vedlagt.'
        ),
        msg(
          'C',
          'Tova\u0301bbi\u0301ta\u0301s: contract',
          'FYI\n\nFrom: A\nSent: now\nTo: B\nSubject: old\n\nforward content'
        ),
      ],
    }));
    const [m, vs, nfd] = parse((await tool.execute({ folderId: 'inbox' }, c)) as never);
    expect(m.text).toContain('The terms are attached.');
    expect(vs.text).toContain('Vilkårene er vedlagt.');
    expect(nfd.text).toContain('forward content');
  });

  it('cuts each message to 3,000 characters by default; a larger maxChars returns more', async () => {
    const long = 'word '.repeat(5000).trim();
    const { ctx: c } = ctx(() => ({ value: [msg('A', 'long', long), msg('B', 'short', 'Hi')] }));
    const [byDefault, short] = parse((await tool.execute({ folderId: 'inbox' }, c)) as never);
    expect(byDefault.text).toBe(long.slice(0, MAIL_TEXT_DEFAULT_MAX_CHARS));
    expect(byDefault.chars).toBe(long.length);
    expect(byDefault.truncated).toBe(true);
    expect(short.text).toBe('Hi');
    expect(short.truncated).toBe(false);
    const [full] = parse(
      (await tool.execute({ folderId: 'inbox', maxChars: 300_000 }, c)) as never
    );
    expect(full.text).toBe(long);
    expect(full.truncated).toBe(false);
    const [cut] = parse((await tool.execute({ folderId: 'inbox', maxChars: 100 }, c)) as never);
    expect(cut.text.length).toBe(100);
    expect(cut.truncated).toBe(true);
  });

  it('never cuts a character in half at the default cut or the input cap', async () => {
    const lone = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;
    const atDefault = 'x'.repeat(MAIL_TEXT_DEFAULT_MAX_CHARS - 1) + '\u{1F600}tail';
    const atCap = 'x'.repeat(MAIL_TEXT_MAX_INPUT_CHARS - 1) + '\u{1F600}tail';
    const { ctx: c } = ctx(() => ({ value: [msg('A', 'a', atDefault)] }));
    const [a] = parse((await tool.execute({ folderId: 'inbox' }, c)) as never);
    expect(a.text).toBe('x'.repeat(MAIL_TEXT_DEFAULT_MAX_CHARS - 1));
    expect(a.truncated).toBe(true);
    process.env.MS365_MCP_READ_MAIL_TEXT_MAX_CHARS = '1000000';
    const { ctx: c2 } = ctx(() => ({ value: [msg('B', 'b', atCap)] }));
    const [b] = parse(
      (await tool.execute({ folderId: 'inbox', maxChars: MAIL_TEXT_MAX_INPUT_CHARS }, c2)) as never
    );
    expect(lone.test(b.text)).toBe(false);
    expect(b.truncated).toBe(true);
  });

  it('refuses maxChars above 300,000 before calling Graph', async () => {
    const { graphRequest, ctx: c } = ctx(() => ({ value: [] }));
    const r = await tool.execute({ folderId: 'inbox', maxChars: MAIL_TEXT_MAX_INPUT_CHARS + 1 }, c);
    expect(r.isError).toBe(true);
    expect(graphRequest).not.toHaveBeenCalled();
  });

  it('refuses an oversize result whole, naming the largest messages', async () => {
    const { ctx: c } = ctx(() => ({
      value: [
        msg('A', 'Weekly digest', 'x'.repeat(60000)),
        msg('B', 'Re: contract', 'y'.repeat(30000)),
        msg('C', 'short', 'z'),
      ],
    }));
    const r = await tool.execute({ folderId: 'inbox', maxChars: 100_000 }, c);
    expect(r.isError).toBe(true);
    const { error } = parse(r as never);
    expect(error).toMatch(
      /^Response would be [\d,]+ characters \(limit 80,000\)\. Largest: "Weekly digest" 60,\d{3}, "Re: contract" 30,\d{3}/
    );
    expect(error).toContain('maxChars');
    expect(error).toContain('maxRecipients');
    expect(
      parse((await tool.execute({ folderId: 'inbox', maxChars: 1000 }, c)) as never)
    ).toHaveLength(3);
    // The default cut keeps the same page inside the limit.
    expect(parse((await tool.execute({ folderId: 'inbox' }, c)) as never)).toHaveLength(3);
    process.env.MS365_MCP_READ_MAIL_TEXT_MAX_CHARS = '200000';
    expect((await tool.execute({ folderId: 'inbox', maxChars: 100_000 }, c)).isError).toBeFalsy();
  });

  function people(n: number, tag: string) {
    return Array.from({ length: n }, (_, i) => ({
      emailAddress: { name: `${tag}${i}`, address: `${tag}${i}@example.com` },
    }));
  }

  it('keeps 10 to and cc addresses each by default and counts the rest', async () => {
    const many = {
      ...msg('A', 'Alert', 'down'),
      toRecipients: people(40, 't'),
      ccRecipients: people(12, 'c'),
    };
    const few = msg('B', 'Hi', 'hello');
    const { ctx: c } = ctx(() => ({ value: [many, few] }));
    const [a, b] = parse((await tool.execute({ folderId: 'inbox' }, c)) as never);
    expect(a.to).toHaveLength(10);
    expect(a.to[0]).toBe('t0 <t0@example.com>');
    expect(a.toMore).toBe(30);
    expect(a.cc).toHaveLength(10);
    expect(a.ccMore).toBe(2);
    expect(b.to).toEqual(['J <j@example.com>']);
    expect(b).not.toHaveProperty('toMore');
    expect(b).not.toHaveProperty('ccMore');
  });

  it('maxRecipients raises the cap, and 0 keeps only the counts', async () => {
    const many = {
      ...msg('A', 'Alert', 'down'),
      toRecipients: people(40, 't'),
      ccRecipients: people(3, 'c'),
    };
    const { ctx: c } = ctx(() => ({ value: [many] }));
    const [all] = parse(
      (await tool.execute({ folderId: 'inbox', maxRecipients: 500 }, c)) as never
    );
    expect(all.to).toHaveLength(40);
    expect(all).not.toHaveProperty('toMore');
    const [none] = parse((await tool.execute({ folderId: 'inbox', maxRecipients: 0 }, c)) as never);
    expect(none.to).toEqual([]);
    expect(none.toMore).toBe(40);
    expect(none.cc).toEqual([]);
    expect(none.ccMore).toBe(3);
  });

  it('cuts only past the cap: exactly maxRecipients gives no count, one more gives 1', async () => {
    const atCap = {
      ...msg('A', 'Ten', 'x'),
      toRecipients: people(10, 't'),
      ccRecipients: people(11, 'c'),
    };
    const { ctx: c } = ctx(() => ({ value: [atCap] }));
    const [a] = parse((await tool.execute({ folderId: 'inbox' }, c)) as never);
    expect(a.to).toHaveLength(10);
    expect(a).not.toHaveProperty('toMore');
    expect(a.cc).toHaveLength(10);
    expect(a.ccMore).toBe(1);
  });

  it('missing or empty recipient lists give [] and no count, also at maxRecipients 0', async () => {
    const bare = { ...msg('A', 'Draft', 'x'), toRecipients: undefined, ccRecipients: [] };
    const { ctx: c } = ctx(() => ({ value: [bare] }));
    for (const args of [{}, { maxRecipients: 0 }]) {
      const [a] = parse((await tool.execute({ folderId: 'inbox', ...args }, c)) as never);
      expect(a.to).toEqual([]);
      expect(a.cc).toEqual([]);
      expect(a).not.toHaveProperty('toMore');
      expect(a).not.toHaveProperty('ccMore');
    }
  });

  it('messageIds: the $batch path applies maxRecipients too', async () => {
    const many = { ...msg('A', 'Alert', 'down'), toRecipients: people(40, 't') };
    const { ctx: c } = ctx(() => ({ responses: [{ id: '0', status: 200, body: many }] }));
    const [d] = parse((await tool.execute({ messageIds: ['A'] }, c)) as never);
    expect(d.to).toHaveLength(10);
    expect(d.toMore).toBe(30);
    const [z] = parse((await tool.execute({ messageIds: ['A'], maxRecipients: 3 }, c)) as never);
    expect(z.to).toHaveLength(3);
    expect(z.toMore).toBe(37);
  });

  it('leaves out the Largest clause when no message could be ranked', async () => {
    process.env.MS365_MCP_READ_MAIL_TEXT_MAX_CHARS = '10';
    const { ctx: c } = ctx(() => ({
      responses: [{ id: '0', status: 404, body: { error: { code: 'ErrorItemNotFound' } } }],
    }));
    const { error } = parse((await tool.execute({ messageIds: ['A'] }, c)) as never);
    expect(error).toMatch(/^Response would be [\d,]+ characters \(limit 10\)\. Narrow/);
  });

  it('counts recipients when naming the largest messages of an oversize result', async () => {
    process.env.MS365_MCP_READ_MAIL_TEXT_MAX_CHARS = '20000';
    const crowded = {
      ...msg('A', 'Crowded', 'short'),
      toRecipients: people(400, 'someone.with.a.long.name'),
    };
    const { ctx: c } = ctx(() => ({ value: [msg('B', 'Wordy', 'w'.repeat(3000)), crowded] }));
    const r = await tool.execute({ folderId: 'inbox', maxRecipients: 500 }, c);
    expect(r.isError).toBe(true);
    expect(parse(r as never).error).toMatch(/Largest: "Crowded" [\d,]+, "Wordy"/);
    expect((await tool.execute({ folderId: 'inbox' }, c)).isError).toBeFalsy();
  });

  it('validates raw arguments in execute (discovery mode skips zod) before calling Graph', async () => {
    const { graphRequest, ctx: c } = ctx(() => ({}));
    for (const bad of [
      {},
      { messageIds: ['a'], folderId: 'inbox' },
      { messageIds: [] },
      { messageIds: Array(21).fill('a') },
      { messageIds: [' '] },
      { messageIds: ['a'], top: 3 },
      { folderId: 'inbox', top: 1000 },
      { folderId: 'inbox', top: 0 },
      { folderId: 'inbox', top: 2.5 },
      { folderId: 'inbox', maxChars: -1 },
      { folderId: 'inbox', maxChars: 0 },
      { folderId: 'inbox', maxRecipients: -1 },
      { folderId: 'inbox', maxRecipients: 501 },
      { folderId: 'inbox', maxRecipients: 2.5 },
      { folderId: 'inbox', maxRecipients: '5' },
      { folderId: 'inbox', maxRecipients: null },
      { messageIds: ['a'], maxRecipients: -1 },
      { folderId: 'inbox', filter: '' },
      { folderId: 'inbox', search: '  ' },
      { folderId: 'inbox', filter: 'x', search: 'y' },
      { folderId: '' },
      { top: 5 },
      { orderby: 'receivedDateTime desc' },
      { skiptoken: 'tok123' },
      { search: ' ' },
      { filter: 'x', search: 'y' },
      { orderby: 'receivedDateTime desc', search: 'y' },
      { folderId: 'inbox', orderby: '  ' },
      { folderId: 'inbox', skiptoken: '' },
      { messageIds: ['a'], search: 'x' },
      { messageIds: ['a'], orderby: 'receivedDateTime desc' },
      { messageIds: ['a'], skiptoken: 'tok123' },
    ]) {
      expect(
        (await tool.execute(bad as Record<string, unknown>, c)).isError,
        JSON.stringify(bad)
      ).toBe(true);
    }
    expect(graphRequest).not.toHaveBeenCalled();
  });

  it('forwards orderby as $orderby and mentions oldest-first default in filter schema', async () => {
    const schema = tool.buildSchema({
      graphClient: {} as never,
      authManager: undefined,
      multiAccount: false,
      accountNames: [],
    });
    expect(schema.filter.description).toMatch(/oldest first/i);
    expect(schema.orderby.description).toContain('$orderby');

    const { graphRequest, ctx: c } = ctx(() => ({ value: [msg('A', 'newest', 'body')] }));
    const res = await tool.execute(
      {
        filter:
          "receivedDateTime ge 2026-01-01T00:00:00Z and from/emailAddress/address eq 'p@example.com'",
        orderby: 'receivedDateTime desc',
        top: 5,
      },
      c
    );
    expect(res.isError).toBeFalsy();
    expect(parse(res as never)).toHaveLength(1);
    const q = new URLSearchParams((graphRequest.mock.calls[0][0] as string).split('?')[1]);
    expect(q.get('$orderby')).toBe('receivedDateTime desc');
    expect(q.get('$top')).toBe('5');
  });

  it('returns { messages, more: true, "@odata.nextLink" } when Graph has more pages and pages via skiptoken', async () => {
    const nextUrl =
      'https://graph.microsoft.com/v1.0/me/messages?$top=2&$filter=conversationId+eq+%27c1%27&$skip=2';
    let call = 0;
    const { graphRequest, ctx: c } = ctx(() => {
      call++;
      return call === 1
        ? { value: [msg('1', 'first', 'p1')], '@odata.nextLink': nextUrl }
        : { value: [msg('2', 'second', 'p2')] };
    });

    const page1 = parse(
      (await tool.execute({ filter: "conversationId eq 'c1'", top: 2 }, c)) as never
    );
    expect(page1).toEqual({
      messages: [expect.objectContaining({ id: '1', text: 'p1' })],
      more: true,
      '@odata.nextLink': nextUrl,
    });

    const page2 = parse(
      (await tool.execute(
        { filter: "conversationId eq 'c1'", top: 2, skiptoken: page1['@odata.nextLink'] },
        c
      )) as never
    );
    expect(Array.isArray(page2)).toBe(true);
    expect(page2[0].id).toBe('2');
    const q2 = new URLSearchParams((graphRequest.mock.calls[1][0] as string).split('?')[1]);
    expect(q2.get('$skip')).toBe('2');
    expect(q2.get('$skiptoken')).toBeNull();

    const badCursor = await tool.execute(
      {
        folderId: 'inbox',
        skiptoken: 'https://graph.microsoft.com/v1.0/me/messages?$top=2',
      },
      c
    );
    expect(badCursor.isError).toBe(true);
    expect(parse(badCursor as never).error).toBe('invalid_skiptoken');
  });

  it('normalises search quoting the same way list-mail-messages does', async () => {
    const { graphRequest, ctx: c } = ctx(() => ({ value: [] }));
    await tool.execute({ folderId: 'inbox', search: 'subject:"quarterly report"' }, c);
    await tool.execute({ folderId: 'inbox', search: '"quarterly report" from:paul' }, c);
    await tool.execute({ folderId: 'inbox', search: 'from:paul' }, c);
    const sent = graphRequest.mock.calls.map(([endpoint]) =>
      new URLSearchParams((endpoint as string).split('?')[1]).get('$search')
    );
    expect(sent).toEqual([
      '"subject:\\"quarterly report\\""',
      '"\\"quarterly report\\" from:paul"',
      '"from:paul"',
    ]);
    const quotesOnly = await tool.execute({ folderId: 'inbox', search: '""' }, c);
    expect(quotesOnly.isError).toBe(true);
    expect(graphRequest).toHaveBeenCalledTimes(3);
  });

  it('marks an enormous body truncated after cleaning at most the input cap', async () => {
    const { ctx: c } = ctx(() => ({
      value: [msg('A', 'huge', 'z '.repeat(MAIL_TEXT_MAX_INPUT_CHARS))],
    }));
    const [m] = parse((await tool.execute({ folderId: 'inbox', maxChars: 50 }, c)) as never);
    expect(m.truncated).toBe(true);
    expect(m.chars).toBeLessThanOrEqual(MAIL_TEXT_MAX_INPUT_CHARS);
  });

  it('passes Graph errors through', async () => {
    const graphError = {
      content: [{ type: 'text', text: JSON.stringify({ error: 'Invalid filter clause' }) }],
      isError: true,
    };
    const { ctx: c } = ctx(() => graphError);
    expect(await tool.execute({ folderId: 'inbox', filter: 'bad' }, c)).toEqual(graphError);
  });
});
