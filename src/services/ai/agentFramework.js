/**
 * Lightweight Agent Framework
 *
 * Provides a standardised "LLM + tools" execution loop. Each agent defines
 * a system prompt and a set of tools (functions the LLM can call). The
 * framework handles:
 *   1. Building proper system / user prompts (separate Llama 3.3 roles).
 *   2. Calling the LLM via AIService.generateTextWithSystem().
 *   3. Parsing tool-call requests from the LLM response.
 *   4. Executing tools and feeding results back into the next LLM call.
 *   5. Returning the final structured JSON answer.
 *   6. Salvaging truncated JSON arrays when max_gen_len clips output.
 *
 * Max iterations are capped. Simple (tool-less) agents get fewer retries.
 */

const aiService = require('./aiService');

const MAX_ITERATIONS_WITH_TOOLS = 6;
const MAX_ITERATIONS_SIMPLE = 2;

/**
 * Run an agent with tools.
 *
 * @param {Object}  opts
 * @param {string}  opts.systemPrompt  - The agent's role / instructions
 * @param {string}  opts.userPrompt    - The task-specific user input
 * @param {Object}  opts.sharedContext  - Context object visible to all agents
 * @param {Array}   opts.tools         - Array of { name, description, parameters, execute }
 * @param {number}  [opts.maxTokens=1024]
 * @param {number}  [opts.temperature=0.1]
 * @param {string}  [opts.agentName='Agent']  - For logging
 * @returns {Promise<{success: boolean, result: any, toolCalls: Array, error?: string}>}
 */
async function runAgent({
  systemPrompt,
  userPrompt,
  sharedContext = {},
  tools = [],
  maxTokens = 1024,
  temperature = 0.1,
  agentName = 'Agent',
  context,
}) {
  const hasTools = tools.length > 0;
  const maxIter = hasTools ? MAX_ITERATIONS_WITH_TOOLS : MAX_ITERATIONS_SIMPLE;

  // ----- Build the system part (goes into Llama system role) -----
  const toolDescriptions = hasTools
    ? tools
        .map(
          (t) =>
            `TOOL: ${t.name}\nDescription: ${t.description}\nParameters: ${JSON.stringify(t.parameters || {})}`
        )
        .join('\n\n')
    : '';

  const toolInstructions = hasTools
    ? `\nYou have access to the following tools. To call a tool, respond with EXACTLY this format on its own line:
TOOL_CALL: {"tool": "<tool_name>", "params": {<parameters>}}

After I execute the tool, I will give you the result. You may call multiple tools in sequence.
When you have the final answer, respond with EXACTLY:
FINAL_ANSWER: <your JSON answer>

Available tools:
${toolDescriptions}`
    : `\nYou MUST respond with valid JSON only. No explanation, no markdown, no preamble. Just the raw JSON object or array.`;

  const systemPart = `${systemPrompt}\n${toolInstructions}`;

  // ----- Build the user part (goes into Llama user role) -----
  const contextSummary = _buildContextSummary(sharedContext);
  const baseUserPart = `SHARED CONTEXT:\n${contextSummary}\n\nUSER REQUEST:\n${userPrompt}`;

  let userPart = baseUserPart;
  const allToolCalls = [];

  for (let iteration = 0; iteration < maxIter; iteration++) {
    const result = await aiService.generateTextWithSystem(systemPart, userPart, {
      maxTokens,
      temperature,
      context: context || { businessId: sharedContext.business?.id || null, feature: agentName },
    });

    if (!result.success || !result.data?.response) {
      console.error(`[${agentName}] LLM call failed at iteration ${iteration}:`, result.error);
      return { success: false, result: null, toolCalls: allToolCalls, error: result.error || 'LLM call failed' };
    }

    const response = result.data.response.trim();

    // Debug log: always show what the LLM returned
    const preview = response.length > 500 ? response.substring(0, 500) + '...' : response;
    console.log(`[${agentName}] iter=${iteration} response (${response.length} chars): ${preview}`);

    // --- Check for FINAL_ANSWER ---
    const finalAnswer = _extractFinalAnswer(response);
    if (finalAnswer !== null) {
      console.log(`[${agentName}] Completed after ${iteration + 1} iteration(s), ${allToolCalls.length} tool call(s)`);
      return { success: true, result: finalAnswer, toolCalls: allToolCalls };
    }

    // --- Check for TOOL_CALL (only when agent has tools) ---
    if (hasTools) {
      const toolCall = _extractToolCall(response);
      if (toolCall) {
        const tool = tools.find((t) => t.name === toolCall.tool);
        if (!tool) {
          // Unknown tool — add correction and continue
          userPart = `${baseUserPart}\n\nPREVIOUS ATTEMPT:\nYou called unknown tool "${toolCall.tool}". Available tools: ${tools.map((t) => t.name).join(', ')}. Try again.`;
          continue;
        }

        try {
          console.log(`[${agentName}] Calling tool: ${toolCall.tool}`, toolCall.params);
          const toolResult = await tool.execute(toolCall.params, sharedContext);
          allToolCalls.push({ tool: toolCall.tool, params: toolCall.params, result: toolResult });

          // Build the next user prompt with the tool result
          userPart = `${baseUserPart}\n\nTOOL CALL HISTORY:\nYou called ${toolCall.tool} with params: ${JSON.stringify(toolCall.params)}\nResult:\n${JSON.stringify(toolResult, null, 2)}\n\nNow provide the FINAL_ANSWER as JSON based on these results, or call another tool if needed.`;
        } catch (toolError) {
          console.error(`[${agentName}] Tool ${toolCall.tool} failed:`, toolError.message);
          userPart = `${baseUserPart}\n\nTOOL CALL HISTORY:\nYou called ${toolCall.tool} but it returned an error: ${toolError.message}\n\nTry a different approach or provide the FINAL_ANSWER with what you know.`;
        }
        continue;
      }
    }

    // --- No FINAL_ANSWER, no TOOL_CALL — try to parse raw JSON from response ---
    const parsed = _tryParseJson(response);
    if (parsed !== null) {
      console.log(`[${agentName}] Got direct JSON response (no FINAL_ANSWER prefix)`);
      return { success: true, result: parsed, toolCalls: allToolCalls };
    }

    // --- Try to salvage a truncated JSON array ---
    const partial = _tryParsePartialJsonArray(response);
    if (partial !== null && partial.length > 0) {
      console.log(`[${agentName}] Salvaged truncated JSON array with ${partial.length} items`);
      return { success: true, result: partial, toolCalls: allToolCalls };
    }

    // --- Retry with a fresh, stripped-down prompt (do NOT accumulate history) ---
    console.warn(`[${agentName}] iter=${iteration}: response not in expected format, retrying with simplified prompt`);
    userPart = `${baseUserPart}\n\nIMPORTANT: Your previous response was not valid JSON. You MUST respond with ONLY a valid JSON object or array. No explanation, no markdown code fences, no extra text. Just raw JSON.`;
  }

  console.error(`[${agentName}] Hit max iterations (${maxIter}) without a final answer`);
  return {
    success: false,
    result: null,
    toolCalls: allToolCalls,
    error: `Agent ${agentName} exceeded max iterations without producing a final answer`,
  };
}

/**
 * Run a simple agent that does not need tools (pure LLM extraction).
 * Gets fewer retry iterations since there are no tool calls to make.
 */
async function runSimpleAgent({
  systemPrompt,
  userPrompt,
  sharedContext = {},
  maxTokens = 1024,
  temperature = 0.1,
  agentName = 'SimpleAgent',
  context,
}) {
  return runAgent({
    systemPrompt,
    userPrompt,
    sharedContext,
    tools: [],
    maxTokens,
    temperature,
    agentName,
    context,
  });
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

function _extractFinalAnswer(text) {
  const match = text.match(/FINAL_ANSWER:\s*([\s\S]*)/i);
  if (!match) return null;

  let jsonStr = match[1].trim();
  jsonStr = jsonStr.replace(/^```(?:json)?\s*/i, '').replace(/\s*```\s*$/, '');

  const parsed = _tryParseJson(jsonStr);
  if (parsed !== null) return parsed;

  // The JSON after FINAL_ANSWER: might also be truncated
  const partial = _tryParsePartialJsonArray(jsonStr);
  if (partial !== null && partial.length > 0) return partial;

  return null;
}

function _extractToolCall(text) {
  const match = text.match(/TOOL_CALL:\s*(\{[\s\S]*?\})\s*$/m);
  if (!match) return null;

  try {
    const parsed = JSON.parse(match[1]);
    if (parsed.tool) return parsed;
  } catch (_) {
    // ignore
  }
  return null;
}

function _tryParseJson(text) {
  if (!text) return null;

  let cleaned = text.replace(/^```(?:json)?\s*/i, '').replace(/\s*```\s*$/, '');
  cleaned = cleaned.trim();

  try {
    return JSON.parse(cleaned);
  } catch (_) {
    // Try to extract a JSON object
    const objMatch = cleaned.match(/(\{[\s\S]*\})/);
    if (objMatch) {
      try { return JSON.parse(objMatch[1]); } catch (_2) { /* */ }
    }
    // Try to extract a JSON array
    const arrMatch = cleaned.match(/(\[[\s\S]*\])/);
    if (arrMatch) {
      try { return JSON.parse(arrMatch[1]); } catch (_2) { /* */ }
    }
  }
  return null;
}

/**
 * Attempt to salvage a truncated JSON array. The LLM often runs out of tokens
 * mid-object, producing something like: [{"name":"A",...},{"name":"B"  (no closing).
 * This finds the last complete object and closes the array.
 */
function _tryParsePartialJsonArray(text) {
  if (!text) return null;

  let cleaned = text.replace(/^```(?:json)?\s*/i, '').replace(/\s*```\s*$/, '').trim();

  // Must start with [ to be an array
  const arrStart = cleaned.indexOf('[');
  if (arrStart === -1) return null;
  cleaned = cleaned.substring(arrStart);

  // Find the last complete object boundary: "}," or "}" before the end
  // Walk backwards to find the last properly closed object
  let lastGoodEnd = -1;
  let depth = 0;
  let inString = false;
  let escape = false;

  for (let i = 0; i < cleaned.length; i++) {
    const ch = cleaned[i];
    if (escape) { escape = false; continue; }
    if (ch === '\\' && inString) { escape = true; continue; }
    if (ch === '"') { inString = !inString; continue; }
    if (inString) continue;
    if (ch === '{') depth++;
    if (ch === '}') {
      depth--;
      if (depth === 0) {
        lastGoodEnd = i;
      }
    }
  }

  if (lastGoodEnd === -1) return null;

  // Slice up to and including the last complete object, then close the array
  const salvaged = cleaned.substring(0, lastGoodEnd + 1) + ']';

  try {
    const result = JSON.parse(salvaged);
    if (Array.isArray(result) && result.length > 0) return result;
  } catch (_) {
    // ignore
  }
  return null;
}

function _buildContextSummary(ctx) {
  if (!ctx || typeof ctx !== 'object') return '(none)';

  const parts = [];
  if (ctx.business) {
    const b = ctx.business;
    parts.push(
      `Business: ${b.name} (id: ${b.id}, category: ${b.category_name || b.subcategory_name || 'N/A'}, subcategoryId: ${b.subcategory_id || 'N/A'})`
    );
  }
  if (ctx.existingServices?.length) {
    parts.push(`Existing services for this business: ${ctx.existingServices.length} total`);
    const sample = ctx.existingServices
      .slice(0, 5)
      .map((s) => `"${s.name}" (cat: ${s.category}, id: ${s.id})`)
      .join(', ');
    parts.push(`  Sample: ${sample}${ctx.existingServices.length > 5 ? '...' : ''}`);
  }
  if (ctx.serviceCategories?.length) {
    parts.push(`Known service categories: ${ctx.serviceCategories.length} total`);
  }
  if (ctx.businessCategories?.length) {
    parts.push(`Business categories/subcategories: ${ctx.businessCategories.length}`);
  }
  if (ctx.processingLog?.length) {
    const last3 = ctx.processingLog.slice(-3).join(' | ');
    parts.push(`Recent log: ${last3}`);
  }

  return parts.length ? parts.join('\n') : '(none)';
}

module.exports = { runAgent, runSimpleAgent };
