const AIReceptionistService = require('../services/aiReceptionist.service');
const prisma = require('../../../config/database');

class AIReceptionistController {
  constructor() {
    this.aiReceptionistService = new AIReceptionistService();
  }

  /**
   * Handle incoming calls with AI receptionist
   * POST /api/v1/ai-receptionist/incoming/{businessId}
   * 
   * Now supports WebSocket mode for ultra-low latency TTS:
   * Add ?useWebSocket=true to enable WebSocket streaming (sub-second response times)
   */
  async handleIncomingCall(req, res, next) {
    try {
      console.log('🤖 AI RECEPTIONIST - Incoming Call:');
      console.log('Headers:', JSON.stringify(req.headers, null, 2));
      console.log('Body:', JSON.stringify(req.body, null, 2));
      console.log('Params:', req.params);
      console.log('Query:', req.query);

      const { businessId } = req.params;
      const callData = req.body;
      
      // ✅ Check for WebSocket mode (similar to outbound system)
      const useWebSocket = req.query.useWebSocket === 'true';
      console.log(`🔌 WebSocket mode: ${useWebSocket ? 'ENABLED (Ultra-Low Latency)' : 'DISABLED (Traditional)'}`);

      // Validate business ID
      if (!businessId || isNaN(parseInt(businessId))) {
        console.error('❌ Invalid business ID:', businessId);
        return res.status(400).type('text/xml').send(`<?xml version="1.0" encoding="UTF-8"?>
          <Response>
            <Say>Sorry, we could not process your call. Please try again.</Say>
          </Response>`);
      }

      console.log('📞 AI RECEPTIONIST INCOMING CALL DEBUG:');
      console.log('   Business ID:', businessId);
      console.log('   From:', callData.From);
      console.log('   To:', callData.To);
      console.log('   Call SID:', callData.CallSid);
      console.log('   WebSocket Mode:', useWebSocket);
      console.log('   Raw Body:', JSON.stringify(req.body, null, 2));

      // Create initial call log
      console.log('📝 Creating call log...');
      await this.createCallLog(businessId, callData);

      // Get business context for both modes
      const businessContext = await this.aiReceptionistService.getBusinessContext(parseInt(businessId));
      
      // ===================================
      // 🚀 WEBSOCKET MODE (Ultra-Low Latency)
      // ===================================
      if (useWebSocket) {
        console.log('🚀 Initializing WebSocket inbound call for ultra-low latency');
        
        // Generate AI welcome response for WebSocket streaming
        const aiResult = await this.aiReceptionistService.handleInboundCallWithAI(
          parseInt(businessId),
          callData.From,
          callData.CallSid,
          'welcome'
        );

        // Import WebSocket controller
        const AIReceptionistWebSocketController = require('./aiReceptionistWebSocket.controller');
        const aiWSController = new AIReceptionistWebSocketController();
        
                 // Generate WebSocket TwiML with AI-generated welcome message
         const websocketTwiML = aiWSController.generateWebSocketTwiMLContent({
           ...callData,
           aiResponse: aiResult.aiResponse,
           CallSid: callData.CallSid,
           callSid: callData.CallSid
         }, businessContext);
        
        console.log('✅ WebSocket TwiML generated for inbound call');
        console.log('🎙️ AI Welcome prepared for streaming:', aiResult.aiResponse?.substring(0, 100) + '...');
        
        res.type('text/xml');
        return res.send(websocketTwiML);
      }

      // ===================================
      // 📞 TRADITIONAL MODE (HTTP-based)
      // ===================================
      console.log('📞 Processing traditional inbound call');
      
      // Handle the call with AI (traditional approach)
      const result = await this.aiReceptionistService.handleInboundCallWithAI(
        parseInt(businessId),
        callData.From,
        callData.CallSid,
        'welcome'
      );

      console.log('🎙️ AI Response generated:', result.aiResponse?.substring(0, 100) + '...');
      console.log('📋 TwiML Generated:', result.twiml?.substring(0, 200) + '...');
      console.log('📊 Full TwiML length:', result.twiml?.length);

      res.type('text/xml');
      res.send(result.twiml);

    } catch (error) {
      console.error('❌ Error in AI receptionist incoming call:', error);
      res.status(500).type('text/xml').send(`<?xml version="1.0" encoding="UTF-8"?>
        <Response>
          <Say>Sorry, we're experiencing technical difficulties. Please try calling back later.</Say>
        </Response>`);
    }
  }

  /**
   * Process user input (speech or DTMF)
   * POST /api/v1/ai-receptionist/process-input/{businessId}
   */
  async processUserInput(req, res, next) {
    try {
      console.log('🗣️ AI RECEPTIONIST - Processing User Input:');
      console.log('   Request URL:', req.url);
      console.log('   Method:', req.method);
      console.log('   Business ID:', req.params.businessId);
      console.log('Body:', JSON.stringify(req.body, null, 2));

      const { businessId } = req.params;
      const inputData = req.body;

      console.log('🎯 User Input Details:');
      console.log('   Has Digits:', !!inputData.Digits);
      console.log('   Digits:', inputData.Digits);
      console.log('   Has Speech:', !!inputData.SpeechResult);
      console.log('   Speech Result:', inputData.SpeechResult);
      console.log('   Confidence:', inputData.Confidence);
      console.log('   Call SID:', inputData.CallSid);

      // Process the input with AI
      const result = await this.aiReceptionistService.processUserInput(
        parseInt(businessId),
        inputData
      );

      console.log('🤖 AI Processing Result:', result.aiResponse?.substring(0, 100) + '...');

      res.type('text/xml');
      res.send(result.twiml);

    } catch (error) {
      console.error('❌ Error processing user input:', error);
      const errorTwiml = `<?xml version="1.0" encoding="UTF-8"?>
        <Response>
          <Say>I apologize, but I couldn't understand that. Let me connect you with someone who can help.</Say>
          <Dial timeout="30">
            <Client>business_${req.params.businessId}_owner</Client>
          </Dial>
        </Response>`;
      res.status(500).type('text/xml').send(errorTwiml);
    }
  }

  /**
   * Handle no input from user (fallback to human)
   * POST /api/v1/ai-receptionist/no-input/{businessId}
   */
  async handleNoInput(req, res, next) {
    try {
      console.log('🔇 AI RECEPTIONIST - No Input Received, Transferring to Human');
      console.log('Body:', JSON.stringify(req.body, null, 2));

      const { businessId } = req.params;
      const webhookBaseUrl = process.env.VOICE_WEBHOOK_BASE_URL || process.env.VOICE_WEBHOOK_BASE_URL || 'https://your-domain.com';

      console.log(`🔄 Transferring to human for business ${businessId}`);

      const transferTwiML = `<?xml version="1.0" encoding="UTF-8"?>
        <Response>
          <Say>I didn't receive your response. Let me connect you with someone who can help.</Say>
          <Dial timeout="30" action="${webhookBaseUrl}/api/v1/ai-receptionist/dial-status/${businessId}" method="POST">
            <Client>business_${businessId}_owner</Client>
          </Dial>
        </Response>`;

      console.log('📋 No-Input Transfer TwiML:', transferTwiML);

      res.type('text/xml');
      res.send(transferTwiML);

    } catch (error) {
      console.error('❌ Error handling no input:', error);
      const errorTwiml = `<?xml version="1.0" encoding="UTF-8"?>
        <Response>
          <Say>We apologize for the technical difficulty. Please try calling again in a moment.</Say>
        </Response>`;
      res.status(500).type('text/xml').send(errorTwiml);
    }
  }

  /**
   * Handle call status updates
   * POST /api/v1/ai-receptionist/dial-status/{businessId}
   */
  async handleDialStatus(req, res, next) {
    try {
      console.log('📊 AI RECEPTIONIST - Dial Status Update:');
      console.log('Body:', JSON.stringify(req.body, null, 2));

      const { businessId } = req.params;
      const statusData = req.body;

      // Update call log with status
      await this.updateCallStatus(businessId, statusData);

      // Handle different dial statuses
      const twiml = this.generateDialStatusResponse(statusData);

      res.type('text/xml');
      res.send(twiml);

    } catch (error) {
      console.error('❌ Error handling dial status:', error);
      res.sendStatus(200); // Always return 200 to Twilio
    }
  }

  /**
   * Handle voicemail recording
   * POST /api/v1/ai-receptionist/voicemail/{businessId}
   */
  async handleVoicemail(req, res, next) {
    try {
      console.log('📧 AI RECEPTIONIST - Voicemail Received:');
      console.log('Body:', JSON.stringify(req.body, null, 2));

      const { businessId } = req.params;
      const voicemailData = req.body;

      // Save voicemail to database
      await this.saveVoicemail(businessId, voicemailData);

      // Generate confirmation TwiML
      const twiml = `<?xml version="1.0" encoding="UTF-8"?>
        <Response>
          <Say voice="alice" language="en-US">Thank you for your message. We will get back to you soon. Have a great day!</Say>
        </Response>`;

      res.type('text/xml');
      res.send(twiml);

    } catch (error) {
      console.error('❌ Error handling voicemail:', error);
      const errorTwiml = `<?xml version="1.0" encoding="UTF-8"?>
        <Response>
          <Say>Thank you for calling. We will get back to you soon.</Say>
        </Response>`;
      res.status(500).type('text/xml').send(errorTwiml);
    }
  }

  /**
   * Handle voicemail transcription
   * POST /api/v1/ai-receptionist/transcription/{businessId}
   */
  async handleTranscription(req, res, next) {
    try {
      console.log('📝 AI RECEPTIONIST - Transcription Received:');
      console.log('Body:', JSON.stringify(req.body, null, 2));

      const { businessId } = req.params;
      const transcriptionData = req.body;

      // Update voicemail with transcription
      await this.updateVoicemailTranscription(businessId, transcriptionData);

      res.sendStatus(200);

    } catch (error) {
      console.error('❌ Error handling transcription:', error);
      res.sendStatus(500);
    }
  }

  /**
   * Generate test TwiML for testing the AI receptionist
   * GET /api/v1/ai-receptionist/test/{businessId}
   */
  async generateTestTwiML(req, res, next) {
    try {
      const { businessId } = req.params;

      // Get business context for testing
      const businessContext = await this.aiReceptionistService.getBusinessContext(parseInt(businessId));

      const testTwiml = `<?xml version="1.0" encoding="UTF-8"?>
        <Response>
          <Say voice="alice" language="en-US">This is a test of the AI receptionist for ${businessContext.name}. The system is working correctly.</Say>
          <Gather input="speech dtmf" timeout="5" action="/api/v1/ai-receptionist/process-input/${businessId}" method="POST">
            <Say voice="alice" language="en-US">Please say something or press any key to test the input processing.</Say>
          </Gather>
          <Say voice="alice" language="en-US">Test completed. Thank you!</Say>
        </Response>`;

      res.type('text/xml');
      res.send(testTwiml);

    } catch (error) {
      console.error('❌ Error generating test TwiML:', error);
      const errorTwiml = `<?xml version="1.0" encoding="UTF-8"?>
        <Response>
          <Say>Test failed. Please check the business configuration.</Say>
        </Response>`;
      res.status(500).type('text/xml').send(errorTwiml);
    }
  }

  /**
   * Get AI receptionist analytics
   * GET /api/v1/ai-receptionist/businesses/{businessId}/analytics
   */
  async getAnalytics(req, res, next) {
    try {
      const { businessId } = req.params;
      const { startDate, endDate, limit = 100 } = req.query;

      // Query AI receptionist interactions
      const analytics = await this.getAIReceptionistAnalytics(
        parseInt(businessId),
        startDate,
        endDate,
        parseInt(limit)
      );

      res.json({
        success: true,
        data: analytics
      });

    } catch (error) {
      console.error('❌ Error fetching AI receptionist analytics:', error);
      res.status(500).json({
        success: false,
        error: 'Failed to fetch analytics',
        message: error.message
      });
    }
  }

  // ==================== HELPER METHODS ====================

  /**
   * Create initial call log for AI receptionist call
   * @param {number} businessId - Business ID
   * @param {Object} callData - Twilio call data
   */
  async createCallLog(businessId, callData) {
    try {
      // Check if call log already exists (from voice system redirect)
      const existingCallLog = await prisma.business_call_log.findFirst({
        where: { call_sid: callData.CallSid }
      });

      if (existingCallLog) {
        // Update existing call log to indicate AI receptionist handling
        await prisma.business_call_log.update({
          where: { id: existingCallLog.id },
          data: {
            call_purpose: 'ai_receptionist',
            notes: 'Redirected to AI Receptionist after no human answer'
          }
        });
        console.log('✅ Updated existing call log for AI receptionist');
        return;
      }

      // Get business Twilio configuration for new call log
      const twilioConfig = await prisma.business_twilio_phone.findFirst({
        where: { business_id: parseInt(businessId) }
      });

      if (!twilioConfig) {
        console.warn('⚠️ No Twilio configuration found for business:', businessId);
        return;
      }

      await prisma.business_call_log.create({
        data: {
          business_id: parseInt(businessId),
          twilio_phone_id: twilioConfig.id,
          call_sid: callData.CallSid,
          direction: 'inbound',
          from_number: callData.From,
          to_number: callData.To,
          caller_name: callData.CallerName,
          call_status: 'ringing',
          call_purpose: 'ai_receptionist',
          notes: 'Handled by AI Receptionist',
          started_at: new Date()
        }
      });

      console.log('✅ Call log created for AI receptionist call');

    } catch (error) {
      console.error('❌ Error creating call log:', error);
      // Don't throw - logging should not break the call flow
    }
  }

  /**
   * Update call status in database
   * @param {number} businessId - Business ID
   * @param {Object} statusData - Twilio status data
   */
  async updateCallStatus(businessId, statusData) {
    try {
      await prisma.business_call_log.updateMany({
        where: {
          call_sid: statusData.CallSid,
          business_id: parseInt(businessId)
        },
        data: {
          call_status: statusData.DialCallStatus || statusData.CallStatus,
          call_duration: statusData.DialCallDuration ? parseInt(statusData.DialCallDuration) : null,
          answered_by: statusData.DialCallStatus === 'completed' ? 'human_transfer' : null,
          ended_at: ['completed', 'busy', 'no-answer', 'failed', 'canceled'].includes(statusData.DialCallStatus) ? new Date() : null
        }
      });

      console.log('✅ Call status updated:', statusData.DialCallStatus);

      // Clear conversation context when call ends
      const endingStatuses = ['completed', 'busy', 'no-answer', 'failed', 'canceled'];
      if (endingStatuses.includes(statusData.DialCallStatus)) {
        console.log('🧹 Clearing conversation context for ended call:', statusData.CallSid);
        await this.aiReceptionistService.clearConversationContext(statusData.CallSid);
      }

    } catch (error) {
      console.error('❌ Error updating call status:', error);
    }
  }

  /**
   * Save voicemail to database
   * @param {number} businessId - Business ID
   * @param {Object} voicemailData - Twilio voicemail data
   */
  async saveVoicemail(businessId, voicemailData) {
    try {
      await prisma.business_voicemail_log.create({
        data: {
          business_id: parseInt(businessId),
          call_sid: voicemailData.CallSid,
          from_number: voicemailData.From,
          to_number: voicemailData.To,
          recording_url: voicemailData.RecordingUrl,
          recording_sid: voicemailData.RecordingSid,
          recording_duration: voicemailData.RecordingDuration ? parseInt(voicemailData.RecordingDuration) : null,
          status: 'new',
          source: 'ai_receptionist',
          created_at: new Date()
        }
      });

      console.log('✅ Voicemail saved from AI receptionist');

    } catch (error) {
      console.error('❌ Error saving voicemail:', error);
    }
  }

  /**
   * Update voicemail with transcription
   * @param {number} businessId - Business ID
   * @param {Object} transcriptionData - Twilio transcription data
   */
  async updateVoicemailTranscription(businessId, transcriptionData) {
    try {
      await prisma.business_voicemail_log.updateMany({
        where: {
          recording_sid: transcriptionData.RecordingSid,
          business_id: parseInt(businessId)
        },
        data: {
          transcription_text: transcriptionData.TranscriptionText,
          transcription_status: transcriptionData.TranscriptionStatus
        }
      });

      console.log('✅ Voicemail transcription updated');

    } catch (error) {
      console.error('❌ Error updating transcription:', error);
    }
  }

  /**
   * Generate TwiML response based on dial status
   * @param {Object} statusData - Twilio status data
   * @returns {string} TwiML response
   */
  generateDialStatusResponse(statusData) {
    const status = statusData.DialCallStatus;

    switch (status) {
      case 'no-answer':
      case 'busy':
      case 'failed':
        return `<?xml version="1.0" encoding="UTF-8"?>
          <Response>
            <Say voice="alice" language="en-US">I'm sorry, but no one is available to take your call right now. Please leave a message after the tone.</Say>
            <Record action="/api/v1/ai-receptionist/voicemail/${statusData.Called?.split('/').pop() || 'unknown'}" method="POST" maxLength="300" transcribe="true" finishOnKey="#"/>
            <Say voice="alice" language="en-US">Thank you for your message. We will get back to you soon.</Say>
          </Response>`;

      case 'completed':
        return `<?xml version="1.0" encoding="UTF-8"?>
          <Response>
            <Say voice="alice" language="en-US">Thank you for calling. Have a great day!</Say>
          </Response>`;

      default:
        return `<?xml version="1.0" encoding="UTF-8"?>
          <Response>
            <Say voice="alice" language="en-US">Thank you for calling.</Say>
          </Response>`;
    }
  }

  /**
   * Get AI receptionist analytics
   * @param {number} businessId - Business ID
   * @param {string} startDate - Start date
   * @param {string} endDate - End date
   * @param {number} limit - Result limit
   * @returns {Object} Analytics data
   */
  async getAIReceptionistAnalytics(businessId, startDate, endDate, limit) {
    try {
      const whereCondition = {
        business_id: businessId,
        call_purpose: 'ai_receptionist'
      };

      if (startDate && endDate) {
        whereCondition.started_at = {
          gte: new Date(startDate),
          lte: new Date(endDate)
        };
      }

      const [totalCalls, callsByStatus, recentCalls] = await Promise.all([
        // Total AI receptionist calls
        prisma.business_call_log.count({ where: whereCondition }),

        // Calls grouped by status
        prisma.business_call_log.groupBy({
          by: ['call_status'],
          where: whereCondition,
          _count: { id: true }
        }),

        // Recent AI receptionist calls
        prisma.business_call_log.findMany({
          where: whereCondition,
          orderBy: { started_at: 'desc' },
          take: limit,
          select: {
            id: true,
            call_sid: true,
            from_number: true,
            call_status: true,
            call_duration: true,
            notes: true,
            started_at: true,
            ended_at: true
          }
        })
      ]);

      return {
        summary: {
          total_calls: totalCalls,
          calls_by_status: callsByStatus.reduce((acc, item) => {
            acc[item.call_status] = item._count.id;
            return acc;
          }, {})
        },
        recent_calls: recentCalls
      };

    } catch (error) {
      console.error('❌ Error fetching AI receptionist analytics:', error);
      throw error;
    }
  }
}

module.exports = AIReceptionistController; 