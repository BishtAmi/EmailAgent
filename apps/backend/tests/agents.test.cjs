const assert = require('node:assert/strict');
const { test } = require('node:test');

process.env.OPENAI_API_KEY = 'test-only';
process.env.DOTENV_CONFIG_QUIET = 'true';

const config = require('../dist/config/openai');
const db = require('../dist/config/db');
const { ClassifierAgent } = require('../dist/agents/classifier.agent');
const { ContextAgent } = require('../dist/agents/context.agent');
const { DraftAgent } = require('../dist/agents/draft.agent');
const { SafetyAgent } = require('../dist/agents/safety.agent');
const { OrchestratorAgent } = require('../dist/agents/orchestrator.agent');

const email = {
  gmailId: 'gmail-17',
  sender: 'alice@example.com',
  subject: 'Delivery',
  body: 'When will my order arrive?',
};

function stubServices(t, respond = assert.fail) {
  const previousClient = config.openai;
  const previousPrisma = db.prisma;
  const create = t.mock.fn(async (request) => ({
    choices: [{ message: { role: 'assistant', ...respond(request) } }],
  }));
  const prisma = {
    email: {
      createManyAndReturn: t.mock.fn(async () => [{ id: 'row-17' }]),
      update: t.mock.fn(),
      findMany: t.mock.fn(async () => [{ body: 'Order is being packed.' }]),
    },
    draft: { create: t.mock.fn() },
  };
  config.openai = { chat: { completions: { create } } };
  db.prisma = prisma;
  t.after(() => {
    config.openai = previousClient;
    db.prisma = previousPrisma;
  });
  return { create, prisma };
}

function callTool(name, args, id = name) {
  return { tool_calls: [{ id, type: 'function', function: {
    name, arguments: JSON.stringify(args),
  } }] };
}

test('classifier requests JSON for the incoming email and returns category and confidence', async (t) => {
  const verdict = { category: 'needs_response', confidence: 0.82 };
  stubServices(t, ({ messages, response_format }) => {
    assert.equal(messages.at(-1).content, email.body);
    assert.deepEqual(response_format, { type: 'json_object' });
    return { content: JSON.stringify(verdict) };
  });
  assert.deepEqual(await new ClassifierAgent().run(email.body), verdict);
});

test('context agent requests the five most recent emails from this sender', async (t) => {
  const { prisma } = stubServices(t);
  const result = await new ContextAgent().run(email.sender);
  assert.deepEqual(prisma.email.findMany.mock.calls[0].arguments, [{
    where: { sender: email.sender }, orderBy: { createdAt: 'desc' }, take: 5,
  }]);
  assert.deepEqual(result, {
    previousEmails: [{ body: 'Order is being packed.' }], tone: 'professional',
  });
});

test('drafter includes sender context and revision instructions and returns the reply', async (t) => {
  const context = { previousEmails: [{ body: 'Order is being packed.' }] };
  const instructions = 'Avoid promising a delivery date.';
  const reply = 'Your order is being packed.';
  stubServices(t, ({ messages }) => {
    assert.ok(messages[0].content.includes(instructions));
    assert.ok(messages[1].content.includes(email.body));
    assert.ok(messages[1].content.includes(context.previousEmails[0].body));
    return { content: reply };
  });
  assert.equal(await new DraftAgent().run({ email: email.body, context, instructions }), reply);
});

test('safety agent submits both the email and draft and returns the reported issues', async (t) => {
  const draft = 'It will arrive Friday.';
  const verdict = { safe: false, issues: ['Unsupported delivery date'] };
  stubServices(t, ({ messages, response_format }) => {
    assert.ok(messages.at(-1).content.includes(email.body));
    assert.ok(messages.at(-1).content.includes(draft));
    assert.deepEqual(response_format, { type: 'json_object' });
    return { content: JSON.stringify(verdict) };
  });
  assert.deepEqual(await new SafetyAgent().run({ email: email.body, draft }), verdict);
});

test('orchestrator can finish a newsletter in one round without creating a draft', async (t) => {
  const newsletter = { ...email, subject: 'Weekly digest', body: 'This week in shipping.' };
  const { create, prisma } = stubServices(t, ({ messages, tools }) => {
    assert.ok(messages.at(-1).content.includes(newsletter.body));
    assert.ok(tools.some(tool => tool.function.name === 'finish'));
    return callTool('finish', { category: 'ignore', confidence: 0.98, summary: 'Newsletter' });
  });
  await new OrchestratorAgent().process(newsletter);
  assert.deepEqual(prisma.email.createManyAndReturn.mock.calls[0].arguments, [{
    data: [{ ...newsletter, category: 'pending', confidence: 0 }],
    skipDuplicates: true, select: { id: true },
  }]);
  assert.deepEqual(prisma.email.update.mock.calls[0].arguments, [{
    where: { id: 'row-17' }, data: { category: 'ignore', confidence: 0.98 },
  }]);
  assert.equal(create.mock.callCount(), 1);
  assert.equal(prisma.email.findMany.mock.callCount(), 0);
  assert.equal(prisma.draft.create.mock.callCount(), 0);
});

test('orchestrator feeds back tool results, revises an unsafe draft, then saves the revision', async (t) => {
  const first = 'It will arrive Friday.';
  const revised = 'The delivery date is still unconfirmed.';
  const issue = 'Unsupported delivery date';
  const agent = new OrchestratorAgent();
  const draft = t.mock.fn(async ({ instructions }) =>
    instructions === issue ? revised : first
  );
  const validate = t.mock.fn(async ({ draft }) =>
    draft === revised ? { safe: true, issues: [] } : { safe: false, issues: [issue] }
  );
  agent.draft = { run: draft };
  agent.safety = { run: validate };
  const { prisma } = stubServices(t, ({ messages }) => {
    const last = messages.at(-1);
    if (last.role === 'user') return callTool('draft_reply', { email: email.body }, 'first');
    assert.equal(last.role, 'tool');
    const result = JSON.parse(last.content);
    switch (last.tool_call_id) {
      case 'first':
      case 'revision':
        return callTool('validate_draft', { email: email.body, draft: result.draft }, last.tool_call_id + '-check');
      case 'first-check':
        assert.equal(result.safe, false);
        return callTool('draft_reply', { email: email.body, instructions: result.issues[0] }, 'revision');
      case 'revision-check':
        assert.equal(result.safe, true);
        return callTool('save_draft', { content: revised });
      case 'save_draft':
        assert.deepEqual(result, { saved: true });
        return callTool('finish', { category: 'needs_response', summary: 'Draft ready' });
      default:
        assert.fail('Unexpected tool result: ' + last.tool_call_id);
    }
  });
  await agent.process(email);
  assert.equal(draft.mock.callCount(), 2);
  assert.deepEqual(validate.mock.calls.map(call => call.arguments[0]), [
    { email: email.body, draft: first }, { email: email.body, draft: revised },
  ]);
  assert.deepEqual(prisma.email.update.mock.calls[0].arguments, [{
    where: { id: 'row-17' },
    data: {
      category: 'needs_response', confidence: 0.9,
      draft: { create: { content: revised } },
    },
  }]);
});

test('orchestrator flags the current email after eight rounds without a tool call', async (t) => {
  const { create, prisma } = stubServices(t, () => ({ content: 'Still processing.' }));
  await new OrchestratorAgent().process(email);
  assert.equal(create.mock.callCount(), 8);
  assert.equal(prisma.email.update.mock.callCount(), 1);
  assert.deepEqual(prisma.email.update.mock.calls[0].arguments, [{
    where: { id: 'row-17' }, data: { category: 'needs_human_review' },
  }]);
  assert.equal(prisma.draft.create.mock.callCount(), 0);
});

const finish = () => callTool('finish', { category: 'needs_response', summary: 'Ready' });
const check = draft => callTool('validate_draft', { email: 'model-supplied text', draft });
const save = content => callTool('save_draft', { content });

test('overlapping runs isolate IDs, original email bodies, safety verdicts and traces', async t => {
  const logs = [];
  t.mock.method(console, 'info', line => logs.push(JSON.parse(line)));
  const other = { ...email, gmailId: 'gmail-18', body: 'Can I cancel?' };
  const agent = new OrchestratorAgent();
  const { prisma } = stubServices(t, ({ messages }) => {
    const reply = messages[1].content.includes(other.body) ? 'Reply B' : 'Reply A';
    return [check(reply), save(reply), save(reply), finish()][(messages.length - 2) / 2];
  });
  prisma.email.createManyAndReturn = async ({ data }) => [{ id: 'row-' + data[0].gmailId }];
  let release;
  const waiting = new Promise(resolve => { release = resolve; });
  agent.safety.run = async input => {
    if (input.email === email.body) {
      assert.equal(input.draft, 'Reply A');
      await waiting;
    } else {
      assert.equal(input.email, other.body);
      assert.equal(input.draft, 'Reply B');
      release();
    }
    return { safe: true, issues: [] };
  };
  await Promise.all([agent.process(email), agent.process(other)]);
  const writes = prisma.email.update.mock.calls.map(({ arguments: [query] }) =>
    [query.where.id, query.data.draft.create.content]
  );
  assert.deepEqual(writes.sort(), [['row-gmail-17', 'Reply A'], ['row-gmail-18', 'Reply B']]);
  assert.equal(new Set(logs.map(entry => entry.traceId)).size, 2);
  assert.ok(!JSON.stringify(logs).includes(email.body));
});

test('only the winner of a concurrent Gmail ID insert processes the message', async t => {
  const { create, prisma } = stubServices(t, () =>
    callTool('finish', { category: 'ignore', summary: 'Duplicate test' }));
  const seen = new Set();
  prisma.email.createManyAndReturn = async ({ data, skipDuplicates }) => {
    assert.equal(skipDuplicates, true);
    const key = data[0].gmailId;
    if (seen.has(key)) return [];
    seen.add(key);
    return [{ id: 'unique' }];
  };
  const agent = new OrchestratorAgent();
  await Promise.all([agent.process(email), agent.process(email)]);
  assert.equal(create.mock.callCount(), 1);
  assert.equal(prisma.email.update.mock.callCount(), 1);
});

for (const [scenario, calls] of [
  ['missing validation', [save('reply')]],
  ['edited content', [check('reply'), save('reply ')]],
  ['unsafe revision', [check('reply'), check('unsafe'), save('reply')]],
  ['invalid confidence', [callTool('finish', { category: 'ignore', confidence: 2, summary: 'x' })]],
  ['malformed arguments', [{ tool_calls: [{ id: '1', type: 'function',
    function: { name: 'save_draft', arguments: '{' } }] }]],
  ['explicit flag', [callTool('flag_for_human_review', { reason: 'Sensitive' })]],
  ['missing draft', [finish()]],
]) {
  test('review without saving on ' + scenario, async t => {
    const { prisma } = stubServices(t, () => calls.shift() ?? assert.fail('Expected terminal review'));
    const agent = new OrchestratorAgent();
    agent.safety.run = async ({ draft }) => ({ safe: draft !== 'unsafe', issues: [] });
    await agent.process(email);
    assert.equal(prisma.email.update.mock.callCount(), 1);
    assert.deepEqual(prisma.email.update.mock.calls[0].arguments[0].data,
      { category: 'needs_human_review' });
    assert.equal(prisma.draft.create.mock.callCount(), 0);
  });
}

test('rejects invalid specialist responses', async t => {
  const replies = ['{"safe":"false","issues":[]}', '{"safe":true,"issues":["unsafe"]}',
    '{"category":"invalid","confidence":1}', '   '];
  stubServices(t, () => ({ content: replies.shift() }));
  const input = { email: email.body, draft: 'reply' };
  for (const agent of [new SafetyAgent(), new SafetyAgent(), new ClassifierAgent(), new DraftAgent()]) {
    await assert.rejects(agent.run(input), { name: 'ZodError' });
  }
});
