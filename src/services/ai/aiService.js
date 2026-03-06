const BedrockClient = require('./bedrockClient');

class AIService {
  constructor() {
    this.bedrockClient = new BedrockClient();
  }

  /**
   * Generate text using AI
   * 
   * @param {string} prompt - The input prompt for text generation
   * @param {Object} options - Generation options
   * @param {number} options.maxTokens - Maximum tokens to generate
   * @param {number} options.temperature - Temperature for randomness
   * @param {'llama'|'sonnet'|'opus'} [options.model='llama'] - Which model to use
   * @param {Object} [options.context] - { businessId, feature } for AI cost tracking
   * @returns {Promise<Object>} Response object with success status and data
   */
  async generateText(prompt, options = {}) {
    try {
      if (!this.bedrockClient.isConfigured()) {
        return {
          success: false,
          error: 'AI service is not properly configured',
          data: null
        };
      }

      const { maxTokens = 512, temperature = 0.7, model = 'llama', context = null } = options;
      
      const response = await this.bedrockClient.generateText(prompt, maxTokens, temperature, model, context);
      
      if (response) {
        return {
          success: true,
          data: {
            response: response,
            prompt: prompt,
            options: { maxTokens, temperature, model }
          },
          message: 'Text generated successfully'
        };
      } else {
        return {
          success: false,
          error: 'Failed to generate text response',
          data: null
        };
      }
    } catch (error) {
      console.error('Error in AIService.generateText:', error);
      return {
        success: false,
        error: error.message || 'Internal AI service error',
        data: null
      };
    }
  }

  /**
   * Generate text with separate system and user prompts.
   *
   * @param {string} systemPrompt - System instructions
   * @param {string} userPrompt   - User request / data
   * @param {Object} options      - { maxTokens, temperature, model, context }
   * @param {'llama'|'sonnet'|'opus'} [options.model='llama'] - Which model to use
   * @param {Object} [options.context] - { businessId, feature } for AI cost tracking
   * @returns {Promise<Object>}   Same shape as generateText
   */
  async generateTextWithSystem(systemPrompt, userPrompt, options = {}) {
    try {
      if (!this.bedrockClient.isConfigured()) {
        return { success: false, error: 'AI service is not properly configured', data: null };
      }

      const { maxTokens = 1024, temperature = 0.1, model = 'llama', context = null } = options;

      const response = await this.bedrockClient.generateTextWithSystem(
        systemPrompt,
        userPrompt,
        maxTokens,
        temperature,
        model,
        context
      );

      if (response) {
        return {
          success: true,
          data: { response, systemPrompt, userPrompt, options: { maxTokens, temperature, model } },
          message: 'Text generated successfully',
        };
      }
      return { success: false, error: 'Failed to generate text response', data: null };
    } catch (error) {
      console.error('Error in AIService.generateTextWithSystem:', error);
      return { success: false, error: error.message || 'Internal AI service error', data: null };
    }
  }

  /**
   * Generate streaming text response for ultra-low latency voice applications
   * Used by WebSocket AI receptionist for immediate TTS processing
   * 
   * @param {string} prompt - The input prompt for text generation
   * @param {Object} businessContext - Business context for personalized responses
   * @param {Object} options - Generation options
   * @param {number} options.maxTokens - Maximum tokens to generate (default: 150 for voice)
   * @param {number} options.temperature - Temperature for randomness (default: 0.7)
   * @param {Object} [options.context] - { businessId, feature } for AI cost tracking
   * @returns {AsyncGenerator<string>} Stream of generated tokens for immediate TTS
   */
  async* generateStreamingResponse(prompt, businessContext = null, options = {}) {
    try {
      if (!this.bedrockClient.isConfigured()) {
        console.error('❌ AI service is not properly configured for streaming');
        yield "I'm experiencing technical difficulties. Let me transfer you to someone who can help.";
        return;
      }

      const { maxTokens = 150, temperature = 0.7, context = null } = options;
      
      console.log('🚀 Starting streaming AI response generation...');
      console.log('📝 Prompt length:', prompt.length);
      console.log('⚙️ Options:', { maxTokens, temperature });

      // Enhanced prompt for voice interaction
      const voiceOptimizedPrompt = this.optimizePromptForVoice(prompt, businessContext);
      
      console.log('🎯 Calling bedrock streaming API...');
      
      let tokenCount = 0;
      let totalResponse = '';

      for await (const token of this.bedrockClient.generateStreamingText(voiceOptimizedPrompt, maxTokens, temperature, context)) {
        tokenCount++;
        totalResponse += token;
        
        // Additional voice-specific token cleaning
        const voiceReadyToken = this.prepareTokenForVoice(token);
        
        if (voiceReadyToken) {
          console.log(`🎙️ Voice token ${tokenCount}: "${voiceReadyToken}"`);
          yield voiceReadyToken;
        }

        // Rate limiting for smooth TTS
        if (tokenCount % 3 === 0) {
          await this.sleep(25); // Small pause every 3 tokens
        }
      }

      console.log(`✅ Streaming response complete: ${tokenCount} tokens, ${totalResponse.length} characters`);

    } catch (error) {
      console.error('❌ Error in streaming response generation:', error);
      
      // Fallback error response
      yield "I apologize for the technical difficulty. How else can I help you today?";
    }
  }

  /**
   * Optimize prompt for voice interaction - shorter, more conversational responses
   * @param {string} prompt - Original prompt
   * @param {Object} businessContext - Business context
   * @returns {string} Voice-optimized prompt
   */
  optimizePromptForVoice(prompt, businessContext) {
    const baseInstructions = `
VOICE INTERACTION GUIDELINES:
- Keep responses under 50 words for voice clarity
- Use natural, conversational language
- Avoid technical jargon
- Be direct and helpful
- End with a clear question or next step when appropriate

${businessContext ? `BUSINESS CONTEXT:
- Business: ${businessContext.name}
- Phone: ${businessContext.phone_number}
- Services available: ${businessContext.services?.slice(0, 3).map(s => s.service_name).join(', ')}

` : ''}${prompt}

Response (keep it concise and conversational for voice):`;

    return baseInstructions;
  }

  /**
   * Prepare token specifically for voice output
   * @param {string} token - Raw token
   * @returns {string} Voice-ready token
   */
  prepareTokenForVoice(token) {
    if (!token || typeof token !== 'string') return '';

    let voiceToken = token.trim();

    // Replace text-to-speech unfriendly characters
    voiceToken = voiceToken
      .replace(/&/g, 'and')
      .replace(/\$/g, 'dollars')
      .replace(/%/g, 'percent')
      .replace(/@/g, 'at')
      .replace(/\+/g, 'plus')
      .replace(/=/g, 'equals')
      .replace(/\*/g, '')
      .replace(/[^\w\s\.,!?'-]/g, ''); // Remove special characters

    // Normalize spacing
    voiceToken = voiceToken.replace(/\s+/g, ' ').trim();

    // Don't return empty or very short tokens
    if (voiceToken.length < 2) return '';

    return voiceToken;
  }

  /**
   * Sleep utility for rate limiting
   * @param {number} ms - Milliseconds to sleep
   * @returns {Promise<void>}
   */
  sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
  }

  /**
   * Generate text with advanced options
   * 
   * @param {Object} options - Generation options
   * @param {string} options.prompt - The input prompt
   * @param {number} options.maxTokens - Maximum tokens to generate
   * @param {number} options.temperature - Temperature for randomness
   * @param {number} options.topP - Top-p sampling parameter
   * @param {string} options.systemPrompt - System prompt
   * @param {'llama'|'sonnet'|'opus'} [options.model='llama'] - Which model to use
   * @param {Object} [options.context] - { businessId, feature } for AI cost tracking
   * @returns {Promise<Object>} Response object with success status and data
   */
  async generateTextAdvanced(options) {
    try {
      if (!this.bedrockClient.isConfigured()) {
        return {
          success: false,
          error: 'AI service is not properly configured',
          data: null
        };
      }

      const response = await this.bedrockClient.generateTextWithOptions(options);
      
      if (response) {
        return {
          success: true,
          data: {
            response: response,
            options: options
          },
          message: 'Text generated successfully with advanced options'
        };
      } else {
        return {
          success: false,
          error: 'Failed to generate text response',
          data: null
        };
      }
    } catch (error) {
      console.error('Error in AIService.generateTextAdvanced:', error);
      return {
        success: false,
        error: error.message || 'Internal AI service error',
        data: null
      };
    }
  }

  /**
   * Generate business description
   * 
   * @param {Object} businessData - Business information
   * @param {string} businessData.name - Business name
   * @param {string} businessData.category - Business category
   * @param {string} businessData.services - Services offered
   * @param {string} businessData.location - Business location
   * @returns {Promise<Object>} Response object with generated description
   */
  async generateBusinessDescription(businessData) {
    const { name, category, services, location } = businessData;
    
    const prompt = `Generate a professional business description for the following business:

Business Name: ${name}
Category: ${category}
Services: ${services}
Location: ${location}

Please create a compelling, professional description that highlights the business's strengths and appeals to potential customers. The description should be between 100-200 words.`;

    return await this.generateText(prompt, { maxTokens: 300, temperature: 0.8 });
  }

  /**
   * Generate service descriptions
   * 
   * @param {Object} serviceData - Service information
   * @param {string} serviceData.name - Service name
   * @param {string} serviceData.category - Service category
   * @param {number} serviceData.duration - Service duration in minutes
   * @param {number} serviceData.price - Service price
   * @returns {Promise<Object>} Response object with generated description
   */
  async generateServiceDescription(serviceData) {
    const { name, category, duration, price } = serviceData;
    
    const prompt = `Generate a professional service description for the following service:

Service Name: ${name}
Category: ${category}
Duration: ${duration} minutes
Price: $${price}

Please create an engaging description that explains what the service includes and its benefits. The description should be between 50-100 words.`;

    return await this.generateText(prompt, { maxTokens: 200, temperature: 0.7 });
  }

  /**
   * Generate marketing content
   * 
   * @param {Object} contentData - Content information
   * @param {string} contentData.type - Type of content (email, social, blog, etc.)
   * @param {string} contentData.topic - Content topic
   * @param {string} contentData.tone - Desired tone (professional, casual, friendly, etc.)
   * @param {string} contentData.target - Target audience
   * @returns {Promise<Object>} Response object with generated content
   */
  async generateMarketingContent(contentData) {
    const { type, topic, tone, target } = contentData;
    
    const prompt = `Generate ${type} marketing content with the following specifications:

Topic: ${topic}
Tone: ${tone}
Target Audience: ${target}

Please create engaging marketing content that is appropriate for the specified type and audience. Make it compelling and actionable.`;

    return await this.generateText(prompt, { maxTokens: 400, temperature: 0.8 });
  }

  /**
   * Check if AI service is configured and available
   * 
   * @returns {Object} Service status
   */
  getStatus() {
    const bedrockStatus = this.bedrockClient.getStatus();
    
    return {
      available: bedrockStatus.configured,
      provider: 'AWS Bedrock',
      defaultModel: 'llama',
      availableModels: [
        'llama',
        ...(bedrockStatus.hasSonnet ? ['sonnet'] : []),
        ...(bedrockStatus.hasOpus ? ['opus'] : []),
      ],
      region: bedrockStatus.region,
      configured: bedrockStatus.configured,
      streamingSupported: bedrockStatus.streamingSupported || false,
      details: bedrockStatus
    };
  }

  /**
   * Test the AI service with a simple prompt
   * 
   * @returns {Promise<Object>} Test result
   */
  async testService() {
    const testPrompt = "Write a short greeting message for a business website.";
    
    const result = await this.generateText(testPrompt, { maxTokens: 100, temperature: 0.5 });
    
    return {
      ...result,
      testPrompt: testPrompt
    };
  }

  /**
   * Test streaming functionality
   * 
   * @returns {Promise<Object>} Streaming test result
   */
  async testStreamingService() {
    console.log('🧪 Testing streaming AI service...');
    
    const testPrompt = "Hello! How can I help you today?";
    let tokenCount = 0;
    let fullResponse = '';
    
    try {
      for await (const token of this.generateStreamingResponse(testPrompt)) {
        tokenCount++;
        fullResponse += token;
        console.log(`Test token ${tokenCount}: "${token}"`);
        
        if (tokenCount >= 5) break; // Limit test
      }
      
      return {
        success: true,
        message: 'Streaming test completed successfully',
        data: {
          tokenCount,
          fullResponse,
          testPrompt
        }
      };
      
    } catch (error) {
      return {
        success: false,
        error: error.message,
        data: null
      };
    }
  }
}

module.exports = new AIService(); 