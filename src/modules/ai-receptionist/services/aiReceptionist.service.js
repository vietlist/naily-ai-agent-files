const prisma = require('../../../config/database');
const AIService = require('../../../services/ai/aiService');
const AIReceptionistPromptManager = require('../../../prompts/managers/aiReceptionistPromptManager');
const ResponseProcessor = require('../../../prompts/utils/responseProcessor');
const { redis, tokenManager } = require('../../../config/redis');
const twilio = require('twilio');
const AIAppointmentBookingService = require('./aiAppointmentBooking.service');
const TemplateTriggerService = require('../../../services/templateTrigger.service');

/**
 * AI Receptionist Service
 * 
 * TTS is now handled via AWS Polly in the WebSocket controller (Media Streams)
 * This service focuses on AI response generation and business logic
 */
class AIReceptionistService {
  constructor() {
    this.aiService = AIService;
    // Note: TTS is now handled via AWS Polly in aiReceptionistWebSocket.controller.js
    this.redisTokenManager = tokenManager;
    this.redis = redis;
    this.appointmentBooking = new AIAppointmentBookingService();
    this.templateTrigger = new TemplateTriggerService();
    this.maxConversationTurns = 5; // Limit conversation length
    this.conversationSessions = new Map(); // In-memory session storage
    this.promptManagers = new Map(); // Cache prompt managers per business
    this.CONTEXT_EXPIRY = 30 * 60; // 30 minutes context expiry
    this.SUMMARIZE_AFTER = 3; // Summarize after 3 messages
  }

  /**
   * Get recent appointment history for phone number (real-time DB lookup)
   * This is the only real-time DB query needed for AI receptionist
   * @param {string} phoneNumber - Customer phone number
   * @param {number} businessId - Business ID to filter appointments
   * @returns {Promise<Array>} Recent appointments for customer recognition
   */
  async getRecentAppointments(phoneNumber, businessId) {
    try {
      if (!phoneNumber) return [];
      
      // Clean phone number (remove non-digits)
      const cleanPhone = phoneNumber.replace(/\D/g, '');
      if (cleanPhone.length < 10) return [];
      
      console.log(`📞 Looking up appointments for phone ending in ${cleanPhone.slice(-4)}`);
      
      // Get last 5 appointments from past 2 years (for customer recognition)
      const twoYearsAgo = new Date();
      twoYearsAgo.setFullYear(twoYearsAgo.getFullYear() - 2);
      
      // First try appointment_participant table (current structure)
      let appointments = await prisma.appointment_participant.findMany({
        where: {
          guest_phone: {
            endsWith: cleanPhone.slice(-10) // Match last 10 digits
          },
          appointment: {
            business_id: parseInt(businessId),
            status: {
              in: ['completed', 'confirmed', 'checked_in']
            },
            scheduled_date: {
              gte: twoYearsAgo
            }
          }
        },
        include: {
          appointment: {
            select: {
              id: true,
              scheduled_date: true,
              scheduled_time: true,
              status: true,
              total_amount: true,
              created_at: true,
              // Get service details for preferences
              appointment_services: {
                select: {
                  service_name: true,
                  service_price: true,
                  service_category: true
                }
              }
            }
          }
        },
        orderBy: {
          created_at: 'desc'
        },
        take: 5
      });
      
      // If no results, try the appointment table directly (fallback)
      if (appointments.length === 0) {
        const directAppointments = await prisma.appointment.findMany({
          where: {
            phone_number: {
              contains: cleanPhone.slice(-10)
            },
            business_id: parseInt(businessId),
            created_at: {
              gte: twoYearsAgo
            }
          },
          select: {
            id: true,
            appointment_date: true,
            appointment_time: true,
            status: true,
            total_amount: true,
            created_at: true,
            appointment_services: {
              select: {
                service_name: true,
                service_price: true,
                service_category: true
              }
            }
          },
          orderBy: {
            appointment_date: 'desc'
          },
          take: 5
        });
        
        // Convert to participant format for consistency
        appointments = directAppointments.map(apt => ({
          appointment: apt
        }));
      }
      
      console.log(`📞 Found ${appointments.length} recent appointments for customer recognition`);
      return appointments;
      
    } catch (error) {
      console.error('❌ Error fetching recent appointments:', error);
      return [];
    }
  }

  /**
   * Store conversation context in Redis
   * @param {string} callSid - Twilio call SID
   * @param {string} userMessage - User's message
   * @param {string} aiResponse - AI's response
   * @param {Object} businessContext - Business information
   * @returns {Promise<Object>} Updated conversation context
   */
  async storeConversationContext(callSid, userMessage, aiResponse, businessContext) {
    try {
      const contextKey = `ai_conversation:${callSid}`;
      
      // Get existing context
      let conversationData = await this.getConversationContext(callSid);
      
      if (!conversationData) {
        conversationData = {
          callSid,
          businessId: businessContext.id,
          businessName: businessContext.name,
          messages: [],
          messageCount: 0,
          summary: '',
          startedAt: new Date().toISOString(),
          lastUpdated: new Date().toISOString()
        };
      }

      // Add new message pair
      conversationData.messages.push({
        timestamp: new Date().toISOString(),
        user: userMessage,
        ai: aiResponse,
        messageNumber: conversationData.messageCount + 1
      });
      
      conversationData.messageCount += 1;
      conversationData.lastUpdated = new Date().toISOString();

      // Check if we need to summarize
      if (conversationData.messageCount >= this.SUMMARIZE_AFTER && conversationData.messageCount % this.SUMMARIZE_AFTER === 0) {
        console.log(`📝 Generating summary after ${conversationData.messageCount} messages for call ${callSid}`);
        conversationData.summary = await this.generateConversationSummary(conversationData, businessContext);
        
        // Keep only recent messages after summarizing
        const recentMessages = conversationData.messages.slice(-2); // Keep last 2 message pairs
        conversationData.messages = recentMessages;
      }

      // Store updated context in Redis
      await this.redisTokenManager.setKey(
        contextKey, 
        JSON.stringify(conversationData), 
        this.CONTEXT_EXPIRY
      );

      console.log(`💾 Stored conversation context for ${callSid}, message count: ${conversationData.messageCount}`);
      return conversationData;

    } catch (error) {
      console.error('❌ Error storing conversation context:', error);
      return null;
    }
  }

  /**
   * Get conversation context from Redis
   * @param {string} callSid - Twilio call SID
   * @returns {Promise<Object|null>} Conversation context
   */
  async getConversationContext(callSid) {
    try {
      const contextKey = `ai_conversation:${callSid}`;
      const contextData = await this.redisTokenManager.getKey(contextKey);
      
      if (contextData) {
        return JSON.parse(contextData);
      }
      
      return null;
    } catch (error) {
      console.error('❌ Error getting conversation context:', error);
      return null;
    }
  }

  /**
   * Generate conversation summary using AI
   * @param {Object} conversationData - Full conversation data
   * @param {Object} businessContext - Business information
   * @returns {Promise<string>} Generated summary
   */
  async generateConversationSummary(conversationData, businessContext) {
    try {
      const messagesText = conversationData.messages.map((msg, index) => 
        `Message ${index + 1}:\nCustomer: ${msg.user}\nAI: ${msg.ai}`
      ).join('\n\n');

      const summaryPrompt = `You are summarizing a phone conversation between a customer and AI receptionist for ${businessContext.name}.

CONVERSATION HISTORY:
${messagesText}

PREVIOUS SUMMARY: ${conversationData.summary || 'None'}

Create a concise summary (under 100 words) that captures:
1. What the customer is interested in or asking about
2. Key information already provided to the customer
3. Customer's current needs or next steps
4. Any specific preferences or requirements mentioned

This summary will help continue the conversation context in future interactions.

Summary:`;

      const aiResponse = await this.aiService.generateText(summaryPrompt, {
        maxTokens: 150,
        temperature: 0.3,
        context: { businessId: businessContext.id, feature: 'AI_RECEPTIONIST' }
      });

      if (aiResponse.success) {
        const summary = aiResponse.data.response.trim();
        console.log(`📝 Generated conversation summary: ${summary.substring(0, 100)}...`);
        return summary;
      } else {
        // Fallback summary
        const lastMessage = conversationData.messages[conversationData.messages.length - 1];
        return `Customer conversation about ${businessContext.name}. Last topic: ${lastMessage.user.substring(0, 50)}...`;
      }

    } catch (error) {
      console.error('❌ Error generating conversation summary:', error);
      return `Ongoing conversation with ${conversationData.messageCount} messages exchanged.`;
    }
  }

  /**
   * Build context-aware prompt with conversation history
   * @param {string} callSid - Twilio call SID
   * @param {string} currentUserInput - Current user message
   * @param {Object} businessContext - Business information
   * @returns {Promise<string>} Enhanced prompt with context
   */
  async buildContextAwarePrompt(callSid, currentUserInput, businessContext) {
    try {
      const conversationData = await this.getConversationContext(callSid);
      
      let contextSection = '';
      
      if (conversationData && (conversationData.summary || conversationData.messages.length > 0)) {
        contextSection = `
CONVERSATION CONTEXT:
${conversationData.summary ? `Summary of previous conversation: ${conversationData.summary}` : ''}

${conversationData.messages.length > 0 ? 'Recent Messages:' : ''}
${conversationData.messages.slice(-2).map((msg, index) => 
  `${index + 1}. Customer: "${msg.user}"\n   AI Response: "${msg.ai}"`
).join('\n')}

CURRENT CUSTOMER MESSAGE: "${currentUserInput}"

Based on this conversation context, provide a natural, contextual response that:
- Builds naturally on the conversation without forced acknowledgments
- Uses previous context only when directly relevant to the current question
- Addresses the current question directly and helpfully
- Avoids repeating information already covered unless specifically requested
`;
      } else {
        contextSection = `CUSTOMER MESSAGE: "${currentUserInput}"`;
      }

      return contextSection;
    } catch (error) {
      console.error('❌ Error building context-aware prompt:', error);
      return `CUSTOMER MESSAGE: "${currentUserInput}"`;
    }
  }

  /**
   * Clear conversation context when call ends
   * @param {string} callSid - Twilio call SID
   * @returns {Promise<boolean>} Success status
   */
  async clearConversationContext(callSid) {
    try {
      const contextKey = `ai_conversation:${callSid}`;
      const result = await this.redisTokenManager.deleteKey(contextKey);
      console.log(`🗑️ Cleared conversation context for ${callSid}`);
      return result;
    } catch (error) {
      console.error('❌ Error clearing conversation context:', error);
      return false;
    }
  }

  /**
   * Generate TTS audio - DEPRECATED
   * TTS is now handled via AWS Polly in the WebSocket controller (Media Streams)
   * This method is kept for backwards compatibility but always returns null
   * @param {string} text - Text to convert to speech
   * @returns {Promise<null>} Always returns null - TTS handled by AWS Polly in WebSocket
   */
  async generateTTSAudio(text) {
    // TTS is now handled via AWS Polly in aiReceptionistWebSocket.controller.js
    console.log('🎤 TTS now handled via AWS Polly in Media Streams');
    return null;
  }

  /**
   * Add audio to TwiML using Google TTS or fallback to Twilio Say
   * @param {Object} twiml - TwiML object
   * @param {string} text - Text to speak
   * @returns {Promise<void>}
   */
  addAudioToTwiML(twiml, text) {
    // Use Twilio's default Google TTS voice (configured in Twilio Console)
    console.log('🗣️ Using Twilio default Google TTS voice for TwiML');
    twiml.say(text); // No voice attributes - uses account default (en-US-Chirp3-HD-Aoede)
  }

  /**
   * Get immediate natural response based on intent
   * @param {string} intent - Detected intent
   * @param {Object} businessContext - Business context
   * @returns {string} Natural bridging response
   */
  getImmediateResponse(intent, businessContext) {
    const businessName = businessContext.name;
    
    const responses = {
      welcome: [
        `${businessName}, this is Sarah!`,
        `Hey! ${businessName}, how can I help?`,
        `${businessName}! This is Sarah, what's up?`
      ],
      appointment: [
        "Let me check what we've got available...",
        "Perfect! Looking at our schedule right now...",
        "Great! Let me see what times are open..."
      ],
      services: [
        "Oh awesome! Let me tell you about our services...",
        "Perfect question! We've got some amazing options...",
        "Love that you're asking! Here's what we do..."
      ],
      pricing: [
        "Sure thing! Let me get you those prices...",
        "Absolutely! Pricing starts at...",
        "Of course! Here's what we're looking at..."
      ],
      hours: [
        "Good question! We're open...",
        "Sure! Our hours are...",
        "Let me tell you when we're here..."
      ],
      returning: [
        "Hey! Good to hear from you again!",
        "Oh hi! Welcome back!",
        "Hey there! How've you been?"
      ]
    };

    const options = responses[intent] || responses.welcome;
    return options[Math.floor(Math.random() * options.length)];
  }

  /**
   * Create natural welcome message when AI generation fails
   * @param {string} customerType - 'new' or 'returning'
   * @param {Object} customerInfo - Customer information
   * @param {Object} businessContext - Business context
   * @returns {string} Natural welcome message
   */
  createNaturalWelcomeMessage(customerType, customerInfo, businessContext) {
    const businessName = businessContext.name;
    const discount = customerInfo.new_client_discount || customerInfo.loyalty_discount || 0;
    const customerName = customerInfo.name || '';
    
    if (customerType === 'returning' && customerName) {
      // Returning customer with name
      const greetings = [
        `Thanks for calling ${businessName}, this is Sarah. Hey ${customerName}, great to hear from you!`,
        `${businessName}, Sarah speaking. Hi ${customerName}! How you doing?`,
        `Hey ${customerName}, it's Sarah at ${businessName}. Good to hear from you!`
      ];
      
      let message = greetings[Math.floor(Math.random() * greetings.length)];
      
      if (discount > 0) {
        message += ` And hey, since you're one of our regulars, I've got ${discount}% off for you today.`;
      }
      
      message += ` What can I help you with?`;
      return message;
      
    } else if (customerType === 'returning') {
      // Returning customer without name
      const greetings = [
        `Thanks for calling ${businessName}, this is Sarah. Good to hear from you again!`,
        `${businessName}, Sarah speaking. Welcome back!`,
        `Hey, thanks for calling ${businessName}. This is Sarah!`
      ];
      
      let message = greetings[Math.floor(Math.random() * greetings.length)];
      
      if (discount > 0) {
        message += ` Since you're a returning customer, I've got ${discount}% off for you today.`;
      }
      
      message += ` How can I help you out?`;
      return message;
      
    } else {
      // New customer
      const greetings = [
        `Thanks for calling ${businessName}, this is Sarah.`,
        `${businessName}, Sarah speaking.`,
        `Hi, thanks for calling ${businessName}. This is Sarah.`
      ];
      
      let message = greetings[Math.floor(Math.random() * greetings.length)];
      
      if (discount > 0) {
        message += ` And hey, good news - since you're a new customer, you get ${discount}% off your first visit!`;
      } else {
        message += ` You're gonna love what we do here!`;
      }
      
      message += ` What can I help you with?`;
      return message;
    }
  }

  /**
   * Generate chunked AI response - sentence by sentence
   * @param {string} prompt - Full AI prompt
   * @param {Object} options - AI generation options
   * @returns {Promise<Array>} Array of sentences
   */
  async generateChunkedResponse(prompt, options = {}) {
    try {
      console.log('🧠 Generating AI response in chunks...');
      
      // Get full response using correct AI service format
      const aiResponse = await this.aiService.generateText(prompt, {
        maxTokens: 150, // REDUCED from 300 for faster generation
        temperature: 0.3,
        ...options,
        context: { businessId: options.businessId, feature: 'AI_RECEPTIONIST' }
      });

      if (!aiResponse || !aiResponse.success || !aiResponse.data || !aiResponse.data.response) {
        console.warn('⚠️ AI service returned invalid response:', aiResponse);
        throw new Error('No AI response generated');
      }

      const responseText = aiResponse.data.response;
      console.log('🎙️ Raw AI response:', responseText.substring(0, 100) + '...');

      // Return as single chunk to preserve formatting and names
      const cleanedText = responseText.trim();
      
      if (cleanedText.length > 0) {
        console.log(`✅ Generated 1 response chunk (preserving original formatting)`);
        return [cleanedText];
      } else {
        console.log(`⚠️ Empty response text`);
        return null;
      }

    } catch (error) {
      console.error('❌ Error generating chunked response:', error);
      return null; // Return null to trigger fallback
    }
  }

  /**
   * Add audio to Gather element using Google TTS or fallback to Twilio Say
   * @param {Object} gather - TwiML Gather object
   * @param {string} text - Text to speak
   * @returns {Promise<void>}
   */
  addAudioToGather(gather, text) {
    console.log('🎤 addAudioToGather called with text length:', text?.length);
    
    // Use Twilio's default Google TTS voice (configured in Twilio Console)
    console.log('🗣️ Using Twilio default Google TTS voice (en-US-Chirp3-HD-Aoede)');
    gather.say(text); // No voice attributes - uses Twilio account default
    
    console.log('✅ Audio successfully added to gather object');
  }

  /**
   * Get or create prompt manager for a business
   * @param {number} businessId - Business ID
   * @returns {AIReceptionistPromptManager} Prompt manager instance
   */
  getPromptManager(businessId) {
    const id = parseInt(businessId);
    if (!this.promptManagers.has(id)) {
      this.promptManagers.set(id, new AIReceptionistPromptManager(id));
    }
    return this.promptManagers.get(id);
  }

  /**
   * Get comprehensive business context for AI responses
   * Uses Redis caching for faster response times
   * @param {number} businessId - Business ID
   * @returns {Promise<Object>} Business context data
   */
  async getBusinessContext(businessId) {
    try {
      // Try to get from Redis cache first
      const cacheKey = `business_context:${businessId}`;
      
      try {
        const cachedContext = await this.redis.get(cacheKey);
        if (cachedContext) {
          console.log('✅ Retrieved business context from Redis cache for ID:', businessId);
          return JSON.parse(cachedContext);
        }
      } catch (redisError) {
        console.warn('⚠️ Redis cache read failed, falling back to database:', redisError.message);
      }
      
      console.log('🔍 Loading comprehensive business context from database for ID:', businessId);
      
      // Optimized database query with selected fields only
      const business = await prisma.new_business.findFirst({
        where: {
          id: parseInt(businessId),
          status: 'active'
        },
        select: {
          id: true,
          name: true,
          description: true,
          category_name: true,
          subcategory_name: true,
          address: true,
          phone_number: true,
          email: true,
          website_url: true,
          facebook: true,
          instagram: true,
          operating_hours: true,
          accepts_walk_ins: true,
          primary_color: true,
          business_policy: true,
          // AI Receptionist configuration
          ai_receptionist_name: true,
          ai_receptionist_personality: true,
          // Get business hours
          calling_hours: {
            select: {
              day_of_week: true,
              start_time: true,
              end_time: true,
              is_active: true
            },
            where: {
              is_active: true
            },
            orderBy: {
              day_of_week: 'asc'
            }
          },
          // Get comprehensive services information (limited for performance)
          custom_services: {
            select: {
              id: true,
              name: true,
              description: true,
              advertised_price: true,
              duration: true,
              category: true,
              is_active: true
            },
            where: {
              is_active: true
            },
            orderBy: [
              { advertised_price: 'asc' },
              { name: 'asc' }
            ],
            take: 50 // Limit to 50 most popular services for performance
          },
          // Get combo services with details (limited for performance)
          combo_services: {
            select: {
              id: true,
              name: true,
              description: true,
              advertised_price: true,
              discount_percentage: true,
              status: true
            },
            where: {
              status: 'active'
            },
            orderBy: {
              advertised_price: 'asc'
            },
            take: 20 // Limit to 20 most popular combos for performance
          },
          // Get testimonials for credibility
          testimonials: {
            select: {
              title: true,
              content: true,
              rating: true,
              full_name: true,
              created_at: true
            },
            where: {
              rating: {
                gte: 4
              }
            },
            orderBy: {
              rating: 'desc'
            },
            take: 5
          }
        }
      });

      if (!business) {
        throw new Error(`Business with ID ${businessId} not found`);
      }

      // Fetch category names for services (to help AI understand service categories)
      const categoryIds = [...new Set(business.custom_services.map(s => s.category).filter(c => c && !isNaN(parseInt(c))))];
      let categoryNameMap = {};
      
      if (categoryIds.length > 0) {
        try {
          const categories = await prisma.service_map_category.findMany({
            where: {
              id: {
                in: categoryIds.map(id => parseInt(id))
              }
            },
            select: {
              id: true,
              name: true
            }
          });
          categoryNameMap = categories.reduce((acc, cat) => {
            acc[cat.id.toString()] = cat.name;
            return acc;
          }, {});
          console.log('✅ Loaded category names:', Object.keys(categoryNameMap).length, 'categories');
        } catch (catError) {
          console.warn('⚠️ Failed to load category names:', catError.message);
        }
      }

      // Enrich services with category names (keep original category ID for ordering)
      const enrichedServices = business.custom_services.map(service => ({
        ...service,
        category_name: categoryNameMap[service.category] || service.category
      }));

      // Get active coupons and promotions (optimized query)
      const coupons = await prisma.coupon.findMany({
        where: {
          business_id: parseInt(businessId),
          status: 'active',
          valid_to: { gte: new Date() }
        },
        select: {
          id: true,
          name: true,
          description: true,
          discount_type: true,
          discount_value: true,
          minimum_order_amount: true,
          valid_to: true,
          code: true,
          status: true
        },
        orderBy: {
          discount_value: 'desc'
        },
        take: 5 // Limit to 5 best coupons for performance
      });

      // Business policies are stored in the business record itself
      let businessPolicies = null;
      try {
        if (business.business_policy) {
          // Check if it's a URL (starts with http/https)
          if (business.business_policy.startsWith('http')) {
            // It's a file URL, not JSON data
            businessPolicies = { policyDocumentUrl: business.business_policy };
          } else {
            // Try to parse as JSON
            businessPolicies = JSON.parse(business.business_policy);
          }
        }
      } catch (error) {
        console.warn('Failed to parse business_policy JSON:', error);
        businessPolicies = null;
      }

      // Calculate business statistics
      const businessStats = {
        total_services: enrichedServices.length,
        total_combos: business.combo_services.length,
        total_coupons: coupons.length,
        avg_service_price: enrichedServices.length > 0 
          ? Math.round(enrichedServices.reduce((sum, service) => sum + parseFloat(service.advertised_price), 0) / enrichedServices.length)
          : 0,
        price_range: enrichedServices.length > 0 
          ? {
              min: Math.min(...enrichedServices.map(s => parseFloat(s.advertised_price))),
              max: Math.max(...enrichedServices.map(s => parseFloat(s.advertised_price)))
            }
          : { min: 0, max: 0 }
      };

      // Get AI receptionist name and personality directly from business record
      const aiReceptionistName = business.ai_receptionist_name || 'Amanda';
      const aiReceptionistPersonality = business.ai_receptionist_personality || 'friendly and professional assistant';

      // Combine all data (use enrichedServices with category names)
      const enrichedBusiness = {
        ...business,
        custom_services: enrichedServices,
        coupons,
        policies: businessPolicies,
        stats: businessStats,
        // Add AI receptionist config to business context (for easy access)
        aiReceptionistName: aiReceptionistName,
        aiReceptionistPersonality: aiReceptionistPersonality
      };

      console.log('✅ Loaded business context:', {
        name: business.name,
        services: businessStats.total_services,
        combos: businessStats.total_combos,
        coupons: businessStats.total_coupons,
        testimonials: business.testimonials.length,
        aiReceptionistName: aiReceptionistName
      });

      // Cache the result in Redis for 10 minutes (600 seconds)
      try {
        await this.redis.setex(cacheKey, 600, JSON.stringify(enrichedBusiness));
        console.log('✅ Cached business context in Redis for 10 minutes');
      } catch (redisError) {
        console.warn('⚠️ Failed to cache business context in Redis:', redisError.message);
      }

      return enrichedBusiness;
    } catch (error) {
      console.error('❌ Error fetching comprehensive business context:', error);
      throw error;
    }
  }

  /**
   * Generate AI-powered welcome message and handle conversation
   * @param {number} businessId - Business ID
   * @param {string} callerNumber - Caller's phone number
   * @param {string} callSid - Twilio call SID
   * @param {string} conversationState - Current conversation state
   * @returns {Promise<Object>} TwiML response and next actions
   */
  async handleInboundCallWithAI(businessId, callerNumber, callSid, conversationState = 'welcome') {
    try {
      // Log AI conversation start (async, don't wait)
      if (conversationState === 'welcome' && callSid) {
        setImmediate(async () => {
          try {
            const aiAutomationMetricsService = require('../../../services/aiAutomationMetricsService');
            await aiAutomationMetricsService.logAIConversation({
              businessId: businessId,
              sourceType: 'ai_receptionist',
              conversationId: callSid,
              metadata: {
                callerNumber: callerNumber,
                conversationState: conversationState
              }
            });
          } catch (error) {
            console.error('Error logging AI conversation:', error);
          }
        });
      }

      const businessContext = await this.getBusinessContext(businessId);
      const webhookBaseUrl = process.env.VOICE_WEBHOOK_BASE_URL || process.env.VOICE_WEBHOOK_BASE_URL || 'https://your-domain.com';

      // Check if within business hours
      const isWithinHours = await this.isWithinBusinessHours(businessContext);
      
      let aiResponse;
      let nextAction = 'gather_input';

      switch (conversationState) {
        case 'welcome':
          aiResponse = await this.generateWelcomeMessage(businessId, callerNumber, isWithinHours);
          break;
        case 'inquiry':
          aiResponse = await this.generateInquiryResponse(businessContext);
          nextAction = 'transfer_or_voicemail';
          break;
        case 'services':
          aiResponse = await this.generateServicesResponse(businessContext, '', callSid);
          break;
        case 'hours':
          aiResponse = await this.generateHoursResponse(businessContext, callSid);
          break;
        case 'contact':
          aiResponse = await this.generateContactResponse(businessContext, callSid);
          break;
        case 'promotions':
        case 'deals':
          aiResponse = await this.generatePromotionsResponse(businessContext, callSid);
          break;
        default:
          aiResponse = await this.generateFallbackResponse(businessContext);
      }

      // Generate TwiML response
      console.log('🏗️ Starting TwiML generation...');
      console.log('   Conversation State:', conversationState);
      console.log('   Is Within Hours:', isWithinHours);
      console.log('   Next Action:', nextAction);
      
      const twiml = new twilio.twiml.VoiceResponse();

      if (!isWithinHours && conversationState === 'welcome') {
        // After hours - provide information then offer voicemail
        this.addAudioToTwiML(twiml, aiResponse.message);
        this.addAudioToTwiML(twiml, 'Please leave a message after the tone, and we will get back to you as soon as possible.');

        twiml.record({
          action: `${webhookBaseUrl}/api/v1/ai-receptionist/voicemail/${businessId}`,
          method: 'POST',
          maxLength: 300,
          transcribe: true,
          transcribeCallback: `${webhookBaseUrl}/api/v1/ai-receptionist/transcription/${businessId}`,
          finishOnKey: '#'
        });

        this.addAudioToTwiML(twiml, 'Thank you for your message. Have a great day!');

      } else if (nextAction === 'gather_input') {
        // During hours - provide information and gather input
        console.log('🎙️ Generating gather input TwiML...');
        
        const gather = twiml.gather({
          input: 'speech dtmf',
          timeout: 10,
          speechTimeout: 2,
          enhanced: true,
          speechModel: 'experimental_conversations',
          action: `${webhookBaseUrl}/api/v1/ai-receptionist/process-input/${businessId}`,
          method: 'POST',
          numDigits: 1
        });
        
        console.log('🎤 Gather configured with:', {
          timeout: 10,
          speechTimeout: 2,
          enhanced: true,
          speechModel: 'experimental_conversations',
          action: `${webhookBaseUrl}/api/v1/ai-receptionist/process-input/${businessId}`
        });

        console.log('🎤 Adding audio to gather...');
        this.addAudioToGather(gather, aiResponse.message);
        console.log('✅ Audio added to gather successfully');

        // No redirect needed - gather will timeout and post to action URL with empty input
        console.log('🔄 Gather will handle timeout by posting to action URL');

      } else if (nextAction === 'transfer_or_voicemail') {
        this.addAudioToTwiML(twiml, aiResponse.message);

        this.addAudioToTwiML(twiml, 'Let me connect you with someone who can help you right away.');

        const dial = twiml.dial({
          timeout: 30,
          action: `${webhookBaseUrl}/api/v1/ai-receptionist/dial-status/${businessId}`,
          method: 'POST'
        });

        dial.client(`business_${businessId}_owner`);
      }

      // Log the interaction and store initial context
      await this.logAIInteraction(businessId, callSid, callerNumber, conversationState, aiResponse.message);
      
      // Store initial welcome interaction in conversation context
      const initialUserMessage = conversationState === 'welcome' ? 'Call started - Welcome' : `${conversationState} inquiry`;
      await this.storeConversationContext(callSid, initialUserMessage, aiResponse.message, businessContext);

      const finalTwiML = twiml.toString();
      console.log('✅ TwiML generation complete!');
      console.log('   Final TwiML length:', finalTwiML.length);
      console.log('   Contains Gather:', finalTwiML.includes('<Gather'));
      console.log('   Contains Dial:', finalTwiML.includes('<Dial'));
      console.log('   Contains Redirect:', finalTwiML.includes('<Redirect'));
      console.log('   Contains Play:', finalTwiML.includes('<Play'));
      console.log('   AI Response:', aiResponse.message?.substring(0, 50) + '...');
      console.log('🔍 Full TwiML Preview:', finalTwiML.substring(0, 300) + '...');

      return {
        twiml: finalTwiML,
        aiResponse: aiResponse.message,
        nextAction
      };

    } catch (error) {
      console.error('Error in AI receptionist handling:', error);
      return await this.generateErrorTwiML(businessId);
    }
  }

  /**
   * Process user input (speech or DTMF) and route accordingly
   * @param {number} businessId - Business ID
   * @param {Object} input - User input from Twilio
   * @returns {Promise<Object>} TwiML response
   */
  async processUserInput(businessId, input) {
    try {
      const businessContext = await this.getBusinessContext(businessId);
      const webhookBaseUrl = process.env.VOICE_WEBHOOK_BASE_URL || process.env.VOICE_WEBHOOK_BASE_URL || 'https://your-domain.com';
      const callSid = input.CallSid;
      
      // Handle timeout case (no input received)
      if (!input.Digits && !input.SpeechResult) {
        console.log('⏰ No input received - transferring to human');
        // Store timeout in context
        await this.storeConversationContext(callSid, 'No response (timeout)', 'Transferring to human due to no input', businessContext);
        return await this.transferToHuman(businessId);
      }

      // Handle speech recognition with noise filtering
      if (input.SpeechResult && input.Confidence) {
        const confidence = parseFloat(input.Confidence);
        const speechText = input.SpeechResult.trim();
        console.log(`🎯 Speech confidence: ${(confidence * 100).toFixed(1)}% - "${speechText}"`);
        
        // Filter out likely background noise and unclear speech
        const isLikelyNoise = this.isLikelyBackgroundNoise(speechText, confidence);
        
        if (isLikelyNoise) {
          console.log('🔇 Filtered out background noise - ignoring input');
          const twiml = new twilio.twiml.VoiceResponse();
          const gather = twiml.gather(this.createOptimizedGatherConfig(webhookBaseUrl, businessId, 8));
          
          // Don't acknowledge the noise, just continue listening
          await this.addAudioToGather(gather, "");
          
          return {
            twiml: twiml.toString(),
            aiResponse: "Background noise filtered - continuing to listen"
          };
        }
        
        if (confidence < 0.25) { // Less than 25% confidence
          console.log('⚠️ Low confidence speech detected - checking attempt count');
          
          // Get conversation context to track failed attempts
          const conversationData = await this.getConversationContext(callSid);
          const lowConfidenceAttempts = conversationData.messages.filter(msg => 
            msg.user.includes('Low confidence') || msg.ai.includes("didn't catch that")
          ).length;
          
          if (lowConfidenceAttempts >= 2) {
            console.log('⚠️ Multiple low confidence attempts - transferring to human');
            await this.storeConversationContext(callSid, `Low confidence speech: "${input.SpeechResult}"`, 'Transferring to human due to repeated unclear speech', businessContext);
            return await this.transferToHuman(businessId);
          }
          
          console.log('⚠️ Low confidence speech detected - asking for clarification');
          const twiml = new twilio.twiml.VoiceResponse();
          const gather = twiml.gather(this.createOptimizedGatherConfig(webhookBaseUrl, businessId, 10));
          
          const clarificationMessages = [
            "I didn't catch that clearly. Could you please repeat your question or press 0 to speak with someone directly?",
            "Sorry, could you please repeat that? I want to make sure I understand you correctly. Press 0 if you'd like to speak with someone.",
            "I had trouble hearing you clearly. Could you please say that again, or press 0 to connect with our team?"
          ];
          const randomMessage = clarificationMessages[Math.floor(Math.random() * clarificationMessages.length)];
          await this.addAudioToGather(gather, randomMessage);
          
          await this.storeConversationContext(callSid, `Low confidence speech: "${input.SpeechResult}"`, "I didn't catch that clearly. Could you please repeat your question or press 0 to speak with someone directly?", businessContext);
          
          return {
            twiml: twiml.toString(),
            aiResponse: "Low confidence - asking for clarification"
          };
        }
      }
      
      let responseState = 'general';
      let userMessage = '';
      
      // Process DTMF input
      if (input.Digits) {
        switch (input.Digits) {
          case '0':
          case '1':
            userMessage = `Pressed ${input.Digits} - Connect to human`;
            await this.storeConversationContext(callSid, userMessage, 'Transferring to human as requested', businessContext);
            return await this.transferToHuman(businessId);
          case '2':
            userMessage = 'Pressed 2 - Services information';
            responseState = 'services';
            break;
          case '3':
            userMessage = 'Pressed 3 - Hours information';
            responseState = 'hours';
            break;
          case '4':
            userMessage = 'Pressed 4 - Promotions information';
            responseState = 'promotions';
            break;
          default:
            userMessage = `Pressed ${input.Digits} - General inquiry`;
            responseState = 'general';
        }
      }
      
      // Process speech input - let AI handle any question dynamically
      if (input.SpeechResult) {
        userMessage = input.SpeechResult;
        console.log(`🎯 Speech detected: "${userMessage}"`);
        
        // Check if user wants to speak to a human
        const speechLower = userMessage.toLowerCase();
        if (speechLower.includes('speak') && speechLower.includes('person') || 
            speechLower.includes('talk') && speechLower.includes('human') || 
            speechLower.includes('connect') && speechLower.includes('someone') ||
            speechLower.includes('manager') || speechLower.includes('representative')) {
          console.log(`👤 User requested human transfer`);
          await this.storeConversationContext(callSid, userMessage, 'Transferring to human as requested', businessContext);
          return await this.transferToHuman(businessId);
        }
        
        console.log(`🤖 Processing speech input for intent detection...`);
        
        // STEP 1: Check for appointment reschedule intent first
        if (this.detectRescheduleIntent(userMessage)) {
          console.log(`📅 Reschedule intent detected - routing to appointment reschedule system`);
          return await this.handleAppointmentReschedule(businessId, userMessage, callSid, businessContext, input);
        }

        // STEP 2: Check for appointment cancellation intent
        if (this.detectCancellationIntent(userMessage)) {
          console.log(`🚫 Cancellation intent detected - routing to appointment cancellation system`);
          return await this.handleAppointmentCancellation(businessId, userMessage, callSid, businessContext, input);
        }
        
        // STEP 3: Check for appointment booking intent
        if (this.detectBookingIntent(userMessage)) {
          console.log(`📅 Booking intent detected - routing to appointment booking system`);
          return await this.handleAppointmentBooking(businessId, userMessage, callSid, businessContext, input);
        }
        
        // STEP 4: Check if user is continuing a booking flow
        const bookingContext = await this.getBookingContext(callSid);
        if (bookingContext) {
          console.log(`📅 Continuing booking flow - step: ${bookingContext.step}`);
          return await this.handleBookingFlow(businessId, userMessage, callSid, businessContext, bookingContext, input);
        }

        // STEP 5: Check if user is continuing a reschedule flow
        const appointmentManagement = require('../../../services/aiAppointmentManagement.service');
        const rescheduleContext = await appointmentManagement.getRescheduleContext(callSid);
        if (rescheduleContext) {
          console.log(`📅 Continuing reschedule flow - step: ${rescheduleContext.step}`);
          return await this.handleRescheduleFlow(businessId, userMessage, callSid, businessContext, rescheduleContext, input);
        }
        
        console.log(`🤖 Generating context-aware AI response...`);
        
        // STEP 3: Let AI handle other questions using complete business data and conversation context
        const result = await this.generateDynamicAIResponse(businessContext, userMessage, callSid);
        
        // If AI detected call should end, return the result directly (no further processing needed)
        if (result.callEnded) {
          console.log('✅ Call ending detected and processed by AI');
          return result;
        }
        
        return result;
      }

      // Fallback for DTMF or unclear input
      if (!userMessage) {
        userMessage = 'General inquiry via keypad';
      }
      
      const result = await this.generateDynamicAIResponse(businessContext, userMessage, callSid);
      
      // If AI detected call should end, return the result directly
      if (result.callEnded) {
        console.log('✅ Call ending detected and processed by AI (fallback)');
        return result;
      }
      
      return result;

    } catch (error) {
      console.error('Error processing user input:', error);
      return await this.generateErrorTwiML(businessId);
    }
  }

  /**
   * Generate dynamic AI response for ANY question using full business context and conversation history
   * @param {Object} businessContext - Complete business data
   * @param {string} userQuestion - The user's actual question
   * @param {string} callSid - Twilio call SID for context
   * @returns {Promise<Object>} TwiML response
   */
  async generateDynamicAIResponse(businessContext, userQuestion, callSid) {
    console.log(`🧠 Generating context-aware AI response for: "${userQuestion}"`);
    
    const twiml = new twilio.twiml.VoiceResponse();
    const webhookBaseUrl = process.env.VOICE_WEBHOOK_BASE_URL || process.env.VOICE_WEBHOOK_BASE_URL || 'https://your-domain.com';
    
    // Prepare ALL business data for AI
    const allServices = businessContext.custom_services.map(s => ({
      name: s.name,
      price: s.advertised_price,
      duration: s.duration,
      category: s.category,
      description: s.description || ''
    })).sort((a, b) => a.price - b.price);
    
    const comboServices = businessContext.combo_services.map(c => ({
      name: c.name,
      price: c.advertised_price,
      discount: c.discount_percentage,
      services: c.service_names || 'Multiple services'
    }));
    
    const coupons = businessContext.coupons.map(coupon => ({
      name: coupon.name,
      description: coupon.description,
      discount: coupon.discount_value,
      type: coupon.discount_type
    }));

    const hours = this.formatBusinessHours(businessContext.calling_hours);
    const policies = businessContext.policies || {};

    // Build context-aware prompt
    const contextSection = await this.buildContextAwarePrompt(callSid, userQuestion, businessContext);

    // Create comprehensive prompt with ALL business data and conversation context
    const prompt = `You are an AI receptionist for ${businessContext.name}.

${contextSection}

BUSINESS INFO:
- Name: ${businessContext.name}
- Category: ${businessContext.category_name}
- Location: ${businessContext.address || 'Contact us for location'}
- Phone: ${businessContext.phone_number || 'Call for info'}
- Hours: ${hours}
- Walk-ins: ${businessContext.accepts_walk_ins ? 'We accept walk-ins' : 'By appointment only'}

ALL SERVICES (${allServices.length} total):
${allServices.map(s => `- ${s.name}: $${s.price} (${s.duration || 'varies'} min, ${s.category})${s.description ? ' - ' + s.description : ''}`).join('\n')}

COMBO PACKAGES:
${comboServices.map(c => `- ${c.name}: $${c.price} (Save ${c.discount}%) - ${c.services}`).join('\n')}

CURRENT PROMOTIONS:
${coupons.map(p => `- ${p.name}: ${p.discount}${p.type === 'percentage' ? '%' : '$'} off - ${p.description}`).join('\n')}

POLICIES:
${policies.deposit_required ? `- Deposit: $${policies.deposit_amount}` : ''}
${policies.cancellation_policy ? `- Cancellation: ${policies.cancellation_policy}` : ''}
${policies.late_policy ? `- Late arrivals: ${policies.late_policy}` : ''}

PRICE RANGE: $${businessContext.stats.price_range.min} - $${businessContext.stats.price_range.max}

INSTRUCTIONS:
Answer the customer's current question using the business data and conversation context above. Be specific and helpful:
- If they ask about a specific service, search for it and give details
- If they ask about prices (cheapest/expensive), identify the actual services
- If they ask "do you have X service", search for it specifically
- If they ask about hours/location, give the exact information
- If they ask about promotions, list current ones
- Be conversational and natural, using context only when it adds value
- Don't repeat information already covered unless they specifically ask

CALL ENDING DETECTION:
If the customer indicates they want to end the call (saying goodbye, thank you, will call back later, have to go, etc.), 
include the exact phrase "CALL_END_SIGNAL" somewhere in your response. This will be detected to end the call gracefully.

Examples of ending responses:
- "Thank you for calling! CALL_END_SIGNAL Have a great day!"
- "Perfect! We look forward to hearing from you. CALL_END_SIGNAL Take care!"
- "Thanks for your interest! CALL_END_SIGNAL Call us when you're ready to book!"

If NOT ending the call, always ask if they want to book an appointment or need more info.
Keep response under 120 words.`;

    const aiResponse = await this.aiService.generateText(prompt, {
      maxTokens: 200,
      temperature: 0.3,
      context: { businessId: businessContext.id, feature: 'AI_RECEPTIONIST' }
    });

    let responseText;
    if (aiResponse.success) {
      responseText = aiResponse.data.response.trim();
    } else {
      // Fallback with basic info
      responseText = `I'd be happy to help you with that! We offer ${allServices.length} services with prices from $${businessContext.stats.price_range.min} to $${businessContext.stats.price_range.max}. Would you like me to connect you with someone for more details?`;
    }

    console.log(`🤖 Context-aware AI response: ${responseText.substring(0, 100)}...`);

    // Check if AI detected call should end
    const callEndSignalRegex = /CALL_END_SIGNAL/i;
    const shouldEndCall = callEndSignalRegex.test(responseText);
    
    if (shouldEndCall) {
      console.log(`📞 AI detected call ending intent - terminating call gracefully`);
      
      // Remove the signal from the response text
      const cleanResponseText = responseText.replace(callEndSignalRegex, '').trim();
      
      // Store this final interaction in conversation context
      await this.storeConversationContext(callSid, userQuestion, cleanResponseText, businessContext);
      
      // Generate call-ending TwiML
      this.addAudioToTwiML(twiml, cleanResponseText);
      this.addAudioToTwiML(twiml, 'Goodbye!');
      
      // Clear conversation context since call is ending
      await this.clearConversationContext(callSid);
      
      return {
        twiml: twiml.toString(),
        aiResponse: cleanResponseText,
        callEnded: true
      };
    }

    // Store this interaction in conversation context
    await this.storeConversationContext(callSid, userQuestion, responseText, businessContext);

    // Create gather for follow-up questions (only if call is continuing)
    const gather = twiml.gather(this.createOptimizedGatherConfig(webhookBaseUrl, businessContext.id, 10));

    this.addAudioToGather(gather, responseText);

    // No fallback needed - if gather times out, it will post to the process-input endpoint with empty input
    // The process-input handler will then decide whether to transfer to human or continue AI conversation

    return {
      twiml: twiml.toString(),
      aiResponse: responseText,
      callEnded: false
    };
  }

  /**
   * Generate AI welcome message using enhanced prompt system
   * @param {number} businessId - Business ID
   * @param {string} callerNumber - Caller's phone number
   * @param {boolean} isWithinHours - Whether business is currently open
   * @param {string} conversationHistory - Previous conversation context
   * @returns {Promise<Object>} AI generated message with customer type info
   */
  async generateWelcomeMessage(businessId, callerNumber, isWithinHours, conversationHistory = '') {
    try {
      const promptManager = this.getPromptManager(businessId);
      
      // Get the appropriate prompt based on customer type
      const { prompt, customerType, customerInfo } = await promptManager.generateWelcomeMessage(
        callerNumber, 
        isWithinHours, 
        conversationHistory
      );

      console.log(`🎭 Using ${customerType} customer prompt for welcome message`);

      // Get business context for immediate responses
      const businessContext = await this.getBusinessContext(businessId);
      
      // Get immediate natural response
      const intent = customerType === 'returning' ? 'returning' : 'welcome';
      const immediateResponse = this.getImmediateResponse(intent, businessContext);
      
      // Try AI generation first, fall back to natural responses
      let finalMessage;
      let responseChunks = null;
      
      try {
        responseChunks = await this.generateChunkedResponse(prompt, {
          maxTokens: 100, // REDUCED from 200 for faster generation
          temperature: 0.3,
          businessId
        });
      } catch (error) {
        console.warn('⚠️ Chunked response failed, using fallback');
      }

      if (responseChunks && responseChunks.length > 0) {
        // Use AI response directly without aggressive processing
        let processedResponse = responseChunks[0].trim(); // Take first (and likely only) chunk
        
        // Light cleaning only - remove obvious artifacts but preserve names
        processedResponse = processedResponse.replace(/\s+/g, ' ').trim();
        
        if (processedResponse && processedResponse.length > 10) {
          finalMessage = processedResponse;
          console.log('✅ Using raw AI-generated response (no aggressive cleaning)');
        } else {
          // AI response too short or invalid, use natural fallback
          finalMessage = this.createNaturalWelcomeMessage(customerType, customerInfo, businessContext);
          console.log('⚠️ AI response invalid, using natural fallback');
        }
      } else {
        // AI generation failed completely, use natural fallback
        finalMessage = this.createNaturalWelcomeMessage(customerType, customerInfo, businessContext);
        console.log('⚠️ AI generation failed, using natural fallback');
      }

      // ✅ Personalize greeting for known callers using DB-resolved name first
      try {
        const existingCustomer = await this.getExistingCustomer(businessId, callerNumber);
        const nameToUse = existingCustomer?.customerName || (customerInfo && customerInfo.name) || '';
        const firstName = String(nameToUse).trim().split(/\s+/)[0];
        if (firstName && firstName.length >= 2) {
          const businessName = businessContext?.name || 'our salon';
          const agentName = businessContext?.aiReceptionistName || 'Amanda';
          finalMessage = `Hi there! This is ${agentName} at ${businessName} — welcome back, ${firstName}! How can I help you today?`;
        }
      } catch (_) {
        // Ignore personalization errors, keep finalMessage as-is
      }

      return { 
        message: finalMessage,
        immediateResponse, // For future streaming implementation
        responseChunks,    // For future streaming implementation
        customerType, 
        customerInfo 
      };

    } catch (error) {
      console.error('❌ Error generating enhanced welcome message:', error);
      
      // Fallback to basic business context if all else fails
      try {
        const businessContext = await this.getBusinessContext(businessId);
        return {
          message: this.createNaturalWelcomeMessage('new', {}, businessContext),
          customerType: 'unknown',
          customerInfo: {}
        };
      } catch (fallbackError) {
        console.error('❌ Even fallback failed:', fallbackError);
        return {
          message: 'Hey there! How can I help you today?',
          customerType: 'unknown',
          customerInfo: {}
        };
      }
    }
  }

  /**
   * Create optimized Gather configuration for voice input
   * @param {string} webhookBaseUrl - Base URL for webhooks  
   * @param {number} businessId - Business ID
   * @param {number} timeout - Gather timeout in seconds (default: 4) - REDUCED from 10
   * @returns {Object} Gather configuration object
   */
  createOptimizedGatherConfig(webhookBaseUrl, businessId, timeout = 4) {
    return {
      input: 'speech dtmf',
      timeout: timeout,
      speechTimeout: 2, // CHANGED from 'auto' to 2 seconds for faster detection
      enhanced: true,
      speechModel: 'experimental_conversations',
      action: `${webhookBaseUrl}/api/v1/ai-receptionist/process-input/${businessId}`,
      method: 'POST',
      numDigits: 1,
      language: 'en-US',
      hints: 'services, hours, prices, appointment, book, combo, manicure, pedicure, nail art, gel polish'
    };
  }

  /**
   * Determine if speech input is likely background noise
   * @param {string} speechText - The recognized speech text
   * @param {number} confidence - Confidence score (0-1)
   * @returns {boolean} True if likely background noise
   */
  isLikelyBackgroundNoise(speechText, confidence) {
    const text = speechText.toLowerCase().trim();
    
    // Filter out very short utterances (likely noise)
    if (text.length <= 2) {
      console.log(`🔇 Noise filter: Too short (${text.length} chars)`);
      return true;
    }
    
    // Filter out single meaningless words/sounds
    const noiseWords = [
      'but', 'and', 'the', 'a', 'an', 'or', 'so', 'oh', 'um', 'uh', 'er', 'ah',
      'hmm', 'hm', 'mm', 'mhm', 'yeah', 'yep', 'ok', 'okay', 'right', 'well',
      'like', 'you', 'i', 'it', 'is', 'was', 'are', 'were', 'be', 'been',
      'here', 'there', 'that', 'this', 'what', 'where', 'when', 'why', 'how',
      'can', 'could', 'would', 'should', 'will', 'shall', 'may', 'might',
      'do', 'did', 'does', 'have', 'has', 'had', 'get', 'got', 'go', 'went'
    ];
    
    if (noiseWords.includes(text) && confidence < 0.6) {
      console.log(`🔇 Noise filter: Single noise word "${text}" with low confidence`);
      return true;
    }
    
    // Filter out punctuation-only or very short words with medium confidence
    if (text.length <= 4 && confidence < 0.5) {
      console.log(`🔇 Noise filter: Short word "${text}" with medium confidence`);
      return true;
    }
    
    // Filter out repeated single characters or sounds
    if (/^(.)\1+$/.test(text) || text.match(/^(ha|he|ho|hi|la|le|lo|na|ne|no)+$/)) {
      console.log(`🔇 Noise filter: Repetitive sound pattern "${text}"`);
      return true;
    }
    
    // Filter out pure punctuation
    if (/^[^\w\s]+$/.test(text)) {
      console.log(`🔇 Noise filter: Pure punctuation "${text}"`);
      return true;
    }
    
    return false;
  }

  /**
   * Clear business context cache (useful when business data is updated)
   * @param {number} businessId - Business ID
   */
  async clearBusinessContextCache(businessId) {
    try {
      const cacheKey = `business_context:${businessId}`;
      await this.redis.del(cacheKey);
      console.log(`✅ Cleared business context cache for ID: ${businessId}`);
    } catch (error) {
      console.warn('⚠️ Failed to clear business context cache:', error.message);
    }
  }

  /**
   * Determine best coupon or gift card message in natural style
   */
  async getBestDiscountMessage(businessId, serviceIds, totalAmount) {
    try {
      const now = new Date();
      const coupons = await prisma.coupon.findMany({
        where: {
          business_id: businessId,
          status: 'active',
          valid_from: { lte: now },
          valid_to: { gte: now }
        },
        include: { service_mappings: true }
      });

      let best = null;
      for (const c of coupons) {
        const mapped = (c.service_mappings || []).map(m => m.service_id);
        const applies = mapped.length === 0 || serviceIds.some(id => mapped.includes(id));
        if (!applies) continue;
        let savings = 0;
        if (c.discount_type === 'percentage') {
          savings = Math.max(0, Number(totalAmount) * Number(c.discount_value) / 100);
        } else if (c.discount_type === 'fixed') {
          savings = Math.min(Number(totalAmount), Number(c.discount_value));
        }
        if (!best || savings > best.savings) {
          best = { code: c.code, type: c.discount_type, value: c.discount_value, savings };
        }
      }

      if (best && best.savings > 0) {
        const codeTail = String(best.code || '').slice(-4);
        if (best.type === 'percentage') {
          return `Also, we’re currently running a ${Number(best.value)}% off in-store promotion — just mention the code ending in ${codeTail} when you arrive to redeem it.`;
        }
        return `Also, we’re currently running a $${Number(best.value).toFixed(2)} off promotion — just mention the code ending in ${codeTail} when you arrive to redeem it.`;
      }

      const giftCard = await prisma.gift_card_template.findFirst({
        where: { business_id: businessId, status: 'active' }
      });
      if (giftCard) {
        return `We also offer gift cards if you’d like to use credit on future visits.`;
      }

      return '';
    } catch (_) {
      return '';
    }
  }

  /**
   * Preload business context into cache (useful for warming up cache)
   * @param {number} businessId - Business ID
   */
  async preloadBusinessContext(businessId) {
    try {
      await this.getBusinessContext(businessId);
      console.log(`✅ Preloaded business context for ID: ${businessId}`);
    } catch (error) {
      console.warn('⚠️ Failed to preload business context:', error.message);
    }
  }

  /**
   * Generate AI response for general inquiries (when user wants to talk to someone)
   * @param {Object} businessContext - Business information
   * @returns {Promise<Object>} AI generated message
   */
  async generateInquiryResponse(businessContext) {
    const prompt = `You are an AI receptionist for ${businessContext.name}. A caller wants to speak with someone directly or has a general inquiry.

Business Information:
- Name: ${businessContext.name}
- Category: ${businessContext.category_name}
- Description: ${businessContext.description || 'Full-service business'}

Create a brief, helpful response (under 20 seconds when spoken) that:
1. Acknowledges their request to speak with someone
2. Reassures them they'll be connected shortly
3. Mentions you're transferring them now
4. Keep it warm and professional

Limit to 80 words maximum.`;

    const aiResponse = await this.aiService.generateText(prompt, {
      maxTokens: 120,
      temperature: 0.5,
      context: { businessId: businessContext.id, feature: 'AI_RECEPTIONIST' }
    });

    if (aiResponse.success) {
      return { message: aiResponse.data.response.trim() };
    } else {
      return {
        message: `I understand you'd like to speak with someone. Let me connect you with a team member right away who can assist you with your needs.`
      };
    }
  }

  /**
   * Generate TwiML response for services inquiry
   * @param {Object} businessContext - Business information
   * @param {string} userQuestion - User's original question
   * @returns {Promise<Object>} TwiML response
   */
  async generateServicesResponse(businessContext, userQuestion = '') {
    console.log(`🛍️ Generating services response for: "${userQuestion}"`);
    
    const twiml = new twilio.twiml.VoiceResponse();
    const webhookBaseUrl = process.env.VOICE_WEBHOOK_BASE_URL || process.env.VOICE_WEBHOOK_BASE_URL || 'https://your-domain.com';
    
    // Prepare detailed service information for AI (use category_name for AI understanding)
    const allServices = businessContext.custom_services.map(s => ({
      name: s.name,
      price: s.advertised_price,
      duration: s.duration,
      category: s.category_name || s.category // Use category name for AI, fallback to ID
    })).sort((a, b) => a.price - b.price); // Sort by price for cheapest/expensive queries
    
    const comboServices = businessContext.combo_services.map(c => ({
      name: c.name,
      price: c.advertised_price,
      discount: c.discount_percentage,
      services: c.service_names || 'Multiple services'
    }));
    
    const activePromotions = businessContext.coupons.map(coupon => ({
      name: coupon.name,
      description: coupon.description,
      discount: coupon.discount_value,
      type: coupon.discount_type
    }));

    const prompt = `You are an AI receptionist for ${businessContext.name}. A customer asked: "${userQuestion}"

AVAILABLE SERVICES (${allServices.length} total):
${allServices.map(s => `- ${s.name}: $${s.price} (${s.duration || 'varies'} min, ${s.category})`).join('\n')}

COMBO PACKAGES:
${comboServices.map(c => `- ${c.name}: $${c.price} (Save ${c.discount}%) - ${c.services}`).join('\n')}

CURRENT PROMOTIONS:
${activePromotions.map(p => `- ${p.name}: ${p.discount}${p.type === 'percentage' ? '%' : '$'} off - ${p.description}`).join('\n')}

PRICE RANGE: $${businessContext.stats.price_range.min} - $${businessContext.stats.price_range.max}

ANALYZE THE CUSTOMER'S QUESTION AND RESPOND SPECIFICALLY:
- If asking about "cheapest" or "lowest price": Identify the actual cheapest service by price
- If asking about "most expensive" or "premium": Identify the highest-priced service  
- If asking about a specific service name: Search for exact or similar matches
- If asking about service categories: List services in that category
- If asking generally: Highlight popular services and price range

Be specific and helpful. Give exact service names and prices. If they ask for something specific, answer that exact question.

Limit to 100 words. End by asking if they want to book or need more details.`;

    const aiResponse = await this.aiService.generateText(prompt, {
      maxTokens: 150,
      temperature: 0.3,
      context: { businessId: businessContext.id, feature: 'AI_RECEPTIONIST' }
    });

    let responseText;
    if (aiResponse.success) {
      responseText = aiResponse.data.response.trim();
    } else {
      // Fallback with specific data
      responseText = `We offer ${allServices.length} services. Our cheapest is ${allServices[0]?.name} at $${allServices[0]?.price}, and prices go up to $${businessContext.stats.price_range.max}. Want me to help you find something specific?`;
    }

    console.log(`🤖 Services response: ${responseText.substring(0, 100)}...`);

    // Create gather for follow-up
    const gather = twiml.gather({
      input: 'speech dtmf',
      timeout: 4, // REDUCED from 10 for faster response
      speechTimeout: 2,
      enhanced: true,
      speechModel: 'experimental_conversations',
      action: `${webhookBaseUrl}/api/v1/ai-receptionist/process-input/${businessContext.id}`,
      method: 'POST',
      numDigits: 1
    });

    this.addAudioToGather(gather, responseText);

    // No fallback dial - gather will handle timeout by posting to process-input endpoint

    return {
      twiml: twiml.toString(),
      aiResponse: responseText
    };
  }

  /**
   * Generate TwiML response for general inquiries
   * @param {Object} businessContext - Business information
   * @param {string} userQuestion - User's original question
   * @returns {Promise<Object>} TwiML response
   */
  async generateGeneralResponse(businessContext, userQuestion = '') {
    console.log(`💬 Generating general response for: "${userQuestion}"`);
    
    const twiml = new twilio.twiml.VoiceResponse();
    const webhookBaseUrl = process.env.VOICE_WEBHOOK_BASE_URL || process.env.VOICE_WEBHOOK_BASE_URL || 'https://your-domain.com';
    
    // Natural response for general questions
    let responseText = `Thanks for asking! `;
    
    // Note: Booking requests are now handled by handleAppointmentBooking() before reaching this method
    if (userQuestion.toLowerCase().includes('question') || userQuestion.toLowerCase().includes('help')) {
      responseText += `I'm here to help! You can ask me about our services, hours, or pricing. Or I can connect you with someone for more detailed help.`;
    } else {
      responseText += `I can help with info about our services, hours, and pricing. What would you like to know more about?`;
    }

    console.log(`🤖 General response: ${responseText.substring(0, 100)}...`);

    // Create gather for follow-up
    const gather = twiml.gather({
      input: 'speech dtmf',
      timeout: 8,
      speechTimeout: 'auto',
      action: `${webhookBaseUrl}/api/v1/ai-receptionist/process-input/${businessContext.id}`,
      method: 'POST',
      numDigits: 1
    });

    await this.addAudioToGather(gather, responseText);

    // No fallback dial - gather will handle timeout by posting to process-input endpoint

    return {
      twiml: twiml.toString(),
      aiResponse: responseText
    };
  }

  /**
   * Generate TwiML response for hours inquiry
   * @param {Object} businessContext - Business information
   * @param {string} userQuestion - User's original question
   * @returns {Promise<Object>} TwiML response
   */
  async generateHoursTwiMLResponse(businessContext, userQuestion = '') {
    console.log(`🕐 Generating hours response for: "${userQuestion}"`);
    
    const twiml = new twilio.twiml.VoiceResponse();
    const webhookBaseUrl = process.env.VOICE_WEBHOOK_BASE_URL || process.env.VOICE_WEBHOOK_BASE_URL || 'https://your-domain.com';
    
    // Get the hours content from existing method
    const hoursResponse = await this.generateHoursResponse(businessContext);
    const responseText = hoursResponse.message;

    console.log(`🤖 Hours response: ${responseText.substring(0, 100)}...`);

    // Create gather for follow-up
    const gather = twiml.gather({
      input: 'speech dtmf',
      timeout: 4, // REDUCED from 10 for faster response  
      speechTimeout: 2,
      enhanced: true,
      speechModel: 'experimental_conversations',
      action: `${webhookBaseUrl}/api/v1/ai-receptionist/process-input/${businessContext.id}`,
      method: 'POST',
      numDigits: 1
    });

    await this.addAudioToGather(gather, responseText);

    // No fallback dial - gather will handle timeout by posting to process-input endpoint

    return {
      twiml: twiml.toString(),
      aiResponse: responseText
    };
  }

  /**
   * Generate TwiML response for contact inquiry
   * @param {Object} businessContext - Business information
   * @param {string} userQuestion - User's original question
   * @returns {Promise<Object>} TwiML response
   */
  async generateContactTwiMLResponse(businessContext, userQuestion = '') {
    console.log(`📞 Generating contact response for: "${userQuestion}"`);
    
    const twiml = new twilio.twiml.VoiceResponse();
    const webhookBaseUrl = process.env.VOICE_WEBHOOK_BASE_URL || process.env.VOICE_WEBHOOK_BASE_URL || 'https://your-domain.com';
    
    // Get the contact content from existing method
    const contactResponse = await this.generateContactResponse(businessContext);
    const responseText = contactResponse.message;

    console.log(`🤖 Contact response: ${responseText.substring(0, 100)}...`);

    // Create gather for follow-up
    const gather = twiml.gather({
      input: 'speech dtmf',
      timeout: 8,
      speechTimeout: 'auto',
      action: `${webhookBaseUrl}/api/v1/ai-receptionist/process-input/${businessContext.id}`,
      method: 'POST',
      numDigits: 1
    });

    await this.addAudioToGather(gather, responseText);

    // No fallback dial - gather will handle timeout by posting to process-input endpoint

    return {
      twiml: twiml.toString(),
      aiResponse: responseText
    };
  }

  /**
   * Generate TwiML response for promotions inquiry
   * @param {Object} businessContext - Business information
   * @param {string} userQuestion - User's original question
   * @returns {Promise<Object>} TwiML response
   */
  async generatePromotionsTwiMLResponse(businessContext, userQuestion = '') {
    console.log(`🎁 Generating promotions response for: "${userQuestion}"`);
    
    const twiml = new twilio.twiml.VoiceResponse();
    const webhookBaseUrl = process.env.VOICE_WEBHOOK_BASE_URL || process.env.VOICE_WEBHOOK_BASE_URL || 'https://your-domain.com';
    
    // Get the promotions content from existing method
    const promotionsResponse = await this.generatePromotionsResponse(businessContext);
    const responseText = promotionsResponse.message;

    console.log(`🤖 Promotions response: ${responseText.substring(0, 100)}...`);

    // Create gather for follow-up
    const gather = twiml.gather({
      input: 'speech dtmf',
      timeout: 8,
      speechTimeout: 'auto',
      action: `${webhookBaseUrl}/api/v1/ai-receptionist/process-input/${businessContext.id}`,
      method: 'POST',
      numDigits: 1
    });

    await this.addAudioToGather(gather, responseText);

    // No fallback dial - gather will handle timeout by posting to process-input endpoint

    return {
      twiml: twiml.toString(),
      aiResponse: responseText
    };
  }

  /**
   * Generate AI response about business hours and location
   * @param {Object} businessContext - Business information
   * @param {string} callSid - Call SID for conversation context
   * @returns {Promise<Object>} AI generated message
   */
  async generateHoursResponse(businessContext, callSid = null) {
    const hours = this.formatBusinessHours(businessContext.calling_hours);
    
    // Include policy information if available
    const policyInfo = businessContext.policies ? [
      businessContext.policies.deposit_required ? `Deposit required: $${businessContext.policies.deposit_amount}` : '',
      businessContext.policies.cancellation_policy ? `Cancellation: ${businessContext.policies.cancellation_policy}` : '',
      businessContext.policies.late_policy ? `Late arrivals: ${businessContext.policies.late_policy}` : ''
    ].filter(p => p).join(', ') : '';

    const prompt = `You are an AI receptionist for ${businessContext.name}. A customer asked about business hours or location.

BUSINESS HOURS: ${hours}
LOCATION: ${businessContext.address || 'Contact us for our location'}
PHONE: ${businessContext.phone_number || 'Call us for more info'}
WALK-INS: ${businessContext.accepts_walk_ins ? 'We accept walk-ins' : 'By appointment only'}

The customer wants to know when you're open or where you're located. Give a CLEAR, DIRECT answer about:

1. HOURS: State the actual operating hours clearly
2. LOCATION: Give the complete address 
3. WALK-IN POLICY: Whether they need an appointment
4. Offer to help book an appointment

Be direct and specific. Don't ramble about social media or policies unless they specifically ask.

Example: "We're open Monday through Friday 9 AM to 6 PM, Saturday 9 to 4, closed Sunday. We're located at [full address]. We work by appointment, but I can help you schedule something. When would work for you?"

Limit to 80 words maximum.`;

    const aiResponse = await this.aiService.generateText(prompt, {
      maxTokens: 200,
      temperature: 0.5,
      context: { businessId: businessContext.id, feature: 'AI_RECEPTIONIST' }
    });

    if (aiResponse.success) {
      return { message: aiResponse.data.response.trim() };
    } else {
      let fallbackMessage = `We're located at ${businessContext.address || 'our main location'}. ${hours}. ${businessContext.accepts_walk_ins ? 'We accept walk-ins' : 'We work by appointment only'}.`;
      
      if (businessContext.phone_number) {
        fallbackMessage += ` You can reach us at ${businessContext.phone_number}.`;
      }
      
      if (businessContext.website_url) {
        fallbackMessage += ` Visit our website at ${businessContext.website_url}.`;
      }
      
      if (policyInfo) {
        fallbackMessage += ` Please note: ${policyInfo}.`;
      }
      
      fallbackMessage += ` Would you like me to connect you with someone to schedule an appointment?`;
      
      return { message: fallbackMessage };
    }
  }

  /**
   * Generate contact information response
   * @param {Object} businessContext - Business information
   * @param {string} callSid - Call SID for conversation context
   * @returns {Promise<Object>} AI generated message
   */
  async generateContactResponse(businessContext, callSid = null) {
    let contactMessage = `You can reach ${businessContext.name} in several ways: `;
    
    const contactMethods = [];
    
    if (businessContext.phone_number) {
      contactMethods.push(`call us at ${businessContext.phone_number}`);
    }
    
    if (businessContext.address) {
      contactMethods.push(`visit us at ${businessContext.address}`);
    }
    
    if (businessContext.website_url) {
      contactMethods.push(`check our website at ${businessContext.website_url}`);
    }
    
    if (businessContext.email) {
      contactMethods.push(`email us at ${businessContext.email}`);
    }
    
    if (businessContext.facebook) {
      contactMethods.push(`find us on Facebook`);
    }
    
    if (businessContext.instagram) {
      contactMethods.push(`follow us on Instagram`);
    }
    
    contactMessage += contactMethods.join(', ') + '.';
    
    if (businessContext.accepts_walk_ins) {
      contactMessage += ' We also accept walk-ins during business hours.';
    }
    
    contactMessage += ' Would you like me to connect you with someone now or provide more specific information?';
    
    return {
      message: contactMessage
    };
  }

  /**
   * Generate promotions and deals response
   * @param {Object} businessContext - Business information
   * @param {string} callSid - Call SID for conversation context
   * @returns {Promise<Object>} AI generated message
   */
  async generatePromotionsResponse(businessContext, callSid = null) {
    if (businessContext.coupons.length === 0 && businessContext.combo_services.length === 0) {
      return {
        message: `We don't currently have any special promotions running, but we always offer competitive pricing on our ${businessContext.stats.total_services} services. Our prices range from $${businessContext.stats.price_range.min} to $${businessContext.stats.price_range.max}. Would you like to hear about our services or speak with someone about current offers?`
      };
    }

    const prompt = `You are an AI receptionist for ${businessContext.name}. A customer is asking about current promotions, deals, and special offers.

Current Promotions:
${businessContext.coupons.map(c => 
  `- ${c.name}: ${c.discount_type === 'percentage' ? c.discount_value + '% off' : '$' + c.discount_value + ' off'}${c.minimum_order_amount ? ' (minimum $' + c.minimum_order_amount + ')' : ''}${c.valid_to ? ' (valid until ' + new Date(c.valid_to).toLocaleDateString() + ')' : ''}`
).join('\n')}

Combo Packages:
${businessContext.combo_services.map(c => 
  `- ${c.name}: $${c.advertised_price} (Save ${c.discount_percentage ? c.discount_percentage + '%' : ''})`
).join('\n')}

Regular Service Pricing:
- ${businessContext.stats.total_services} services available
- Price range: $${businessContext.stats.price_range.min} - $${businessContext.stats.price_range.max}
- Average price: $${businessContext.stats.avg_service_price}

Create an enthusiastic response (under 30 seconds when spoken) that:
1. Highlights the best current deals and promotions
2. Explains any terms or minimums clearly
3. Mentions combo packages and savings
4. Creates urgency if deals have expiration dates
5. Offers to connect them to take advantage of deals

Limit to 150 words maximum. Sound excited about the value offered.`;

    const aiResponse = await this.aiService.generateText(prompt, {
      maxTokens: 200,
      temperature: 0.7,
      context: { businessId: businessContext.id, feature: 'AI_RECEPTIONIST' }
    });

    if (aiResponse.success) {
      return { message: aiResponse.data.response.trim() };
    } else {
      let fallbackMessage = `Great news! We have several ways to save: `;
      
      const deals = [];
      
      if (businessContext.coupons.length > 0) {
        const publicCoupons = businessContext.coupons.filter(c => c.is_public);
        deals.push(`${publicCoupons.length} special promotions currently available`);
      }
      
      if (businessContext.combo_services.length > 0) {
        deals.push(`${businessContext.combo_services.length} combo packages with built-in savings`);
      }
      
      fallbackMessage += deals.join(' and ') + '. ';
      fallbackMessage += `Would you like me to connect you with someone who can explain all our current offers and help you get the best deal?`;
      
      return { message: fallbackMessage };
    }
  }

  /**
   * Generate fallback response
   * @param {Object} businessContext - Business information
   * @returns {Promise<Object>} AI generated message
   */
  async generateFallbackResponse(businessContext) {
    const capabilities = ['services and pricing', 'business hours and location', 'contact information'];
    
    if (businessContext.coupons.length > 0 || businessContext.combo_services.length > 0) {
      capabilities.push('current promotions and deals');
    }
    
    return {
      message: `I'm here to help with information about ${businessContext.name}. I can tell you about our ${capabilities.join(', ')}, or connect you with someone directly. We have ${businessContext.stats.total_services} services available${businessContext.coupons.length > 0 ? ` and ${businessContext.coupons.length} current promotions` : ''}. What would you like to know?`
    };
  }

  /**
   * Transfer call to human
   * @param {number} businessId - Business ID
   * @returns {Object} TwiML for transfer
   */
  async transferToHuman(businessId) {
    const twiml = new twilio.twiml.VoiceResponse();
    const webhookBaseUrl = process.env.VOICE_WEBHOOK_BASE_URL || process.env.WEBHOOK_BASE_URL || 'https://your-domain.com';

    await this.addAudioToTwiML(twiml, 'Let me connect you with someone right away. Please hold.');

    twiml.dial({
      timeout: 30,
      action: `${webhookBaseUrl}/api/v1/ai-receptionist/dial-status/${businessId}`,
      method: 'POST'
    }).client(`business_${businessId}_owner`);

    return { twiml: twiml.toString() };
  }

  /**
   * Check if current time is within business hours
   * @param {Object} businessContext - Business information
   * @returns {boolean} Whether business is open
   */
  async isWithinBusinessHours(businessContext) {
    // For now, return true - you can implement actual hours checking logic
    // This would check against business.calling_hours table
    return true;
  }

  /**
   * Format business hours for speech
   * @param {Array} callingHours - Array of calling hours
   * @returns {string} Formatted hours string
   */
  formatBusinessHours(callingHours) {
    if (!callingHours || callingHours.length === 0) {
      return 'Please contact us for our current hours';
    }

    const daysMap = {
      0: 'Sunday', 1: 'Monday', 2: 'Tuesday', 3: 'Wednesday',
      4: 'Thursday', 5: 'Friday', 6: 'Saturday'
    };

    // Sort hours by day of week
    const sortedHours = [...callingHours].sort((a, b) => a.day_of_week - b.day_of_week);
    
    // Group consecutive days with same hours
    const groups = [];
    let currentGroup = null;

    for (const hour of sortedHours) {
      const timeSlot = `${hour.start_time} to ${hour.end_time}`;
      
      if (!currentGroup) {
        // Start first group
        currentGroup = {
          days: [hour.day_of_week],
          timeSlot: timeSlot
        };
      } else if (currentGroup.timeSlot === timeSlot && 
                 currentGroup.days[currentGroup.days.length - 1] === hour.day_of_week - 1) {
        // Same hours and consecutive day - add to current group
        currentGroup.days.push(hour.day_of_week);
      } else {
        // Different hours or non-consecutive day - save current group and start new one
        groups.push(currentGroup);
        currentGroup = {
          days: [hour.day_of_week],
          timeSlot: timeSlot
        };
      }
    }
    
    // Don't forget the last group
    if (currentGroup) {
      groups.push(currentGroup);
    }

    // Format groups into human-readable text
    const formattedGroups = groups.map(group => {
      if (group.days.length === 1) {
        // Single day
        return `${daysMap[group.days[0]]} ${group.timeSlot}`;
      } else if (group.days.length === 2) {
        // Two days - list them separately for clarity
        return `${daysMap[group.days[0]]} and ${daysMap[group.days[1]]} ${group.timeSlot}`;
      } else {
        // Three or more consecutive days - use range
        return `${daysMap[group.days[0]]} to ${daysMap[group.days[group.days.length - 1]]} ${group.timeSlot}`;
      }
    });

    return formattedGroups.join(', ') || 'Contact us for our hours';
  }

  /**
   * Categorize user input to determine intent
   * @param {string} speechResult - User's speech input
   * @returns {string} Intent category
   */
  categorizeInput(speechResult) {
    const lower = speechResult.toLowerCase();
    
    if (lower.includes('service') || lower.includes('price') || lower.includes('cost') || lower.includes('appointment') || lower.includes('menu')) {
      return 'services';
    }
    if (lower.includes('hour') || lower.includes('open') || lower.includes('close') || lower.includes('location') || lower.includes('address') || lower.includes('when') || lower.includes('where')) {
      return 'hours';
    }
    if (lower.includes('contact') || lower.includes('phone') || lower.includes('email') || lower.includes('website') || lower.includes('reach')) {
      return 'contact';
    }
    if (lower.includes('promotion') || lower.includes('deal') || lower.includes('coupon') || lower.includes('discount') || lower.includes('special') || lower.includes('offer') || lower.includes('save') || lower.includes('combo') || lower.includes('package')) {
      return 'promotions';
    }
    if (lower.includes('speak') || lower.includes('talk') || lower.includes('person') || lower.includes('human') || lower.includes('connect') || lower.includes('staff') || lower.includes('manager')) {
      return 'inquiry';
    }
    
    return 'general';
  }

  /**
   * Log AI interaction for analytics
   * @param {number} businessId - Business ID
   * @param {string} callSid - Call SID
   * @param {string} callerNumber - Caller number
   * @param {string} state - Conversation state
   * @param {string} response - AI response
   */
  async logAIInteraction(businessId, callSid, callerNumber, state, response) {
    try {
      // You could create a new table for AI interactions or use existing call logs
      await prisma.business_call_log.updateMany({
        where: {
          call_sid: callSid,
          business_id: businessId
        },
        data: {
          notes: `AI Receptionist: ${state} - ${response.substring(0, 500)}`
        }
      });
    } catch (error) {
      console.error('Error logging AI interaction:', error);
    }
  }

  /**
   * Generate error TwiML response
   * @param {number} businessId - Business ID
   * @returns {Object} Error TwiML
   */
  async generateErrorTwiML(businessId) {
    const twiml = new twilio.twiml.VoiceResponse();
    const webhookBaseUrl = process.env.VOICE_WEBHOOK_BASE_URL || process.env.VOICE_WEBHOOK_BASE_URL || 'https://your-domain.com';

    await this.addAudioToTwiML(twiml, 'I apologize, but I\'m experiencing technical difficulties. Let me connect you with someone who can help.');

    twiml.dial({
      timeout: 30,
      action: `${webhookBaseUrl}/api/v1/ai-receptionist/dial-status/${businessId}`,
      method: 'POST'
    }).client(`business_${businessId}_owner`);

    return { twiml: twiml.toString() };
  }

  // ===============================================
  // APPOINTMENT BOOKING METHODS
  // ===============================================

  /**
   * Handle appointment booking requests from AI conversation
   * @param {number} businessId - Business ID
   * @param {string} userMessage - User's request
   * @param {string} callSid - Call session ID
   * @param {Object} businessContext - Business information
   * @param {Object} input - Twilio input object containing caller info
   * @returns {Promise<Object>} TwiML response with booking options
   */
  async handleAppointmentBooking(businessId, userMessage, callSid, businessContext, input = {}) {
    try {
      console.log(`📅 Processing appointment booking request: "${userMessage}"`);
      
      // Extract caller phone number from Twilio input
      const callerPhone = input.From || input.Caller || null;
      console.log(`📞 Caller phone number: ${callerPhone}`);

      // Check for group booking requests
      if (this.detectGroupBookingRequest(userMessage)) {
        return await this.handleGroupBookingRedirect(businessContext);
      }

      // Get available services
      const availableServices = await this.appointmentBooking.getAvailableServices(businessId);
      
      if (availableServices.totalOptions === 0) {
        const twiml = new twilio.twiml.VoiceResponse();
        await this.addAudioToTwiML(twiml, "I'm sorry, but we don't have any services available for online booking at the moment. Let me connect you with someone who can help you schedule an appointment.");
        return await this.transferToHuman(businessId);
      }

      // Check if user mentioned specific services
      const requestedServices = this.extractServiceNamesFromMessage(userMessage, availableServices.services);
      
      if (requestedServices.length === 1) {
        // User mentioned one specific service - get time slots
        return await this.handleTimeSlotRecommendation(businessId, requestedServices, userMessage, callSid, businessContext, callerPhone);
      } else if (requestedServices.length > 1) {
        // Multiple services found - present options to choose from specific category
        const categoryServices = availableServices.services.filter(service => 
          requestedServices.includes(service.id)
        );
        console.log(`🎯 Found ${requestedServices.length} matching services, presenting options`);
        return await this.presentCategoryServices(businessId, categoryServices, userMessage, callSid, businessContext, callerPhone);
      } else {
        // No specific services mentioned - show all service options
        return await this.presentServiceOptions(businessId, availableServices, callSid, businessContext, callerPhone);
      }

    } catch (error) {
      console.error('❌ Error handling appointment booking:', error);
      const twiml = new twilio.twiml.VoiceResponse();
      await this.addAudioToTwiML(twiml, "I'm having trouble accessing our booking system right now. Let me connect you with someone who can help you schedule your appointment.");
      return await this.transferToHuman(businessId);
    }
  }

  /**
   * Present specific category services (e.g., manicure options)
   * @param {number} businessId - Business ID
   * @param {Array} categoryServices - Services in the requested category
   * @param {string} userMessage - Original user message
   * @param {string} callSid - Call session ID
   * @param {Object} businessContext - Business information
   * @param {string} callerPhone - Caller phone number
   * @returns {Promise<Object>} TwiML response with category service options
   */
  async presentCategoryServices(businessId, categoryServices, userMessage, callSid, businessContext, callerPhone) {
    try {
      const twiml = new twilio.twiml.VoiceResponse();
      
      // Extract service category from user message
      const category = this.extractServiceCategory(userMessage);
      
      // Create message for specific category services
      let serviceMessage = `Great! We have several ${category} options:\n\n`;
      
      // Sort by price and present top options
      const sortedServices = categoryServices
        .sort((a, b) => parseFloat(a.price) - parseFloat(b.price))
        .slice(0, 5);
      
      sortedServices.forEach((service, index) => {
        serviceMessage += `${index + 1}. ${service.name} - $${service.price}`;
        if (service.duration && service.duration !== 60) {
          serviceMessage += ` (${service.duration} minutes)`;
        }
        serviceMessage += "\n";
      });

      serviceMessage += `\nWhich ${category} service would you like to book?`;

      await this.addAudioToTwiML(twiml, serviceMessage);

      // Store service context for follow-up
      await this.storeBookingContext(callSid, {
        step: 'service_selection',
        availableServices: { services: categoryServices, combos: [], totalOptions: categoryServices.length },
        category: category,
        businessId: businessId,
        callerPhone: callerPhone
      });

      // Add gather to collect service selection
      const webhookBaseUrl = process.env.VOICE_WEBHOOK_BASE_URL || process.env.VOICE_WEBHOOK_BASE_URL || 'https://your-domain.com';
      const gather = twiml.gather({
        input: 'speech dtmf',
        timeout: 15,
        speechTimeout: 'auto',
        enhanced: true,
        action: `${webhookBaseUrl}/api/v1/ai-receptionist/process-input/${businessId}`,
        method: 'POST'
      });

      await this.addAudioToTwiML(gather, "Please tell me which option you prefer, or press 0 to speak with someone directly.");

      return { twiml: twiml.toString() };

    } catch (error) {
      console.error('❌ Error presenting category services:', error);
      return await this.transferToHuman(businessId);
    }
  }

  /**
   * Present available service options to the caller
   * @param {number} businessId - Business ID
   * @param {Object} availableServices - Available services and combos
   * @param {string} callSid - Call session ID
   * @param {Object} businessContext - Business information
   * @param {string} callerPhone - Caller phone number
   * @returns {Promise<Object>} TwiML response with service options
   */
  async presentServiceOptions(businessId, availableServices, callSid, businessContext, callerPhone) {
    try {
      const twiml = new twilio.twiml.VoiceResponse();
      
      // Create service options message
      let serviceMessage = "Here are our available services:\n\n";
      
      // Add popular services first
      const popularServices = availableServices.popularServices.slice(0, 5);
      popularServices.forEach((service, index) => {
        serviceMessage += `${index + 1}. ${service.name} - $${service.price}`;
        if (service.duration && service.duration !== 60) {
          serviceMessage += ` (${service.duration} minutes)`;
        }
        serviceMessage += "\n";
      });

      // Add combo options if available
      if (availableServices.combos.length > 0) {
        serviceMessage += "\nWe also have combo packages:\n";
        availableServices.combos.slice(0, 3).forEach((combo, index) => {
          serviceMessage += `${popularServices.length + index + 1}. ${combo.name} - $${combo.price}`;
          if (combo.discount_percentage > 0) {
            serviceMessage += ` (Save ${combo.discount_percentage}%)`;
          }
          serviceMessage += "\n";
        });
      }

      serviceMessage += `\nOur services range from $${availableServices.priceRange.min} to $${availableServices.priceRange.max}. Which service would you like to book?`;

      await this.addAudioToTwiML(twiml, serviceMessage);

      // Store service context for follow-up
      await this.storeBookingContext(callSid, {
        step: 'service_selection',
        availableServices: availableServices,
        businessId: businessId,
        callerPhone: callerPhone
      });

      // Add gather to collect service selection
      const webhookBaseUrl = process.env.VOICE_WEBHOOK_BASE_URL || process.env.VOICE_WEBHOOK_BASE_URL || 'https://your-domain.com';
      const gather = twiml.gather({
        input: 'speech dtmf',
        timeout: 15,
        speechTimeout: 'auto',
        enhanced: true,
        action: `${webhookBaseUrl}/api/v1/ai-receptionist/process-input/${businessId}`,
        method: 'POST'
      });

      await this.addAudioToTwiML(gather, "Please tell me which service you'd like, or press 0 to speak with someone directly.");

      return { twiml: twiml.toString() };

    } catch (error) {
      console.error('❌ Error presenting service options:', error);
      return await this.transferToHuman(businessId);
    }
  }

  /**
   * Handle time slot recommendation and booking
   * @param {number} businessId - Business ID
   * @param {Array} serviceIds - Selected service IDs
   * @param {string} userMessage - User's time preference
   * @param {string} callSid - Call session ID
   * @param {Object} businessContext - Business information
   * @param {string} callerPhone - Caller phone number
   * @returns {Promise<Object>} TwiML response with time slots
   */
  async handleTimeSlotRecommendation(businessId, serviceIds, userMessage, callSid, businessContext, callerPhone) {
    try {
      console.log(`⏰ Getting time slots for services: ${serviceIds.join(', ')}`);

      // Extract time preferences from user message
      const timePreferences = this.extractTimePreferences(userMessage);
      
      // Get recommended time slots
      const timeSlots = await this.appointmentBooking.getRecommendedTimeSlots(
        businessId,
        serviceIds,
        timePreferences.date,
        timePreferences.time
      );

      const twiml = new twilio.twiml.VoiceResponse();

      if (!timeSlots.isBusinessOpen) {
        let message = timeSlots.message;
        if (timeSlots.alternativeDates && timeSlots.alternativeDates.length > 0) {
          message += " We're open on these upcoming days: ";
          message += timeSlots.alternativeDates.slice(0, 3).map(alt => 
            `${alt.dayName} from ${alt.hours}`
          ).join(', ');
        }
        
        await this.addAudioToTwiML(twiml, message);
        await this.addAudioToTwiML(twiml, "Would you like to schedule for one of these days, or shall I connect you with someone to help?");
        
        // Add gather for response
        const webhookBaseUrl = process.env.VOICE_WEBHOOK_BASE_URL || process.env.WEBHOOK_BASE_URL || 'https://your-domain.com';
        const gather = twiml.gather(this.createOptimizedGatherConfig(webhookBaseUrl, businessId));
        await this.addAudioToTwiML(gather, "Please let me know your preference, or press 0 to speak with someone.");
        
        return { twiml: twiml.toString() };
      }

      if (timeSlots.recommendedSlots.length === 0) {
        await this.addAudioToTwiML(twiml, "I'm sorry, but I don't see any available time slots for your requested services today. Let me connect you with someone who can check our full schedule and find you the best time.");
        return await this.transferToHuman(businessId);
      }

      // Present available time slots
      let slotsMessage = `Great! I found ${timeSlots.recommendedSlots.length} available time slots for ${timeSlots.date}:\n\n`;
      
      timeSlots.recommendedSlots.slice(0, 3).forEach((slot, index) => {
        slotsMessage += `${index + 1}. ${slot.startTime} with ${slot.technicianName}`;
        if (slot.workloadPercentage > 0) {
          slotsMessage += ` (${100 - slot.workloadPercentage}% availability)`;
        }
        slotsMessage += "\n";
      });

      slotsMessage += `\nEach appointment will take approximately ${timeSlots.totalDuration} minutes. Which time works best for you?`;

      await this.addAudioToTwiML(twiml, slotsMessage);

      // Store booking context
      await this.storeBookingContext(callSid, {
        step: 'time_selection',
        serviceIds: serviceIds,
        availableSlots: timeSlots.recommendedSlots,
        selectedDate: timeSlots.date,
        businessId: businessId,
        callerPhone: callerPhone
      });

      // Add gather for time selection
      const webhookBaseUrl = process.env.VOICE_WEBHOOK_BASE_URL || process.env.VOICE_WEBHOOK_BASE_URL || 'https://your-domain.com';
      const gather = twiml.gather({
        input: 'speech dtmf',
        timeout: 15,
        speechTimeout: 'auto',
        enhanced: true,
        action: `${webhookBaseUrl}/api/v1/ai-receptionist/process-input/${businessId}`,
        method: 'POST'
      });

      await this.addAudioToTwiML(gather, "Please tell me which time slot you prefer, or press 0 to speak with someone.");

      return { twiml: twiml.toString() };

    } catch (error) {
      console.error('❌ Error handling time slot recommendation:', error);
      return await this.transferToHuman(businessId);
    }
  }

  /**
   * Complete the appointment booking process
   * @param {Object} bookingDetails - Complete booking information
   * @param {string} callSid - Call session ID
   * @returns {Promise<Object>} TwiML response with booking confirmation
   */
  async completeAppointmentBooking(bookingDetails, callSid) {
    try {
      console.log(`✅ Completing appointment booking for ${bookingDetails.customerName}`);

      // Attempt to book the appointment
      const bookingResult = await this.appointmentBooking.bookAppointment(bookingDetails);

      const twiml = new twilio.twiml.VoiceResponse();

      if (bookingResult.success) {
        // Successful booking – build natural, multi-sentence confirmation
        const businessContext = await this.getBusinessContext(bookingDetails.businessId);
        const businessName = businessContext?.name || 'our salon';
        const firstName = (bookingDetails.customerName || '').trim().split(/\s+/)[0] || '';
        const technicianName = bookingResult.details?.technicianName || bookingDetails.technicianName || 'our team';
        const totalAmount = Number(bookingResult.details.totalAmount || 0).toFixed(2);

        // Format date to "Monday, November 3rd" and time to "1 PM"
        const dateObj = new Date(bookingResult.details.date);
        const dayName = dateObj.toLocaleDateString('en-US', { weekday: 'long' });
        const monthName = dateObj.toLocaleDateString('en-US', { month: 'long' });
        const dayNum = dateObj.getDate();
        const suffix = ((d) => { if (d % 10 === 1 && d !== 11) return 'st'; if (d % 10 === 2 && d !== 12) return 'nd'; if (d % 10 === 3 && d !== 13) return 'rd'; return 'th'; })(dayNum);
        const prettyDate = `${dayName}, ${monthName} ${dayNum}${suffix}`;
        // time (stored as HH:MM:SS). Use hours/min.
        const timeStr = bookingResult.details.time || '13:00:00';
        const [h, m] = timeStr.split(':').map(n => parseInt(n, 10));
        const isPM = h >= 12;
        const h12 = h % 12 || 12;
        const prettyTime = `${h12}${m ? (m > 0 ? `:${String(m).padStart(2,'0')}` : '') : ''} ${isPM ? 'PM' : 'AM'}`.replace(': ', ' ');

        // Service label – pick first if multiple
        let serviceLabel = 'your appointment';
        try {
          if (Array.isArray(bookingDetails.serviceIds) && bookingDetails.serviceIds.length > 0) {
            const svc = await prisma.business_custom_service.findFirst({ where: { id: bookingDetails.serviceIds[0] }, select: { name: true } });
            if (svc?.name) serviceLabel = svc.name.toLowerCase();
          }
        } catch (_) {}

        let confirmationMessage = firstName
          ? `${firstName}, you’re booked at ${businessName} with ${technicianName} on ${prettyDate} at ${prettyTime} for a ${serviceLabel}.`
          : `You’re booked at ${businessName} with ${technicianName} on ${prettyDate} at ${prettyTime} for a ${serviceLabel}.`;
        confirmationMessage += ` The total is $${totalAmount}.`;
        confirmationMessage += ` Please arrive about 10 minutes early for check-in.`;

        // 🔔 Best available discount reminder (coupon/gift card)
        try {
          const discount = await this.getBestDiscountMessage(
            bookingDetails.businessId,
            bookingDetails.serviceIds || [],
            bookingResult.details.totalAmount
          );
          if (discount) confirmationMessage += ` ${discount}`;
        } catch (_) {}

        await this.addAudioToTwiML(twiml, confirmationMessage);

        // Clear booking context
        await this.clearBookingContext(callSid);

        // Send SMS confirmation to the caller's phone number
        try {
          if (bookingResult.appointmentId && bookingDetails.customerPhone) {
            console.log(`📱 Sending SMS confirmation for appointment ${bookingResult.appointmentId} to ${bookingDetails.customerPhone}`);
            
            await this.templateTrigger.triggerAppointmentConfirmation(
              bookingResult.appointmentId,
              bookingDetails.businessId,
              {
                caller_phone: bookingDetails.customerPhone,
                booking_type: 'ai_receptionist',
                confirmation_method: 'SMS'
              }
            );
            
            console.log(`✅ SMS confirmation sent successfully for appointment ${bookingResult.appointmentId}`);
          }
        } catch (smsError) {
          console.error(`❌ Failed to send SMS confirmation for appointment ${bookingResult.appointmentId}:`, smsError.message);
          // Don't fail the booking if SMS fails - just log the error
        }

        // Add gather for any follow-up questions
        const webhookBaseUrl = process.env.VOICE_WEBHOOK_BASE_URL || process.env.WEBHOOK_BASE_URL || 'https://your-domain.com';
        const gather = twiml.gather(this.createOptimizedGatherConfig(webhookBaseUrl, bookingDetails.businessId, 10));
        await this.addAudioToTwiML(gather, "Press 0 if you need anything else, otherwise you can hang up.");

      } else {
        // Booking failed
        let failureMessage = `I'm sorry, but ${bookingResult.message}.`;
        
        if (bookingResult.suggestedAlternatives && bookingResult.suggestedAlternatives.length > 0) {
          failureMessage += " Here are some alternative times: ";
          failureMessage += bookingResult.suggestedAlternatives.slice(0, 2).map(alt =>
            `${alt.date} at ${alt.slots[0]?.startTime}`
          ).join(', ');
          failureMessage += ". Would you like to book one of these times instead?";
        } else {
          failureMessage += " Let me connect you with someone who can help you find the perfect time.";
        }

        await this.addAudioToTwiML(twiml, failureMessage);

        if (bookingResult.suggestedAlternatives && bookingResult.suggestedAlternatives.length > 0) {
          const webhookBaseUrl = process.env.VOICE_WEBHOOK_BASE_URL || process.env.WEBHOOK_BASE_URL || 'https://your-domain.com';
          const gather = twiml.gather(this.createOptimizedGatherConfig(webhookBaseUrl, bookingDetails.businessId));
          await this.addAudioToTwiML(gather, "Please tell me which time you prefer, or press 0 to speak with someone.");
        } else {
          return await this.transferToHuman(bookingDetails.businessId);
        }
      }

      return { twiml: twiml.toString() };

    } catch (error) {
      console.error('❌ Error completing appointment booking:', error);
      const twiml = new twilio.twiml.VoiceResponse();
      await this.addAudioToTwiML(twiml, "I encountered an issue while booking your appointment. Let me connect you with someone who can complete this for you right away.");
      return await this.transferToHuman(bookingDetails.businessId);
    }
  }

  // ===============================================
  // BOOKING HELPER METHODS
  // ===============================================

  /**
   * Detect if user wants to book an appointment
   * @param {string} message - User message
   * @returns {boolean} True if booking intent detected
   */
  detectBookingIntent(message) {
    const messageLower = message.toLowerCase();
    const bookingKeywords = [
      'book', 'schedule', 'appointment', 'reserve', 'make an appointment', 
      'set up', 'get an appointment', 'when can i come in', 'available', 
      'time slot', 'free time', 'open slot', 'when are you free'
    ];
    
    return bookingKeywords.some(keyword => messageLower.includes(keyword));
  }

  /**
   * Detect if user wants to reschedule an appointment
   * @param {string} message - User message
   * @returns {boolean} True if reschedule intent detected
   */
  detectRescheduleIntent(message) {
    const messageLower = message.toLowerCase();
    const rescheduleKeywords = [
      'reschedule', 'change appointment', 'move appointment', 'change my appointment',
      'move my appointment', 'different time', 'change time', 'switch time',
      'change the time', 'move the time', 'change date', 'different date',
      'move date', 'switch appointment', 'change booking'
    ];
    
    return rescheduleKeywords.some(keyword => messageLower.includes(keyword));
  }

  /**
   * Detect if user wants to cancel an appointment
   * @param {string} message - User message
   * @returns {boolean} True if cancellation intent detected
   */
  detectCancellationIntent(message) {
    const messageLower = message.toLowerCase();
    const cancellationKeywords = [
      'cancel', 'cancel appointment', 'cancel my appointment', 'cancel booking',
      'cancel reservation', 'remove appointment', 'delete appointment',
      'not coming', 'can\'t make it', 'cannot make it', 'won\'t make it',
      'have to cancel', 'need to cancel', 'want to cancel'
    ];
    
    return cancellationKeywords.some(keyword => messageLower.includes(keyword));
  }

  /**
   * Handle continuing booking conversation flow
   * @param {number} businessId - Business ID
   * @param {string} userMessage - User's response
   * @param {string} callSid - Call session ID
   * @param {Object} businessContext - Business information
   * @param {Object} bookingContext - Current booking context
   * @param {Object} input - Twilio input object containing caller info
   * @returns {Promise<Object>} TwiML response
   */
  async handleBookingFlow(businessId, userMessage, callSid, businessContext, bookingContext, input = {}) {
    try {
      console.log(`📅 Handling booking flow step: ${bookingContext.step}`);

      switch (bookingContext.step) {
        case 'service_selection':
          return await this.handleServiceSelection(businessId, userMessage, callSid, businessContext, bookingContext);
          
        case 'time_selection':
          return await this.handleTimeSelection(businessId, userMessage, callSid, businessContext, bookingContext);
          
        case 'customer_info':
          return await this.handleCustomerInfo(businessId, userMessage, callSid, businessContext, bookingContext);
          
        default:
          console.log('🔄 Unknown booking step - restarting booking flow');
          await this.clearBookingContext(callSid);
          return await this.handleAppointmentBooking(businessId, userMessage, callSid, businessContext);
      }
    } catch (error) {
      console.error('❌ Error in booking flow:', error);
      await this.clearBookingContext(callSid);
      return await this.handleAppointmentBooking(businessId, userMessage, callSid, businessContext);
    }
  }

  /**
   * Handle service selection step
   * @param {number} businessId - Business ID
   * @param {string} userMessage - User's service choice
   * @param {string} callSid - Call session ID
   * @param {Object} businessContext - Business information
   * @param {Object} bookingContext - Current booking context
   * @returns {Promise<Object>} TwiML response
   */
  async handleServiceSelection(businessId, userMessage, callSid, businessContext, bookingContext) {
    try {
      console.log(`🎯 Processing service selection: "${userMessage}"`);

      // Extract selected services from user message
      const selectedServices = this.extractServiceNamesFromMessage(userMessage, bookingContext.availableServices.services);
      
      if (selectedServices.length === 0) {
        // No valid service selected - ask for clarification
        const twiml = new twilio.twiml.VoiceResponse();
        await this.addAudioToTwiML(twiml, "I didn't catch which service you'd like. Could you please tell me specifically which service interests you?");
        
        const webhookBaseUrl = process.env.VOICE_WEBHOOK_BASE_URL || process.env.WEBHOOK_BASE_URL || 'https://your-domain.com';
        const gather = twiml.gather(this.createOptimizedGatherConfig(webhookBaseUrl, businessId));
        await this.addAudioToTwiML(gather, "For example, you can say 'manicure' or 'pedicure', or press 0 to speak with someone.");
        
        return { twiml: twiml.toString() };
      }

      // Move to time selection with selected services  
      const callerPhone = bookingContext.callerPhone;
      return await this.handleTimeSlotRecommendation(businessId, selectedServices, userMessage, callSid, businessContext, callerPhone);

    } catch (error) {
      console.error('❌ Error handling service selection:', error);
      return await this.transferToHuman(businessId);
    }
  }

  /**
   * Handle time selection step
   * @param {number} businessId - Business ID
   * @param {string} userMessage - User's time choice
   * @param {string} callSid - Call session ID
   * @param {Object} businessContext - Business information
   * @param {Object} bookingContext - Current booking context
   * @returns {Promise<Object>} TwiML response
   */
  async handleTimeSelection(businessId, userMessage, callSid, businessContext, bookingContext) {
    try {
      console.log(`⏰ Processing time selection: "${userMessage}"`);

      // Extract time slot selection (1, 2, 3, etc. or specific time)
      const timeChoice = this.extractTimeChoice(userMessage, bookingContext.availableSlots);
      
      if (!timeChoice) {
        const twiml = new twilio.twiml.VoiceResponse();
        await this.addAudioToTwiML(twiml, "I didn't understand which time slot you prefer. Please say the number of your choice or the specific time.");
        
        const webhookBaseUrl = process.env.VOICE_WEBHOOK_BASE_URL || process.env.WEBHOOK_BASE_URL || 'https://your-domain.com';
        const gather = twiml.gather(this.createOptimizedGatherConfig(webhookBaseUrl, businessId));
        await this.addAudioToTwiML(gather, "For example, say 'option 1' or '9 AM', or press 0 for help.");
        
        return { twiml: twiml.toString() };
      }

      // Get caller phone number from booking context
      const callerPhone = bookingContext.callerPhone;
      console.log(`📞 Using caller phone from context: ${callerPhone}`);
      
      // Check if this is an existing customer
      const existingCustomer = await this.getExistingCustomer(businessId, callerPhone);
      
      if (existingCustomer && (existingCustomer.customerName || existingCustomer.userId)) {
        console.log(`👤 Found existing customer: ${existingCustomer.customerName}`);
        
        // Existing customer - complete booking directly
        const bookingDetails = {
          businessId: businessId,
          customerPhone: callerPhone,
          customerName: existingCustomer.customerName,
          customerEmail: existingCustomer.customerEmail || null,
          userId: existingCustomer.userId || null,
          serviceIds: bookingContext.serviceIds,
          technicianId: timeChoice.technicianId,
          appointmentDate: bookingContext.selectedDate,
          startTime: timeChoice.startTime,
          notes: `Booked via AI receptionist by returning customer ${existingCustomer.customerName}`
        };

        return await this.completeAppointmentBooking(bookingDetails, callSid);
        
      } else {
        console.log(`👤 New customer - asking for name confirmation`);
        
        // New customer - just ask for name (we already have phone from caller ID)
        await this.storeBookingContext(callSid, {
          ...bookingContext,
          step: 'customer_info',
          selectedSlot: timeChoice,
          customerPhone: callerPhone // Store phone number from caller ID
        });

        const twiml = new twilio.twiml.VoiceResponse();
        await this.addAudioToTwiML(twiml, `Great! I'll reserve ${timeChoice.startTime} for you. I have your phone number from caller ID. I just need your name to complete the booking.`);
        
        const webhookBaseUrl = process.env.VOICE_WEBHOOK_BASE_URL || process.env.WEBHOOK_BASE_URL || 'https://your-domain.com';
        const gather = twiml.gather(this.createOptimizedGatherConfig(webhookBaseUrl, businessId));
        await this.addAudioToTwiML(gather, "Please tell me your full name.");
        
        return { twiml: twiml.toString() };
      }

    } catch (error) {
      console.error('❌ Error handling time selection:', error);
      return await this.transferToHuman(businessId);
    }
  }

  /**
   * Handle customer information collection
   * @param {number} businessId - Business ID
   * @param {string} userMessage - User's information
   * @param {string} callSid - Call session ID
   * @param {Object} businessContext - Business information
   * @param {Object} bookingContext - Current booking context
   * @returns {Promise<Object>} TwiML response
   */
  async handleCustomerInfo(businessId, userMessage, callSid, businessContext, bookingContext) {
    try {
      console.log(`👤 Processing customer name: "${userMessage}"`);

      // Extract customer name from message
      const customerName = this.extractCustomerName(userMessage);
      
      if (!customerName) {
        const twiml = new twilio.twiml.VoiceResponse();
        await this.addAudioToTwiML(twiml, "I didn't catch your name clearly. Could you please spell it out or say it slowly?");
        
        const webhookBaseUrl = process.env.VOICE_WEBHOOK_BASE_URL || process.env.WEBHOOK_BASE_URL || 'https://your-domain.com';
        const gather = twiml.gather(this.createOptimizedGatherConfig(webhookBaseUrl, businessId));
        await this.addAudioToTwiML(gather, "For example, say 'John Smith' or spell it out.");
        
        return { twiml: twiml.toString() };
      }

      // Complete the booking with name and caller ID phone
      const bookingDetails = {
        businessId: businessId,
        customerPhone: bookingContext.customerPhone, // Already stored from caller ID
        customerName: customerName,
        customerEmail: null,
        serviceIds: bookingContext.serviceIds,
        technicianId: bookingContext.selectedSlot.technicianId,
        appointmentDate: bookingContext.selectedDate,
        startTime: bookingContext.selectedSlot.startTime,
        notes: `Booked via AI receptionist by ${customerName}`
      };

      console.log(`✅ Completing booking for ${customerName} at ${bookingDetails.customerPhone}`);
      return await this.completeAppointmentBooking(bookingDetails, callSid);

    } catch (error) {
      console.error('❌ Error handling customer info:', error);
      return await this.transferToHuman(businessId);
    }
  }

  /**
   * Extract time choice from user message
   * @param {string} message - User message
   * @param {Array} availableSlots - Available time slots
   * @returns {Object|null} Selected time slot
   */
  extractTimeChoice(message, availableSlots) {
    const messageLower = message.toLowerCase();
    
    // Check for numbered choices (1, 2, 3, etc.)
    const numberMatch = messageLower.match(/(?:option\s+)?(\d+)|first|second|third/);
    if (numberMatch) {
      let index = 0;
      if (numberMatch[1]) {
        index = parseInt(numberMatch[1]) - 1;
      } else if (messageLower.includes('first')) {
        index = 0;
      } else if (messageLower.includes('second')) {
        index = 1;
      } else if (messageLower.includes('third')) {
        index = 2;
      }
      
      if (index >= 0 && index < availableSlots.length) {
        return availableSlots[index];
      }
    }
    
    // Check for specific times (9 AM, 10:30, etc.)
    const timePattern = /(\d{1,2}):?(\d{2})?\s*(am|pm|o'clock)?/i;
    const timeMatch = message.match(timePattern);
    if (timeMatch) {
      let hour = parseInt(timeMatch[1]);
      const minute = timeMatch[2] ? parseInt(timeMatch[2]) : 0;
      const period = timeMatch[3];
      
      if (period && period.toLowerCase().includes('pm') && hour < 12) {
        hour += 12;
      }
      
      const targetTime = `${hour.toString().padStart(2, '0')}:${minute.toString().padStart(2, '0')}:00`;
      
      // Find closest matching slot
      return availableSlots.find(slot => slot.startTime === targetTime) || 
             availableSlots.find(slot => slot.startTime.startsWith(`${hour.toString().padStart(2, '0')}:`));
    }
    
    return null;
  }

  /**
   * Extract customer name from speech
   * @param {string} message - User message
   * @returns {string|null} Extracted name
   */
  extractCustomerName(message) {
    // Simple name extraction - could be enhanced with better NLP
    const words = message.trim().split(/\s+/);
    if (words.length >= 1 && words.length <= 4) {
      // Filter out common non-name words
      const filteredWords = words.filter(word => 
        !['my', 'name', 'is', 'i', 'am', 'its', 'this', 'the', 'a', 'an'].includes(word.toLowerCase())
      );
      
      if (filteredWords.length > 0) {
        return filteredWords.map(word => 
          word.charAt(0).toUpperCase() + word.slice(1).toLowerCase()
        ).join(' ');
      }
    }
    return null;
  }

  /**
   * Extract phone number from speech or DTMF
   * @param {string} message - User message
   * @returns {string|null} Extracted phone number
   */
  extractPhoneNumber(message) {
    // Remove all non-digit characters
    const digits = message.replace(/\D/g, '');
    
    // Check for valid phone number length (10 or 11 digits)
    if (digits.length === 10) {
      return digits;
    } else if (digits.length === 11 && digits.startsWith('1')) {
      return digits.slice(1); // Remove country code
    }
    
    return null;
  }

  /**
   * Extract service category from user message
   * @param {string} message - User message
   * @returns {string} Service category name
   */
  extractServiceCategory(message) {
    const messageLower = message.toLowerCase();
    
    if (messageLower.includes('manicure')) return 'manicure';
    if (messageLower.includes('pedicure')) return 'pedicure';
    if (messageLower.includes('gel')) return 'gel';
    if (messageLower.includes('acrylic')) return 'acrylic';
    if (messageLower.includes('nail art')) return 'nail art';
    if (messageLower.includes('french')) return 'french tip';
    if (messageLower.includes('polish')) return 'polish';
    
    return 'nail'; // Default fallback
  }

  /**
   * Get existing customer information by phone number
   * @param {number} businessId - Business ID
   * @param {string} phoneNumber - Customer phone number
   * @returns {Promise<Object|null>} Customer info or null if not found
   */
  async getExistingCustomer(businessId, phoneNumber) {
    try {
      if (!phoneNumber) return null;
      
      // Clean phone number (remove +1 country code if present)
      const cleanPhone = phoneNumber.replace(/^\+?1?/, '').replace(/\D/g, '');
      const last10 = cleanPhone.slice(-10);
      console.log(`🔍 Looking for existing customer with phone: ${cleanPhone}`);

      // 1) Try to find a registered user linked to this business via business_customer
      const businessCustomer = await prisma.business_customer.findFirst({
        where: {
          business_id: businessId,
          user: {
            phoneNumber: {
              endsWith: last10
            }
          }
        },
        include: {
          user: true
        }
      });

      if (businessCustomer?.user) {
        const u = businessCustomer.user;
        console.log(`✅ Found registered business customer user_id=${u.id}`);
        const displayName = [u.firstName, u.lastName].filter(Boolean).join(' ') || u.userName || '';
        return {
          userId: u.id,
          customerName: displayName,
          customerEmail: u.email,
          phoneNumber: u.phoneNumber || cleanPhone
        };
      }

      // 2) Fallback: find any registered user by phone (not scoped to business)
      const userByPhone = await prisma.user.findFirst({
        where: {
          phoneNumber: {
            endsWith: last10
          }
        }
      });

      if (userByPhone) {
        console.log(`✅ Found registered user by phone user_id=${userByPhone.id}`);
        const displayName = [userByPhone.firstName, userByPhone.lastName].filter(Boolean).join(' ') || userByPhone.userName || '';
        return {
          userId: userByPhone.id,
          customerName: displayName,
          customerEmail: userByPhone.email,
          phoneNumber: userByPhone.phoneNumber || cleanPhone
        };
      }

      // 3) Legacy fallback in appointment_participant (guest records)
      const recentAppointment = await prisma.appointment_participant.findFirst({
        where: {
          guest_phone: {
            endsWith: cleanPhone
          },
          appointment: {
            business_id: businessId
          }
        },
        include: {
          appointment: true
        },
        orderBy: {
          appointment: {
            scheduled_date: 'desc'
          }
        }
      });

      if (recentAppointment) {
        console.log(`✅ Found customer in appointment_participant: ${recentAppointment.guest_name}`);
        return {
          customerName: recentAppointment.guest_name,
          customerEmail: recentAppointment.guest_email,
          phoneNumber: recentAppointment.guest_phone
        };
      }

      console.log(`❌ No existing customer found for phone: ${cleanPhone}`);
      return null;

    } catch (error) {
      console.error('❌ Error looking up existing customer:', error);
      return null;
    }
  }

  /**
   * Detect if user is requesting group booking
   * @param {string} message - User message
   * @returns {boolean} True if group booking detected
   */
  detectGroupBookingRequest(message) {
    const groupKeywords = [
      'group', 'party', 'friends', 'family', 'multiple people', 
      'several people', 'us', 'we', 'together', 'couples',
      'bridal party', 'birthday party', 'celebration'
    ];
    
    const messageLower = message.toLowerCase();
    return groupKeywords.some(keyword => messageLower.includes(keyword));
  }

  /**
   * Handle group booking redirect to website
   * @param {Object} businessContext - Business information
   * @returns {Promise<Object>} TwiML response redirecting to website
   */
  async handleGroupBookingRedirect(businessContext) {
    const twiml = new twilio.twiml.VoiceResponse();
    
    let message = "For group bookings and parties, I recommend visiting our website or calling to speak with our team directly. ";
    message += "They can coordinate multiple services and ensure everyone gets the perfect time slots. ";
    
    if (businessContext.website_url) {
      message += `You can find us online at ${businessContext.website_url}, `;
    }
    
    message += "or I can connect you with someone right now who specializes in group appointments. Would you like me to transfer you?";

    await this.addAudioToTwiML(twiml, message);
    
    // Add gather for transfer decision
    const webhookBaseUrl = process.env.VOICE_WEBHOOK_BASE_URL || process.env.WEBHOOK_BASE_URL || 'https://your-domain.com';
    const gather = twiml.gather(this.createOptimizedGatherConfig(webhookBaseUrl, businessContext.id));
    await this.addAudioToTwiML(gather, "Say 'yes' to speak with someone, or 'no' if you have other questions.");

    return { twiml: twiml.toString() };
  }

  /**
   * Extract service names from user message
   * @param {string} message - User message
   * @param {Array} availableServices - Available services
   * @returns {Array} Array of matching service IDs
   */
  extractServiceNamesFromMessage(message, availableServices) {
    const messageLower = message.toLowerCase();
    const matchedServices = [];

    availableServices.forEach(service => {
      const serviceName = service.name.toLowerCase();
      const serviceWords = serviceName.split(' ');
      
      // Check if service name or key words are mentioned
      if (messageLower.includes(serviceName) || 
          serviceWords.some(word => word.length > 3 && messageLower.includes(word))) {
        matchedServices.push(service.id);
      }
    });

    // Also check for common service categories
    const categoryMatches = this.matchServiceCategories(messageLower, availableServices);
    return [...new Set([...matchedServices, ...categoryMatches])]; // Remove duplicates
  }

  /**
   * Match service categories from user message
   * @param {string} messageLower - Lowercase user message
   * @param {Array} availableServices - Available services
   * @returns {Array} Matching service IDs by category
   */
  matchServiceCategories(messageLower, availableServices) {
    const categoryKeywords = {
      'manicure': ['manicure', 'mani', 'nails', 'nail'],
      'pedicure': ['pedicure', 'pedi', 'feet', 'toes'],
      'massage': ['massage', 'relaxation', 'therapy'],
      'facial': ['facial', 'face', 'skin care'],
      'hair': ['hair', 'haircut', 'styling', 'color'],
      'waxing': ['wax', 'waxing', 'hair removal']
    };

    const matches = [];
    
    Object.entries(categoryKeywords).forEach(([category, keywords]) => {
      if (keywords.some(keyword => messageLower.includes(keyword))) {
        const categoryServices = availableServices.filter(service => {
          // Check category_name first (human-readable), then fallback to category (ID)
          const categoryName = (service.category_name || service.category || '').toLowerCase();
          return categoryName.includes(category) || service.name.toLowerCase().includes(category);
        });
        matches.push(...categoryServices.map(s => s.id));
      }
    });

    return matches;
  }

  /**
   * Extract time preferences from user message
   * @param {string} message - User message
   * @returns {Object} Parsed time preferences
   */
  extractTimePreferences(message) {
    const messageLower = message.toLowerCase();
    let date = 'today';
    let time = 'any';

    // Date preferences
    if (messageLower.includes('tomorrow') || messageLower.includes('next day')) {
      date = 'tomorrow';
    } else if (messageLower.includes('today') || messageLower.includes('this')) {
      date = 'today';
    }

    // Time preferences
    if (messageLower.includes('morning') || messageLower.includes('am')) {
      time = 'morning';
    } else if (messageLower.includes('afternoon') || messageLower.includes('lunch')) {
      time = 'afternoon';
    } else if (messageLower.includes('evening') || messageLower.includes('night') || messageLower.includes('pm')) {
      time = 'evening';
    }

    // Specific time patterns (e.g., "2 pm", "10:30", "two o'clock")
    const timePattern = /(\d{1,2}):?(\d{2})?\s*(am|pm|o'clock)?/i;
    const timeMatch = message.match(timePattern);
    if (timeMatch) {
      const hour = parseInt(timeMatch[1]);
      const minute = timeMatch[2] ? parseInt(timeMatch[2]) : 0;
      const period = timeMatch[3];
      
      if (period && period.toLowerCase().includes('pm') && hour < 12) {
        hour += 12;
      }
      
      time = `${hour.toString().padStart(2, '0')}:${minute.toString().padStart(2, '0')}`;
    }

    return { date, time };
  }

  /**
   * Store booking context in Redis
   * @param {string} callSid - Call session ID
   * @param {Object} context - Booking context
   * @returns {Promise<void>}
   */
  async storeBookingContext(callSid, context) {
    try {
      const contextKey = `booking_context:${callSid}`;
      await this.redis.setex(contextKey, 1800, JSON.stringify(context)); // 30 minutes expiry
    } catch (error) {
      console.error('❌ Error storing booking context:', error);
    }
  }

  /**
   * Get booking context from Redis
   * @param {string} callSid - Call session ID
   * @returns {Promise<Object|null>} Booking context
   */
  async getBookingContext(callSid) {
    try {
      const contextKey = `booking_context:${callSid}`;
      const context = await this.redis.get(contextKey);
      return context ? JSON.parse(context) : null;
    } catch (error) {
      console.error('❌ Error getting booking context:', error);
      return null;
    }
  }

  /**
   * Clear booking context from Redis
   * @param {string} callSid - Call session ID
   * @returns {Promise<void>}
   */
  async clearBookingContext(callSid) {
    try {
      const contextKey = `booking_context:${callSid}`;
      await this.redis.del(contextKey);
    } catch (error) {
      console.error('❌ Error clearing booking context:', error);
    }
  }

  // ===============================================
  // APPOINTMENT RESCHEDULE METHODS
  // ===============================================

  /**
   * Handle appointment reschedule request
   * @param {number} businessId - Business ID
   * @param {string} userMessage - User's reschedule request
   * @param {string} callSid - Call session ID
   * @param {Object} businessContext - Business information
   * @param {Object} input - Twilio input object
   * @returns {Promise<Object>} TwiML response
   */
  async handleAppointmentReschedule(businessId, userMessage, callSid, businessContext, input = {}) {
    try {
      console.log(`📅 Handling appointment reschedule request: "${userMessage}"`);
      
      const appointmentManagement = require('../../../services/aiAppointmentManagement.service');
      const twiml = new twilio.twiml.VoiceResponse();
      const webhookBaseUrl = process.env.VOICE_WEBHOOK_BASE_URL || 'https://your-domain.com';
      
      // Extract appointment ID from message
      let appointmentId = appointmentManagement.extractAppointmentId(userMessage);
      
      // Get caller's phone number
      const callerPhone = input.From || input.Caller;
      
      // If no appointment ID, try to find appointments by phone
      if (!appointmentId && callerPhone) {
        const appointments = await appointmentManagement.findAppointmentsByPhone(callerPhone, businessId);
        
        if (appointments.length === 0) {
          await this.addAudioToTwiML(twiml, "I don't see any upcoming appointments associated with your phone number. Would you like to book a new appointment instead?");
          const gather = twiml.gather(this.createOptimizedGatherConfig(webhookBaseUrl, businessId));
          await this.addAudioToTwiML(gather, "Please say yes to book a new appointment, or press 0 to speak with someone.");
          return { twiml: twiml.toString() };
        } else if (appointments.length === 1) {
          // Only one appointment found
          appointmentId = appointments[0].id;
          console.log(`✅ Found single appointment #${appointmentId} for phone ${callerPhone}`);
        } else {
          // Multiple appointments found - list them
          const appointmentList = appointments.slice(0, 3).map((apt, index) => {
            const timeInfo = appointmentManagement.calculateTimeUntilAppointment(apt);
            const serviceName = apt.services[0]?.service?.name || 'service';
            return `Appointment ${index + 1}: ${serviceName} on ${timeInfo.formattedTime}`;
          }).join('. ');
          
          const multipleMessage = `I found ${appointments.length} upcoming appointments for you. ${appointmentList}. Which appointment would you like to reschedule?`;
          await this.addAudioToTwiML(twiml, multipleMessage);
          
          // Store appointments in context
          await appointmentManagement.storeRescheduleContext(callSid, {
            step: 'selecting_appointment',
            appointments: appointments.map(apt => ({ 
              id: apt.id, 
              services: apt.services,
              scheduled_date: apt.scheduled_date,
              start_time: apt.start_time
            }))
          });
          
          const gather = twiml.gather(this.createOptimizedGatherConfig(webhookBaseUrl, businessId));
          await this.addAudioToTwiML(gather, "Please say the appointment number, like 'appointment 1', or press 0 to speak with someone.");
          return { twiml: twiml.toString() };
        }
      }
      
      if (!appointmentId) {
        await this.addAudioToTwiML(twiml, "I'd be happy to help you reschedule! Could you please provide your appointment number or confirmation ID?");
        const gather = twiml.gather(this.createOptimizedGatherConfig(webhookBaseUrl, businessId));
        await this.addAudioToTwiML(gather, "Please say your appointment number, or press 0 to speak with someone.");
        return { twiml: twiml.toString() };
      }
      
      // Initiate reschedule
      const rescheduleResult = await appointmentManagement.initiateReschedule(appointmentId, callSid);
      
      if (rescheduleResult.success) {
        await this.addAudioToTwiML(twiml, rescheduleResult.message);
        const gather = twiml.gather(this.createOptimizedGatherConfig(webhookBaseUrl, businessId));
        await this.addAudioToTwiML(gather, "Please tell me your preferred date and time, or press 0 to speak with someone who can help you find the perfect time.");
        
        await this.storeConversationContext(callSid, userMessage, rescheduleResult.message, businessContext);
        return { twiml: twiml.toString() };
      } else {
        await this.addAudioToTwiML(twiml, rescheduleResult.message);
        return await this.transferToHuman(businessId);
      }
      
    } catch (error) {
      console.error('❌ Error handling appointment reschedule:', error);
      return await this.generateErrorTwiML(businessId, "I'm having trouble accessing your appointment details. Let me connect you with someone who can help you reschedule.");
    }
  }

  /**
   * Handle reschedule flow continuation
   * @param {number} businessId - Business ID
   * @param {string} userMessage - User's response
   * @param {string} callSid - Call session ID
   * @param {Object} businessContext - Business information
   * @param {Object} rescheduleContext - Current reschedule context
   * @param {Object} input - Twilio input object
   * @returns {Promise<Object>} TwiML response
   */
  async handleRescheduleFlow(businessId, userMessage, callSid, businessContext, rescheduleContext, input = {}) {
    try {
      console.log(`📅 Handling reschedule flow step: ${rescheduleContext.step}`);
      
      const appointmentManagement = require('../../../services/aiAppointmentManagement.service');
      const twiml = new twilio.twiml.VoiceResponse();
      const webhookBaseUrl = process.env.VOICE_WEBHOOK_BASE_URL || 'https://your-domain.com';
      
      if (rescheduleContext.step === 'selecting_appointment') {
        // Extract appointment number from user message
        const numberMatch = userMessage.match(/(\d+)/);
        if (numberMatch) {
          const selectedIndex = parseInt(numberMatch[1]) - 1;
          if (selectedIndex >= 0 && selectedIndex < rescheduleContext.appointments.length) {
            const selectedAppointment = rescheduleContext.appointments[selectedIndex];
            
            // Initiate reschedule for selected appointment
            const rescheduleResult = await appointmentManagement.initiateReschedule(selectedAppointment.id, callSid);
            
            if (rescheduleResult.success) {
              await this.addAudioToTwiML(twiml, rescheduleResult.message);
              const gather = twiml.gather(this.createOptimizedGatherConfig(webhookBaseUrl, businessId));
              await this.addAudioToTwiML(gather, "Please tell me your preferred date and time, or press 0 to speak with someone.");
              return { twiml: twiml.toString() };
            } else {
              await this.addAudioToTwiML(twiml, rescheduleResult.message);
              return await this.transferToHuman(businessId);
            }
          }
        }
        
        // Invalid selection
        await this.addAudioToTwiML(twiml, "I didn't catch which appointment you'd like to reschedule. Could you please say the appointment number again?");
        const gather = twiml.gather(this.createOptimizedGatherConfig(webhookBaseUrl, businessId));
        await this.addAudioToTwiML(gather, "For example, say 'appointment 1' or 'the first one', or press 0 to speak with someone.");
        return { twiml: twiml.toString() };
      }
      
      // For complex reschedule flows, transfer to human
      await this.addAudioToTwiML(twiml, "Let me connect you with someone who can help you find the perfect time for your rescheduled appointment.");
      return await this.transferToHuman(businessId);
      
    } catch (error) {
      console.error('❌ Error in reschedule flow:', error);
      return await this.generateErrorTwiML(businessId, "I'm having trouble processing your reschedule request. Let me connect you with someone who can help.");
    }
  }

  // ===============================================
  // APPOINTMENT CANCELLATION METHODS
  // ===============================================

  /**
   * Handle appointment cancellation request
   * @param {number} businessId - Business ID
   * @param {string} userMessage - User's cancellation request
   * @param {string} callSid - Call session ID
   * @param {Object} businessContext - Business information
   * @param {Object} input - Twilio input object
   * @returns {Promise<Object>} TwiML response
   */
  async handleAppointmentCancellation(businessId, userMessage, callSid, businessContext, input = {}) {
    try {
      console.log(`🚫 Handling appointment cancellation request: "${userMessage}"`);
      
      const appointmentManagement = require('../../../services/aiAppointmentManagement.service');
      const twiml = new twilio.twiml.VoiceResponse();
      const webhookBaseUrl = process.env.VOICE_WEBHOOK_BASE_URL || 'https://your-domain.com';
      
      // Extract appointment ID from message
      let appointmentId = appointmentManagement.extractAppointmentId(userMessage);
      
      // Get caller's phone number
      const callerPhone = input.From || input.Caller;
      
      // If no appointment ID, try to find appointments by phone
      if (!appointmentId && callerPhone) {
        const appointments = await appointmentManagement.findAppointmentsByPhone(callerPhone, businessId);
        
        if (appointments.length === 0) {
          await this.addAudioToTwiML(twiml, "I don't see any upcoming appointments associated with your phone number. Is there anything else I can help you with?");
          const gather = twiml.gather(this.createOptimizedGatherConfig(webhookBaseUrl, businessId));
          await this.addAudioToTwiML(gather, "Please let me know how I can assist you, or press 0 to speak with someone.");
          return { twiml: twiml.toString() };
        } else if (appointments.length === 1) {
          // Only one appointment found - confirm before cancelling
          appointmentId = appointments[0].id;
          const timeInfo = appointmentManagement.calculateTimeUntilAppointment(appointments[0]);
          const serviceName = appointments[0].services[0]?.service?.name || 'service';
          
          const confirmMessage = `I found your ${serviceName} appointment scheduled for ${timeInfo.formattedTime}. Are you sure you want to cancel this appointment?`;
          await this.addAudioToTwiML(twiml, confirmMessage);
          
          // Store cancellation context for confirmation
          await this.redis.setex(`cancellation:${callSid}`, 1800, JSON.stringify({
            step: 'confirming_cancellation',
            appointmentId: appointmentId
          }));
          
          const gather = twiml.gather(this.createOptimizedGatherConfig(webhookBaseUrl, businessId));
          await this.addAudioToTwiML(gather, "Please say yes to confirm cancellation, or no to keep your appointment.");
          return { twiml: twiml.toString() };
        } else {
          // Multiple appointments found - list them
          const appointmentList = appointments.slice(0, 3).map((apt, index) => {
            const timeInfo = appointmentManagement.calculateTimeUntilAppointment(apt);
            const serviceName = apt.services[0]?.service?.name || 'service';
            return `Appointment ${index + 1}: ${serviceName} on ${timeInfo.formattedTime}`;
          }).join('. ');
          
          const multipleMessage = `I found ${appointments.length} upcoming appointments for you. ${appointmentList}. Which appointment would you like to cancel?`;
          await this.addAudioToTwiML(twiml, multipleMessage);
          
          // Store appointments in context
          await this.redis.setex(`cancellation:${callSid}`, 1800, JSON.stringify({
            step: 'selecting_appointment',
            appointments: appointments.map(apt => ({ 
              id: apt.id, 
              services: apt.services,
              scheduled_date: apt.scheduled_date,
              start_time: apt.start_time
            }))
          }));
          
          const gather = twiml.gather(this.createOptimizedGatherConfig(webhookBaseUrl, businessId));
          await this.addAudioToTwiML(gather, "Please say the appointment number, like 'appointment 1', or press 0 to speak with someone.");
          return { twiml: twiml.toString() };
        }
      }
      
      if (!appointmentId) {
        await this.addAudioToTwiML(twiml, "I can help you cancel your appointment. Could you please provide your appointment number or confirmation ID?");
        const gather = twiml.gather(this.createOptimizedGatherConfig(webhookBaseUrl, businessId));
        await this.addAudioToTwiML(gather, "Please say your appointment number, or press 0 to speak with someone.");
        return { twiml: twiml.toString() };
      }
      
      // Process cancellation directly if we have appointment ID
      const cancellationResult = await appointmentManagement.cancelAppointment(
        appointmentId,
        `Customer requested cancellation via AI call - "${userMessage}"`,
        'customer_inbound_call'
      );
      
      if (cancellationResult.success) {
        await this.addAudioToTwiML(twiml, cancellationResult.message);
        await this.storeConversationContext(callSid, userMessage, cancellationResult.message, businessContext);
        twiml.hangup();
        return { twiml: twiml.toString() };
      } else {
        await this.addAudioToTwiML(twiml, cancellationResult.message);
        return await this.transferToHuman(businessId);
      }
      
    } catch (error) {
      console.error('❌ Error handling appointment cancellation:', error);
      return await this.generateErrorTwiML(businessId, "I'm having trouble processing your cancellation request. Let me connect you with someone who can help.");
    }
  }
}

module.exports = AIReceptionistService; 