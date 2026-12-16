/* global createMcpAppBridge */

(() => {
  'use strict';

  // Long enough for an approval prompt in the host; progress restarts the timer.
  const CALL_TIMEOUT_MS = 10 * 60 * 1000;
  const BIDI = /[\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/g;
  const RECIPIENTS = {
    toRecipients: 'To',
    ccRecipients: 'Cc',
    bccRecipients: 'Bcc',
    replyTo: 'Reply to',
  };
  const SENT_SELECT = [
    'id',
    'internetMessageId',
    'isDraft',
    'subject',
    'from',
    'toRecipients',
    'ccRecipients',
    'bccRecipients',
    'replyTo',
    'body',
    'bodyPreview',
  ];

  let config = {};
  try {
    config = JSON.parse(document.getElementById('mcp-app-config').textContent) || {};
  } catch {
    // Unfilled placeholder: the view can still show the creation result.
  }
  const tools = isObject(config.tools) ? config.tools : {};
  const inventory = config.attachmentInventory;
  const shared = (str(config.toolName) || '').startsWith('create-shared-mailbox-');

  const els = {
    heading: document.getElementById('heading'),
    subject: document.getElementById('subject'),
    fields: document.getElementById('fields'),
    body: document.getElementById('body'),
    bodyLabel: document.getElementById('body-label'),
    attachments: document.getElementById('attachments'),
    manual: document.getElementById('manual'),
    send: document.getElementById('send'),
    open: document.getElementById('open'),
    status: document.getElementById('status'),
  };

  const state = {};
  const bridge = createMcpAppBridge({
    name: 'ms-365-mail-draft',
    onToolInput(args) {
      state.input = args;
    },
    onToolResult(result) {
      try {
        const draft = bridge.readToolResult(result, 'Creating the draft failed.');
        if (!isObject(draft) || !str(draft.id)) {
          throw new Error('The result does not include the draft, so it is not shown here.');
        }
        if (draft.isDraft === false) throw new Error('This message is no longer a draft.');
        state.draft = draft;
      } catch (error) {
        state.error = error.message;
      }
      render();
      readOnOpen();
    },
    onToolCancelled() {
      state.error = 'Creating the draft was cancelled.';
      render();
    },
    onReady() {
      render();
      readOnOpen();
    },
    onInitError(error) {
      state.error = 'Could not connect to the host: ' + error.message;
      render();
    },
  });

  els.send.addEventListener('click', send);
  els.open.addEventListener('click', openInOutlook);

  // For replies/forwards, the input's messageId is the original mail, not the saved draft.
  function mailboxArgs() {
    const input = state.input || {};
    const userId = str(input.userId) || str(input['user-id']);
    const account = str(input.account);
    return { messageId: state.draft.id, ...(userId && { userId }), ...(account && { account }) };
  }

  function canRead() {
    return Boolean(
      state.input &&
      (!shared || mailboxArgs().userId) &&
      bridge.capabilities.serverTools &&
      str(tools.get)
    );
  }

  async function readOnOpen() {
    if (!state.draft || state.readStarted || !canRead()) return;
    state.readStarted = true;
    state.busy = 'Reading the draft...';
    render();
    await refresh();
    state.busy = undefined;
    render();
  }

  async function call(role, args) {
    return bridge.callTool(tools[role], args, { timeout: CALL_TIMEOUT_MS });
  }

  // A changed or failed read invalidates the old review before we evaluate it again.
  async function refresh() {
    const args = mailboxArgs();
    state.review = undefined;
    state.attachments = undefined;
    state.attachmentIssue = undefined;
    state.read = false;
    state.gone = false;
    state.error = undefined;
    try {
      let result;
      let current;
      try {
        result = await call('get', args);
        current = bridge.readToolResult(result, 'Reading the draft failed.');
      } catch (error) {
        if (isNotFound(result, error)) {
          await handleNotFound();
          return;
        }
        throw error;
      }
      if (!isObject(current) || current.id !== args.messageId) {
        throw new Error('This result is not the draft.');
      }
      if (current.isDraft === false) {
        state.draft = undefined;
        throw new Error('This message is no longer a draft.');
      }
      if (incomplete(result, current)) throw new Error('The saved draft read is incomplete.');
      state.draft = current;
      state.read = true;
    } catch (error) {
      state.error = formatError(error.message);
      return;
    }

    if (!str(tools.attachments) || !Array.isArray(inventory?.select)) return;
    state.busy = 'Reading attachments...';
    render();
    try {
      const result = await call('attachments', {
        ...args,
        select: inventory.select,
        ...(inventory.fetchAllPages && { fetchAllPages: true }),
      });
      const data = bridge.readToolResult(result, 'Reading attachments failed.');
      if (!isObject(data) || !Array.isArray(data.value)) throw new Error('inventory unavailable');
      // The body tells a whole list from a partial one. Not every host passes _meta on to a
      // view, so its count is only checked when it is there.
      const count = result._meta?.result_count;
      if (
        incomplete(result, data) ||
        Object.hasOwn(data, '@odata.nextLink') ||
        (count !== undefined && count !== data.value.length) ||
        (Object.hasOwn(data, '@odata.count') && data['@odata.count'] !== data.value.length)
      ) {
        state.attachmentIssue = 'Attachment inventory incomplete.';
        return;
      }
      const items = data.value.map(attachmentMetadata);
      if (
        new Set(items.map((item) => item.id)).size !== items.length ||
        (!items.some((item) => !item.isInline) && state.draft.hasAttachments === true)
      ) {
        state.attachmentIssue = 'Attachment inventory incomplete.';
        return;
      }
      state.attachments = items;
      state.review = reviewKey(state.draft, items);
    } catch {
      state.attachmentIssue = 'Attachment inventory unavailable.';
    }
  }

  // Exchange removes the draft's EntryID from Drafts when it is sent or deleted, so a reopened
  // view gets 404 ErrorItemNotFound. Confirm Sent Items via internetMessageId when possible;
  // otherwise fall back to a read-only gone state without claiming it was sent.
  async function handleNotFound() {
    const sent = await findSentMessage();
    if (sent) {
      state.draft = sent;
      state.sent = true;
      state.sendFailed = false;
      return;
    }
    state.gone = true;
  }

  async function findSentMessage() {
    const internetMessageId = str(state.draft?.internetMessageId);
    if (!str(tools.sent) || !internetMessageId || /[\r\n]/.test(internetMessageId)) {
      return undefined;
    }
    state.busy = 'Checking Sent Items...';
    render();
    try {
      const { userId, account } = mailboxArgs();
      const result = await call('sent', {
        mailFolderId: 'sentitems',
        filter: "internetMessageId eq '" + internetMessageId.replace(/'/g, "''") + "'",
        select: SENT_SELECT,
        top: 1,
        ...(userId && { userId }),
        ...(account && { account }),
      });
      const data = bridge.readToolResult(result, 'Checking Sent Items failed.');
      if (!isObject(data) || !Array.isArray(data.value)) return undefined;
      return data.value.find(
        (item) =>
          isObject(item) &&
          item.isDraft === false &&
          str(item.internetMessageId) === internetMessageId
      );
    } catch {
      return undefined;
    }
  }

  function incomplete(result, data) {
    const meta = result._meta;
    return Boolean(
      data.truncated ||
      data.incomplete ||
      meta?.truncated ||
      meta?.incomplete ||
      (meta?.http_status !== undefined && meta.http_status !== 200) ||
      (meta?.result_has_more !== undefined && meta.result_has_more !== false)
    );
  }

  function attachmentMetadata(item) {
    if (
      !isObject(item) ||
      !str(item.id) ||
      !clean(item.name) ||
      typeof item.isInline !== 'boolean'
    ) {
      throw new Error('Attachment metadata is missing.');
    }
    const { id, name, isInline, size, contentType, lastModifiedDateTime } = item;
    const type = item['@odata.type'];
    if (
      (size != null && (!Number.isSafeInteger(size) || size < 0)) ||
      [contentType, lastModifiedDateTime, type].some(
        (value) => value != null && typeof value !== 'string'
      )
    )
      throw new Error('Attachment metadata is invalid.');
    return { id, name, isInline, size, contentType, lastModifiedDateTime, type };
  }

  function reviewKey(draft, items) {
    if (
      draft.isDraft !== true ||
      !str(draft.changeKey) ||
      typeof draft.subject !== 'string' ||
      !wholeBody(draft) ||
      Object.keys(RECIPIENTS).some((key) => !recipientList(draft[key])) ||
      (draft.from != null && !clean(draft.from?.emailAddress?.address))
    )
      return undefined;
    const from = draft.from?.emailAddress;
    const recipients = Object.keys(RECIPIENTS).map((key) =>
      draft[key].map(({ emailAddress }) => [emailAddress.address, emailAddress.name])
    );
    // Graph may return the same attachments in a different order or split across pages.
    const sorted = [...items].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    return JSON.stringify([
      draft.id,
      draft.changeKey,
      draft.subject,
      draft.body.content,
      from?.address,
      from?.name,
      recipients,
      sorted,
    ]);
  }

  async function send() {
    if (!canSend()) return;
    const reviewed = state.review;
    state.notice = undefined;
    state.error = undefined;
    state.openFailed = false;
    state.busy = 'Rechecking the draft...';
    render();
    await refresh();
    // A draft that reads fine was not sent. One that cannot be read after a failed Send
    // most likely was: it leaves Drafts, and its id with it.
    if (state.read || state.sent) state.sendFailed = false;
    else if (state.sendFailed && (state.error || state.gone)) {
      state.error =
        (state.error ? sentence(state.error) : 'This draft is no longer in Drafts.') +
        ' If the earlier Send went out, it is in Sent Items.';
    }
    if (state.review && state.review !== reviewed) {
      // Nothing goes out on the click that first shows a review: after an edit, or when the
      // read before it failed
      state.notice = reviewed
        ? 'The draft or its attachments changed. Review them and press Send again.'
        : 'Here is the saved draft. Review it and press Send again.';
    } else if (state.review && hasRecipients(state.draft)) {
      // The click is the confirmation. The freshness check and Send are separate calls.
      state.busy = 'Sending...';
      state.sending = true;
      render();
      try {
        const result = await call('send', { ...mailboxArgs(), confirm: true });
        if (!Array.isArray(result?.content)) throw new Error('The host returned no Send result.');
        const error = bridge.toolError(result, 'Sending failed.');
        if (error) throw new Error(error);
        state.sent = true;
        tellModel();
      } catch (error) {
        // The view cannot tell a refusal from a Send that went out without an answer coming
        // back, so every failure says to look first. The next click reads the draft again
        // before it sends.
        state.sendFailed = true;
        state.error =
          sentence(formatError(error.message)) +
          ' Check Sent Items in Outlook before trying again.';
      }
      state.sending = false;
    }
    state.busy = undefined;
    render();
  }

  // So the model does not offer to send it again. No subject: a reply's comes from outside.
  function tellModel() {
    if (!bridge.capabilities.updateModelContext) return;
    bridge
      .updateModelContext(
        'The user sent the draft with id ' +
          state.draft.id +
          ' from the mail view. It is in Sent Items now, so it can no longer be sent or changed as a draft.'
      )
      .catch(() => {});
  }

  // Hidden until the view's own read of the draft is in, and while a Send is out. After a
  // read that failed, the link from the creation result still opens the draft.
  function canOpenDraft() {
    const draft = state.draft;
    return Boolean(
      draft &&
      !state.sent &&
      !state.gone &&
      !state.sending &&
      (state.read || !state.busy) &&
      bridge.capabilities.openLinks &&
      httpsUrl(draft.webLink)
    );
  }

  async function openInOutlook() {
    if (!canOpenDraft()) return;
    state.openFailed = false;
    try {
      const result = await bridge.openLink(httpsUrl(state.draft.webLink));
      if (result && result.isError) throw new Error('The host did not open the link.');
    } catch {
      state.openFailed = true;
    }
    render();
  }

  function render() {
    const draft = state.draft;
    els.heading.textContent = state.sent ? 'Sent mail' : 'Mail draft';
    els.subject.hidden = !draft;
    els.subject.textContent = draft ? availableSubject(draft) : '';
    els.fields.replaceChildren(...(draft ? fields(draft) : []));
    const body = draft ? bodyText(draft) : '';
    els.body.textContent = body;
    els.body.hidden = !body;
    els.bodyLabel.hidden = !draft || (wholeBody(draft) && Boolean(body));
    els.bodyLabel.textContent = !draft
      ? ''
      : wholeBody(draft)
        ? 'Body: (empty)'
        : typeof draft.bodyPreview === 'string'
          ? 'Body excerpt (full body unavailable here)'
          : 'Body unavailable';
    renderAttachments(draft && !state.sent && !state.gone);

    els.send.hidden =
      !draft || state.sent || state.gone || !str(tools.send) || !bridge.capabilities.serverTools;
    els.send.disabled = !canSend();
    const openable = canOpenDraft();
    els.open.hidden = !openable;
    els.manual.hidden = !draft || state.sent || state.gone || (openable && !state.openFailed);
    if (draft) {
      const { userId, account } = mailboxArgs();
      const selectedAccount = clean(account);
      const mailbox = clean(userId) || selectedAccount;
      els.manual.textContent = mailbox
        ? 'In Outlook, open Drafts in ' +
          mailbox +
          (clean(userId) && selectedAccount ? ' using ' + selectedAccount : '') +
          '.'
        : 'In Outlook, open Drafts in the mailbox where it was created.';
    }

    if (state.error) setStatus(state.error, true);
    else if (!draft) setStatus('Loading...', false);
    else if (state.sent) setStatus('Sent.', false);
    else if (state.gone)
      setStatus('This draft is no longer in Drafts. It may have been sent or deleted.', false);
    else if (state.busy) setStatus(state.busy, false);
    else if (state.openFailed) setStatus('Could not open the draft in Outlook.', true);
    else if (!state.read)
      setStatus('Saved draft unavailable. Showing the creation result only.', false);
    else if (!state.review)
      setStatus(
        canSend()
          ? 'Complete review unavailable. Press Send to check again, or review and send in Outlook.'
          : 'Complete review unavailable. Review and send in Outlook.',
        false
      );
    else if (!hasRecipients(draft)) setStatus('This draft has no recipients yet.', false);
    else if (state.notice) setStatus(state.notice, false);
    else if (!str(tools.send)) setStatus('In-app Send unavailable. Send in Outlook.', false);
    else setStatus('', false);
  }

  function renderAttachments(show) {
    els.attachments.hidden = !show;
    const items = state.attachments;
    const summary = !items
      ? state.attachmentIssue ||
        (state.busy ? 'Attachment inventory pending.' : 'Attachment inventory unavailable.')
      : items.length
        ? 'Attachments (' + items.length + ')'
        : 'Attachments: none';
    els.attachments.replaceChildren(span('label', summary));
    if (!items?.length) return;
    const list = document.createElement('ul');
    list.replaceChildren(
      ...items.map(({ name, isInline, size, contentType }) => {
        const li = document.createElement('li');
        const details = [
          isInline ? 'inline' : 'not inline',
          clean(contentType),
          size != null ? size + ' bytes' : undefined,
        ];
        li.textContent = clean(name) + ' (' + details.filter(Boolean).join(', ') + ')';
        return li;
      })
    );
    els.attachments.replaceChildren(span('label', summary), list);
  }

  function availableSubject(draft) {
    return typeof draft.subject === 'string'
      ? clean(draft.subject) || '(no subject)'
      : 'Subject unavailable';
  }

  function fields(draft) {
    const rows = [];
    const from = recipientText(draft.from);
    if (from) rows.push(...field('From', from));
    for (const [key, label] of Object.entries(RECIPIENTS)) {
      const list = draft[key];
      if (!recipientList(list)) rows.push(...field(label, 'Unavailable'));
      else if (list.length || key === 'toRecipients')
        rows.push(...field(label, recipientsText(list) || 'Nobody yet'));
    }
    if (!state.sent && !state.gone && (draft.isDraft !== true || !str(draft.changeKey)))
      rows.push(...field('Saved draft revision', 'Unavailable'));
    return rows;
  }

  function recipientList(list) {
    return Array.isArray(list) && list.every((item) => clean(item?.emailAddress?.address));
  }

  function hasRecipients(draft) {
    return ['toRecipients', 'ccRecipients', 'bccRecipients'].some((key) => draft[key].length > 0);
  }

  // A click reads the draft and its attachments again before anything is sent, so it also
  // retries a read that failed and picks up a later edit: the model may add recipients after
  // the view opened. Once a read shows an HTML body, no click can complete the review.
  function canSend() {
    return Boolean(
      state.draft &&
      !state.sent &&
      !state.gone &&
      !state.busy &&
      canReview() &&
      (!state.read || wholeBody(state.draft))
    );
  }

  function canReview() {
    return Boolean(
      canRead() && str(tools.attachments) && Array.isArray(inventory?.select) && str(tools.send)
    );
  }

  function field(label, value) {
    return [span('label', label), span('value', value)];
  }

  // Every address is written out: a display name alone can claim to be anyone
  function recipientText(recipient) {
    const email =
      isObject(recipient) && isObject(recipient.emailAddress) ? recipient.emailAddress : {};
    const address = clean(email.address);
    const name = clean(email.name);
    if (!address) return name ? name + ' (no address)' : '';
    return name && name.toLowerCase() !== address.toLowerCase()
      ? name + ' <' + address + '>'
      : address;
  }

  function recipientsText(list) {
    return Array.isArray(list) ? list.map(recipientText).filter(Boolean).join(', ') : '';
  }

  // Bidi controls can make one address read like another, so they never reach the view
  function clean(value) {
    const text = str(value) && value.replace(BIDI, '').trim();
    return text || undefined;
  }

  // This server asks Graph for text bodies, so the view's own read has the whole body as text,
  // which in practice writes out link and image addresses. The view never turns HTML into text
  // itself: before its read, or when the server gives HTML (MS365_MCP_BODY_FORMAT=html), it
  // shows only Graph's preview of the first 255 characters.
  function wholeBody(draft) {
    const body = isObject(draft.body) ? draft.body : {};
    return String(body.contentType).toLowerCase() === 'text' && typeof body.content === 'string';
  }

  // Without bidi controls and marks, the body reads in the order it is sent
  function bodyText(draft) {
    const text = wholeBody(draft) ? draft.body.content : str(draft.bodyPreview) || '';
    return text.replace(BIDI, '').trim();
  }

  function span(className, text) {
    const el = document.createElement('span');
    el.className = className;
    el.textContent = text;
    return el;
  }

  function setStatus(text, isError) {
    els.status.textContent = text;
    els.status.hidden = !text;
    els.status.classList.toggle('error', Boolean(isError));
  }

  function isObject(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
  }

  function str(value) {
    return typeof value === 'string' && value ? value : undefined;
  }

  function graphError(message) {
    if (typeof message !== 'string') return undefined;
    const match =
      /Microsoft Graph API(?: scope)? error:\s*(\d{3})\b[\s\S]*? - (\{[\s\S]*\})\s*$/.exec(
        message.trim()
      );
    if (!match) return undefined;
    try {
      const body = JSON.parse(match[2]);
      const err = isObject(body) && isObject(body.error) ? body.error : undefined;
      return {
        status: Number(match[1]),
        code: str(err?.code),
        message: str(err?.message),
      };
    } catch {
      return { status: Number(match[1]) };
    }
  }

  function isNotFound(result, error) {
    const meta = result?._meta;
    if (meta?.error_code === 'ErrorItemNotFound' || meta?.http_status === 404) return true;
    const message = str(error?.message);
    if (!message) return false;
    const parsed = graphError(message);
    if (parsed) return parsed.code === 'ErrorItemNotFound' || parsed.status === 404;
    return (
      /\bErrorItemNotFound\b/.test(message) || /Microsoft Graph API error:\s*404\b/.test(message)
    );
  }

  function formatError(message) {
    const parsed = graphError(message);
    if (parsed?.message) {
      return parsed.code ? parsed.code + ': ' + parsed.message : parsed.message;
    }
    return message;
  }

  function sentence(text) {
    return /[.!?]$/.test(text) ? text : text + '.';
  }

  function httpsUrl(value) {
    if (typeof value !== 'string') return undefined;
    try {
      const url = new URL(value);
      return url.protocol === 'https:' ? url.href : undefined;
    } catch {
      return undefined;
    }
  }
})();
