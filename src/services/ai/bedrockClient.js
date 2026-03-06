const { BedrockRuntimeClient, InvokeModelCommand, InvokeModelWithResponseStreamCommand } = require('@aws-sdk/client-bedrock-runtime');
const config = require('../../config/config');
const { estimateTokens, calculateCostCents } = require('./aiCostRates');

/**
 * AWS Bedrock AI Client — Multi-model text generation.
 *
 * Models:
 *   - 'llama'  (default) — Llama 3.3 via IAM credentials + InvokeModel API
 *   - 'sonnet' — Claude Sonnet via bearer token + Converse API
 *   - 'opus'   — Claude Opus via bearer token + Converse API
 *
 * Default is 'llama' — all existing callers are unaffected.
 *
 * AI Cost Tracking:
 *   Pass an optional `context` object { businessId, feature } to any generation
 *   method to log usage to `ai_usage_log`. Callers that omit context still work
 *   — no logging occurs.
 */
class BedrockClient {
  constructor() {
    this.bedrockRuntime = new BedrockRuntimeClient({
      credentials: {
        accessKeyId: config.aws.accessKeyId,
        secretAccessKey: config.aws.secretAccessKey,
      },
      region: config.aws.region
    });
    
    this.inferenceProfileArn = config.aws.inferenceProfileArn;
    this._prisma = null;
  }

  _getPrisma() {
    if (!this._prisma) {
      this._prisma = require('../../config/database');
    }
    return this._prisma;
  }

  /**
   * Fire-and-forget usage log. Never blocks or throws.
   * @param {Object|null} context - { businessId: number, feature: string }
   * @param {string} model - llama | sonnet | opus
   * @param {number} inputTokens
   * @param {number} outputTokens
   * @param {number|null} durationMs
   */
  _logUsage(context, model, inputTokens, outputTokens, durationMs) {
    if (!context || !context.businessId) return;
    const totalTokens = inputTokens + outputTokens;
    const costCents = calculateCostCents(model, inputTokens, outputTokens);
    this._getPrisma().ai_usage_log.create({
      data: {
        business_id: context.businessId,
        feature: context.feature || 'UNKNOWN',
        model,
        input_tokens: inputTokens,
        output_tokens: outputTokens,
        total_tokens: totalTokens,
        estimated_cost_cents: costCents,
        duration_ms: durationMs || null,
      },
    }).catch(err => console.error('[AIUsage] Failed to log:', err.message));
  }

  // ===========================================================================
  // Claude (Sonnet / Opus) — Converse API with Bearer Token
  // ===========================================================================

  /**
   * Generate text using Claude (Sonnet / Opus) via Bedrock Converse API.
   * Uses bearer-token auth (short-term tokens from env).
   *
   * @param {string} prompt - User prompt
   * @param {Object} opts
   * @param {'sonnet'|'opus'} opts.model
   * @param {number}  [opts.maxTokens=2048]
   * @param {number}  [opts.temperature=0.5]
   * @param {string}  [opts.systemPrompt]
   * @param {Object}  [opts.context] - { businessId, feature } for AI cost tracking
   * @returns {Promise<{success:boolean, text?:string, error?:string, durationMs?:number, stopReason?:string, usage?:{inputTokens:number, outputTokens:number}}>}
   */
  async generateClaudeText(prompt, opts = {}) {
    const { model = 'sonnet', maxTokens = 2048, temperature = 0.5, systemPrompt, context } = opts;

    const token = model === 'opus' ? config.aws.opusBedrockToken : config.aws.sonnetBedrockToken;
    const modelArn = model === 'opus' ? config.aws.opusModelArn : config.aws.sonnetModelArn;

    if (!token) {
      const envName = model === 'opus' ? 'OPUS_BEDROCK_API_SHORT_TERM_TOKEN' : 'SONNET_BEDROCK_API_SHORT_TERM_TOKEN';
      return { success: false, error: `${model} Bedrock bearer token not configured. Set ${envName} env var.` };
    }
    if (!modelArn) {
      const envName = model === 'opus' ? 'OPUS_BEDROCK_MODEL_ARN' : 'SONNET_BEDROCK_MODEL_ARN';
      return { success: false, error: `${model} Bedrock model ARN not configured. Set ${envName} env var.` };
    }

    const region = config.aws.region || 'us-east-1';
    const url = `https://bedrock-runtime.${region}.amazonaws.com/model/${encodeURIComponent(modelArn)}/converse`;

    const messages = [{ role: 'user', content: [{ text: prompt }] }];
    const body = {
      messages,
      inferenceConfig: { maxTokens, temperature },
    };
    if (systemPrompt) {
      body.system = [{ text: systemPrompt }];
    }

    const startTime = Date.now();

    try {
      console.log(`[Bedrock:${model}] Generating text...`, {
        promptLength: prompt.length,
        temperature,
        maxTokens,
        hasSystemPrompt: !!systemPrompt,
      });

      const response = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(120_000),
      });

      const durationMs = Date.now() - startTime;
      const responseText = await response.text();

      if (!response.ok) {
        console.error(`[Bedrock:${model}] API error ${response.status}:`, responseText.slice(0, 300));
        return {
          success: false,
          error: `Bedrock ${model} API error (${response.status}): ${responseText.slice(0, 200)}`,
          durationMs,
        };
      }

      const parsed = JSON.parse(responseText);
      const text = parsed.output?.message?.content?.[0]?.text;

      if (!text) {
        console.warn(`[Bedrock:${model}] No text in response`);
        return { success: false, error: 'No text generated - API returned empty response', durationMs };
      }

      const stopReasonMap = { end_turn: 'stop', max_tokens: 'length' };
      const stopReason = stopReasonMap[parsed.stopReason] ?? parsed.stopReason;

      console.log(`[Bedrock:${model}] Text generation successful`, {
        outputLength: text.length,
        durationMs,
        stopReason: parsed.stopReason,
      });

      const inputTokens = parsed.usage?.inputTokens || 0;
      const outputTokens = parsed.usage?.outputTokens || 0;
      this._logUsage(context, model, inputTokens, outputTokens, durationMs);

      return {
        success: true,
        text: text.trim(),
        durationMs,
        stopReason,
        usage: { inputTokens, outputTokens },
      };
    } catch (error) {
      const durationMs = Date.now() - startTime;
      const errorMessage = error instanceof Error ? error.message : String(error);
      console.error(`[Bedrock:${model}] Text generation failed:`, { error: errorMessage, durationMs });
      return { success: false, error: errorMessage, durationMs };
    }
  }

  /**
   * Generate text using the specified inference profile.
   * 
   * @param {string} prompt - The input prompt for text generation
   * @param {number} maxTokens - Maximum number of tokens to generate (default: 150)
   * @param {number} temperature - Controls randomness in the output (default: 0.7)
   * @param {'llama'|'sonnet'|'opus'} [model='llama'] - Which model to use
   * @param {Object} [context] - { businessId, feature } for AI cost tracking
   * @returns {Promise<string|null>} Generated text response or null if error
   */
  async generateText(prompt, maxTokens = 150, temperature = 0.7, model = 'llama', context = null) {
    if (model === 'sonnet' || model === 'opus') {
      const result = await this.generateClaudeText(prompt, { model, maxTokens, temperature, context });
      return result.success ? result.text : null;
    }

    const startTime = Date.now();
    try {
      const formattedPrompt = `<|begin_of_text|><|start_header_id|>user<|end_header_id|>

${prompt}<|eot_id|><|start_header_id|>assistant<|end_header_id|>

`;

      const requestBody = {
        prompt: formattedPrompt,
        temperature: temperature,
        top_p: 0.9,
        max_gen_len: maxTokens
      };

      const command = new InvokeModelCommand({
        modelId: this.inferenceProfileArn,
        body: JSON.stringify(requestBody)
      });

      const response = await this.bedrockRuntime.send(command);
      
      const responseBodyText = new TextDecoder().decode(response.body);
      const responseBody = JSON.parse(responseBodyText);
      const generatedText = responseBody.generation;

      const durationMs = Date.now() - startTime;
      this._logUsage(context, 'llama', estimateTokens(formattedPrompt), estimateTokens(generatedText), durationMs);

      return generatedText;

    } catch (error) {
      console.error('Error generating text:', error.message);
      return null;
    }
  }

  /**
   * Generate streaming text response for ultra-low latency applications
   * This method yields tokens as they are generated for immediate TTS processing
   * 
   * @param {string} prompt - The input prompt for text generation
   * @param {number} maxTokens - Maximum number of tokens to generate (default: 150)
   * @param {number} temperature - Controls randomness in the output (default: 0.7)
   * @param {Object} [context] - { businessId, feature } for AI cost tracking
   * @returns {AsyncGenerator<string>} Stream of generated tokens
   */
  async* generateStreamingText(prompt, maxTokens = 150, temperature = 0.7, context = null) {
    const startTime = Date.now();
    let fullOutput = '';
    try {
      console.log('🔄 Starting streaming text generation...');
      
      const formattedPrompt = `<|begin_of_text|><|start_header_id|>user<|end_header_id|>

${prompt}<|eot_id|><|start_header_id|>assistant<|end_header_id|>

`;

      const requestBody = {
        prompt: formattedPrompt,
        temperature: temperature,
        top_p: 0.9,
        max_gen_len: maxTokens
      };

      const command = new InvokeModelWithResponseStreamCommand({
        modelId: this.inferenceProfileArn,
        body: JSON.stringify(requestBody)
      });

      console.log('📡 Invoking streaming command...');
      const response = await this.bedrockRuntime.send(command);
      
      if (!response.body) {
        console.error('❌ No response body received from streaming API');
        return;
      }

      console.log('✅ Streaming response received, processing chunks...');
      
      let tokenCount = 0;
      let currentToken = '';

      for await (const chunk of response.body) {
        if (chunk.chunk?.bytes) {
          try {
            const chunkText = new TextDecoder().decode(chunk.chunk.bytes);
            const chunkData = JSON.parse(chunkText);
            
            if (chunkData.generation) {
              tokenCount++;
              currentToken = chunkData.generation;
              fullOutput += currentToken;
              
              const cleanedToken = this.cleanTokenForVoice(currentToken);
              
              if (cleanedToken) {
                console.log(`📡 Streaming token ${tokenCount}: "${cleanedToken}"`);
                yield cleanedToken;
              }
            }
            
          } catch (parseError) {
            console.warn('⚠️ Error parsing chunk:', parseError.message);
            continue;
          }
        }
      }

      const durationMs = Date.now() - startTime;
      this._logUsage(context, 'llama', estimateTokens(formattedPrompt), estimateTokens(fullOutput), durationMs);
      console.log(`✅ Streaming complete. Total tokens generated: ${tokenCount}`);

    } catch (error) {
      console.error('❌ Error in streaming text generation:', error);
      yield "I apologize, but I'm experiencing technical difficulties. How else can I help you?";
    }
  }

  /**
   * Clean token for voice output - remove artifacts and format appropriately
   * @param {string} token - Raw token from AI model
   * @returns {string} Cleaned token suitable for TTS
   */
  cleanTokenForVoice(token) {
    if (!token || typeof token !== 'string') return '';

    // Remove Llama formatting artifacts
    let cleaned = token
      .replace(/<\|eot_id\|>/g, '')
      .replace(/<\|start_header_id\|>/g, '')
      .replace(/<\|end_header_id\|>/g, '')
      .replace(/<\|begin_of_text\|>/g, '')
      .replace(/assistant<\|end_header_id\|>/g, '')
      .replace(/user<\|end_header_id\|>/g, '')
      .trim();

    // Remove excessive whitespace and newlines
    cleaned = cleaned.replace(/\s+/g, ' ').trim();

    // Don't return tokens that are too short or just punctuation
    if (cleaned.length < 2) return '';
    if (/^[^\w\s]+$/.test(cleaned)) return ''; // Only punctuation

    return cleaned;
  }

  /**
   * Generate text with separate system and user prompts.
   *
   * @param {string} systemPrompt - System instructions (role, rules, output format)
   * @param {string} userPrompt   - The actual user request / data
   * @param {number} maxTokens    - Maximum tokens to generate (default: 1024)
   * @param {number} temperature  - Controls randomness (default: 0.1)
   * @param {'llama'|'sonnet'|'opus'} [model='llama'] - Which model to use
   * @param {Object} [context] - { businessId, feature } for AI cost tracking
   * @returns {Promise<string|null>} Generated text response or null on error
   */
  async generateTextWithSystem(systemPrompt, userPrompt, maxTokens = 1024, temperature = 0.1, model = 'llama', context = null) {
    if (model === 'sonnet' || model === 'opus') {
      const result = await this.generateClaudeText(userPrompt, {
        model, maxTokens, temperature, systemPrompt, context,
      });
      return result.success ? result.text : null;
    }

    const startTime = Date.now();
    try {
      const formattedPrompt = `<|begin_of_text|><|start_header_id|>system<|end_header_id|>

${systemPrompt}<|eot_id|><|start_header_id|>user<|end_header_id|>

${userPrompt}<|eot_id|><|start_header_id|>assistant<|end_header_id|>

`;

      const requestBody = {
        prompt: formattedPrompt,
        temperature: temperature,
        top_p: 0.9,
        max_gen_len: maxTokens,
      };

      const command = new InvokeModelCommand({
        modelId: this.inferenceProfileArn,
        body: JSON.stringify(requestBody),
      });

      const response = await this.bedrockRuntime.send(command);
      const responseBodyText = new TextDecoder().decode(response.body);
      const responseBody = JSON.parse(responseBodyText);
      const generatedText = responseBody.generation;

      const durationMs = Date.now() - startTime;
      this._logUsage(context, 'llama', estimateTokens(formattedPrompt), estimateTokens(generatedText), durationMs);

      return generatedText;
    } catch (error) {
      console.error('Error generating text with system prompt:', error.message);
      return null;
    }
  }

  /**
   * Generate text with custom parameters
   * 
   * @param {Object} options - Generation options
   * @param {string} options.prompt - The input prompt
   * @param {number} options.maxTokens - Maximum tokens to generate
   * @param {number} options.temperature - Temperature for randomness
   * @param {number} options.topP - Top-p sampling parameter
   * @param {string} options.systemPrompt - System prompt (used by Claude, folded into Llama prompt)
   * @param {'llama'|'sonnet'|'opus'} [options.model='llama'] - Which model to use
   * @param {Object} [options.context] - { businessId, feature } for AI cost tracking
   * @returns {Promise<string|null>} Generated text response or null if error
   */
  async generateTextWithOptions(options) {
    const {
      prompt,
      maxTokens = 150,
      temperature = 0.7,
      topP = 0.9,
      systemPrompt,
      model = 'llama',
      context = null,
    } = options;

    if (model === 'sonnet' || model === 'opus') {
      const result = await this.generateClaudeText(prompt, {
        model, maxTokens, temperature, systemPrompt, context,
      });
      return result.success ? result.text : null;
    }

    const startTime = Date.now();
    try {
      const formattedPrompt = systemPrompt
        ? `<|begin_of_text|><|start_header_id|>system<|end_header_id|>\n\n${systemPrompt}<|eot_id|><|start_header_id|>user<|end_header_id|>\n\n${prompt}<|eot_id|><|start_header_id|>assistant<|end_header_id|>\n\n`
        : `<|begin_of_text|><|start_header_id|>user<|end_header_id|>\n\n${prompt}<|eot_id|><|start_header_id|>assistant<|end_header_id|>\n\n`;

      const requestBody = {
        prompt: formattedPrompt,
        temperature: temperature,
        top_p: topP,
        max_gen_len: maxTokens
      };

      const command = new InvokeModelCommand({
        modelId: this.inferenceProfileArn,
        body: JSON.stringify(requestBody)
      });

      const response = await this.bedrockRuntime.send(command);
      
      const responseBodyText = new TextDecoder().decode(response.body);
      const responseBody = JSON.parse(responseBodyText);
      const generatedText = responseBody.generation;

      const durationMs = Date.now() - startTime;
      this._logUsage(context, 'llama', estimateTokens(formattedPrompt), estimateTokens(generatedText), durationMs);

      return generatedText;

    } catch (error) {
      console.error('Error generating text with options:', error.message);
      return null;
    }
  }

  /**
   * Check if the Bedrock client is properly configured
   * 
   * @returns {boolean} True if all required configuration is present
   */
  isConfigured() {
    return !!(
      config.aws.accessKeyId &&
      config.aws.secretAccessKey &&
      config.aws.region &&
      this.inferenceProfileArn
    );
  }

  /**
   * Get client configuration status
   * 
   * @returns {Object} Configuration status object
   */
  getStatus() {
    return {
      configured: this.isConfigured(),
      region: config.aws.region,
      hasCredentials: !!(config.aws.accessKeyId && config.aws.secretAccessKey),
      hasInferenceProfile: !!this.inferenceProfileArn,
      hasSonnet: !!(config.aws.sonnetBedrockToken && config.aws.sonnetModelArn),
      hasOpus: !!(config.aws.opusBedrockToken && config.aws.opusModelArn),
      streamingSupported: true
    };
  }
}

module.exports = BedrockClient;