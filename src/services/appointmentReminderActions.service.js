const { PrismaClient } = require('@prisma/client');
const prisma = new PrismaClient();
const logger = require('../utils/logger');
const appointmentManagement = require('./aiAppointmentManagement.service');
const AIService = require('./ai/aiService'); // ✅ Use correct AI service path (same as promotional calls)
const PromotionalCallAIService = require('./promotionalCallAI.service'); // For reschedule flow

/**
 * Appointment Reminder Actions Service
 * Handles specific actions based on customer intent during reminder calls
 * Reuses existing flows: reschedule, cancel, reconfirm
 */
class AppointmentReminderActionsService {
  constructor() {
    this.aiService = AIService;
    this.promotionalService = new PromotionalCallAIService(); // For reschedule flow
  }

  /**
   * Handle RECONFIRM intent - Customer wants to keep appointment
   * Mark as reconfirmed and provide instructions
   * 
   * @param {Object} intentData - Intent detection data
   * @param {Object} reminderData - Reminder data from Redis
   * @param {string} customerMessage - What customer said
   * @returns {Promise<Object>} Action result with response
   */
  async handleReconfirm(intentData, reminderData, customerMessage) {
    try {
      const appointmentId = reminderData.appointmentId;

      logger.info(`✅ Reconfirming appointment #${appointmentId}`);

      // Update appointment status to confirmed
      await prisma.appointment.update({
        where: { id: appointmentId },
        data: {
          status: 'confirmed',
          updated_at: new Date()
        }
      });

      // ✅ Update participant reminder confirmation status
      await prisma.appointment_participant.updateMany({
        where: {
          appointment_id: appointmentId
        },
        data: {
          reminder_confirmation_status: 'reconfirmed', // ✅ Only field that exists in schema
          updated_at: new Date()
        }
      });

      // Generate warm thank you with instructions using AI
      const response = await this.generateReconfirmResponse(reminderData, customerMessage);

      logger.info(`✅ Appointment #${appointmentId} reconfirmed successfully`);

      return {
        success: true,
        action: 'reconfirmed',
        appointmentId,
        response,
        nextAction: 'end_call',
        shouldEnd: true
      };

    } catch (error) {
      logger.error('Error handling reconfirm:', error);
      return {
        success: false,
        action: 'reconfirm_error',
        response: "I've noted your confirmation. Thank you for letting me know!",
        nextAction: 'end_call',
        shouldEnd: true
      };
    }
  }

  /**
   * Generate reconfirm response with instructions
   * @param {Object} reminderData - Data from Redis
   * @param {string} customerMessage 
   * @returns {Promise<string>} Response message
   */
  async generateReconfirmResponse(reminderData, customerMessage) {
    const userName = reminderData.userFirstName;
    const businessName = reminderData.businessName;
    const aiName = reminderData.aiReceptionistName;
    const time = this.formatTime(reminderData.appointmentTime);

    const prompt = `You are ${aiName} from ${businessName}. Customer just confirmed they're keeping their appointment.

CONTEXT:
- Customer: ${userName}
- Appointment: Today at ${time}
- Customer said: "${customerMessage}"

REQUIRED ELEMENTS:
1. Thank them warmly
2. Confirm the time: ${time}
3. Important instructions:
   - Arrive 10 minutes early
   - Bring credit card
4. Express excitement to see them

TONE: Warm, friendly, professional
LENGTH: Under 50 words
FORMAT: NO markdown, natural speech

Generate response:`;

    try {
      const response = await this.aiService.generateText(prompt, {
        maxTokens: 150,
        temperature: 0.4,
        context: { businessId: reminderData.businessId, feature: 'APPOINTMENT_REMINDER' }
      });

      if (response.success) {
        return response.data.response.trim();
      }
    } catch (error) {
      logger.error('Error generating reconfirm response:', error);
    }

    // Fallback
    return `Perfect! We have you confirmed for ${time} today. Please arrive about 10 minutes early and bring your credit card. We're looking forward to seeing you, ${userName}!`;
  }

  /**
   * Handle CANCEL intent - Customer wants to cancel
   * Cancel appointment and offer reschedule
   * 
   * @param {Object} intentData - Intent detection data
   * @param {Object} reminderContext - Reminder context
   * @param {string} customerMessage - What customer said
   * @returns {Promise<Object>} Action result with response
   */
  async handleCancel(intentData, reminderContext, customerMessage) {
    try {
      // ✅ Use flat Redis data structure
      const appointmentId = reminderContext.appointmentId;

      logger.info(`📝 Customer indicated they won't attend appointment #${appointmentId} - adding note for business owner`);

      // ✅ DON'T auto-cancel - just add a note for the business owner
      const timestamp = new Date().toLocaleString('en-US', { timeZone: reminderContext.timezone || 'America/New_York' });
      const noteText = `[${timestamp}] Reminder call: Customer (${reminderContext.userFirstName}) indicated they will not be attending. Customer said: "${customerMessage}"`;
      
      // Update appointment with note
      await prisma.appointment.update({
        where: { id: appointmentId },
        data: {
          notes: {
            set: noteText // Add note for business owner
          }
        }
      });

      // Update participant status to indicate they won't attend
      await prisma.appointment_participant.updateMany({
        where: { appointment_id: appointmentId },
        data: {
          reminder_confirmation_status: 'will_not_attend',
          notes: noteText,
          updated_at: new Date()
        }
      });

      logger.info(`✅ Note added for business owner regarding appointment #${appointmentId}`);

      // Generate polite response offering reschedule
      const response = await this.generateWillNotAttendResponse(reminderContext, customerMessage);

      return {
        success: true,
        action: 'will_not_attend',
        appointmentId,
        response,
        offerReschedule: true,
        nextAction: 'ask_reschedule',
        shouldEnd: false
      };

    } catch (error) {
      logger.error('Error handling customer will not attend:', error);
      return {
        success: false,
        action: 'note_error',
        response: "I understand. Let me note this down for our team. Would you like to reschedule instead?",
        nextAction: 'ask_reschedule',
        shouldEnd: false
      };
    }
  }

  /**
   * Generate response when customer won't attend (offers reschedule)
   * @param {Object} reminderContext 
   * @param {string} customerMessage 
   * @returns {Promise<string>} Response message
   */
  async generateWillNotAttendResponse(reminderContext, customerMessage) {
    const userName = reminderContext.userFirstName || 'there';
    const businessName = reminderContext.businessName;

    const prompt = `You are an AI assistant from ${businessName}. Customer said they won't be attending their appointment.

CONTEXT:
- Customer: ${userName}
- Customer said: "${customerMessage}"
- We've noted this for the business owner

YOUR TASK:
1. Acknowledge understandingly (very brief)
2. Ask if they'd like to reschedule for another time
3. Keep it warm and helpful

TONE: Understanding, warm, helpful (NOT robotic)
LENGTH: 2 short sentences, under 25 words total
FORMAT: NO markdown, natural conversational speech

Generate response:`;

    try {
      const response = await this.aiService.generateText(prompt, {
        maxTokens: 80,
        temperature: 0.4,
        context: { businessId: reminderContext.businessId, feature: 'APPOINTMENT_REMINDER' }
      });

      if (response.success) {
        return response.data.response.trim();
      }
    } catch (error) {
      logger.error('Error generating will not attend response:', error);
    }

    // Fallback
    return `No problem, ${userName}. Would you like to reschedule for a different day that works better for you?`;
  }

  /**
   * Generate cancel response with reschedule offer (DEPRECATED - keeping for compatibility)
   * @param {Object} reminderContext 
   * @param {string} customerMessage 
   * @returns {Promise<string>} Response message
   */
  async generateCancelResponse(reminderContext, customerMessage) {
    // ✅ Use flat Redis data structure
    const userName = reminderContext.userFirstName || 'there';
    const businessName = reminderContext.businessName;
    const aiName = reminderContext.aiReceptionistName || 'AI assistant';

    const prompt = `You are ${aiName} from ${businessName}. Customer wants to cancel their appointment.

CONTEXT:
- Customer: ${userName}
- Customer said: "${customerMessage}"
- Appointment has been cancelled

REQUIRED ELEMENTS:
1. Acknowledge understanding - brief & natural
2. Confirm cancellation is done
3. Ask if they want to reschedule
4. Keep it friendly & short

TONE: Understanding, warm, conversational (NOT robotic)
LENGTH: 2-3 short sentences, under 30 words
FORMAT: NO markdown, natural speech like a real person

Generate response:`;

    try {
      const response = await this.aiService.generateText(prompt, {
        maxTokens: 120,
        temperature: 0.4,
        context: { businessId: reminderContext.businessId, feature: 'APPOINTMENT_REMINDER' }
      });

      if (response.success) {
        return response.data.response.trim();
      }
    } catch (error) {
      logger.error('Error generating cancel response:', error);
    }

    // Fallback
    return `I understand, ${userName}. I've cancelled your appointment. Would you like to reschedule for a different time that works better for you?`;
  }

  /**
   * Generate natural error response when cancellation fails
   * @param {Object} reminderContext 
   * @param {Object} cancelResult - Result from cancel attempt
   * @returns {Promise<string>} Response message
   */
  async generateCancelErrorResponse(reminderContext, cancelResult) {
    const userName = reminderContext.userFirstName || 'there';
    const businessName = reminderContext.businessName;
    const serviceName = reminderContext.services?.[0]?.name || 'appointment';
    
    // Check if appointment is too close to start time or already started
    const isTooClose = cancelResult.message?.includes('too close') || 
                       cancelResult.message?.includes('starting soon') ||
                       cancelResult.message?.includes('minutes');
    
    if (isTooClose) {
      return `I understand you need to cancel. Since your ${serviceName} is starting soon, let me connect you with our team who can help you right away.`;
    }
    
    // Generic error
    return `No problem, ${userName}. Let me connect you with someone who can help you cancel and possibly reschedule.`;
  }

  /**
   * Handle RESCHEDULE intent - Customer wants to reschedule
   * Initiate existing reschedule flow
   * 
   * @param {Object} intentData - Intent detection data
   * @param {Object} reminderContext - Reminder context
   * @param {string} callSid - Call session ID
   * @returns {Promise<Object>} Action result with response
   */
  async handleReschedule(intentData, reminderContext, callSid) {
    try {
      const appointmentId = reminderContext.appointmentId;
      logger.info(`🔄 Initiating reschedule for appointment #${appointmentId}`);

      // Get business context for the promotional service methods
      const businessContext = await prisma.new_business.findUnique({
        where: { id: reminderContext.businessId },
        include: {
          custom_services: {
            where: { status: 'active', is_active: true },
            select: {
              id: true,
              name: true,
              advertised_price: true,
              duration: true
            }
          },
          calling_hours: {
            where: { is_active: true }
          }
        }
      });

      // Create callData object for promotional service
      const callData = {
        businessId: reminderContext.businessId,
        phoneNumber: reminderContext.userPhoneNumber,
        userName: reminderContext.userFirstName,
        From: reminderContext.userPhoneNumber
      };

      // Check if we're in the middle of a reschedule flow
      const rescheduleContext = await appointmentManagement.getRescheduleContext(callSid);

      // STEP 1: Handle ongoing reschedule flow continuation
      if (rescheduleContext) {
        logger.info(`📅 Continuing reschedule flow - step: ${rescheduleContext.step}`);

        // Route to appropriate step handler based on where we are in the flow
        let result;
        switch (rescheduleContext.step) {
          case 'asking_for_date':
            result = await this.promotionalService.handleRescheduleDateResponse(
              rescheduleContext,
              intentData.customerMessage || '',
              callSid,
              businessContext,
              callData
            );
            return this.convertPromoResultToReminderFormat(result);

          case 'confirming_date':
            result = await this.promotionalService.handleDateConfirmation(
              rescheduleContext,
              intentData.customerMessage || '',
              callSid,
              businessContext,
              callData
            );
            return this.convertPromoResultToReminderFormat(result);

          case 'asking_for_time_preference':
            result = await this.promotionalService.handleRescheduleTimePreference(
              rescheduleContext,
              intentData.customerMessage || '',
              callSid,
              businessContext,
              callData
            );
            return this.convertPromoResultToReminderFormat(result);

          case 'slot_selection':
            result = await this.promotionalService.handleRescheduleTimeSelection(
              rescheduleContext,
              intentData.customerMessage || '',
              callSid,
              businessContext,
              callData
            );
            return this.convertPromoResultToReminderFormat(result);

          default:
            logger.warn(`Unknown reschedule step: ${rescheduleContext.step}`);
        }
      }

      // STEP 2: Check appointment timing first to give better error messages
      const appointment = await prisma.appointment.findUnique({
        where: { id: appointmentId },
        select: {
          scheduled_date: true,
          start_time: true,
          status: true
        }
      });

      if (!appointment) {
        return {
          success: false,
          action: 'reschedule_error',
          response: "I'm having trouble finding that appointment. Let me connect you with our team who can help you reschedule.",
          nextAction: 'gather_input',
          shouldEnd: false
        };
      }

      // Calculate if appointment is in the past or too soon
      const appointmentDateTime = new Date(`${appointment.scheduled_date.toISOString().split('T')[0]}T${appointment.start_time}`);
      const now = new Date();
      const minutesUntil = (appointmentDateTime - now) / (1000 * 60);

      if (minutesUntil < 0) {
        const userName = reminderContext.userFirstName || 'there';
        logger.info(`⏰ Appointment #${appointmentId} is in the past`);
        
        return {
          success: false,
          action: 'reschedule_past_appointment',
          response: `${userName}, this appointment time has already passed. Let me connect you with our team who can help you book a new appointment at a time that works for you.`,
          nextAction: 'gather_input',
          shouldEnd: false
        };
      }

      if (minutesUntil < 60) {
        const userName = reminderContext.userFirstName || 'there';
        logger.info(`⏰ Appointment #${appointmentId} is very soon`);
        
        return {
          success: false,
          action: 'reschedule_too_close',
          response: `${userName}, your appointment is starting very soon. Let me quickly connect you with our team who can help you reschedule right away.`,
          nextAction: 'gather_input',
          shouldEnd: false
        };
      }

      // STEP 3: Start the reschedule flow - initiate and ask for date
      const rescheduleResult = await appointmentManagement.initiateReschedule(appointmentId, callSid);

      if (!rescheduleResult.success) {
        return {
          success: false,
          action: 'reschedule_error',
          response: rescheduleResult.message || "I'd be happy to help you reschedule. Let me connect you with someone who can find the perfect time for you.",
          nextAction: 'gather_input',
          shouldEnd: false
        };
      }

      // Store context with step = asking_for_date
      const ctx = await appointmentManagement.getRescheduleContext(callSid);
      await appointmentManagement.storeRescheduleContext(callSid, {
        ...ctx,
        step: 'asking_for_date'
      });

      // Ask for preferred date
      const dateMessages = [
        "When would you like to reschedule to? Any specific day in mind?",
        "What day works better for you?",
        "Sure! What day would you prefer?"
      ];
      const message = dateMessages[Math.floor(Math.random() * dateMessages.length)];

      return {
        success: true,
        action: 'asking_for_reschedule_date',
        appointmentId,
        response: message,
        nextAction: 'gather_input',
        shouldEnd: false,
        flowContext: 'reschedule'
      };

    } catch (error) {
      logger.error('Error handling reschedule:', error);
      return {
        success: false,
        action: 'reschedule_error',
        response: "I'd love to help you reschedule. Let me connect you with someone who can assist.",
        nextAction: 'gather_input',
        shouldEnd: false
      };
    }
  }

  /**
   * Convert promotional service result format to reminder format
   * @param {Object} promoResult - Result from promotional service
   * @returns {Object} Reminder format result
   */
  convertPromoResultToReminderFormat(promoResult) {
    return {
      success: promoResult.status !== 'error',
      action: promoResult.status || 'reschedule_step',
      appointmentId: promoResult.appointmentId,
      response: promoResult.aiResponse,
      nextAction: 'gather_input',
      shouldEnd: false,
      flowContext: 'reschedule'
    };
  }

  /**
   * Handle UNSURE_NEED_HELP intent - Customer is uncertain, needs assistance
   * Use AI to understand their concerns and help them decide
   * 
   * @param {Object} intentData - Intent detection data
   * @param {Object} reminderContext - Reminder context
   * @param {string} customerMessage - What customer said
   * @returns {Promise<Object>} Action result with response
   */
  async handleUnsureNeedHelp(intentData, reminderContext, customerMessage) {
    try {
      // ✅ Use flat Redis data structure
      const appointmentId = reminderContext.appointmentId;
      
      logger.info(`🤔 Customer uncertain, providing help for appointment #${appointmentId}`);

      // Analyze what they're uncertain about using AI
      const analysis = await this.analyzeUncertainty(reminderContext, customerMessage);

      // Generate context-aware helpful response
      const response = await this.generateHelpfulResponse(reminderContext, customerMessage, analysis);

      return {
        success: true,
        action: 'providing_help',
        response,
        analysis,
        nextAction: 'continue_conversation',
        shouldEnd: false
      };

    } catch (error) {
      logger.error('Error handling unsure/need help:', error);
      return {
        success: true,
        action: 'providing_help',
        response: "I understand. What's making you uncertain about the appointment? I'm here to help!",
        nextAction: 'continue_conversation',
        shouldEnd: false
      };
    }
  }

  /**
   * Analyze customer uncertainty using AI
   * @param {Object} appointment 
   * @param {string} customerMessage 
   * @param {Object} reminderContext 
   * @returns {Promise<Object>} Analysis
   */
  async analyzeUncertainty(reminderContext, customerMessage) {
    const prompt = `Analyze why the customer is uncertain about their appointment.

APPOINTMENT CONTEXT:
- Business: ${reminderContext.businessName}
- Time: ${this.formatTime(reminderContext.appointmentTime)}
- Services: ${reminderContext.services.map(s => s.name).join(', ')}

CUSTOMER SAID: "${customerMessage}"

CONVERSATION HISTORY:
${reminderContext.conversationHistory ? reminderContext.conversationHistory.map(m => `${m.role}: ${m.message}`).join('\n') : 'Initial message'}

CRITICAL RULE: Only classify as a specific reason if customer EXPLICITLY mentions it.
- Generic "I'm not sure", "maybe", "I don't know" = "unclear" (must ask for clarification first)
- DO NOT GUESS - if they haven't specified what they're unsure about, use "unclear"

POSSIBLE UNCERTAINTY REASONS:
1. timing_conflict - ONLY if explicitly mentions time conflict, busy, schedule issue
2. distance_concern - ONLY if mentions location, distance, can't get there
3. cost_concern - ONLY if mentions price, cost, money, expensive
4. service_question - ONLY if asks specific questions about the service/procedure
5. need_more_info - ONLY if asks specific questions (how long?, what to bring?, who's doing it?)
6. personal_issue - ONLY if mentions personal reason (sick, emergency, family)
7. unclear - Generic uncertainty WITHOUT specifics = USE THIS, then ASK what they're unsure about

Respond with JSON ONLY:
{
  "uncertaintyType": "reason_category",
  "specificConcern": "detailed explanation",
  "suggestedAction": "what_to_do",
  "confidence": 0.85
}`;

    try {
      const response = await this.aiService.generateText(prompt, {
        maxTokens: 200,
        temperature: 0.3,
        context: { businessId: reminderContext.businessId, feature: 'APPOINTMENT_REMINDER' }
      });

      if (response.success) {
        const jsonMatch = response.data.response.match(/\{[\s\S]*\}/);
        if (jsonMatch) {
          return JSON.parse(jsonMatch[0]);
        }
      }
    } catch (error) {
      logger.error('Error analyzing uncertainty:', error);
    }

    return {
      uncertaintyType: 'unclear',
      specificConcern: 'General uncertainty',
      suggestedAction: 'ask_for_clarification',
      confidence: 0.5
    };
  }

  /**
   * Generate helpful response based on uncertainty analysis
   * @param {Object} appointment 
   * @param {string} customerMessage 
   * @param {Object} analysis 
   * @returns {Promise<string>} Response
   */
  async generateHelpfulResponse(reminderContext, customerMessage, analysis) {
    // ✅ Use flat Redis data structure
    const userName = reminderContext.userFirstName || 'there';
    const businessName = reminderContext.businessName;
    const aiName = reminderContext.aiReceptionistName || 'AI assistant';
    const time = this.formatTime(reminderContext.appointmentTime);
    const services = reminderContext.services.map(s => s.name).join(' and ');

    const prompt = `You are ${aiName} from ${businessName}, helping a customer who's uncertain about their appointment.

CONTEXT:
- Customer: ${userName}
- Appointment: Today at ${time}
- Services: ${services}
- Customer said: "${customerMessage}"
- Uncertainty analysis: ${analysis.uncertaintyType} - ${analysis.specificConcern}

YOUR GOAL:
Help them decide by addressing their concern

RESPONSE STRATEGY based on ${analysis.uncertaintyType}:
${this.getUncertaintyStrategy(analysis.uncertaintyType, reminderContext)}

TONE: Helpful, understanding, problem-solving
LENGTH: Under 50 words
FORMAT: NO markdown, natural speech

Generate response:`;

    try {
      const response = await this.aiService.generateText(prompt, {
        maxTokens: 150,
        temperature: 0.5,
        context: { businessId: reminderContext.businessId, feature: 'APPOINTMENT_REMINDER' }
      });

      if (response.success) {
        return response.data.response.trim();
      }
    } catch (error) {
      logger.error('Error generating helpful response:', error);
    }

    // Fallback
    return this.getTemplateHelpResponse(analysis.uncertaintyType, reminderContext, userName);
  }

  /**
   * Get strategy for addressing uncertainty type
   * @param {string} uncertaintyType 
   * @param {Object} appointment 
   * @returns {string} Strategy
   */
  getUncertaintyStrategy(uncertaintyType, reminderContext) {
    // ✅ Use flat Redis data structure
    const address = reminderContext.businessAddress || 'our location';
    const time = this.formatTime(reminderContext.appointmentTime);

    switch (uncertaintyType) {
      case 'timing_conflict':
        return `Offer flexibility: "Would a different time today work better? Or we can reschedule to another day."`;
      
      case 'distance_concern':
        return `Address location: We're at ${address}. If that's too far, we can reschedule or cancel, no problem.`;
      
      case 'cost_concern':
        return `Be transparent about pricing and any available options. Mention total cost if known.`;
      
      case 'service_question':
        return `Explain the service clearly and what to expect. Answer their specific question.`;
      
      case 'need_more_info':
        return `Provide details: Duration is about X minutes, bring credit card, arrive 10 min early. Address what they need to know.`;
      
      case 'personal_issue':
        return `Be understanding and flexible: "I totally understand. Would you like to reschedule or cancel? Whatever works best for you."`;
      
      default:
        return `Ask clarifying question: "What specifically are you unsure about? I'm here to help with any questions."`;
    }
  }

  /**
   * Get template response for helping with uncertainty
   * @param {string} uncertaintyType 
   * @param {Object} reminderContext 
   * @param {string} userName 
   * @returns {string} Response
   */
  getTemplateHelpResponse(uncertaintyType, reminderContext, userName) {
    // ✅ Use flat Redis data structure
    const time = this.formatTime(reminderContext.appointmentTime);

    switch (uncertaintyType) {
      case 'timing_conflict':
        return `I understand the timing might not work. Would a different time today be better, or would you prefer to reschedule to another day?`;
      
      case 'distance_concern':
        return `I understand if the location is a concern. We're happy to reschedule for when it's more convenient, or we can cancel if you'd prefer.`;
      
      case 'service_question':
        return `I'd be happy to answer any questions about the service. What would you like to know?`;
      
      case 'need_more_info':
        return `Of course! The appointment is at ${time}, takes about an hour, and please bring your credit card. What else can I clarify?`;
      
      default:
        return `I'm here to help, ${userName}. What's making you uncertain about the appointment today?`;
    }
  }

  /**
   * Handle INQUIRY intent - Customer has questions
   * Answer using AI with appointment context
   * 
   * @param {Object} intentData - Intent detection data
   * @param {Object} reminderContext - Reminder context
   * @param {string} customerMessage - What customer said
   * @returns {Promise<Object>} Action result with response
   */
  async handleInquiry(intentData, reminderContext, customerMessage) {
    try {
      // ✅ Use flat Redis data structure
      const appointmentId = reminderContext.appointmentId;
      
      logger.info(`❓ Handling inquiry for appointment #${appointmentId}`);

      // Generate context-aware answer
      const response = await this.generateInquiryResponse(reminderContext, customerMessage);

      return {
        success: true,
        action: 'answered_inquiry',
        response,
        nextAction: 'continue_conversation',
        shouldEnd: false
      };

    } catch (error) {
      logger.error('Error handling inquiry:', error);
      return {
        success: true,
        action: 'answered_inquiry',
        response: "Let me help you with that. What would you like to know about your appointment?",
        nextAction: 'continue_conversation',
        shouldEnd: false
      };
    }
  }

  /**
   * Generate inquiry response using AI
   * @param {Object} appointment 
   * @param {string} customerMessage 
   * @returns {Promise<string>} Response
   */
  async generateInquiryResponse(reminderContext, customerMessage) {
    // ✅ Use flat Redis data structure
    const services = reminderContext.services || [];
    const businessName = reminderContext.businessName;
    const aiName = reminderContext.aiReceptionistName || 'AI assistant';

    // Gather appointment details
    const appointmentInfo = {
      time: this.formatTime(reminderContext.appointmentTime),
      date: 'today',
      services: services.map(s => ({
        name: s.name,
        duration: s.duration,
        technician: s.technician
      })),
      business: {
        name: businessName,
        address: reminderContext.businessAddress,
        phone: reminderContext.businessPhone
      }
    };

    const prompt = `You are ${aiName} from ${businessName}, answering a customer's question about their appointment.

APPOINTMENT DETAILS:
- Time: ${appointmentInfo.time} today
- Services: ${appointmentInfo.services.map(s => s.name).join(', ')}
- Duration: Approximately ${appointmentInfo.services.reduce((sum, s) => sum + (s.duration || 60), 0)} minutes
- Technician: ${appointmentInfo.services[0]?.technician || 'assigned technician'}
- Location: ${appointmentInfo.business.address || 'our salon'}
- Phone: ${appointmentInfo.business.phone}

CUSTOMER ASKED: "${customerMessage}"

INSTRUCTIONS:
1. Answer their specific question using the appointment details
2. Be helpful and accurate
3. After answering, gently confirm if they're keeping the appointment
4. Keep under 60 words
5. NO markdown, natural speech

Generate response:`;

    try {
      const response = await this.aiService.generateText(prompt, {
        maxTokens: 150,
        temperature: 0.3,
        context: { businessId: reminderContext.businessId, feature: 'APPOINTMENT_REMINDER' }
      });

      if (response.success) {
        return response.data.response.trim();
      }
    } catch (error) {
      logger.error('Error generating inquiry response:', error);
    }

    // Fallback
    return `Your appointment is at ${appointmentInfo.time} today at ${appointmentInfo.business.address}. Is there anything specific you'd like to know?`;
  }

  /**
   * Handle END_CALL intent - Customer wants to end call
   * Polite goodbye
   * 
   * @param {Object} intentData - Intent detection data
   * @param {Object} reminderContext - Reminder context
   * @returns {Object} Action result with response
   */
  handleEndCall(intentData, reminderContext) {
    // ✅ Use flat Redis data structure
    const userName = reminderContext.userFirstName || 'there';

    return {
      success: true,
      action: 'end_call',
      response: `Thank you for your time, ${userName}. Have a great day!`,
      nextAction: 'hangup',
      shouldEnd: true
    };
  }

  /**
   * Format time for speech
   * @param {string} time 
   * @returns {string} Formatted time
   */
  formatTime(time) {
    const [hours, minutes] = time.split(':');
    const hour = parseInt(hours);
    const ampm = hour >= 12 ? 'PM' : 'AM';
    const displayHour = hour % 12 || 12;
    const displayMinutes = minutes !== '00' ? `:${minutes}` : '';
    return `${displayHour}${displayMinutes} ${ampm}`;
  }
}

module.exports = new AppointmentReminderActionsService();

