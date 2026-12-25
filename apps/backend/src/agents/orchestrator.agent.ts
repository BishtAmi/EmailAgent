import { randomUUID } from 'node:crypto';
import { ZodError } from 'zod';
import { action, assistantMessage, parseJson, type Action } from './validation';
import type OpenAI from 'openai';
import { openai } from '../config/openai';
import { prisma } from '../config/db';

import { ClassifierAgent, CLASSIFIER_TOOL } from './classifier.agent';
import { ContextAgent, CONTEXT_TOOL } from './context.agent';
import { DraftAgent, DRAFT_TOOL } from './draft.agent';
import { SafetyAgent, SAFETY_TOOL } from './safety.agent';

const CONTROL_TOOLS: OpenAI.Chat.ChatCompletionTool[] = [
  {
    type: 'function',
    function: {
      name: 'save_draft',
      description:
        'Stage a drafted reply until finish for a human to review/send. Only call this after validate_draft has returned safe: true.',
      parameters: {
        type: 'object',
        properties: { content: { type: 'string' } },
        required: ['content'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'flag_for_human_review',
      description:
        'Escalate to a human instead of saving a draft. Use when the email is ambiguous, sensitive, or a draft keeps failing validation.',
      parameters: {
        type: 'object',
        properties: { reason: { type: 'string' } },
        required: ['reason'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'finish',
      description:
        'Call exactly once, as your last action, once the email has been fully handled.',
      parameters: {
        type: 'object',
        properties: {
          category: {
            type: 'string',
            enum: ['ignore', 'complete', 'needs_response'],
          },
          confidence: { type: 'number' },
          summary: { type: 'string' },
        },
        required: ['category', 'summary'],
      },
    },
  },
];

const SYSTEM_PROMPT = `
You are an email processing agent with access to specialist tools:
classify_email, get_sender_context, draft_reply, validate_draft, save_draft,
flag_for_human_review, and finish.

You decide the path -- there is no fixed order. For example:
- An obvious newsletter doesn't need classify_email, context, or a draft; just finish it as "ignore".
- A reply that needs history should call get_sender_context before draft_reply; one that doesn't shouldn't bother.
- If validate_draft comes back unsafe, you can call draft_reply again with instructions to fix the specific issue, then validate again -- you're not stuck once something fails.
- Only save_draft after a draft has passed validate_draft. If it fails twice, flag_for_human_review instead of guessing.
- After saving, finish with needs_response. Flagging ends processing immediately.
`;

type IncomingEmail = {
  gmailId: string;
  sender: string;
  subject: string;
  body: string;
};

type Execution = {
  readonly emailId: string;
  readonly email: IncomingEmail;
  readonly traceId: string;
  validated?: string;
  staged?: string;
};

const tools = [CLASSIFIER_TOOL, CONTEXT_TOOL, DRAFT_TOOL, SAFETY_TOOL, ...CONTROL_TOOLS];

function trace(traceId: string, event: string, fields: Record<string, string | number> = {}) {
  console.info(JSON.stringify({ timestamp: new Date().toISOString(), traceId, event, ...fields }));
}

export class OrchestratorAgent {
  classifier = new ClassifierAgent();
  context = new ContextAgent();
  draft = new DraftAgent();
  safety = new SafetyAgent();

  async process(email: IncomingEmail) {
    const traceId = randomUUID();
    // Only the request that inserted this Gmail ID may run tools for it.
    const [row] = await prisma.email.createManyAndReturn({
      data: [{ ...email, category: 'pending', confidence: 0 }],
      skipDuplicates: true,
      select: { id: true },
    });
    if (!row) return trace(traceId, 'email.duplicate');

    const ctx: Execution = { traceId, emailId: row.id, email };
    trace(traceId, 'email.started', { emailId: row.id });
    try {
      await this.run(ctx);
    } catch (error) {
      const invalid = error instanceof ZodError;
      await this.review(ctx, invalid ? 'invalid_model_output' : 'processing_error');
      if (!invalid) throw error;
    }
  }

  private async review(ctx: Execution, reason: string) {
    trace(ctx.traceId, 'email.review', { reason });
    await prisma.email.update({
      where: { id: ctx.emailId },
      data: { category: 'needs_human_review' },
    });
  }

  private async run(ctx: Execution) {
    const { email, traceId } = ctx;
    const messages: OpenAI.Chat.ChatCompletionMessageParam[] = [
      { role: 'system', content: SYSTEM_PROMPT },
      {
        role: 'user',
        content: `FROM: ${email.sender}\nSUBJECT: ${email.subject}\n\n${email.body}`,
      },
    ];

    for (let step = 1; step <= 8; step++) {
      const response = await openai.chat.completions.create({
        model: 'gpt-4.1-mini', messages, tools, tool_choice: 'auto',
        parallel_tool_calls: false,
      });
      const choice = assistantMessage.parse(response.choices[0]?.message);
      messages.push(choice);
      if (!choice.tool_calls?.length) {
        messages.push({ role: 'user', content: 'Call a tool to act, or finish if you are done.' });
        continue;
      }

      for (const call of choice.tool_calls) {
        const command = action.parse({
          name: call.function.name,
          args: parseJson(call.function.arguments),
        });
        const { name, args } = command;
        const start = Date.now();
        trace(traceId, 'tool.started', { step, name });
        if (name === 'flag_for_human_review') return this.review(ctx, 'agent_flag');
        if (name === 'finish') {
          if ((args.category === 'needs_response') !== Boolean(ctx.staged)) {
            return this.review(ctx, 'inconsistent_finish');
          }
          // Commit the category and validated draft together, never a partial result.
          await prisma.email.update({
            where: { id: ctx.emailId },
            data: {
              category: args.category,
              confidence: args.confidence ?? 0.9,
              ...(ctx.staged && { draft: { create: { content: ctx.staged } } }),
            },
          });
          return trace(traceId, 'email.finished', { category: args.category, step });
        }
        if (name === 'save_draft' && args.content !== ctx.validated) {
          return this.review(ctx, 'unvalidated_draft');
        }
        if (ctx.staged && name !== 'save_draft') return this.review(ctx, 'changed_after_save');
        const result = await this.executeTool(command, ctx);
        trace(traceId, 'tool.completed', { step, name, durationMs: Date.now() - start });
        messages.push({ role: 'tool', tool_call_id: call.id, content: JSON.stringify(result) });
      }
    }
    await this.review(ctx, 'step_limit');
  }

  private async executeTool(command: Action, ctx: Execution) {
    const { name, args } = command;
    const { body, sender } = ctx.email;
    switch (name) {
      case 'classify_email':
        return this.classifier.run(body);
      case 'get_sender_context':
        return this.context.run(sender);
      case 'draft_reply':
        ctx.validated = undefined;
        return { draft: await this.draft.run({ ...args, email: body }) };
      case 'validate_draft': {
        const verdict = await this.safety.run({ email: body, draft: args.draft });
        ctx.validated = verdict.safe ? args.draft : undefined;
        return verdict;
      }
      case 'save_draft':
        ctx.staged = args.content;
        return { saved: true };
    }
  }
}
