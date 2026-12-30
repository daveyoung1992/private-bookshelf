// Only these bounded values can reach a speech adapter. Never use model text as instructions.
export const expressionValues = {
  volume: ['soft', 'normal', 'loud'],
  delivery: ['normal', 'whisper', 'shout', 'restrained'],
  speed: ['slow', 'normal', 'fast'],
  emotion: ['neutral', 'calm', 'happy', 'sad', 'angry', 'fearful', 'excited', 'anxious'],
} as const;
export type Expression = { -readonly [K in keyof typeof expressionValues]?: (typeof expressionValues)[K][number] };
export type ExpressionRange = {
  start: number;
  end: number;
  expression: Expression;
  evidence?: Array<{ start: number; end: number }>;
  origin?: 'ai' | 'manual';
};

// Audition metadata is derived from the controls sent for the actual selected voice.
export function expressionReasons(provider: string, model: string, wanted?: Expression, applied?: Expression): string[] {
  const request = normalizeExpression(wanted);
  if (!request || JSON.stringify(request) === JSON.stringify(normalizeExpression(applied))) return [];
  if (provider === 'speechify' && model === 'simba-3.5') return ['basic_only'];
  if (provider !== 'azure' && provider !== 'qwen' && !(provider === 'fish' && ['s3-pro', 's3-pro-free'].includes(model))) return ['unsupported'];
  const reasons = new Set<string>();
  for (const key of Object.keys(request) as Array<keyof Expression>) {
    if (request[key] === applied?.[key]) continue;
    if (key === 'emotion' && request.emotion === 'excited' && (request.volume === 'soft' ||
        request.delivery === 'whisper' || request.delivery === 'restrained')) reasons.add('quiet_priority');
    else if (key === 'volume' && (applied?.delivery === 'whisper' || applied?.delivery === 'shout')) reasons.add('delivery_priority');
    else reasons.add(provider === 'azure' ? 'voice_style' : 'unsupported');
  }
  return [...reasons];
}

export function normalizeExpression(input: unknown): Expression | undefined {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return;
  const result: Expression = {};
  for (const key of Object.keys(expressionValues) as Array<keyof Expression>) {
    const value = (input as Record<string, unknown>)[key];
    if (typeof value === 'string' && value !== 'normal' && value !== 'neutral' &&
        (expressionValues[key] as readonly string[]).includes(value)) Object.assign(result, { [key]: value });
  }
  if (result.volume === 'soft' && result.delivery === 'shout') delete result.delivery;
  if (result.volume === 'loud' && (result.delivery === 'whisper' || result.delivery === 'restrained')) delete result.volume;
  return Object.keys(result).length ? result : undefined;
}
