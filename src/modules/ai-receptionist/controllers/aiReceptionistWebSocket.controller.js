const WebSocket = require('ws');
const AIReceptionistService = require('../services/aiReceptionist.service');
const PromotionalCallAI = require('../../../services/promotionalCallAI.service');
const PromotionalCallStore = require('../../../services/promotionalCallStore.service');
const logger = require('../../../utils/logger');
const { redis } = require('../../../config/redis');
const prisma = require('../../../config/database');
const config = require('../../../config/config');

// AWS SDK v3 imports
const { TranscribeStreamingClient, StartStreamTranscriptionCommand } = require('@aws-sdk/client-transcribe-streaming');
const { PollyClient, SynthesizeSpeechCommand } = require('@aws-sdk/client-polly');
const audioUtils = require('../../../services/audioUtils');

/**
 * AI Receptionist WebSocket Controller for Twilio Media Streams
 * 
 * Uses AWS Transcribe for STT and AWS Polly for TTS
 * Handles real-time voice conversations via WebSocket with Twilio Media Streams
 */

// AWS Clients - initialized once
const transcribeClient = new TranscribeStreamingClient({
  region: config.aws?.region || process.env.AWS_REGION || 'us-east-1',
  credentials: {
    accessKeyId: config.aws?.accessKeyId || process.env.AWS_ACCESS_KEY_ID_AI,
    secretAccessKey: config.aws?.secretAccessKey || process.env.AWS_SECRET_ACCESS_KEY_AI
  }
});

const pollyClient = new PollyClient({
  region: config.aws?.region || process.env.AWS_REGION || 'us-east-1',
  credentials: {
    accessKeyId: config.aws?.accessKeyId || process.env.AWS_ACCESS_KEY_ID_AI,
    secretAccessKey: config.aws?.secretAccessKey || process.env.AWS_SECRET_ACCESS_KEY_AI
  }
});

// Static storage shared across all controller instances 
const globalPendingWelcomeMessages = new Map();
const globalActiveSessions = new Map();

class AIReceptionistWebSocketController {
  constructor() {
    this.aiReceptionistService = new AIReceptionistService();
    this.promotionalCallAI = new PromotionalCallAI();
    this.promotionalCallStore = new PromotionalCallStore();
    this.reminderCallStore = require('../../../services/reminderCallStore.service');
    this.redisClient = redis;
    this.activeSessions = globalActiveSessions;
  }

  /**
   * Handle WebSocket TwiML generation request (Express route handler)
   * Generates TwiML with <Stream> for Media Streams
   */
  async generateWebSocketTwiML(req, res, next) {
    try {
      const { businessId } = req.params;
      const callData = req.body;
      
      console.log('🔌 Media Streams TwiML requested for business:', businessId);
      console.log('📞 Call data:', JSON.stringify(callData, null, 2));
      
      const businessContext = await this.aiReceptionistService.getBusinessContext(parseInt(businessId));
      
      if (!businessContext) {
        console.error('❌ Business context not found for ID:', businessId);
        return res.status(400).type('text/xml').send(`<?xml version="1.0" encoding="UTF-8"?>
          <Response>
            <Say>Sorry, we could not process your call. Please try again.</Say>
          </Response>`);
      }
      
      const websocketTwiML = this.generateWebSocketTwiMLContent(callData, businessContext);
      
      console.log('✅ Media Streams TwiML generated for business:', businessId);
      res.type('text/xml');
      res.send(websocketTwiML);
      
    } catch (error) {
      console.error('❌ Error generating Media Streams TwiML:', error);
      res.status(500).type('text/xml').send(`<?xml version="1.0" encoding="UTF-8"?>
        <Response>
          <Say>Sorry, we're experiencing technical difficulties. Please try calling back later.</Say>
        </Response>`);
    }
  }

  /**
   * Generate TwiML that connects to WebSocket using Media Streams
   * @param {Object} callData - Call data from Twilio
   * @param {Object} businessContext - Business context for personalization
   * @returns {string} TwiML XML for Media Streams
   */
  generateWebSocketTwiMLContent(callData, businessContext) {
    try {
      const businessId = businessContext.id;
      const callSid = callData.CallSid || callData.callSid;
      const callerPhone = callData.From || callData.Caller || '';
      
      if (!callSid) {
        logger.error('❌ No callSid found in callData');
      }
      
      // Build WebSocket URL for Media Streams
      const baseUrl = process.env.VOICE_WEBSOCKET_URL || 'wss://salon-admin-api.vietlist.com';
      const websocketUrl = baseUrl.includes('/ws/ai-receptionist') 
        ? `${baseUrl}/${businessId}`
        : `${baseUrl}/ws/ai-receptionist/${businessId}`;
      
      // Store welcome message for streaming after connection
      let welcomeGreeting;
      if (callData.aiResponse && typeof callData.aiResponse === 'string') {
        welcomeGreeting = callData.aiResponse.replace(/^["']|["']$/g, '').trim();
      } else {
        const businessName = businessContext.businessName || 'our salon';
        welcomeGreeting = `Hi! This is ${businessName}. How can I help you today?`;
      }
      
      // Store for later use when stream starts
      if (callSid) {
        globalPendingWelcomeMessages.set(callSid, welcomeGreeting);
      }
      
      // Generate TwiML with Media Streams <Stream> element
      // Pass businessId and callerPhone as custom parameters
      const twiml = `<?xml version="1.0" encoding="UTF-8"?>
<Response>
    <Connect>
        <Stream url="${websocketUrl}">
            <Parameter name="businessId" value="${businessId}" />
            <Parameter name="callerPhone" value="${callerPhone}" />
            <Parameter name="callSid" value="${callSid || ''}" />
        </Stream>
    </Connect>
</Response>`;

      logger.info(`🔌 Generated Media Streams TwiML for business ${businessId}`);
      logger.info(`📡 WebSocket URL: ${websocketUrl}`);
      logger.info(`👋 Welcome message prepared: "${welcomeGreeting.substring(0, 100)}..."`);
      
      return twiml;
    } catch (error) {
      logger.error('❌ Error generating Media Streams TwiML:', error);
      
      const fallbackUrl = process.env.VOICE_WEBSOCKET_URL || 'wss://salon-admin-api.vietlist.com/ws/ai-receptionist/16';
      return `<?xml version="1.0" encoding="UTF-8"?>
<Response>
    <Say>Sorry, we're experiencing technical difficulties. Please try calling back later.</Say>
</Response>`;
    }
  }

  /**
   * Handle WebSocket connection for AI receptionist (Media Streams)
   * This is the main entry point for Twilio Media Streams WebSocket connections
   * 
   * @param {WebSocket} ws - WebSocket connection
   * @param {string} businessId - Business ID extracted from URL path
   * @param {Object} req - HTTP request object
   */
  async handleWebSocketConnection(ws, businessId, req) {
    const sessionId = this._generateSessionId();
    
    logger.info(`🔌 [MediaStreams] WebSocket connection established for business ${businessId}, session: ${sessionId}`);
    
    // Session state
    let streamSid = null;
    let callSid = null;
    let callerPhone = null;
    let businessContext = null;
    let callData = null;
    let callType = 'inbound';
    
    // Audio processing state
    const audioQueue = [];
    let isTranscribing = false;
    let isAiSpeaking = false;
    let streamEnded = false;
    
    // Conversation history
    const conversationHistory = [];
    
    try {
      // Get business context
      businessContext = await this.aiReceptionistService.getBusinessContext(businessId);
      
      if (!businessContext) {
        logger.error(`❌ Business context not found for ID: ${businessId}`);
        ws.close(1008, 'Business not found');
        return;
      }
      
      logger.info(`✅ Business context loaded: ${businessContext.businessName}`);
      
    } catch (error) {
      logger.error(`❌ Error loading business context:`, error);
      ws.close(1011, 'Initialization error');
      return;
    }

    /**
     * Process incoming Twilio Media Streams messages
     */
    const processMessage = async (msg) => {
      switch (msg.event) {
        case 'connected':
          logger.info('[MediaStreams] Connected event received');
          break;
          
        case 'start':
          logger.info('[MediaStreams] Start event received');
          streamSid = msg.start?.streamSid;
          callSid = msg.start?.callSid;
          
          // Extract custom parameters passed via TwiML <Parameter> tags
          const customParams = msg.start?.customParameters || {};
          callerPhone = customParams.callerPhone || '';
          const paramBusinessId = customParams.businessId || businessId;
          const paramCallSid = customParams.callSid || callSid;
          
          // Use the callSid from parameters if available
          if (paramCallSid && paramCallSid !== 'undefined') {
            callSid = paramCallSid;
          }
          
          logger.info(`[MediaStreams] Stream started - StreamSID: ${streamSid}, CallSID: ${callSid}`);
          logger.info(`[MediaStreams] Caller: ${callerPhone}, Business: ${paramBusinessId}`);
          
          // Load call data
          callData = await this._loadCallData(callSid, businessId, callerPhone);
          callType = callData?.callType || 'inbound';
          
          logger.info(`[MediaStreams] Call type: ${callType}`);
          
          // Send greeting using AWS Polly
          await this._sendGreeting(ws, streamSid, businessContext, callData, callSid);
          
          // Start AWS Transcribe for speech recognition
          this._startTranscription(ws, streamSid, audioQueue, conversationHistory, businessContext, callData, () => streamEnded, () => isAiSpeaking, (val) => { isAiSpeaking = val; });
          
          break;
          
        case 'media':
          if (msg.media?.payload && !streamEnded) {
            // Decode base64 mulaw audio from Twilio
            const mulawChunk = Buffer.from(msg.media.payload, 'base64');
            // Convert to PCM for AWS Transcribe
            const pcmChunk = audioUtils.mulawToPcm(mulawChunk);
            audioQueue.push(pcmChunk);
          }
          break;
          
        case 'stop':
          logger.info('[MediaStreams] Stop event received');
          streamEnded = true;
          break;
          
        case 'mark':
          if (msg.mark?.name === 'hangup') {
            logger.info('[MediaStreams] Hangup mark received, closing connection');
            ws.close();
          }
          break;
          
        default:
          logger.debug(`[MediaStreams] Unknown event: ${msg.event}`);
      }
    };

    // Handle incoming WebSocket messages
    ws.on('message', async (data) => {
      try {
        const msg = JSON.parse(data.toString());
        await processMessage(msg);
      } catch (e) {
        logger.error('[MediaStreams] Error processing message:', e);
      }
    });

    ws.on('close', (code, reason) => {
      logger.info(`[MediaStreams] WebSocket closed - Code: ${code}, Reason: ${reason || 'No reason'}`);
      streamEnded = true;
      this.activeSessions.delete(sessionId);
    });

    ws.on('error', (error) => {
      logger.error('[MediaStreams] WebSocket error:', error);
      streamEnded = true;
    });

    // Store session
    this.activeSessions.set(sessionId, {
      ws,
      businessId,
      businessContext,
      streamSid,
      callSid,
      callType,
      conversationHistory,
      connectedAt: new Date()
    });
  }

  /**
   * Load call data from various sources (promotional, reminder, inbound)
   */
  async _loadCallData(callSid, businessId, callerPhone) {
    if (!callSid || callSid === 'undefined') {
      return { callType: 'inbound', businessId: parseInt(businessId), phoneNumber: callerPhone };
    }
    
    // Try promotional call
    const promotionalData = await this._getPromotionalCallData(callSid, null);
    if (promotionalData) {
      logger.info(`✅ Found promotional call data for ${callSid}`);
      return { ...promotionalData, callType: 'promotional' };
    }
    
    // Try reminder call
    const reminderData = await this.reminderCallStore.getReminderData(callSid);
    if (reminderData) {
      logger.info(`✅ Found reminder call data for ${callSid}`);
      return { ...reminderData, callType: 'reminder', phoneNumber: reminderData.userPhone };
    }
    
    // Inbound call - lookup from database
    try {
      const callLog = await prisma.business_call_log.findFirst({
        where: { call_sid: callSid },
        select: { from_number: true, to_number: true, caller_name: true, customer_id: true }
      });
      
      if (callLog) {
        logger.info(`✅ Found inbound call log for ${callSid}`);
        return {
          callType: 'inbound',
          callSid,
          businessId: parseInt(businessId),
          phoneNumber: callLog.from_number || callerPhone,
          From: callLog.from_number,
          To: callLog.to_number,
          CallerName: callLog.caller_name,
          customerId: callLog.customer_id
        };
      }
    } catch (e) {
      logger.warn(`Could not lookup call log for ${callSid}:`, e.message);
    }
    
    return { callType: 'inbound', callSid, businessId: parseInt(businessId), phoneNumber: callerPhone };
  }

  /**
   * Send greeting using AWS Polly TTS
   */
  async _sendGreeting(ws, streamSid, businessContext, callData, callSid) {
    if (!streamSid) {
      logger.error('❌ Cannot send greeting - no streamSid');
      return;
    }
    
    // Get stored welcome message or generate one
    let greeting = globalPendingWelcomeMessages.get(callSid);
    
    if (!greeting) {
      const businessName = businessContext?.businessName || 'our salon';
      const customerName = callData?.userName || callData?.CallerName;
      
      if (customerName) {
        greeting = `Hello ${customerName}! This is ${businessName}. How may I help you today?`;
      } else {
        greeting = `Thank you for calling ${businessName}. How may I assist you today?`;
      }
    }
    
    // Clean up stored message
    if (callSid) {
      globalPendingWelcomeMessages.delete(callSid);
    }
    
    logger.info(`👋 Sending greeting via AWS Polly: "${greeting.substring(0, 100)}..."`);
    
    await this._speakText(ws, streamSid, greeting);
  }

  /**
   * Start AWS Transcribe streaming for speech-to-text
   */
  async _startTranscription(ws, streamSid, audioQueue, conversationHistory, businessContext, callData, getStreamEnded, getIsAiSpeaking, setIsAiSpeaking) {
    logger.info('[Transcribe] Starting AWS Transcribe stream...');
    
    // Audio stream generator for Transcribe
    const audioStreamGenerator = async function* () {
      while (!getStreamEnded()) {
        if (audioQueue.length > 0) {
          const chunk = audioQueue.shift();
          if (chunk) {
            yield { AudioEvent: { AudioChunk: chunk } };
          }
        } else {
          await new Promise(resolve => setTimeout(resolve, 20));
        }
      }
    };

    try {
      const command = new StartStreamTranscriptionCommand({
        LanguageCode: 'en-US',
        MediaEncoding: 'pcm',
        MediaSampleRateHertz: 8000,
        AudioStream: audioStreamGenerator()
      });

      const response = await transcribeClient.send(command);
      
      if (response.TranscriptResultStream) {
        for await (const event of response.TranscriptResultStream) {
          if (getStreamEnded()) break;
          
          if (event.TranscriptEvent) {
            const results = event.TranscriptEvent.Transcript?.Results;
            if (results && results.length > 0) {
              const result = results[0];
              
              // Barge-in detection
              if (result.IsPartial && getIsAiSpeaking()) {
                const transcript = result.Alternatives?.[0]?.Transcript || '';
                if (transcript.trim().length > 2) {
                  logger.info('[Transcribe] User interruption detected:', transcript);
                  this._interruptAi(ws, streamSid);
                  setIsAiSpeaking(false);
                }
              }

              // Final transcript - process user query
              if (!result.IsPartial) {
                const transcript = result.Alternatives?.[0]?.Transcript;
                if (transcript && transcript.trim()) {
                  logger.info(`🎤 [Transcribe] User said: "${transcript}"`);
                  
                  // Add to history
                  conversationHistory.push({ role: 'user', content: transcript });
                  
                  // Process and respond
                  await this._processUserQuery(ws, streamSid, transcript, conversationHistory, businessContext, callData, setIsAiSpeaking);
                }
              }
            }
          }
        }
      }
    } catch (e) {
      logger.error('[Transcribe] Error:', e);
    }
  }

  /**
   * Process user query and generate AI response
   */
  async _processUserQuery(ws, streamSid, query, conversationHistory, businessContext, callData, setIsAiSpeaking) {
    try {
      logger.info(`🧠 Processing user query: "${query}"`);
      
      const callSid = callData?.callSid;
      const callType = callData?.callType || 'inbound';
      
      // Check for greeting - send welcome message
      const greetingPatterns = /^(hello|hi|hey|good morning|good afternoon|good evening)(\s|$|[,!.])/i;
      if (greetingPatterns.test(query.trim()) && globalPendingWelcomeMessages.has(callSid)) {
        const welcomeMessage = globalPendingWelcomeMessages.get(callSid);
        globalPendingWelcomeMessages.delete(callSid);
        
        logger.info(`👋 Greeting detected - sending welcome message`);
        conversationHistory.push({ role: 'assistant', content: welcomeMessage });
        await this._speakText(ws, streamSid, welcomeMessage, setIsAiSpeaking);
        return;
      }
      
      // Check for existing booking context
      if (callSid) {
        const bookingContext = await this.promotionalCallAI.getBookingContext(callSid);
        if (bookingContext) {
          logger.info(`📅 Customer in booking flow - step: ${bookingContext.step}`);
          
          const bookingResponse = await this.promotionalCallAI.handlePromotionalBookingFlow(
            businessContext.id,
            query.trim(),
            callSid,
            businessContext,
            bookingContext,
            callData
          );
          
          if (bookingResponse?.aiResponse) {
            conversationHistory.push({ role: 'assistant', content: bookingResponse.aiResponse });
            await this._speakText(ws, streamSid, bookingResponse.aiResponse, setIsAiSpeaking);
          }
          return;
        }
      }
      
      // Handle reminder call intents
      if (callType === 'reminder') {
        logger.info(`🔔 Processing reminder call intent`);
        const reminderService = require('../../../services/appointmentReminderCall.service');
        const intentData = await reminderService.detectReminderIntent(query.trim(), callData, conversationHistory);
        
        logger.info(`🎯 Reminder intent detected: ${intentData.intent} (confidence: ${intentData.confidence})`);
        
        const reminderActions = require('../../../services/appointmentReminderActions.service');
        let actionResult;
        
        switch (intentData.intent) {
          case 'RECONFIRM':
            actionResult = await reminderActions.handleReconfirm(intentData, callData, query.trim());
            break;
          case 'CANCEL':
            actionResult = await reminderActions.handleCancel(intentData, callData, query.trim());
            break;
          case 'RESCHEDULE':
            actionResult = await reminderActions.handleReschedule(intentData, callData, callSid);
            break;
          case 'END_CALL':
            actionResult = reminderActions.handleEndCall(intentData, callData);
            break;
          default:
            actionResult = await reminderActions.handleUnsureNeedHelp(intentData, callData, query.trim());
        }
        
        if (actionResult?.response) {
          conversationHistory.push({ role: 'assistant', content: actionResult.response });
          await this._speakText(ws, streamSid, actionResult.response, setIsAiSpeaking);
        }
        return;
      }
      
      // Process customer response using the full AI service (handles intent detection + execution)
      logger.info(`🧠 Processing customer response: "${query.trim()}" (Call type: ${callType})`);
      
      const result = await this.promotionalCallAI.processCustomerResponse(
        query.trim(),
        callData,
        businessContext,
        callSid
      );
      
      const aiResponse = result?.aiResponse || "I'm sorry, I didn't understand that. Could you please repeat?";
      
      logger.info(`🤖 AI Response: "${aiResponse.substring(0, 100)}..."`);
      
      conversationHistory.push({ role: 'assistant', content: aiResponse });
      await this._speakText(ws, streamSid, aiResponse, setIsAiSpeaking);
      
    } catch (error) {
      logger.error('❌ Error processing user query:', error);
      await this._speakText(ws, streamSid, "I apologize, I'm having trouble processing your request. Could you please try again?", setIsAiSpeaking);
    }
  }

  /**
   * Synthesize speech using AWS Polly and send to Twilio
   */
  async _speakText(ws, streamSid, text, setIsAiSpeaking) {
    if (!streamSid || !text) {
      logger.error('❌ Cannot speak - missing streamSid or text');
      return;
    }
    
    if (setIsAiSpeaking) setIsAiSpeaking(true);
    
    try {
      logger.info(`🔊 [Polly] Synthesizing: "${text.substring(0, 80)}..."`);
      
      const command = new SynthesizeSpeechCommand({
        Engine: 'neural',
        LanguageCode: 'en-US',
        OutputFormat: 'pcm',
        SampleRate: '8000',
        Text: text,
        VoiceId: 'Joanna'
      });

      const response = await pollyClient.send(command);
      
      if (response.AudioStream) {
        // Collect all audio chunks
        const chunks = [];
        for await (const chunk of response.AudioStream) {
          chunks.push(chunk);
        }
        const pcmBuffer = Buffer.concat(chunks);
        
        // Convert PCM to mulaw for Twilio
        const mulawBuffer = audioUtils.pcmToMulaw(pcmBuffer);
        
        // Send in chunks to avoid overwhelming the connection
        const chunkSize = 640; // ~80ms of audio at 8kHz
        for (let i = 0; i < mulawBuffer.length; i += chunkSize) {
          const chunk = mulawBuffer.slice(i, Math.min(i + chunkSize, mulawBuffer.length));
          const payload = chunk.toString('base64');
          
          const msg = {
            event: 'media',
            streamSid,
            media: { payload }
          };
          
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify(msg));
          }
        }
        
        logger.info(`✅ [Polly] Audio sent to Twilio (${mulawBuffer.length} bytes)`);
      }
    } catch (e) {
      logger.error('[Polly] TTS Error:', e);
    } finally {
      if (setIsAiSpeaking) setIsAiSpeaking(false);
    }
  }

  /**
   * Interrupt AI speech (barge-in)
   */
  _interruptAi(ws, streamSid) {
    if (!streamSid) return;
    
    const msg = {
      event: 'clear',
      streamSid
    };
    
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(msg));
      logger.info('[MediaStreams] Sent clear event for barge-in');
    }
  }

  /**
   * Get promotional call data from store
   */
  async _getPromotionalCallData(callSid, businessId) {
    try {
      // Use the correct method that retrieves by call SID
      const data = await this.promotionalCallStore.getCallDataByCallSid(callSid);
      return data;
    } catch (e) {
      return null;
    }
  }

  /**
   * Generate unique session ID
   */
  _generateSessionId() {
    return `ws_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
  }

  /**
   * Sleep utility
   */
  sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
  }
}

module.exports = AIReceptionistWebSocketController;
