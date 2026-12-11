export type TransformOp = 'upper' | 'lower' | 'reverse' | 'slug' | 'words';
export type TransformResult =
  | { op: TransformOp; input_length: number; output: string }
  | { error: 'invalid_request' | 'too_large' | 'unknown_op'; message: string };

const ops: Record<TransformOp, (t: string) => string> = {
  upper: (t) => t.toUpperCase(),
  lower: (t) => t.toLowerCase(),
  reverse: (t) => [...t].reverse().join(''),
  slug: (t) => t.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, ''),
  words: (t) => String(t.trim().split(/\s+/).length),
};

/** The demo workload behind POST /api/v1/transform. */
export function transform(text: unknown, op: unknown): TransformResult {
  if (typeof text !== 'string' || !text.length) return { error: 'invalid_request', message: 'text is required.' };
  if (text.length > 2000) return { error: 'too_large', message: 'text is limited to 2000 characters.' };
  const o = (op || 'upper') as string;
  if (!Object.prototype.hasOwnProperty.call(ops, o)) return { error: 'unknown_op', message: 'op must be one of ' + Object.keys(ops).join(', ') };
  return { op: o as TransformOp, input_length: text.length, output: ops[o as TransformOp](text) };
}
