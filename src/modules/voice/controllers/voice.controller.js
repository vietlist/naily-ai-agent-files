const VoiceService = require('../services/voice.service');
const { AppError } = require('../../../utils/errorHandler');
const twilio = require('twilio');
const AIReceptionistController = require('../../ai-receptionist/controllers/aiReceptionist.controller');
const {
  generateTokenDTO,
  initiateCallDTO,
  callStatusDTO,
  callLogsQueryDTO,
  callAnalyticsQueryDTO,
  setupTwilioPhoneDTO,
  updateCallLogDTO,
  voicemailQueryDTO,
  updateVoicemailDTO,
  businessIdParamDTO,
  callIdParamDTO,
  voicemailIdParamDTO,
  tokenResponseDTO,
  callResponseDTO,
  callLogResponseDTO,
  voicemailResponseDTO
} = require('../dtos/voice.dto');

const voiceService = new VoiceService();

class VoiceController {

  /**
   * Generate access token for Twilio Voice SDK
   * GET /api/v1/voice/businesses/:businessId/token
   */
  async generateToken(req, res, next) {
    try {
      const userIdFromHeader = req.headers['x-user-id'];
      if (!userIdFromHeader) {
        throw new AppError('x-user-id header is required', 400, 'MISSING_USER_ID');
      }

      // Validate path parameters
      const pathValidation = businessIdParamDTO.safeParse(req.params);
      if (!pathValidation.success) {
        throw new AppError('Invalid business ID', 400, 'VALIDATION_ERROR', {
          details: pathValidation.error.errors
        });
      }

      // Validate query parameters
      const queryValidation = generateTokenDTO.safeParse(req.query);
      if (!queryValidation.success) {
        throw new AppError('Validation failed', 400, 'VALIDATION_ERROR', {
          details: queryValidation.error.errors
        });
      }

      const { businessId } = pathValidation.data;
      const { identity, capabilities } = queryValidation.data;

      // Extract user information from bearer token middleware
      const userInfo = {
        userId: userIdFromHeader,
        role: req.user?.role || 'unknown',
        businessIds: req.user?.businessIds || []
      };

      // Check business access authorization
      if (userInfo.role === 'business') {
        // Business owner must own the business
        if (!userInfo.businessIds.includes(businessId)) {
          throw new AppError('Business not found or unauthorized access', 404, 'BUSINESS_NOT_FOUND');
        }
      } else if (userInfo.role === 'technician') {
        // Technician must be associated with the business
        if (!userInfo.businessIds.includes(businessId)) {
          throw new AppError('Business not found or unauthorized access', 404, 'BUSINESS_NOT_FOUND');
        }
      } else {
        throw new AppError('Invalid user role for voice access', 403, 'INVALID_ROLE');
      }

      const tokenData = await voiceService.generateAccessToken(businessId, identity, capabilities);
      
      res.json(tokenResponseDTO(tokenData.token, tokenData.identity, tokenData.capabilities));

    } catch (error) {
      console.error('Error generating voice token:', error);
      next(error);
    }
  }

  /**
   * Initiate outgoing call
   * POST /api/v1/voice/businesses/:businessId/calls
   */
  async initiateCall(req, res, next) {
    try {
      const userIdFromHeader = req.headers['x-user-id'];
      if (!userIdFromHeader) {
        throw new AppError('x-user-id header is required', 400, 'MISSING_USER_ID');
      }

      // Validate path parameters
      const pathValidation = businessIdParamDTO.safeParse(req.params);
      if (!pathValidation.success) {
        throw new AppError('Invalid business ID', 400, 'VALIDATION_ERROR', {
          details: pathValidation.error.errors
        });
      }

      // Validate request body
      const bodyValidation = initiateCallDTO.safeParse(req.body);
      if (!bodyValidation.success) {
        throw new AppError('Validation failed', 400, 'VALIDATION_ERROR', {
          details: bodyValidation.error.errors
        });
      }

      const { businessId } = pathValidation.data;
      const callData = bodyValidation.data;

      // Extract user information from bearer token middleware
      const userInfo = {
        userId: userIdFromHeader,
        role: req.user?.role || 'unknown',
        businessIds: req.user?.businessIds || []
      };

      // Check business access authorization (same as token)
      if (userInfo.role === 'business') {
        if (!userInfo.businessIds.includes(businessId)) {
          throw new AppError('Business not found or unauthorized access', 404, 'BUSINESS_NOT_FOUND');
        }
      } else if (userInfo.role === 'technician') {
        if (!userInfo.businessIds.includes(businessId)) {
          throw new AppError('Business not found or unauthorized access', 404, 'BUSINESS_NOT_FOUND');
        }
      } else {
        throw new AppError('Invalid user role for call initiation', 403, 'INVALID_ROLE');
      }

      const call = await voiceService.initiateCall(businessId, callData, userInfo);
      
      res.status(201).json(callResponseDTO(call));

    } catch (error) {
      console.error('Error initiating call:', error);
      next(error);
    }
  }

  /**
   * Get call logs for a business
   * GET /api/v1/voice/businesses/:businessId/calls
   */
  async getCallLogs(req, res, next) {
    try {
      const userIdFromHeader = req.headers['x-user-id'];
      if (!userIdFromHeader) {
        throw new AppError('x-user-id header is required', 400, 'MISSING_USER_ID');
      }

      // Validate path parameters
      const pathValidation = businessIdParamDTO.safeParse(req.params);
      if (!pathValidation.success) {
        throw new AppError('Invalid business ID', 400, 'VALIDATION_ERROR', {
          details: pathValidation.error.errors
        });
      }

      // Validate query parameters
      const queryValidation = callLogsQueryDTO.safeParse(req.query);
      if (!queryValidation.success) {
        throw new AppError('Validation failed', 400, 'VALIDATION_ERROR', {
          details: queryValidation.error.errors
        });
      }

      const { businessId } = pathValidation.data;
      const filters = queryValidation.data;

      // Extract user information from bearer token middleware
      const userInfo = {
        userId: userIdFromHeader,
        role: req.user?.role || 'unknown',
        businessIds: req.user?.businessIds || []
      };

      // Check business access authorization (same as above)
      if (userInfo.role === 'business') {
        if (!userInfo.businessIds.includes(businessId)) {
          throw new AppError('Business not found or unauthorized access', 404, 'BUSINESS_NOT_FOUND');
        }
      } else if (userInfo.role === 'technician') {
        if (!userInfo.businessIds.includes(businessId)) {
          throw new AppError('Business not found or unauthorized access', 404, 'BUSINESS_NOT_FOUND');
        }
      } else {
        throw new AppError('Invalid user role for call logs access', 403, 'INVALID_ROLE');
      }

      const result = await voiceService.getCallLogs(businessId, filters, userInfo);
      
      res.json({
        success: true,
        data: result.data.map(callLogResponseDTO),
        pagination: result.pagination
      });

    } catch (error) {
      console.error('Error fetching call logs:', error);
      next(error);
    }
  }

  /**
   * Get call analytics for a business
   * GET /api/v1/voice/businesses/:businessId/analytics
   */
  async getCallAnalytics(req, res, next) {
    try {
      const userIdFromHeader = req.headers['x-user-id'];
      if (!userIdFromHeader) {
        throw new AppError('x-user-id header is required', 400, 'MISSING_USER_ID');
      }

      // Validate path parameters
      const pathValidation = businessIdParamDTO.safeParse(req.params);
      if (!pathValidation.success) {
        throw new AppError('Invalid business ID', 400, 'VALIDATION_ERROR', {
          details: pathValidation.error.errors
        });
      }

      // Validate query parameters
      const queryValidation = callAnalyticsQueryDTO.safeParse(req.query);
      if (!queryValidation.success) {
        throw new AppError('Validation failed', 400, 'VALIDATION_ERROR', {
          details: queryValidation.error.errors
        });
      }

      const { businessId } = pathValidation.data;
      const filters = queryValidation.data;

      // Extract user information from bearer token middleware
      const userInfo = {
        userId: userIdFromHeader,
        role: req.user?.role || 'unknown',
        businessIds: req.user?.businessIds || []
      };

      // Check business access authorization (same as above)
      if (userInfo.role === 'business') {
        if (!userInfo.businessIds.includes(businessId)) {
          throw new AppError('Business not found or unauthorized access', 404, 'BUSINESS_NOT_FOUND');
        }
      } else if (userInfo.role === 'technician') {
        if (!userInfo.businessIds.includes(businessId)) {
          throw new AppError('Business not found or unauthorized access', 404, 'BUSINESS_NOT_FOUND');
        }
      } else {
        throw new AppError('Invalid user role for analytics access', 403, 'INVALID_ROLE');
      }

      const analytics = await voiceService.getCallAnalytics(businessId, filters);
      
      res.json({
        success: true,
        data: analytics
      });

    } catch (error) {
      console.error('Error fetching call analytics:', error);
      next(error);
    }
  }

  /**
   * Setup Twilio phone for business
   * POST /api/v1/voice/businesses/:businessId/setup
   */
  async setupTwilioPhone(req, res, next) {
    try {
      const userIdFromHeader = req.headers['x-user-id'];
      if (!userIdFromHeader) {
        throw new AppError('x-user-id header is required', 400, 'MISSING_USER_ID');
      }

      // Validate path parameters
      const pathValidation = businessIdParamDTO.safeParse(req.params);
      if (!pathValidation.success) {
        throw new AppError('Invalid business ID', 400, 'VALIDATION_ERROR', {
          details: pathValidation.error.errors
        });
      }

      // Validate request body
      const bodyValidation = setupTwilioPhoneDTO.safeParse(req.body);
      if (!bodyValidation.success) {
        throw new AppError('Validation failed', 400, 'VALIDATION_ERROR', {
          details: bodyValidation.error.errors
        });
      }

      const { businessId } = pathValidation.data;
      const phoneData = bodyValidation.data;

      // Extract user information from bearer token middleware (only business owners can setup)
      const userInfo = {
        userId: userIdFromHeader,
        role: req.user?.role || 'unknown',
        businessIds: req.user?.businessIds || []
      };

      // Only business owners can setup Twilio phones
      if (userInfo.role !== 'business') {
        throw new AppError('Only business owners can setup Twilio phones', 403, 'INSUFFICIENT_PERMISSIONS');
      }

      if (!userInfo.businessIds.includes(businessId)) {
        throw new AppError('Business not found or unauthorized access', 404, 'BUSINESS_NOT_FOUND');
      }

      const twilioPhone = await voiceService.setupTwilioPhone(businessId, phoneData, userInfo);
      
      res.status(201).json({
        success: true,
        message: 'Twilio phone setup completed successfully',
        data: {
          id: twilioPhone.id,
          twilio_phone_number: twilioPhone.twilio_phone_number,
          capabilities: twilioPhone.capabilities,
          monthly_limit_minutes: twilioPhone.monthly_limit_minutes,
          is_active: twilioPhone.is_active,
          created_at: twilioPhone.created_at
        }
      });

    } catch (error) {
      console.error('Error setting up Twilio phone:', error);
      next(error);
    }
  }

  /**
   * Get voicemails for a business
   * GET /api/v1/voice/businesses/:businessId/voicemails
   */
  async getVoicemails(req, res, next) {
    try {
      const userIdFromHeader = req.headers['x-user-id'];
      if (!userIdFromHeader) {
        throw new AppError('x-user-id header is required', 400, 'MISSING_USER_ID');
      }

      // Validate path parameters
      const pathValidation = businessIdParamDTO.safeParse(req.params);
      if (!pathValidation.success) {
        throw new AppError('Invalid business ID', 400, 'VALIDATION_ERROR', {
          details: pathValidation.error.errors
        });
      }

      // Validate query parameters
      const queryValidation = voicemailQueryDTO.safeParse(req.query);
      if (!queryValidation.success) {
        throw new AppError('Validation failed', 400, 'VALIDATION_ERROR', {
          details: queryValidation.error.errors
        });
      }

      const { businessId } = pathValidation.data;
      const filters = queryValidation.data;

      // Extract user information from bearer token middleware
      const userInfo = {
        userId: userIdFromHeader,
        role: req.user?.role || 'unknown',
        businessIds: req.user?.businessIds || []
      };

      // Check business access authorization (same as call logs)
      if (userInfo.role === 'business') {
        if (!userInfo.businessIds.includes(businessId)) {
          throw new AppError('Business not found or unauthorized access', 404, 'BUSINESS_NOT_FOUND');
        }
      } else if (userInfo.role === 'technician') {
        if (!userInfo.businessIds.includes(businessId)) {
          throw new AppError('Business not found or unauthorized access', 404, 'BUSINESS_NOT_FOUND');
        }
      } else {
        throw new AppError('Invalid user role for voicemail access', 403, 'INVALID_ROLE');
      }

      const result = await voiceService.getVoicemails(businessId, filters);
      
      res.json({
        success: true,
        data: result.data.map(voicemailResponseDTO),
        pagination: result.pagination
      });

    } catch (error) {
      console.error('Error fetching voicemails:', error);
      next(error);
    }
  }

  /**
   * Update voicemail (mark as read, important, etc.)
   * PATCH /api/v1/voice/businesses/:businessId/voicemails/:voicemailId
   */
  async updateVoicemail(req, res, next) {
    try {
      const userIdFromHeader = req.headers['x-user-id'];
      if (!userIdFromHeader) {
        throw new AppError('x-user-id header is required', 400, 'MISSING_USER_ID');
      }

      // Validate path parameters
      const businessPathValidation = businessIdParamDTO.safeParse(req.params);
      const voicemailPathValidation = voicemailIdParamDTO.safeParse(req.params);
      if (!businessPathValidation.success || !voicemailPathValidation.success) {
        throw new AppError('Invalid parameters', 400, 'VALIDATION_ERROR');
      }

      // Validate request body
      const bodyValidation = updateVoicemailDTO.safeParse(req.body);
      if (!bodyValidation.success) {
        throw new AppError('Validation failed', 400, 'VALIDATION_ERROR', {
          details: bodyValidation.error.errors
        });
      }

      const { businessId } = businessPathValidation.data;
      const { voicemailId } = voicemailPathValidation.data;
      const updateData = bodyValidation.data;

      // Extract user information from bearer token middleware
      const userInfo = {
        userId: userIdFromHeader,
        role: req.user?.role || 'unknown',
        businessIds: req.user?.businessIds || []
      };

      // Check business access authorization (same as above)
      if (userInfo.role === 'business') {
        if (!userInfo.businessIds.includes(businessId)) {
          throw new AppError('Business not found or unauthorized access', 404, 'BUSINESS_NOT_FOUND');
        }
      } else if (userInfo.role === 'technician') {
        if (!userInfo.businessIds.includes(businessId)) {
          throw new AppError('Business not found or unauthorized access', 404, 'BUSINESS_NOT_FOUND');
        }
      } else {
        throw new AppError('Invalid user role for voicemail update', 403, 'INVALID_ROLE');
      }

      const updatedVoicemail = await voiceService.updateVoicemail(businessId, voicemailId, updateData);
      
      res.json({
        success: true,
        message: 'Voicemail updated successfully',
        data: voicemailResponseDTO(updatedVoicemail)
      });

    } catch (error) {
      console.error('Error updating voicemail:', error);
      next(error);
    }
  }

  // ============= WEBHOOK ENDPOINTS =============

  /**
   * Handle incoming call webhook from Twilio
   * POST /api/v1/voice/incoming/:businessId
   */
  async handleIncomingCall(req, res, next) {
    try {
      const businessId = parseInt(req.params.businessId);
      if (!businessId) {
        throw new AppError('Invalid business ID', 400, 'INVALID_BUSINESS_ID');
      }

      const twimlResponse = await voiceService.handleIncomingCall(businessId, req.body);
      
      res.type('text/xml');
      res.send(twimlResponse);

    } catch (error) {
      console.error('Error handling incoming call:', error);
      
      // Return basic TwiML error response
      const twiml = `<?xml version="1.0" encoding="UTF-8"?>
        <Response>
          <Say>We're sorry, but we're experiencing technical difficulties. Please try again later.</Say>
        </Response>`;
      
      res.type('text/xml');
      res.send(twiml);
    }
  }

  /**
   * Handle call status updates from Twilio
   * POST /api/v1/voice/status/:businessId
   */
  async handleCallStatus(req, res, next) {
    try {
      const businessId = parseInt(req.params.businessId);
      if (!businessId) {
        throw new AppError('Invalid business ID', 400, 'INVALID_BUSINESS_ID');
      }

      await voiceService.handleCallStatus(businessId, req.body);
      
      res.sendStatus(200);

    } catch (error) {
      console.error('Error handling call status:', error);
      res.sendStatus(500);
    }
  }

  /**
   * Handle dial completion status from Twilio
   * POST /api/v1/voice/dial-status/:businessId
   */
  async handleDialStatus(req, res, next) {
    try {
      const businessId = parseInt(req.params.businessId);
      if (!businessId) {
        throw new AppError('Invalid business ID', 400, 'INVALID_BUSINESS_ID');
      }

      console.log('📞 DIAL STATUS DEBUG:');
      console.log('   Business ID:', businessId);
      console.log('   Dial Status Data:', JSON.stringify(req.body, null, 2));

      // Log the dial completion status
      await voiceService.handleDialStatus(businessId, req.body);
      
      // Return proper TwiML response instead of plain "OK"
      const twiml = new twilio.twiml.VoiceResponse();
      const dialStatus = req.body.DialCallStatus;
      
      if (dialStatus === 'no-answer' || dialStatus === 'busy' || dialStatus === 'failed') {
        // Forward to AI receptionist when human doesn't answer
        console.log(`🤖 Forwarding to AI Receptionist for business ${businessId} due to ${dialStatus}`);
        console.log('📋 Original call data being forwarded:', {
          From: req.body.Caller || req.body.From,
          To: req.body.Called || req.body.To,
          CallSid: req.body.CallSid
        });
        
        // Create AI receptionist controller instance
        const aiController = new AIReceptionistController();
        
        // Forward the original call data to AI receptionist
        const originalCallData = {
          From: req.body.Caller || req.body.From,
          To: req.body.Called || req.body.To,
          CallSid: req.body.CallSid,
          CallStatus: 'in-progress'
        };
        
        // Check if WebSocket mode is preferred for this business
        // You can configure this per business in database or environment variable
        const useWebSocketForAI = process.env.AI_RECEPTIONIST_WEBSOCKET_MODE === 'true' || process.env.AI_RECEPTIONIST_WEBSOCKET_MODE === '1';
        
        console.log(`🔌 AI Receptionist mode: ${useWebSocketForAI ? 'WebSocket (Ultra-Low Latency)' : 'Traditional HTTP'}`);
        
        // Create a mock request for AI receptionist
        const aiReq = {
          params: { businessId: businessId.toString() },
          query: { useWebSocket: useWebSocketForAI.toString() }, // Add WebSocket flag
          body: originalCallData
        };
        
        const aiRes = {
          type: (contentType) => {
            res.type(contentType);
            return aiRes;
          },
          send: (data) => {
            console.log(`📱 AI Receptionist response sent (${useWebSocketForAI ? 'WebSocket' : 'Traditional'}), terminating dial status handler`);
            res.send(data);
            return;
          },
          status: (code) => {
            res.status(code);
            return aiRes;
          }
        };
        
        // Call AI receptionist directly (with WebSocket support)
        try {
        await aiController.handleIncomingCall(aiReq, aiRes, next);
          console.log(`✅ AI Receptionist call completed (${useWebSocketForAI ? 'WebSocket' : 'Traditional'}), ending dial status processing`);
          return;
        } catch (error) {
          console.error('❌ Error in AI Receptionist forwarding:', error);
          // Fallback TwiML if AI receptionist fails
          twiml.say('I apologize for the technical difficulty. Please try calling again in a moment.');
          res.type('text/xml');
          res.send(twiml.toString());
        return;
        }
        
      } else {
        twiml.say('Thank you for calling. Have a great day!');
      }
      
      res.type('text/xml');
      res.send(twiml.toString());

    } catch (error) {
      console.error('Error handling dial status:', error);
      res.sendStatus(500);
    }
  }

  /**
   * Handle voicemail recording webhook from Twilio
   * POST /api/v1/voice/voicemail/:businessId
   */
  async handleVoicemail(req, res, next) {
    try {
      const businessId = parseInt(req.params.businessId);
      if (!businessId) {
        throw new AppError('Invalid business ID', 400, 'INVALID_BUSINESS_ID');
      }

      await voiceService.handleVoicemail(businessId, req.body);
      
      res.sendStatus(200);

    } catch (error) {
      console.error('Error handling voicemail:', error);
      res.sendStatus(500);
    }
  }

  /**
   * Handle voicemail transcription webhook from Twilio
   * POST /api/v1/voice/transcription/:businessId
   */
  async handleTranscription(req, res, next) {
    try {
      const businessId = parseInt(req.params.businessId);
      if (!businessId) {
        throw new AppError('Invalid business ID', 400, 'INVALID_BUSINESS_ID');
      }

      await voiceService.handleTranscription(businessId, req.body);
      
      res.sendStatus(200);

    } catch (error) {
      console.error('Error handling transcription:', error);
      res.sendStatus(500);
    }
  }

  /**
   * TwiML for outbound calls
   * POST /api/v1/voice/twiml/outbound
   */
  async handleOutboundTwiML(req, res, next) {
    try {
      console.log('🔍 DEBUG - TwiML Outbound Request:');
      console.log('Headers:', JSON.stringify(req.headers, null, 2));
      console.log('Body:', JSON.stringify(req.body, null, 2));
      console.log('Query:', JSON.stringify(req.query, null, 2));
      
      // Extract parameters from Twilio request
      const toNumber = req.body.To || req.query.To || req.body.to || req.query.to || 
                      req.body.Called || req.query.Called || 
                      req.body.CallTo || req.query.CallTo;
      
      const applicationSid = req.body.ApplicationSid || req.query.ApplicationSid;
      
      console.log('📞 Extracted To Number:', toNumber);
      console.log('🏢 Application SID:', applicationSid);
      
      if (!toNumber || !toNumber.startsWith('+')) {
        console.error('❌ No valid destination number found in request');
        const errorTwiml = `<?xml version="1.0" encoding="UTF-8"?>
          <Response>
            <Say>Error: No valid destination number provided.</Say>
          </Response>`;
        
        res.type('text/xml');
        res.send(errorTwiml);
        return;
      }

      // Get business phone number for caller ID
      // Find business configuration by TwiML app SID
      const businessConfig = await voiceService.getBusinessByTwiMLApp(applicationSid);
      
      if (!businessConfig) {
        console.error('❌ No business configuration found for TwiML app:', applicationSid);
        const errorTwiml = `<?xml version="1.0" encoding="UTF-8"?>
          <Response>
            <Say>Configuration error. Please contact support.</Say>
          </Response>`;
        
        res.type('text/xml');
        res.send(errorTwiml);
        return;
      }

      // Format caller ID to E.164 format (+1XXXXXXXXXX)
      let callerId = businessConfig.twilio_phone_number;
      if (callerId && !callerId.startsWith('+')) {
        callerId = '+1' + callerId.replace(/\D/g, '');
      }
      console.log('📱 Using Caller ID:', callerId);
      
      // Generate TwiML with proper caller ID
      const twiml = `<?xml version="1.0" encoding="UTF-8"?>
        <Response>
          <Say>Connecting your call to ${toNumber}.</Say>
          <Dial callerId="${callerId}" timeout="30" 
                action="${process.env.VOICE_WEBHOOK_BASE_URL}/api/v1/voice/status/${businessConfig.business_id}"
                method="POST"
                statusCallbackEvent="initiated ringing answered completed"
                statusCallback="${process.env.VOICE_WEBHOOK_BASE_URL}/api/v1/voice/status/${businessConfig.business_id}">
            <Number>${toNumber}</Number>
          </Dial>
          <Say>The call could not be connected. Please try again.</Say>
        </Response>`;
      
      console.log('📋 Generated TwiML with Caller ID:', twiml);
      
      res.type('text/xml');
      res.send(twiml);

    } catch (error) {
      console.error('❌ Error generating outbound TwiML:', error);
      
      const errorTwiml = `<?xml version="1.0" encoding="UTF-8"?>
        <Response>
          <Say>We're sorry, but the call could not be completed. Please try again.</Say>
        </Response>`;
      
      res.type('text/xml');
      res.send(errorTwiml);
    }
  }
}

module.exports = VoiceController; 