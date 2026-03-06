const Joi = require('joi');

/**
 * AI Receptionist DTOs for data validation
 */
class AIReceptionistDTO {

  /**
   * Validate incoming call data from Twilio
   */
  static validateIncomingCallData(data) {
    const schema = Joi.object({
      CallSid: Joi.string().required(),
      From: Joi.string().pattern(/^\+?[1-9]\d{1,14}$/).required(),
      To: Joi.string().pattern(/^\+?[1-9]\d{1,14}$/).required(),
      CallerName: Joi.string().optional(),
      CallStatus: Joi.string().valid('ringing', 'in-progress', 'queued').optional(),
      Direction: Joi.string().valid('inbound').optional(),
      ForwardedFrom: Joi.string().optional(),
      CallerCountry: Joi.string().optional(),
      CallerState: Joi.string().optional(),
      CallerCity: Joi.string().optional(),
      CallerZip: Joi.string().optional()
    });

    return schema.validate(data);
  }

  /**
   * Validate user input data (speech/DTMF)
   */
  static validateUserInputData(data) {
    const schema = Joi.object({
      CallSid: Joi.string().required(),
      From: Joi.string().pattern(/^\+?[1-9]\d{1,14}$/).required(),
      To: Joi.string().pattern(/^\+?[1-9]\d{1,14}$/).required(),
      
      // DTMF Input
      Digits: Joi.string().pattern(/^[0-9*#]+$/).optional(),
      
      // Speech Input
      SpeechResult: Joi.string().max(1000).optional(),
      Confidence: Joi.number().min(0).max(1).optional(),
      
      // At least one input method required
      }).or('Digits', 'SpeechResult');

    return schema.validate(data);
  }

  /**
   * Validate dial status data
   */
  static validateDialStatusData(data) {
    const schema = Joi.object({
      CallSid: Joi.string().required(),
      DialCallStatus: Joi.string().valid(
        'completed', 'busy', 'no-answer', 'failed', 'canceled'
      ).required(),
      DialCallDuration: Joi.string().pattern(/^\d+$/).optional(),
      DialCallSid: Joi.string().optional(),
      Called: Joi.string().optional(),
      CallStatus: Joi.string().optional()
    });

    return schema.validate(data);
  }

  /**
   * Validate voicemail data
   */
  static validateVoicemailData(data) {
    const schema = Joi.object({
      CallSid: Joi.string().required(),
      RecordingUrl: Joi.string().uri().required(),
      RecordingSid: Joi.string().required(),
      RecordingDuration: Joi.string().pattern(/^\d+$/).optional(),
      From: Joi.string().pattern(/^\+?[1-9]\d{1,14}$/).required(),
      To: Joi.string().pattern(/^\+?[1-9]\d{1,14}$/).required(),
      RecordingStatus: Joi.string().valid('completed', 'failed').optional()
    });

    return schema.validate(data);
  }

  /**
   * Validate transcription data
   */
  static validateTranscriptionData(data) {
    const schema = Joi.object({
      RecordingSid: Joi.string().required(),
      TranscriptionText: Joi.string().max(5000).optional(),
      TranscriptionStatus: Joi.string().valid('completed', 'failed').required(),
      TranscriptionUrl: Joi.string().uri().optional()
    });

    return schema.validate(data);
  }

  /**
   * Validate analytics query parameters
   */
  static validateAnalyticsQuery(query) {
    const schema = Joi.object({
      startDate: Joi.date().iso().optional(),
      endDate: Joi.date().iso().min(Joi.ref('startDate')).optional(),
      limit: Joi.number().integer().min(1).max(500).default(100),
      status: Joi.string().valid(
        'completed', 'busy', 'no-answer', 'failed', 'canceled', 'ringing', 'in-progress'
      ).optional()
    });

    return schema.validate(query);
  }

  /**
   * Validate business ID parameter
   */
  static validateBusinessId(businessId) {
    const schema = Joi.number().integer().positive().required();
    return schema.validate(businessId);
  }

  /**
   * Structure AI response data
   */
  static formatAIResponse(aiResponse, businessContext) {
    return {
      response: aiResponse.message || '',
      business_name: businessContext.name,
      business_category: businessContext.category_name,
      timestamp: new Date().toISOString(),
      ai_confidence: aiResponse.confidence || null,
      response_type: aiResponse.type || 'general'
    };
  }

  /**
   * Structure call log data for AI receptionist
   */
  static formatCallLogData(businessId, callData, twilioPhoneId) {
    return {
      business_id: parseInt(businessId),
      twilio_phone_id: twilioPhoneId,
      call_sid: callData.CallSid,
      direction: 'inbound',
      from_number: callData.From,
      to_number: callData.To,
      caller_name: callData.CallerName || null,
      call_status: 'ringing',
      call_purpose: 'ai_receptionist',
      notes: 'Handled by AI Receptionist',
      started_at: new Date()
    };
  }

  /**
   * Structure voicemail data
   */
  static formatVoicemailData(businessId, voicemailData) {
    return {
      business_id: parseInt(businessId),
      call_sid: voicemailData.CallSid,
      from_number: voicemailData.From,
      to_number: voicemailData.To,
      recording_url: voicemailData.RecordingUrl,
      recording_sid: voicemailData.RecordingSid,
      duration: voicemailData.RecordingDuration ? parseInt(voicemailData.RecordingDuration) : null,
      status: 'new',
      source: 'ai_receptionist',
      created_at: new Date()
    };
  }

  /**
   * Structure analytics response
   */
  static formatAnalyticsResponse(analyticsData) {
    return {
      success: true,
      data: {
        summary: {
          total_calls: analyticsData.summary.total_calls,
          calls_by_status: analyticsData.summary.calls_by_status,
          ai_receptionist_enabled: true,
          reporting_period: {
            start_date: analyticsData.start_date || null,
            end_date: analyticsData.end_date || null
          }
        },
        recent_calls: analyticsData.recent_calls.map(call => ({
          id: call.id,
          call_sid: call.call_sid,
          from_number: call.from_number,
          call_status: call.call_status,
          duration: call.duration,
          ai_interaction_notes: call.notes,
          started_at: call.started_at,
          ended_at: call.ended_at
        })),
        performance_metrics: {
          average_call_duration: analyticsData.avg_duration || 0,
          transfer_rate: analyticsData.transfer_rate || 0,
          resolution_rate: analyticsData.resolution_rate || 0
        }
      }
    };
  }

  /**
   * Validate TwiML response structure
   */
  static validateTwiMLResponse(twiml) {
    // Basic validation to ensure TwiML is properly formatted
    const schema = Joi.string().pattern(/^<\?xml.*<Response>.*<\/Response>$/s);
    return schema.validate(twiml);
  }

  /**
   * Structure business context for AI processing
   */
  static formatBusinessContext(businessData) {
    return {
      id: businessData.id,
      name: businessData.name,
      category: businessData.category_name,
      subcategory: businessData.subcategory_name,
      description: businessData.description,
      contact: {
        address: businessData.address,
        phone: businessData.phone_number,
        email: businessData.email,
        website: businessData.website_url
      },
      social: {
        facebook: businessData.facebook,
        instagram: businessData.instagram
      },
      business_hours: businessData.calling_hours || [],
      services: businessData.custom_services || [],
      combo_services: businessData.combo_services || [],
      testimonials: businessData.testimonials || [],
      accepts_walk_ins: businessData.accepts_walk_ins,
      operating_hours: businessData.operating_hours
    };
  }

  /**
   * Structure error response
   */
  static formatErrorResponse(error, context = {}) {
    return {
      success: false,
      error: {
        message: error.message,
        code: error.code || 'AI_RECEPTIONIST_ERROR',
        context: context,
        timestamp: new Date().toISOString()
      }
    };
  }
}

module.exports = AIReceptionistDTO; 