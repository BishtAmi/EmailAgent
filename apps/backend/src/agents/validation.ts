import { z } from 'zod';

export const nonBlank = z.string().regex(/\S/);
export const classification = z.strictObject({
  category: z.enum(['ignore', 'complete', 'needs_response']),
  confidence: z.number().min(0).max(1),
});

export const safetyVerdict = z.strictObject({
  safe: z.boolean(),
  issues: z.array(nonBlank),
}).refine(({ safe, issues }) => !safe || issues.length === 0);

export function parseJson(value: unknown): unknown {
  return z.string().transform((text, ctx) => {
    try {
      return JSON.parse(text);
    } catch {
      ctx.addIssue({ code: 'custom', message: 'Malformed JSON' });
      return z.NEVER;
    }
  }).parse(value);
}

const email = z.strictObject({ email: z.string() });
const tool = <N extends string, S extends z.ZodType>(name: N, args: S) =>
  z.object({ name: z.literal(name), args });

export const action = z.discriminatedUnion('name', [
  tool('classify_email', email),
  tool('get_sender_context', z.strictObject({ sender: nonBlank })),
  tool('draft_reply', email.extend({
    context: z.record(z.string(), z.unknown()).optional(),
    instructions: z.string().optional(),
  })),
  tool('validate_draft', email.extend({ draft: nonBlank })),
  tool('save_draft', z.strictObject({ content: nonBlank })),
  tool('flag_for_human_review', z.strictObject({ reason: nonBlank })),
  tool('finish', classification.partial({ confidence: true }).extend({ summary: nonBlank })),
]);

export type Action = z.infer<typeof action>;

export const assistantMessage = z.object({
  role: z.literal('assistant'),
  content: z.string().nullish(),
  refusal: z.null().optional(),
  tool_calls: z.array(z.object({
    id: nonBlank,
    type: z.literal('function'),
    function: z.object({ name: nonBlank, arguments: z.string() }),
  })).optional(),
});
