const AI_COST_RATES = {
  llama: { inputPer1k: 0.00072, outputPer1k: 0.00072 },
  sonnet: { inputPer1k: 0.003, outputPer1k: 0.015 },
  opus: { inputPer1k: 0.005, outputPer1k: 0.025 },
  haiku: { inputPer1k: 0.001, outputPer1k: 0.005 },
  'titan-image': { perImage: 0.008 },
};

/**
 * Estimate token count from text length (~4 chars per token).
 * Used for Llama which doesn't return token counts.
 */
function estimateTokens(text) {
  if (!text) return 0;
  return Math.ceil(text.length / 4);
}

/**
 * Calculate cost in cents for a text generation call.
 * @param {string} model - llama | sonnet | opus
 * @param {number} inputTokens
 * @param {number} outputTokens
 * @returns {number} cost in cents (integer)
 */
function calculateCostCents(model, inputTokens, outputTokens) {
  const rate = AI_COST_RATES[model];
  if (!rate || !rate.inputPer1k) return 0;
  const dollars = (inputTokens / 1000) * rate.inputPer1k + (outputTokens / 1000) * rate.outputPer1k;
  return Math.round(dollars * 100);
}

/**
 * Calculate cost in cents for an image generation call.
 * @param {number} imageCount
 * @returns {number} cost in cents (integer)
 */
function calculateImageCostCents(imageCount = 1) {
  const rate = AI_COST_RATES['titan-image'];
  return Math.round(rate.perImage * imageCount * 100);
}

module.exports = {
  AI_COST_RATES,
  estimateTokens,
  calculateCostCents,
  calculateImageCostCents,
};
