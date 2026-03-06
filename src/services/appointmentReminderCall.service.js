const { PrismaClient } = require('@prisma/client');
const prisma = new PrismaClient();
const logger = require('../utils/logger');
const AIService = require('./ai/aiService'); // ✅ Use correct AI service path (same as promotional calls)
const VoiceService = require('../modules/voice/services/voice.service');
const appointmentManagement = require('./aiAppointmentManagement.service');
const reminderStore = require('./reminderCallStore.service');

/**
 * Appointment Reminder Call Service
 * 
 * Simple pattern: Pass ONLY appointment ID → Load everything → Store in Redis
 * Follows same pattern as promotional call service
 */
class AppointmentReminderCallService {
  constructor() {
    this.aiService = AIService;
    this.reminderStore = reminderStore;
    this.voiceService = new VoiceService();
  }

  /**
   * Main entry point - Initiate reminder call for an uncertain appointment
   * SIMPLE: Pass ONLY appointment ID → Load everything → Store in Redis
   * 
   * @param {number} appointmentId - Appointment ID (ONLY parameter needed)
   * @param {Object} options - Optional trigger metadata
   * @returns {Promise<Object>} Call initiation result
   */
  async initiateReminderCall(appointmentId, options = {}) {
    try {
      logger.info(`📞 Initiating reminder call for appointment #${appointmentId}`);
      logger.info(`📍 Trigger source: ${options.triggerSource || 'manual'}`);

      // STEP 1: Load ALL context from appointment ID
      const context = await this.loadAppointmentContext(appointmentId);
      
      if (!context.success) {
        logger.error(`❌ ${context.error}`);
        return {
          success: false,
          error: context.error,
          appointmentId
        };
      }

      const { appointment, user, business, services } = context.data;

      logger.info(`✅ Loaded context: User ${user.name}, Business ${business.name}, ${services.length} services`);

      // STEP 2: Initiate Twilio call
      const callData = {
        to: user.phone,
        call_purpose: 'appointment_reminder_uncertain',
        notes: `Reminder: ${user.name} - ${appointment.time}`,
        timeout: 30,
        record: true,
        appointment_id: appointmentId
      };

      const callResult = await this.voiceService.initiateCall(
        business.id,
        callData,
        { userId: 'system', role: 'system' }
      );

      logger.info(`📞 Call initiated: ${callResult.call_sid}`);

      // STEP 3: Store everything in Redis (like promotional call)
      await this.reminderStore.storeReminderData(callResult.call_sid, {
        appointmentId,
        businessId: business.id,
        
        // User info
        userId: user.id,
        userName: user.name,
        userFirstName: user.firstName,
        userPhone: user.phone,
        userEmail: user.email,
        
        // Business info
        businessName: business.name,
        aiReceptionistName: business.aiName,
        businessAddress: business.address,
        businessPhone: business.phone,
        
        // Appointment info
        appointmentDate: appointment.date,
        appointmentTime: appointment.time,
        appointmentStatus: appointment.status,
        services: services.map(s => ({
          name: s.name,
          duration: s.duration,
          technician: s.technicianName
        })),
        technicians: services.map(s => s.technicianName).filter(Boolean),
        
        // Metadata
        triggerSource: options.triggerSource || 'manual',
        
        // ✅ WebSocket support (like promotional calls)
        useWebSocket: options.useWebSocket !== undefined ? options.useWebSocket : true // Default to WebSocket for best quality
      });

      logger.info(`✅ Reminder call initiated successfully!`);

      return {
        success: true,
        callSid: callResult.call_sid,
        callId: callResult.id,
        appointmentId,
        customerPhone: user.phone,
        customerName: user.firstName
      };

    } catch (error) {
      logger.error(`❌ Error initiating reminder call for appointment #${appointmentId}:`, error);
      return {
        success: false,
        error: error.message,
        appointmentId
      };
    }
  }

  /**
   * Load ALL context from appointment ID
   * Returns everything needed for the reminder call
   * 
   * @param {number} appointmentId - Appointment ID
   * @returns {Promise<Object>} Complete context
   */
  async loadAppointmentContext(appointmentId) {
    try {
      // Load appointment with all relationships
      const appointment = await prisma.appointment.findUnique({
        where: { id: parseInt(appointmentId) },
        include: {
          business: {
            select: {
              id: true,
              name: true,
              phone_number: true,
              business_phone_number: true,
              email: true,
              address: true,
              timezone: true
            }
          },
          participants: {
            include: {
              services: {
                include: {
                  service: {
                    select: {
                      id: true,
                      name: true,
                      category: true,
                      duration: true
                    }
                  },
                  technician: {
                    select: {
                      id: true,
                      full_name: true
                    }
                  }
                }
              }
            }
          }
        }
      });

      if (!appointment) {
        return {
          success: false,
          error: 'Appointment not found'
        };
      }

      // Validate
      const validation = this.validateAppointmentForReminder(appointment);
      if (!validation.eligible) {
        return {
          success: false,
          error: validation.reason
        };
      }

      // Extract and format data
      const participant = appointment.participants[0];
      if (!participant) {
        return {
          success: false,
          error: 'No participant found for appointment'
        };
      }

      // Get user info (from guest fields since user relation doesn't exist in schema)
      // Note: user data is in external service, so we use guest fields or fetch separately if needed
      let userData = null;
      if (participant.user_id) {
        // Try to fetch user from external user table
        try {
          userData = await prisma.user.findUnique({
            where: { id: participant.user_id },
            select: {
              id: true,
              firstName: true,
              lastName: true,
              phoneNumber: true,
              email: true
            }
          });
        } catch (err) {
          logger.warn(`Could not fetch user ${participant.user_id}: ${err.message}`);
        }
      }

      const user = {
        id: participant.user_id || null,
        firstName: userData?.firstName || participant.guest_name || 'there',
        lastName: userData?.lastName || '',
        name: userData 
          ? `${userData.firstName} ${userData.lastName || ''}`.trim()
          : (participant.guest_name || 'Guest'),
        phone: userData?.phoneNumber || participant.guest_phone,
        email: userData?.email || participant.guest_email
      };

      if (!user.phone) {
        return {
          success: false,
          error: 'Customer phone number not found'
        };
      }

      // Get business info
      const business = {
        id: appointment.business.id,
        name: appointment.business.name,
        aiName: 'AI assistant', // Default AI name since field doesn't exist in schema
        phone: appointment.business.business_phone_number || appointment.business.phone_number,
        email: appointment.business.email,
        address: appointment.business.address,
        timezone: appointment.business.timezone
      };

      // Get services info
      const services = participant.services.map(s => ({
        id: s.service.id,
        name: s.service.name,
        category: s.service.category,
        duration: s.service.duration || 60,
        technicianId: s.technician?.id,
        technicianName: s.technician?.full_name
      }));

      // Format appointment info
      const appointmentData = {
        id: appointment.id,
        date: appointment.scheduled_date,
        time: appointment.start_time,
        endTime: appointment.end_time,
        status: appointment.status,
        formattedTime: this.formatAppointmentTime(appointment.start_time)
      };

      return {
        success: true,
        data: {
          appointment: appointmentData,
          user,
          business,
          services
        }
      };

    } catch (error) {
      logger.error('Error loading appointment context:', error);
      return {
        success: false,
        error: `Failed to load context: ${error.message}`
      };
    }
  }

  /**
   * Get appointment details with all necessary information for reminder
   * @param {number} appointmentId 
   * @returns {Promise<Object>} Appointment with business and user details
   */
  async getAppointmentDetailsForReminder(appointmentId) {
    try {
      const appointment = await prisma.appointment.findUnique({
        where: { id: parseInt(appointmentId) },
        include: {
          business: {
            select: {
              id: true,
              name: true,
              phone_number: true,
              business_phone_number: true,
              email: true,
              timezone: true,
              ai_receptionist_name: true,
              ai_receptionist_enabled: true
            }
          },
          participants: {
            include: {
              user: {
                select: {
                  id: true,
                  first_name: true,
                  last_name: true,
                  phone_number: true,
                  email: true
                }
              },
              services: {
                include: {
                  service: {
                    select: {
                      id: true,
                      name: true,
                      category: true,
                      duration: true
                    }
                  },
                  technician: {
                    select: {
                      id: true,
                      full_name: true
                    }
                  }
                }
              }
            }
          }
        }
      });

      return appointment;
    } catch (error) {
      logger.error('Error fetching appointment details:', error);
      throw error;
    }
  }

  /**
   * Validate if appointment is eligible for reminder call
   * @param {Object} appointment 
   * @returns {Object} { eligible: boolean, reason: string }
   */
  validateAppointmentForReminder(appointment) {
    // Check if appointment exists
    if (!appointment) {
      return { eligible: false, reason: 'Appointment not found' };
    }

    // Check if appointment is today
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const appointmentDate = new Date(appointment.scheduled_date);
    appointmentDate.setHours(0, 0, 0, 0);
    
    if (appointmentDate.getTime() !== today.getTime()) {
      return { eligible: false, reason: 'Appointment is not today' };
    }

    // Check appointment status - should be confirmed or uncertain
    const validStatuses = ['confirmed', 'pending'];
    if (!validStatuses.includes(appointment.status)) {
      return { eligible: false, reason: `Appointment status is ${appointment.status}` };
    }

    // Check if appointment is in the future (not passed)
    const now = new Date();
    const appointmentDateTime = new Date(`${appointment.scheduled_date}T${appointment.start_time}`);
    
    if (appointmentDateTime < now) {
      return { eligible: false, reason: 'Appointment time has passed' };
    }

    return { eligible: true };
  }

  /**
   * Extract customer phone number from appointment
   * @param {Object} appointment 
   * @returns {string|null} Phone number
   */
  extractCustomerPhone(appointment) {
    if (!appointment.participants || appointment.participants.length === 0) {
      return null;
    }

    const participant = appointment.participants[0];
    
    // Try user phone first
    if (participant.user && participant.user.phone_number) {
      return participant.user.phone_number;
    }

    // Try guest phone
    if (participant.guest_phone) {
      return participant.guest_phone;
    }

    return null;
  }

  /**
   * Get reminder context from Redis
   * @param {string} callSid - Call SID
   * @returns {Promise<Object|null>} Reminder data
   */
  async getReminderContext(callSid) {
    return await this.reminderStore.getReminderData(callSid);
  }

  /**
   * Update reminder context in Redis
   * @param {string} callSid - Call SID
   * @param {Object} updates - Fields to update
   * @returns {Promise<boolean>} Success status
   */
  async updateReminderContext(callSid, updates) {
    return await this.reminderStore.updateReminderData(callSid, updates);
  }

  /**
   * Clear reminder context from Redis
   * @param {string} callSid - Call SID
   * @returns {Promise<boolean>} Success status
   */
  async clearReminderContext(callSid) {
    return await this.reminderStore.deleteReminderData(callSid);
  }

  /**
   * Generate initial greeting message for reminder call
   * Uses AI to create a natural, context-aware greeting
   * 
   * @param {Object} appointment 
   * @returns {Promise<string>} Greeting message
   */
  async generateInitialGreeting(appointment) {
    const participant = appointment.participants[0];
    const userName = participant.user 
      ? participant.user.first_name 
      : (participant.guest_name || 'there');
    
    const businessName = appointment.business.name;
    const aiName = appointment.business.ai_receptionist_name || 'the AI assistant';
    
    // Get appointment time in readable format
    const appointmentTime = this.formatAppointmentTime(appointment.start_time);
    
    // Get service names
    const services = participant.services.map(s => s.service.name).join(' and ');

    const prompt = `You are ${aiName} from ${businessName}. Generate a warm, friendly greeting for a reminder call.

CONTEXT:
- Customer: ${userName}
- Today's appointment: ${appointmentTime}
- Services: ${services}
- Purpose: Customer marked as unsure about appointment, checking in

REQUIRED MESSAGE STRUCTURE:
"Hi ${userName}, this is ${aiName} from ${businessName}. We noticed you weren't sure about your appointment today at ${appointmentTime} for ${services}. Just wanted to check if you'd like to keep it or reschedule?"

TONE:
- Warm and friendly
- Non-pushy
- Helpful and understanding
- Keep it under 50 words
- NO markdown formatting

Generate the greeting now:`;

    try {
      const response = await this.aiService.generateText(prompt, {
        maxTokens: 150,
        temperature: 0.3,
        context: { businessId: appointment.business.id, feature: 'APPOINTMENT_REMINDER_CALL' }
      });

      if (response.success) {
        return response.data.response.trim();
      }
    } catch (error) {
      logger.error('Error generating AI greeting:', error);
    }

    // Fallback to template
    return `Hi ${userName}, this is ${aiName} from ${businessName}. We noticed you weren't sure about your appointment today at ${appointmentTime} for ${services}. Just wanted to check if you'd like to keep it or reschedule?`;
  }

  /**
   * Format appointment time for speech
   * @param {string} time - Time in HH:MM:SS format
   * @returns {string} Formatted time
   */
  formatAppointmentTime(time) {
    const [hours, minutes] = time.split(':');
    const hour = parseInt(hours);
    const ampm = hour >= 12 ? 'PM' : 'AM';
    const displayHour = hour % 12 || 12;
    const displayMinutes = minutes !== '00' ? `:${minutes}` : '';
    return `${displayHour}${displayMinutes} ${ampm}`;
  }

  /**
   * Detect customer intent from their response using AI
   * Context-aware intent detection specific to reminder flow
   * 
   * @param {string} customerMessage - What customer said
   * @param {Object} reminderContext - Current reminder context
   * @returns {Promise<Object>} Intent data
   */
  async detectReminderIntent(customerMessage, reminderContext, conversationHistory = []) {
    try {
      // ✅ reminderContext is flat data from Redis, not nested appointment structure
      const userName = reminderContext.userFirstName || reminderContext.userName || 'customer';
      const businessName = reminderContext.businessName || 'the business';
      const appointmentTime = reminderContext.appointmentTime || 'today';

      // ✅ Build conversation context - last 3 turns for context
      const recentHistory = conversationHistory.slice(-6); // Last 3 turns (user + AI)
      const conversationContext = recentHistory.length > 0
        ? recentHistory.map(msg => `${msg.type === 'user' ? 'Customer' : 'AI'}: "${msg.content}"`).join('\n')
        : 'No prior conversation';

      const intentPrompt = `You are an AI analyzing customer intent during an appointment reminder call.

CONTEXT:
- Customer: ${userName}
- Business: ${businessName}
- Appointment: Today at ${this.formatAppointmentTime(appointmentTime)}
- Reason for call: Customer was unsure about appointment
- Current conversation step: ${reminderContext.currentFlow || 'initial'}

RECENT CONVERSATION:
${conversationContext}

CUSTOMER JUST SAID: "${customerMessage}"

INTENT CATEGORIES:
1. RECONFIRM - Customer wants to keep appointment
   Examples: "yes", "sure", "I'll be there", "keep it", "yes please", "sounds good", "that works", "I did by mistake", "I clicked wrong"
   
2. CANCEL - Customer wants to cancel
   Examples: "cancel", "can't make it", "need to cancel", "not coming", "won't make it"
   
3. RESCHEDULE - Customer wants to reschedule
   Examples: "reschedule", "different time", "another day", "change time", "move it"
   
4. UNSURE_NEED_HELP - Customer is still uncertain, needs help deciding
   Examples: "not sure", "maybe", "I don't know", "hmm", "let me think", "what time again?"
   
5. INQUIRY - Customer has questions
   Examples: "how long", "how much", "where are you", "what time", "who's my technician"
   
6. END_CALL - Customer wants to end call
   Examples: "goodbye", "thanks bye", "that's all", "hang up", "I'll call back"

CRITICAL RULES - CONTEXT-AWARE:
- If AI asked "Are you still coming?" or "Do you want to keep it?":
  * "Yes" / "sure" / "I am" = RECONFIRM
  * "No" / "not coming" / "I'm not" = CANCEL
  * Different time request = RESCHEDULE
- "I clicked by mistake" or "did it by accident" = RECONFIRM (they want to keep it)
- ANY mention of "not coming" / "can't make it" / "won't be there" = CANCEL
- Want different time / another day = RESCHEDULE
- Still uncertain / need help deciding = UNSURE_NEED_HELP
- Questions about details (time, location, price, duration) = INQUIRY
- "Goodbye" / "thanks bye" = END_CALL

Respond with JSON ONLY:
{
  "intent": "INTENT_CATEGORY",
  "confidence": 0.95,
  "reasoning": "Brief explanation",
  "extractedInfo": {
    "any_relevant_details": "value"
  }
}`;

      const intentResponse = await this.aiService.generateText(intentPrompt, {
        maxTokens: 200,
        temperature: 0.2,
        context: { businessId: reminderContext.businessId, feature: 'APPOINTMENT_REMINDER_CALL' }
      });

      if (intentResponse.success) {
        const responseText = intentResponse.data.response.trim();
        const jsonMatch = responseText.match(/\{[\s\S]*\}/);
        
        if (jsonMatch) {
          const intentData = JSON.parse(jsonMatch[0]);
          logger.info(`🎯 Detected intent: ${intentData.intent} (confidence: ${intentData.confidence})`);
          return intentData;
        }
      }

      // Fallback: simple keyword matching
      return this.fallbackIntentDetection(customerMessage);

    } catch (error) {
      logger.error('Error detecting reminder intent:', error);
      return this.fallbackIntentDetection(customerMessage);
    }
  }

  /**
   * Fallback intent detection using keywords
   * @param {string} message 
   * @returns {Object} Intent data
   */
  fallbackIntentDetection(message) {
    const lowerMessage = message.toLowerCase();

    // Reconfirm patterns
    if (/\b(yes|sure|yep|yeah|keep|confirm|i'?ll be there|sounds good|that works|by mistake|clicked wrong)\b/.test(lowerMessage)) {
      return {
        intent: 'RECONFIRM',
        confidence: 0.8,
        reasoning: 'Keyword-based detection'
      };
    }

    // Cancel patterns
    if (/\b(cancel|can'?t make|won'?t make|not coming|need to cancel)\b/.test(lowerMessage)) {
      return {
        intent: 'CANCEL',
        confidence: 0.8,
        reasoning: 'Keyword-based detection'
      };
    }

    // Reschedule patterns
    if (/\b(reschedule|different time|another day|change time|move it|later)\b/.test(lowerMessage)) {
      return {
        intent: 'RESCHEDULE',
        confidence: 0.8,
        reasoning: 'Keyword-based detection'
      };
    }

    // End call patterns
    if (/\b(goodbye|bye|thanks|that'?s all|hang up)\b/.test(lowerMessage)) {
      return {
        intent: 'END_CALL',
        confidence: 0.8,
        reasoning: 'Keyword-based detection'
      };
    }

    // Default to unsure/need help
    return {
      intent: 'UNSURE_NEED_HELP',
      confidence: 0.6,
      reasoning: 'Default fallback'
    };
  }

  /**
   * Generate AI response based on intent and context
   * @param {Object} intentData - Detected intent
   * @param {string} customerMessage - Original message
   * @param {Object} reminderContext - Context
   * @returns {Promise<string>} AI-generated response
   */
  async generateContextualResponse(intentData, customerMessage, reminderContext) {
    const appointment = reminderContext.appointment;
    const participant = appointment.participants[0];
    const userName = participant.user?.first_name || 'there';
    const businessName = appointment.business.name;
    const aiName = appointment.business.ai_receptionist_name || 'AI assistant';

    try {
      const prompt = `You are ${aiName} from ${businessName}, responding to a customer during a reminder call.

CONTEXT:
- Customer: ${userName}
- Appointment: Today at ${this.formatAppointmentTime(appointment.start_time)}
- Detected Intent: ${intentData.intent}
- Customer said: "${customerMessage}"

RESPONSE GUIDELINES:
${this.getResponseGuidelines(intentData.intent, appointment)}

Generate a warm, natural response (under 60 words, NO markdown):`;

      const response = await this.aiService.generateText(prompt, {
        maxTokens: 150,
        temperature: 0.4,
        context: { businessId: appointment.business.id, feature: 'APPOINTMENT_REMINDER_CALL' }
      });

      if (response.success) {
        return response.data.response.trim();
      }
    } catch (error) {
      logger.error('Error generating contextual response:', error);
    }

    // Fallback to templates
    return this.getTemplateResponse(intentData.intent, appointment, userName);
  }

  /**
   * Get response guidelines for AI based on intent
   * @param {string} intent 
   * @param {Object} appointment 
   * @returns {string} Guidelines
   */
  getResponseGuidelines(intent, appointment) {
    const appointmentTime = this.formatAppointmentTime(appointment.start_time);

    switch (intent) {
      case 'RECONFIRM':
        return `Thank them warmly and:
- Confirm appointment is at ${appointmentTime}
- Remind to arrive 10 minutes early
- Remind to bring credit card
- Express excitement to see them`;

      case 'CANCEL':
        return `Be understanding and:
- Acknowledge cancellation
- Offer to reschedule to different time
- Keep it warm and open-ended`;

      case 'RESCHEDULE':
        return `Be helpful:
- Acknowledge they want to reschedule
- Say you'll help them find new time
- Ask when works better`;

      case 'UNSURE_NEED_HELP':
        return `Be supportive:
- Ask what's making them uncertain
- Offer to help with concerns (timing, directions, etc.)
- Be patient and understanding`;

      case 'INQUIRY':
        return `Answer their question naturally and check if they're keeping appointment`;

      case 'END_CALL':
        return `End warmly and professionally`;

      default:
        return `Be helpful and guide conversation`;
    }
  }

  /**
   * Get template response (fallback)
   * @param {string} intent 
   * @param {Object} appointment 
   * @param {string} userName 
   * @returns {string} Response
   */
  getTemplateResponse(intent, appointment, userName) {
    const time = this.formatAppointmentTime(appointment.start_time);

    switch (intent) {
      case 'RECONFIRM':
        return `Perfect! We have you confirmed for ${time}. Please arrive about 10 minutes early and bring your credit card. We're looking forward to seeing you!`;

      case 'CANCEL':
        return `I understand. Would you like to reschedule for a different time that works better for you?`;

      case 'RESCHEDULE':
        return `No problem! I'd be happy to help you find a better time. When would work better for you?`;

      case 'UNSURE_NEED_HELP':
        return `I understand. What's making you uncertain? Is it the timing, or is there something else I can help clarify?`;

      case 'INQUIRY':
        return `Let me help you with that. What would you like to know?`;

      case 'END_CALL':
        return `Thank you for your time! Have a great day.`;

      default:
        return `How can I help you with your appointment today?`;
    }
  }

  /**
   * Find today's uncertain appointments for a business
   * Used by trigger scripts
   * 
   * @param {number} businessId 
   * @returns {Promise<Array>} List of appointments
   */
  async findTodaysUncertainAppointments(businessId) {
    try {
      const today = new Date();
      today.setHours(0, 0, 0, 0);
      
      const tomorrow = new Date(today);
      tomorrow.setDate(tomorrow.getDate() + 1);

      // Find appointments marked as uncertain or with uncertain participants
      const appointments = await prisma.appointment.findMany({
        where: {
          business_id: parseInt(businessId),
          scheduled_date: {
            gte: today,
            lt: tomorrow
          },
          status: {
            in: ['confirmed', 'pending']
          },
          OR: [
            {
              // Custom uncertain flag (you might need to add this field)
              is_uncertain: true
            },
            {
              // Participants with uncertain status
              participants: {
                some: {
                  confirmation_status: 'uncertain'
                }
              }
            }
          ]
        },
        include: {
          business: {
            select: {
              id: true,
              name: true,
              ai_receptionist_name: true
            }
          },
          participants: {
            include: {
              user: {
                select: {
                  id: true,
                  first_name: true,
                  phone_number: true
                }
              },
              services: {
                include: {
                  service: {
                    select: {
                      name: true
                    }
                  }
                }
              }
            }
          }
        },
        orderBy: {
          start_time: 'asc'
        }
      });

      logger.info(`Found ${appointments.length} uncertain appointments for business ${businessId}`);
      return appointments;

    } catch (error) {
      logger.error('Error finding uncertain appointments:', error);
      return [];
    }
  }

  /**
   * Batch initiate reminder calls for multiple appointments
   * Used by scheduler/script
   * 
   * @param {Array} appointmentIds 
   * @param {Object} options 
   * @returns {Promise<Object>} Results
   */
  async batchInitiateReminders(appointmentIds, options = {}) {
    const results = {
      total: appointmentIds.length,
      successful: 0,
      failed: 0,
      errors: []
    };

    for (const appointmentId of appointmentIds) {
      try {
        const result = await this.initiateReminderCall(appointmentId, options);
        
        if (result.success) {
          results.successful++;
        } else {
          results.failed++;
          results.errors.push({
            appointmentId,
            error: result.error
          });
        }

        // Rate limiting - wait between calls
        if (options.delayBetweenCalls) {
          await new Promise(resolve => setTimeout(resolve, options.delayBetweenCalls));
        }

      } catch (error) {
        results.failed++;
        results.errors.push({
          appointmentId,
          error: error.message
        });
      }
    }

    logger.info(`Batch reminder calls completed: ${results.successful} successful, ${results.failed} failed`);
    return results;
  }
}

module.exports = new AppointmentReminderCallService();

