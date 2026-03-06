const twilio = require('twilio');
const VoiceResponse = twilio.twiml.VoiceResponse;
const logger = require('../../../utils/logger');
const reminderService = require('../../../services/appointmentReminderCall.service');
const reminderActions = require('../../../services/appointmentReminderActions.service');
const appointmentManagement = require('../../../services/aiAppointmentManagement.service');

/**
 * Reminder Call Controller
 * Handles webhook callbacks for appointment reminder calls
 * Integrates with AI for intent detection and response generation
 */
class ReminderCallController {
  
  /**
   * Handle initial outbound reminder call (when customer answers)
   * POST /api/v1/voice/reminder-calls/outbound/:businessId
   */
  async handleOutboundReminder(req, res) {
    try {
      const { businessId } = req.params;
      const callData = req.body;
      
      logger.info(`📞 Handling outbound reminder call for business ${businessId}`);
      logger.info('Call data:', JSON.stringify(callData, null, 2));

      const callSid = callData.CallSid;
      const answeredBy = callData.AnsweredBy;
      const callStatus = callData.CallStatus;

      logger.info(`📊 Call Status: ${callStatus}, Answered By: ${answeredBy || 'not yet determined'}`);

      // ✅ Handle machine detection results
      if (answeredBy === 'machine_start' || answeredBy === 'machine_end_beep' || 
          answeredBy === 'machine_end_silence' || answeredBy === 'machine_end_other' || 
          answeredBy === 'fax') {
        logger.info(`📵 Machine/Fax detected (${answeredBy}), hanging up politely`);
        const twiml = new VoiceResponse();
        twiml.pause({ length: 2 });
        twiml.hangup();
        return res.type('text/xml').send(twiml.toString());
      }

      // ✅ CRITICAL: If AMD hasn't completed yet (AnsweredBy is null/undefined), 
      // tell Twilio to wait and call us back when AMD completes
      if (!answeredBy && callStatus === 'in-progress') {
        logger.info(`⏳ AMD not completed yet, telling Twilio to continue detection...`);
        const twiml = new VoiceResponse();
        // Just pause briefly - Twilio will complete AMD and send another webhook with AnsweredBy
        twiml.pause({ length: 1 });
        return res.type('text/xml').send(twiml.toString());
      }

      // ✅ Only proceed if confirmed human or unknown (after AMD timeout)
      if (answeredBy !== 'human' && answeredBy !== 'unknown') {
        logger.warn(`⚠️ Unexpected AnsweredBy value: ${answeredBy}, treating as unknown`);
      }

      // Get reminder context from Redis
      const reminderData = await reminderService.getReminderContext(callSid);
      
      if (!reminderData) {
        logger.error(`❌ No reminder data found in Redis for call ${callSid}`);
        const twiml = new VoiceResponse();
        twiml.say('Hello! We will call you back shortly. Thank you.');
        twiml.hangup();
        return res.type('text/xml').send(twiml.toString());
      }

      logger.info(`✅ Retrieved reminder data from Redis for appointment #${reminderData.appointmentId}`);

      // Generate initial greeting using context from Redis
      const greeting = `Hi ${reminderData.userFirstName}, this is ${reminderData.aiReceptionistName} from ${reminderData.businessName}. We noticed you weren't sure about your appointment today at ${this.formatTime(reminderData.appointmentTime)} for ${reminderData.services.map(s => s.name).join(' and ')}. Just wanted to check if you'd like to keep it or reschedule?`;

      // Store greeting in conversation history
      const { reminderStore } = reminderService;
      await reminderStore.addConversationMessage(callSid, 'assistant', greeting);
      await reminderStore.updateCallState(callSid, 'awaiting_response', 'in_progress');

      // ✅ FORCE WebSocket mode for reminder calls (to wait for "hello" like promotional calls)
      const useWebSocket = reminderData.useWebSocket !== false; // Default to true
      logger.info(`🔌 WebSocket mode: ${useWebSocket ? 'ENABLED (Ultra-Low Latency)' : 'DISABLED (Traditional)'}`);
      logger.info(`📊 Reminder data keys: ${Object.keys(reminderData).join(', ')}`);
      logger.info(`📊 useWebSocket value: ${reminderData.useWebSocket}`);

      if (useWebSocket) {
        // WebSocket Mode (Ultra-Low Latency TTS) - waits for customer greeting
        logger.info(`🚀 Initializing WebSocket reminder call for ultra-low latency`);
        logger.info(`🎤 WebSocket will WAIT for customer to say "hello" before playing greeting`);
        
        // Generate WebSocket TwiML with ultra-high quality voice
        const aiWSController = new (require('../../ai-receptionist/controllers/aiReceptionistWebSocket.controller'))();
        const websocketTwiML = aiWSController.generateWebSocketTwiMLContent({
          CallSid: callSid,
          callSid: callSid,
          aiResponse: greeting
        }, {
          id: businessId,
          businessName: reminderData.businessName
        });
        
        logger.info(`✅ WebSocket TwiML generated for reminder call ${callSid}`);
        logger.info(`📡 WebSocket URL: ${process.env.VOICE_WEBSOCKET_URL}`);
        return res.type('text/xml').send(websocketTwiML);
      } else {
        logger.warn(`⚠️ Traditional mode used - greeting will play IMMEDIATELY without waiting`);
      }

      // Traditional TwiML generation with proper voice
      const twiml = new VoiceResponse();
      const webhookUrl = `${process.env.VOICE_WEBHOOK_BASE_URL || 'https://salon-admin-api.vietlist.com'}/api/v1/voice/reminder-calls/response/${businessId}`;
      
      // ✅ Use Google voice (like inbound calls) - wait for customer greeting first
      const gather = twiml.gather({
        input: ['speech'],
        action: webhookUrl,
        method: 'POST',
        speechTimeout: 'auto',
        speechModel: 'phone_call',
        enhanced: true,
        language: 'en-US',
        timeout: 5
      });
      
      // ✅ Use Google voice for high quality (same as inbound)
      gather.say({
        voice: 'Google.en-US-Neural2-F'
      }, greeting);

      // Fallback if no input - also use Google voice
      twiml.say({
        voice: 'Google.en-US-Neural2-F'
      }, "I didn't hear anything. Please call us back when you're ready. Have a great day!");
      twiml.hangup();

      res.type('text/xml').send(twiml.toString());

    } catch (error) {
      logger.error('❌ Error handling outbound reminder:', error);
      
      const twiml = new VoiceResponse();
      twiml.say('We apologize for the inconvenience. Please call us back. Thank you.');
      twiml.hangup();
      res.type('text/xml').send(twiml.toString());
    }
  }

  /**
   * Handle customer response during reminder call
   * POST /api/v1/voice/reminder-calls/response/:businessId
   */
  async handleReminderResponse(req, res) {
    try {
      const { businessId } = req.params;
      const callData = req.body;
      
      const callSid = callData.CallSid;
      const speechResult = callData.SpeechResult || '';
      const confidence = callData.Confidence || 0;

      logger.info(`🎙️ Received speech from customer: "${speechResult}" (confidence: ${confidence})`);

      // Get reminder data from Redis
      const reminderData = await reminderService.getReminderContext(callSid);
      
      if (!reminderData) {
        logger.error(`❌ No reminder data found in Redis for call ${callSid}`);
        const twiml = new VoiceResponse();
        twiml.say('Thank you for your time. Goodbye!');
        twiml.hangup();
        return res.type('text/xml').send(twiml.toString());
      }

      // Store customer message in Redis
      const { reminderStore } = reminderService;
      await reminderStore.addConversationMessage(callSid, 'user', speechResult, { confidence });

      // Detect intent using AI (pass reminderData as context)
      const intentData = await reminderService.detectReminderIntent(speechResult, reminderData);
      
      logger.info(`🎯 Detected intent: ${intentData.intent} (confidence: ${intentData.confidence})`);

      // Route to appropriate action handler
      const actionResult = await this.routeToActionHandler(
        intentData,
        reminderData,
        speechResult,
        callSid
      );

      logger.info(`✅ Action result:`, actionResult);

      // Store assistant response in Redis
      await reminderStore.addConversationMessage(
        callSid, 
        'assistant', 
        actionResult.response,
        { 
          intent: intentData.intent,
          action: actionResult.action
        }
      );

      // Generate TwiML response
      const twiml = await this.generateTwiMLResponse(actionResult, businessId, callSid);

      res.type('text/xml').send(twiml);

    } catch (error) {
      logger.error('❌ Error handling reminder response:', error);
      
      const twiml = new VoiceResponse();
      twiml.say('Thank you for your time. We will follow up with you. Goodbye!');
      twiml.hangup();
      res.type('text/xml').send(twiml.toString());
    }
  }

  /**
   * Route to appropriate action handler based on intent
   * @param {Object} intentData - Detected intent
   * @param {Object} reminderData - Reminder data from Redis
   * @param {string} customerMessage - Customer message
   * @param {string} callSid - Call SID
   * @returns {Promise<Object>} Action result
   */
  async routeToActionHandler(intentData, reminderData, customerMessage, callSid) {
    switch (intentData.intent) {
      case 'RECONFIRM':
        return await reminderActions.handleReconfirm(intentData, reminderData, customerMessage);
      
      case 'CANCEL':
        return await reminderActions.handleCancel(intentData, reminderData, customerMessage);
      
      case 'RESCHEDULE':
        return await reminderActions.handleReschedule(intentData, reminderData, callSid);
      
      case 'UNSURE_NEED_HELP':
        return await reminderActions.handleUnsureNeedHelp(intentData, reminderData, customerMessage);
      
      case 'INQUIRY':
        return await reminderActions.handleInquiry(intentData, reminderData, customerMessage);
      
      case 'END_CALL':
        return reminderActions.handleEndCall(intentData, reminderData);
      
      default:
        // Default to providing help
        logger.warn(`Unknown intent: ${intentData.intent}, defaulting to help`);
        return await reminderActions.handleUnsureNeedHelp(intentData, reminderData, customerMessage);
    }
  }

  /**
   * Helper to format time for speech
   * @param {string} time - Time in HH:MM:SS format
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

  /**
   * Generate TwiML response based on action result
   * @param {Object} actionResult - Result from action handler
   * @param {number} businessId - Business ID
   * @param {string} callSid - Call SID
   * @returns {Promise<string>} TwiML string
   */
  async generateTwiMLResponse(actionResult, businessId, callSid) {
    const twiml = new VoiceResponse();
    const webhookUrl = `${process.env.VOICE_WEBHOOK_BASE_URL || 'https://salon-admin-api.vietlist.com'}/api/v1/voice/reminder-calls/response/${businessId}`;

    // Say the response
    twiml.say({ voice: 'Polly.Joanna' }, actionResult.response);

    // Determine next action
    if (actionResult.shouldEnd || actionResult.nextAction === 'end_call' || actionResult.nextAction === 'hangup') {
      // End the call
      twiml.hangup();
      
      // Clean up context
      await reminderService.clearReminderContext(callSid);
      
    } else if (actionResult.nextAction === 'ask_reschedule') {
      // Ask if they want to reschedule (after cancellation)
      const gather = twiml.gather({
        input: ['speech'],
        action: webhookUrl,
        method: 'POST',
        speechTimeout: 'auto',
        speechModel: 'phone_call',
        enhanced: true,
        language: 'en-US',
        timeout: 5
      });
      
      // Wait for their response to reschedule offer
      twiml.say({ voice: 'Polly.Joanna' }, "If you'd like, I can help you find a new time, or you can call us later. What would you prefer?");
      twiml.hangup();
      
    } else if (actionResult.nextAction === 'reschedule_flow') {
      // Continue with reschedule flow (reuse existing flow)
      const gather = twiml.gather({
        input: ['speech'],
        action: webhookUrl,
        method: 'POST',
        speechTimeout: 'auto',
        speechModel: 'phone_call',
        enhanced: true,
        language: 'en-US',
        timeout: 5
      });
      
      // This would integrate with existing reschedule flow
      twiml.say({ voice: 'Polly.Joanna' }, "I can help you reschedule. However, for the best experience, let me connect you with someone who can find the perfect time for you.");
      twiml.hangup();
      
    } else if (actionResult.nextAction === 'transfer_to_human') {
      // Transfer to business phone
      twiml.say({ voice: 'Polly.Joanna' }, "Let me connect you with someone who can help.");
      
      // Get business phone from context
      const reminderContext = await reminderService.getReminderContext(callSid);
      const businessPhone = reminderContext?.appointment?.business?.business_phone_number || 
                           reminderContext?.appointment?.business?.phone_number;
      
      if (businessPhone) {
        twiml.dial(businessPhone);
      } else {
        twiml.say({ voice: 'Polly.Joanna' }, "Please call us at your convenience. Thank you!");
      }
      
      twiml.hangup();
      await reminderService.clearReminderContext(callSid);
      
    } else {
      // Continue conversation - gather next response
      const gather = twiml.gather({
        input: ['speech'],
        action: webhookUrl,
        method: 'POST',
        speechTimeout: 'auto',
        speechModel: 'phone_call',
        enhanced: true,
        language: 'en-US',
        timeout: 5
      });
      
      // Fallback if no response
      twiml.say({ voice: 'Polly.Joanna' }, "I didn't catch that. Feel free to call us back anytime. Have a great day!");
      twiml.hangup();
    }

    return twiml.toString();
  }

  /**
   * Handle call status updates
   * POST /api/v1/voice/reminder-calls/status/:businessId
   */
  async handleCallStatus(req, res) {
    try {
      const { businessId } = req.params;
      const statusData = req.body;
      
      const callSid = statusData.CallSid;
      const callStatus = statusData.CallStatus;

      logger.info(`📊 Call status update: ${callSid} - ${callStatus}`);

      // If call ended, clean up context
      if (callStatus === 'completed' || callStatus === 'failed' || callStatus === 'busy' || callStatus === 'no-answer') {
        await reminderService.clearReminderContext(callSid);
        logger.info(`🧹 Cleaned up context for call ${callSid}`);
      }

      res.status(200).send('OK');

    } catch (error) {
      logger.error('❌ Error handling call status:', error);
      res.status(500).send('Error');
    }
  }

  /**
   * Fallback handler for no input
   * POST /api/v1/voice/reminder-calls/fallback/:businessId
   */
  async handleFallback(req, res) {
    try {
      const callSid = req.body.CallSid;
      
      logger.info(`⚠️ Fallback triggered for call ${callSid}`);

      const twiml = new VoiceResponse();
      twiml.say({ voice: 'Polly.Joanna' }, "Thank you for your time. Please call us if you need anything. Goodbye!");
      twiml.hangup();

      // Clean up context
      await reminderService.clearReminderContext(callSid);

      res.type('text/xml').send(twiml.toString());

    } catch (error) {
      logger.error('❌ Error handling fallback:', error);
      
      const twiml = new VoiceResponse();
      twiml.hangup();
      res.type('text/xml').send(twiml.toString());
    }
  }
}

module.exports = new ReminderCallController();

