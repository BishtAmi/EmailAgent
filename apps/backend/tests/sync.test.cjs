const assert = require('node:assert/strict');
const { test } = require('node:test');

process.env.OPENAI_API_KEY = 'test-only';
process.env.DOTENV_CONFIG_QUIET = 'true';

const { gmail } = require('../dist/config/gmail');
const db = require('../dist/config/db');
const { OrchestratorAgent } = require('../dist/agents/orchestrator.agent');
const { syncEmails } = require('../dist/controllers/email.controller');

function stubServices(t, messages, findUnique) {
  const originalMessages = gmail.users.messages;
  const originalPrisma = db.prisma;
  gmail.users.messages = messages;
  db.prisma = { email: { findUnique } };
  t.after(() => {
    gmail.users.messages = originalMessages;
    db.prisma = originalPrisma;
  });
}

test('sync skips missing IDs and stored emails, then processes a new message', async (t) => {
  const fetched = [];
  const payload = {
    headers: [
      { name: 'From', value: 'alice@example.com' },
      { name: 'Subject', value: 'Delivery' },
    ],
    body: { data: Buffer.from('Any update?').toString('base64url') },
  };
  const messages = {
    list: async () => ({
      data: { messages: [{}, { id: null }, { id: 'known' }, { id: 'new' }] },
    }),
    get: async ({ id }) => {
      fetched.push(id);
      return { data: { payload } };
    },
  };
  stubServices(t, messages, async ({ where }) =>
    where.gmailId === 'known' ? { id: 'stored-email' } : null
  );
  const processed = [];
  t.mock.method(OrchestratorAgent.prototype, 'process', async (email) => {
    processed.push(email);
  });
  const json = t.mock.fn();

  await syncEmails({}, { json });

  assert.deepEqual(fetched, ['known', 'new']);
  assert.deepEqual(processed, [{
    gmailId: 'new',
    sender: 'alice@example.com',
    subject: 'Delivery',
    body: 'Any update?',
  }]);
  assert.deepEqual(json.mock.calls[0].arguments, [{ success: true }]);
});

test('an empty inbox completes without fetching details or querying the database', async (t) => {
  const get = t.mock.fn(assert.fail);
  const lookup = t.mock.fn(assert.fail);
  stubServices(t, { list: async () => ({ data: {} }), get }, lookup);
  const json = t.mock.fn();

  await syncEmails({}, { json });

  assert.equal(get.mock.callCount(), 0);
  assert.equal(lookup.mock.callCount(), 0);
  assert.deepEqual(json.mock.calls[0].arguments, [{ success: true }]);
});

const { approveDraft } = require('../dist/controllers/draft.controller');

for (const timeout of [false, true]) {
  test('concurrent and repeated approvals send once, timeout=' + timeout, async t => {
    const send = t.mock.fn(async () => {
      if (timeout) throw new Error('Gmail timeout');
    });
    stubServices(t, { send });
    const draft = {
      id: 'draft-1', approved: false, sent: false, content: 'Hello',
      email: { sender: 'alice@example.com', subject: 'Question' },
    };
    db.prisma.draft = {
      findUnique: async () => ({ ...draft }),
      updateMany: async ({ where, data }) => {
        assert.deepEqual(where, { id: draft.id, approved: false, sent: false });
        if (draft.approved) return { count: 0 };
        Object.assign(draft, data);
        return { count: 1 };
      },
      update: async ({ data }) => Object.assign(draft, data),
    };
    function approve() {
      const res = {
        code: 200,
        status(code) { this.code = code; return this; },
        json() { return this.code; },
      };
      return approveDraft({ params: { id: draft.id } }, res).then(() => res.code);
    }
    const first = approve();
    const second = approve();
    if (timeout) await assert.rejects(first, /Gmail timeout/);
    else assert.equal(await first, 200);
    assert.equal(await second, 409);
    assert.equal(await approve(), timeout ? 409 : 200);
    assert.equal(send.mock.callCount(), 1);
    assert.equal(draft.sent, !timeout);
  });
}

test('send separates headers and body with CRLF before base64url encoding', async t => {
  const { sendEmail } = require('../dist/services/gmail.services');
  const send = t.mock.fn();
  stubServices(t, { send });
  await sendEmail('alice@example.com', 'Re: Question', 'Hello');
  const { requestBody } = send.mock.calls[0].arguments[0];
  assert.equal(Buffer.from(requestBody.raw, 'base64url').toString(),
    'To: alice@example.com\r\nSubject: Re: Question\r\n\r\nHello');
});

for (const [status, retryable] of [[400, true], [403, true], [429, true], [408, false], [503, false]]) {
  test('approval after Gmail HTTP ' + status, async t => {
    const error = Object.assign(new Error('Send failed'), { response: { status } });
    const send = t.mock.fn(async () => {});
    send.mock.mockImplementationOnce(async () => { throw error; });
    stubServices(t, { send });
    const draft = {
      id: 'draft-1', approved: false, sent: false, content: 'Hello',
      email: { sender: 'alice@example.com', subject: 'Question' },
    };
    db.prisma.draft = {
      findUnique: async () => ({ ...draft }),
      updateMany: async ({ where, data }) => {
        assert.deepEqual(where, { id: draft.id, approved: !data.approved, sent: false });
        if (draft.approved !== where.approved || draft.sent) return { count: 0 };
        Object.assign(draft, data);
        return { count: 1 };
      },
      update: async ({ data }) => Object.assign(draft, data),
    };
    const res = {
      code: 200,
      status(code) { this.code = code; return this; },
      json() { return this.code; },
    };
    const approve = () => approveDraft({ params: { id: draft.id } }, res);
    await assert.rejects(approve(), err => err === error);
    assert.equal(draft.approved, !retryable);
    assert.equal(draft.sent, false);
    assert.equal(send.mock.callCount(), 1);
    await approve();
    assert.equal(res.code, retryable ? 200 : 409);
    assert.equal(send.mock.callCount(), retryable ? 2 : 1);
    assert.equal(draft.sent, retryable);
  });
}
