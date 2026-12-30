const MODEL_RATES_PER_M: ReadonlyArray<{ match: RegExp; inputUsd: number; outputUsd: number }> = [
  { match: /gpt-5(?:\.\d+)?-mini|o4-mini/i, inputUsd: 0.25, outputUsd: 2.0 },
  { match: /gpt-5(?:\.\d+)?-nano/i, inputUsd: 0.05, outputUsd: 0.4 },
  { match: /gpt-5/i, inputUsd: 1.25, outputUsd: 10.0 },
  { match: /gpt-4\.1-nano/i, inputUsd: 0.1, outputUsd: 0.4 },
  { match: /gpt-4\.1-mini|gpt-4o-mini/i, inputUsd: 0.4, outputUsd: 1.6 },
  { match: /gpt-4\.1|gpt-4o/i, inputUsd: 2.5, outputUsd: 10.0 },
  { match: /o3-mini/i, inputUsd: 1.1, outputUsd: 4.4 },
  { match: /\bo3\b/i, inputUsd: 2.0, outputUsd: 8.0 },
  { match: /claude.*opus/i, inputUsd: 15.0, outputUsd: 75.0 },
  { match: /claude.*sonnet/i, inputUsd: 3.0, outputUsd: 15.0 },
  { match: /claude.*haiku/i, inputUsd: 0.8, outputUsd: 4.0 },
  { match: /gemini.*(?:2\.5|3|4).*pro/i, inputUsd: 1.25, outputUsd: 10.0 },
  { match: /gemini.*flash-lite/i, inputUsd: 0.1, outputUsd: 0.4 },
  { match: /gemini.*flash|gemini-4-(?:neon|hydrogen|carbon)/i, inputUsd: 0.3, outputUsd: 2.5 },
  { match: /deepseek-reasoner|deepseek-r1/i, inputUsd: 0.55, outputUsd: 2.19 },
  { match: /deepseek/i, inputUsd: 0.27, outputUsd: 1.1 },
  { match: /qwen|kimi|moonshot/i, inputUsd: 0.5, outputUsd: 2.0 },
];

export function estimateApiCostUsd(model?: string, inputTokens = 0, outputTokens = 0): number {
  const cleanIn = Math.max(0, Number(inputTokens) || 0);
  const cleanOut = Math.max(0, Number(outputTokens) || 0);
  if (!model || (cleanIn === 0 && cleanOut === 0)) return 0;
  const hit = MODEL_RATES_PER_M.find((r) => r.match.test(model));
  if (!hit) return 0;
  const usd = (cleanIn * hit.inputUsd + cleanOut * hit.outputUsd) / 1_000_000;
  return Number(usd.toFixed(6));
}
