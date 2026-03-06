const prisma = require('../config/database');
const businessChatService = require('../modules/business/services/businessChat.service');

/**
 * SMS Chatbot Service
 * 
 * Extends the existing chatbot logic for SMS-based interactions.
 * Supports ALL chatbot features: booking, cancellation, services, hours, technicians,
 * combos, promotions, business info, reviews, gift cards, and general queries.
 * 
 * Uses phone number as session identifier and identifies business from Twilio number.
 */
class SMSChatbotService {
  constructor() {
    this.chatService = businessChatService;
  }

  /**
   * Normalize phone number to match database format
   * @param {string} phoneNumber 
   * @returns {string}
   */
  normalizePhoneNumber(phoneNumber) {
    if (!phoneNumber) return '';
    
    // Remove +1, spaces, dashes, parentheses
    let normalized = phoneNumber.replace(/[\s\-\(\)\+]/g, '');
    
    // Remove leading 1 if it's an 11-digit US number
    if (normalized.length === 11 && normalized.startsWith('1')) {
      normalized = normalized.substring(1);
    }
    
    return normalized;
  }

  /**
   * Find business ID from Twilio phone number
   * @param {string} twilioPhoneNumber - The Twilio phone number that received the SMS
   * @returns {Promise<number|null>} Business ID or null if not found
   */
  async findBusinessByTwilioPhone(twilioPhoneNumber) {
    try {
      const normalizedPhone = this.normalizePhoneNumber(twilioPhoneNumber);
      
      const twilioPhone = await prisma.business_twilio_phone.findUnique({
        where: {
          twilio_phone_number: normalizedPhone
        },
        select: {
          business_id: true
        }
      });

      return twilioPhone?.business_id || null;
    } catch (error) {
      console.error('Error finding business by Twilio phone:', error);
      return null;
    }
  }

  /**
   * Generate SMS session ID from phone number
   * Uses phone number as the session identifier for continuity
   * @param {string} phoneNumber - Customer's phone number
   * @param {number} businessId - Business ID
   * @returns {string} Session ID
   */
  generateSMSSessionId(phoneNumber, businessId) {
    const normalized = this.normalizePhoneNumber(phoneNumber);
    return `sms_${businessId}_${normalized}`;
  }

  /**
   * Format response for SMS (optimized for all query types)
   * Handles long responses by splitting into multiple messages when needed
   * @param {string} response - Full response text
   * @param {string} queryType - Type of query (services, booking, etc.)
   * @returns {Array<string>} Array of SMS-friendly messages
   */
  formatSMSResponse(response, queryType = 'general') {
    if (!response) return ['Sorry, I encountered an error. Please try again.'];
    
    // SMS max length is 1600 chars, but we optimize based on query type
    // For lists (services, combos), allow longer messages
    // For conversational responses, keep concise
    let maxLength = 300; // Default: concise for better UX
    
    if (queryType === 'services' || queryType === 'combos' || queryType === 'business_info') {
      maxLength = 500; // Allow longer for lists and detailed info
    } else if (queryType === 'booking' || queryType === 'cancellation') {
      maxLength = 400; // Medium length for booking flows
    }
    
    const messages = [];
    
    if (response.length <= maxLength) {
      return [response];
    }
    
    // Split long responses into multiple messages
    let remaining = response;
    let messageIndex = 0;
    
    while (remaining.length > 0) {
      if (remaining.length <= maxLength) {
        messages.push(remaining);
        break;
      }
      
      // Try to split at sentence boundary or newline
      const chunk = remaining.substring(0, maxLength);
      const lastPeriod = chunk.lastIndexOf('.');
      const lastExclamation = chunk.lastIndexOf('!');
      const lastQuestion = chunk.lastIndexOf('?');
      const lastNewline = chunk.lastIndexOf('\n');
      const lastComma = chunk.lastIndexOf(',');
      
      // Prefer sentence endings, then newlines, then commas
      const splitIndex = Math.max(
        lastPeriod,
        lastExclamation,
        lastQuestion,
        lastNewline,
        lastComma > maxLength * 0.8 ? lastComma : -1
      );
      
      if (splitIndex > maxLength * 0.6) {
        // Good split point found
        let message = remaining.substring(0, splitIndex + 1).trim();
        
        // Add continuation indicator if not the last message
        if (messageIndex === 0 && remaining.length > splitIndex + 1) {
          // First message - no indicator needed
        } else if (remaining.length > splitIndex + 1) {
          // Middle message - add continuation
          message += '...';
        }
        
        messages.push(message);
        remaining = remaining.substring(splitIndex + 1).trim();
        messageIndex++;
      } else {
        // No good split point, just cut it (shouldn't happen often)
        messages.push(chunk.trim() + '...');
        remaining = remaining.substring(maxLength).trim();
        messageIndex++;
      }
    }
    
    return messages;
  }

  /**
   * Handle incoming SMS message for ALL chatbot features
   * Supports: booking, cancellation, services, hours, technicians, combos,
   * promotions, business info, reviews, gift cards, and general queries
   * 
   * @param {string} fromNumber - Customer's phone number
   * @param {string} toNumber - Business Twilio phone number
   * @param {string} messageBody - SMS message content
   * @returns {Promise<Object>} Response with message(s) to send
   */
  async handleSMSMessage(fromNumber, toNumber, messageBody) {
    try {
      console.log(`📱 SMS Chatbot - Processing message:`);
      console.log(`   From: ${fromNumber}`);
      console.log(`   To: ${toNumber}`);
      console.log(`   Message: "${messageBody}"`);

      // Step 1: Identify business from Twilio phone number
      const businessId = await this.findBusinessByTwilioPhone(toNumber);
      
      if (!businessId) {
        console.log(`⚠️ No business found for Twilio number ${toNumber}`);
        return {
          success: false,
          messages: ['Thank you for your message. Please contact the business directly if you have questions.'],
          businessId: null
        };
      }

      console.log(`✅ Found business ID: ${businessId}`);

      // Step 2: Generate session ID from phone number + business ID
      const sessionId = this.generateSMSSessionId(fromNumber, businessId);
      
      // Log SMS conversation (async, don't wait) - only log first message of session
      setImmediate(async () => {
        try {
          const aiAutomationMetricsService = require('./aiAutomationMetricsService');
          // Check if this is a new conversation (first message)
          const conversationHistory = await this.chatService.getConversationHistory(sessionId);
          if (conversationHistory.messages.length === 0) {
            await aiAutomationMetricsService.logAIConversation({
              businessId: businessId,
              sourceType: 'sms_chatbot',
              conversationId: sessionId,
              metadata: {
                phoneNumber: fromNumber,
                toNumber: toNumber
              }
            });
          }
        } catch (error) {
          console.error('Error logging SMS conversation:', error);
        }
      });
      
      // Step 3: Use existing chatbot service with phone number context
      const chatResponse = await this.chatService.handleChat(
        businessId,
        messageBody,
        sessionId,
        fromNumber // Pass phone number for booking/cancellation lookups
      );

      if (!chatResponse.success) {
        return {
          success: false,
          messages: ['Sorry, I encountered an error processing your request. Please try again or call us.'],
          businessId: businessId
        };
      }

      // Step 4: Format response for SMS (optimized for query type)
      let responseText = chatResponse.data?.response || 'How can I help you today?';
      const queryType = chatResponse.data?.queryType || 'general';
      
      // Make SMS responses more concise by removing extra formatting
      responseText = responseText
        .replace(/\n{2,}/g, '\n') // Replace multiple newlines with single
        .replace(/\s{2,}/g, ' ')  // Replace multiple spaces with single
        .trim();
      
      // Format for SMS with query-type-specific optimization
      const smsMessages = this.formatSMSResponse(responseText, queryType);

      console.log(`✅ SMS Chatbot - Response generated:`);
      console.log(`   Session: ${sessionId}`);
      console.log(`   Query Type: ${chatResponse.data?.queryType || 'general'}`);
      console.log(`   Messages: ${smsMessages.length}`);

      return {
        success: true,
        messages: smsMessages,
        businessId: businessId,
        sessionId: sessionId,
        queryType: chatResponse.data?.queryType || 'general'
      };

    } catch (error) {
      console.error('❌ Error in SMS chatbot service:', error);
      return {
        success: false,
        messages: ['Sorry, I encountered an error. Please call us for assistance.'],
        businessId: null,
        error: error.message
      };
    }
  }
}

module.exports = new SMSChatbotService();

