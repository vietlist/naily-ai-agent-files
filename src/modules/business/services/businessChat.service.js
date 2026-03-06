const prisma = require('../../../config/database');
const AIService = require('../../../services/ai/aiService');
const { tokenManager } = require('../../../config/redis');
const BookingOrchestratorService = require('./bookingOrchestrator.service');
const TimezoneService = require('../../../utils/timezoneService');
const appointmentManagement = require('../../../services/aiAppointmentManagement.service');
const aiCheckInService = require('../../../services/aiCheckIn.service');
const authService = require('../../auth/services/auth.service');

const ACTION_MAP = {
  BOOKING:            ['BOOK_SERVICE', 'VIEW_SERVICES', 'CHECK_HOURS'],
  CHECK_IN:           ['CONFIRM_CHECKIN'],
  APPOINTMENT_STATUS: ['RESCHEDULE_BOOKING', 'CANCEL_BOOKING', 'BOOK_SERVICE'],
  RESCHEDULE:         ['CONFIRM_RESCHEDULE', 'CANCEL_BOOKING', 'KEEP_APPOINTMENT'],
  CANCELLATION:       ['CONFIRM_CANCEL', 'KEEP_APPOINTMENT'],
  SERVICES:           ['BOOK', 'VIEW_COMBOS', 'CHECK_HOURS'],
  HOURS:              ['BOOK', 'VIEW_SERVICES', 'GET_DIRECTIONS'],
  LOCATION:           ['BOOK', 'CHECK_HOURS', 'VIEW_SERVICES'],
  PROMOTIONS:         ['BOOK', 'VIEW_SERVICES'],
  COMBOS:             ['BOOK_COMBO', 'VIEW_SERVICES'],
  GIFT_CARDS:         ['PURCHASE_GIFT_CARD', 'VIEW_SERVICES'],
  GENERAL:            ['BOOK', 'VIEW_SERVICES', 'CHECK_HOURS', 'VIEW_PROMOTIONS'],
};

const SUGGESTION_LABELS = {
  BOOK:                'Book an appointment',
  BOOK_SERVICE:        'Book an appointment',
  BOOK_COMBO:          'Book a combo package',
  VIEW_SERVICES:       'View services',
  VIEW_COMBOS:         'View combo packages',
  CHECK_HOURS:         'Check hours',
  VIEW_PROMOTIONS:     'View current deals',
  GET_DIRECTIONS:      'Get directions',
  CONFIRM_CHECKIN:     'Confirm check-in',
  CONFIRM_CANCEL:      'Yes, cancel it',
  KEEP_APPOINTMENT:    'No, keep it',
  PURCHASE_GIFT_CARD:  'Purchase a gift card',
  RESCHEDULE_BOOKING:  'Reschedule appointment',
  CANCEL_BOOKING:      'Cancel appointment',
  CHECK_APPOINTMENT:   'Check my appointment',
  CONFIRM_RESCHEDULE:  'Reschedule it',
};

class BusinessChatService {
  constructor() {
    this.maxTurns = 5; // Summarize after 5 conversation turns
    this.sessionTimeout = 30 * 60; // 30 minutes session timeout
    this.booking = new BookingOrchestratorService();
  }

  /**
   * Handle chat conversation with business context
   * @param {number} businessId - Business ID
   * @param {string} message - User message
   * @param {string} sessionId - Chat session ID (optional)
   * @returns {Promise<Object>} Chat response
   */
  async handleChat(businessId, message, sessionId = null, phoneNumber = null) {
    try {
      // Generate session ID if not provided
      if (!sessionId) {
        sessionId = this.generateSessionId();
      }

      // Load or get cached business context
      const businessContext = await this.getBusinessContext(businessId);
      
      // Get or initialize conversation history
      const conversationHistory = await this.getConversationHistory(sessionId);
      // Persist phone on session for downstream booking lookups
      if (phoneNumber && (!conversationHistory.phoneNumber || conversationHistory.phoneNumber !== phoneNumber)) {
        conversationHistory.phoneNumber = phoneNumber;
      }

      // ── OTP VERIFICATION FLOW ──
      // State: awaitingOtp — user already provided phone, OTP was sent, waiting for code
      if (conversationHistory.awaitingOtp && conversationHistory.pendingIntent) {
        const otpResult = await this.classifyAuthResponse(message, conversationHistory.pendingIntent, 'otp');
        conversationHistory.messages.push({ role: 'user', content: message, timestamp: new Date() });

        if (otpResult.action === 'OTP_PROVIDED') {
          try {
            const validation = await authService.validateLoginOTP(
              conversationHistory.pendingPhone, otpResult.otp, businessId
            );
            // OTP verified — store phone, clean up auth state, resume original intent
            conversationHistory.phoneNumber = conversationHistory.pendingPhone;
            const resumeIntent = conversationHistory.pendingIntent;
            delete conversationHistory.pendingIntent;
            delete conversationHistory.pendingPhone;
            delete conversationHistory.awaitingOtp;

            const priorMessages = conversationHistory.messages.filter(m => m.role === 'user').map(m => m.content);
            const originalRequest = priorMessages.reverse().find(m => m && m.length > 3 && !/^\d+$/.test(m.replace(/\D/g, '')) && !/^\d{4,6}$/.test(m.trim())) || '';

            const resumeResult = await this._resumeAfterAuth(resumeIntent, originalRequest, businessContext, conversationHistory);
            conversationHistory.messages.push({ role: 'assistant', content: resumeResult.response, queryType: resumeResult.queryType, timestamp: new Date() });
            await this.updateConversationHistory(sessionId, conversationHistory);
            const guided = this._splitContentQuestion(resumeResult.response);
            return {
              success: true,
              data: {
                sessionId, response: resumeResult.response, content: guided.content, question: guided.question,
                queryType: resumeResult.queryType,
                businessInfo: { name: businessContext.name, category: businessContext.category_name },
                conversationTurn: Math.ceil(conversationHistory.messages.length / 2),
                maxTurns: this.maxTurns,
                suggestions: this.buildSuggestions(resumeResult.intent, resumeResult.queryType, businessContext, conversationHistory.booking),
                meta: {
                  intent: resumeResult.intent, actionMap: ACTION_MAP[resumeResult.intent] || ACTION_MAP.GENERAL,
                  verified: true,
                  ...(validation?.data?.accessToken ? { accessToken: validation.data.accessToken, refreshToken: validation.data.refreshToken, user: validation.data.user } : {})
                }
              }
            };
          } catch (otpErr) {
            const errMsg = otpErr.message || 'Invalid code';
            const isExpired = errMsg.includes('expired');
            const tooMany = errMsg.includes('Too many');
            let resp;
            if (isExpired) resp = 'That code has expired. Want me to send a new one?';
            else if (tooMany) resp = 'Too many attempts. Let me send you a fresh code.';
            else resp = 'That code doesn\'t seem right. Please check and try again, or say "resend" for a new code.';

            if (isExpired || tooMany) {
              try {
                await authService.generateLoginOTP(conversationHistory.pendingPhone, businessId);
                resp += ' I\'ve sent a new code to your phone.';
              } catch (_) { /* keep original message */ }
            }

            conversationHistory.messages.push({ role: 'assistant', content: resp, timestamp: new Date() });
            await this.updateConversationHistory(sessionId, conversationHistory);
            const guided = this._splitContentQuestion(resp);
            return {
              success: true,
              data: {
                sessionId, response: resp, content: guided.content, question: guided.question,
                queryType: 'auth',
                businessInfo: { name: businessContext.name, category: businessContext.category_name },
                conversationTurn: Math.ceil(conversationHistory.messages.length / 2),
                maxTurns: this.maxTurns,
                suggestions: [{ label: 'Resend code', action: 'RESEND_OTP' }],
                meta: { intent: conversationHistory.pendingIntent, requiresAuth: true, awaitingOtp: true }
              }
            };
          }
        }

        if (otpResult.action === 'RESEND_OTP') {
          try {
            await authService.generateLoginOTP(conversationHistory.pendingPhone, businessId);
            const resp = 'Done! I\'ve sent a new verification code to your phone. Please share it when you receive it.';
            conversationHistory.messages.push({ role: 'assistant', content: resp, timestamp: new Date() });
            await this.updateConversationHistory(sessionId, conversationHistory);
            const guided = this._splitContentQuestion(resp);
            return {
              success: true,
              data: {
                sessionId, response: resp, content: guided.content, question: guided.question,
                queryType: 'auth',
                businessInfo: { name: businessContext.name, category: businessContext.category_name },
                conversationTurn: Math.ceil(conversationHistory.messages.length / 2),
                maxTurns: this.maxTurns,
                suggestions: [],
                meta: { intent: conversationHistory.pendingIntent, requiresAuth: true, awaitingOtp: true }
              }
            };
          } catch (e) {
            const resp = 'Sorry, I couldn\'t resend the code right now. Please try again in a moment.';
            conversationHistory.messages.push({ role: 'assistant', content: resp, timestamp: new Date() });
            await this.updateConversationHistory(sessionId, conversationHistory);
            return { success: true, data: { sessionId, response: resp, content: resp, question: '', queryType: 'auth', businessInfo: { name: businessContext.name, category: businessContext.category_name }, conversationTurn: Math.ceil(conversationHistory.messages.length / 2), maxTurns: this.maxTurns, suggestions: [{ label: 'Try again', action: 'RESEND_OTP' }], meta: { intent: conversationHistory.pendingIntent, requiresAuth: true, awaitingOtp: true } } };
          }
        }

        // OTHER — user changed topic while awaiting OTP; clear auth state
        delete conversationHistory.pendingIntent;
        delete conversationHistory.pendingPhone;
        delete conversationHistory.awaitingOtp;
        await this.updateConversationHistory(sessionId, conversationHistory);
        // Fall through to normal chat flow (message already pushed above via _authMessagePushed)
        conversationHistory._authMessagePushed = true;
      }

      // State: pendingIntent set but no OTP yet — waiting for phone number or login consent
      if (!conversationHistory._authMessagePushed && !conversationHistory.phoneNumber && conversationHistory.pendingIntent && !conversationHistory.awaitingOtp) {
        const authClassification = await this.classifyAuthResponse(message, conversationHistory.pendingIntent, 'phone');
        conversationHistory.messages.push({ role: 'user', content: message, timestamp: new Date() });

        if (authClassification.action === 'PHONE_PROVIDED') {
          // Send OTP to provided phone
          let otpSent = false;
          let otpResp;
          try {
            const otpResult = await authService.generateLoginOTP(authClassification.phone, businessId);
            otpSent = true;
            otpResp = 'I\'ve sent a verification code to your phone. Please share the code so I can verify your identity and continue.';
          } catch (otpErr) {
            if (otpErr.message && otpErr.message.includes('does not have an account')) {
              otpResp = 'It looks like you don\'t have an account yet. Would you like to sign up, or try a different phone number?';
            } else {
              otpResp = 'I couldn\'t send a verification code right now. Please try again or call the salon directly.';
            }
          }

          if (otpSent) {
            conversationHistory.pendingPhone = authClassification.phone;
            conversationHistory.awaitingOtp = true;
          }

          conversationHistory.messages.push({ role: 'assistant', content: otpResp, timestamp: new Date() });
          await this.updateConversationHistory(sessionId, conversationHistory);
          const guided = this._splitContentQuestion(otpResp);
          return {
            success: true,
            data: {
              sessionId, response: otpResp, content: guided.content, question: guided.question,
              queryType: 'auth',
              businessInfo: { name: businessContext.name, category: businessContext.category_name },
              conversationTurn: Math.ceil(conversationHistory.messages.length / 2),
              maxTurns: this.maxTurns,
              suggestions: otpSent ? [] : [{ label: 'Try again', action: 'RETRY' }, { label: 'Sign up', action: 'SIGNUP' }],
              meta: {
                intent: conversationHistory.pendingIntent,
                actionMap: ACTION_MAP[conversationHistory.pendingIntent] || ACTION_MAP.GENERAL,
                requiresAuth: true,
                ...(otpSent ? { awaitingOtp: true, otpSent: true } : { pendingIntent: conversationHistory.pendingIntent })
              }
            }
          };
        }

        if (authClassification.action === 'LOGIN_CONSENT') {
          const intentLabel = conversationHistory.pendingIntent === 'BOOKING' ? 'booking' : conversationHistory.pendingIntent === 'CHECK_IN' ? 'check-in' : 'request';
          const resp = `Great! To verify your identity and continue with your ${intentLabel}, I'll need your phone number.\nWhat's the best number to reach you at?`;
          conversationHistory.messages.push({ role: 'assistant', content: resp, timestamp: new Date() });
          await this.updateConversationHistory(sessionId, conversationHistory);
          const guided = this._splitContentQuestion(resp);
          return {
            success: true,
            data: {
              sessionId, response: resp, content: guided.content, question: guided.question,
              queryType: conversationHistory.pendingIntent === 'BOOKING' ? 'booking' : conversationHistory.pendingIntent === 'CHECK_IN' ? 'checkin' : 'cancellation',
              businessInfo: { name: businessContext.name, category: businessContext.category_name },
              conversationTurn: Math.ceil(conversationHistory.messages.length / 2),
              maxTurns: this.maxTurns,
              suggestions: [],
              meta: {
                intent: conversationHistory.pendingIntent,
                actionMap: ACTION_MAP[conversationHistory.pendingIntent] || ACTION_MAP.GENERAL,
                requiresAuth: true,
                pendingIntent: conversationHistory.pendingIntent,
                awaitingPhone: true
              }
            }
          };
        }

        // OTHER — user changed topic; clear pending intent and fall through
        delete conversationHistory.pendingIntent;
        await this.updateConversationHistory(sessionId, conversationHistory);
        conversationHistory._authMessagePushed = true;
      }

      // Add user message to history (skip if already pushed by auth block above)
      if (!conversationHistory._authMessagePushed) {
        conversationHistory.messages.push({
          role: 'user',
          content: message,
          timestamp: new Date()
        });
      }
      delete conversationHistory._authMessagePushed;

      // Check if we need to summarize (after 5 turns)
      if (conversationHistory.messages.length > this.maxTurns * 2) {
        await this.summarizeConversation(sessionId, conversationHistory);
      }

      // If we have an in-progress booking state, continue it immediately
      if (conversationHistory.booking && conversationHistory.booking.step !== 'done') {
        const cont = await this.handleServiceFirstBooking(businessContext, conversationHistory, message);

        // If the booking flow detected a non-booking intent, break out and re-route
        if (cont.breakOut) {
          conversationHistory.booking = null;
          await this.updateConversationHistory(sessionId, conversationHistory);
          // Re-classify will pick up the new intent in the normal flow below
        } else {
        conversationHistory.messages.push({ role: 'assistant', content: cont.response, queryType: 'booking', timestamp: new Date() });
        await this.updateConversationHistory(sessionId, conversationHistory);
        const guided = this._splitContentQuestion(cont.response);
        return {
          success: true,
          data: {
            sessionId,
            response: cont.response,
            content: guided.content,
            question: guided.question,
            queryType: 'booking',
            businessInfo: { name: businessContext.name, category: businessContext.category_name },
            conversationTurn: Math.ceil(conversationHistory.messages.length / 2),
            maxTurns: this.maxTurns,
            suggestions: this.buildSuggestions('BOOKING', 'booking', businessContext, conversationHistory.booking, { requiresAuth: cont.requiresAuth }),
            meta: {
              intent: 'BOOKING', actionMap: ACTION_MAP.BOOKING,
              ...(cont.requiresAuth ? { requiresAuth: true, pendingIntent: 'BOOKING' } : {})
            }
          }
        };
        }
      }

      // If we have an in-progress check-in state, continue it immediately
      if (conversationHistory.checkin && conversationHistory.checkin.step !== 'done') {
        const cont = await this.handleCheckInFlow(businessContext, conversationHistory, message);
        conversationHistory.messages.push({ role: 'assistant', content: cont.response, queryType: 'checkin', timestamp: new Date() });
        await this.updateConversationHistory(sessionId, conversationHistory);
        const guided = this._splitContentQuestion(cont.response);
        return {
          success: true,
          data: {
            sessionId,
            response: cont.response,
            content: guided.content,
            question: guided.question,
            queryType: 'checkin',
            businessInfo: { name: businessContext.name, category: businessContext.category_name },
            conversationTurn: Math.ceil(conversationHistory.messages.length / 2),
            maxTurns: this.maxTurns,
            suggestions: this.buildSuggestions('CHECK_IN', 'checkin', businessContext),
            meta: { intent: 'CHECK_IN', actionMap: ACTION_MAP.CHECK_IN }
          }
        };
      }

      // If we have an in-progress cancellation state, continue it immediately
      if (conversationHistory.cancellation && conversationHistory.cancellation.step !== 'done') {
        const cont = await this.handleCancellationFlow(businessContext, conversationHistory, message);
        conversationHistory.messages.push({ role: 'assistant', content: cont.response, queryType: 'cancellation', timestamp: new Date() });
        await this.updateConversationHistory(sessionId, conversationHistory);
        const guided = this._splitContentQuestion(cont.response);
        return {
          success: true,
          data: {
            sessionId,
            response: cont.response,
            content: guided.content,
            question: guided.question,
            queryType: 'cancellation',
            businessInfo: { name: businessContext.name, category: businessContext.category_name },
            conversationTurn: Math.ceil(conversationHistory.messages.length / 2),
            maxTurns: this.maxTurns,
            suggestions: this.buildSuggestions('CANCELLATION', 'cancellation', businessContext, conversationHistory.cancellation),
            meta: { intent: 'CANCELLATION', actionMap: ACTION_MAP.CANCELLATION }
          }
        };
      }

      // Single LLM intent classification (replaces regex + separate cancellation LLM)
      const intentResult = await this.classifyIntent(message, conversationHistory, businessContext);
      const intent = intentResult.intent;

      let queryType = 'general';
      let aiResponse;

      if (intent === 'CHECK_IN') {
        const checkIn = await this.handleCheckInRequest(businessContext, conversationHistory, message);
        conversationHistory.messages.push({ role: 'assistant', content: checkIn.response, queryType: 'checkin', timestamp: new Date() });
        await this.updateConversationHistory(sessionId, conversationHistory);
        const guided = this._splitContentQuestion(checkIn.response);
        return {
          success: true,
          data: {
            sessionId,
            response: checkIn.response,
            content: guided.content,
            question: guided.question,
            queryType: 'checkin',
            businessInfo: { name: businessContext.name, category: businessContext.category_name },
            conversationTurn: Math.ceil(conversationHistory.messages.length / 2),
            maxTurns: this.maxTurns,
            suggestions: this.buildSuggestions('CHECK_IN', 'checkin', businessContext, null, { requiresAuth: checkIn.requiresAuth }),
            meta: {
              intent: 'CHECK_IN', actionMap: ACTION_MAP.CHECK_IN,
              ...(checkIn.requiresAuth ? { requiresAuth: true, pendingIntent: 'CHECK_IN' } : {})
            }
          }
        };
      } else if (intent === 'APPOINTMENT_STATUS') {
        const status = await this.handleAppointmentStatusRequest(businessContext, conversationHistory, message);
        conversationHistory.messages.push({ role: 'assistant', content: status.response, queryType: 'appointment_status', timestamp: new Date() });
        await this.updateConversationHistory(sessionId, conversationHistory);
        const guided = this._splitContentQuestion(status.response);
        return {
          success: true,
          data: {
            sessionId,
            response: status.response,
            content: guided.content,
            question: guided.question,
            queryType: 'appointment_status',
            businessInfo: { name: businessContext.name, category: businessContext.category_name },
            conversationTurn: Math.ceil(conversationHistory.messages.length / 2),
            maxTurns: this.maxTurns,
            suggestions: this.buildSuggestions('APPOINTMENT_STATUS', 'appointment_status', businessContext, null, { requiresAuth: status.requiresAuth }),
            meta: {
              intent: 'APPOINTMENT_STATUS', actionMap: ACTION_MAP.APPOINTMENT_STATUS,
              ...(status.requiresAuth ? { requiresAuth: true, pendingIntent: 'APPOINTMENT_STATUS' } : {})
            }
          }
        };
      } else if (intent === 'RESCHEDULE') {
        const reschedule = await this.handleRescheduleRequest(businessContext, conversationHistory, message);
        conversationHistory.messages.push({ role: 'assistant', content: reschedule.response, queryType: 'reschedule', timestamp: new Date() });
        await this.updateConversationHistory(sessionId, conversationHistory);
        const guided = this._splitContentQuestion(reschedule.response);
        return {
          success: true,
          data: {
            sessionId,
            response: reschedule.response,
            content: guided.content,
            question: guided.question,
            queryType: 'reschedule',
            businessInfo: { name: businessContext.name, category: businessContext.category_name },
            conversationTurn: Math.ceil(conversationHistory.messages.length / 2),
            maxTurns: this.maxTurns,
            suggestions: this.buildSuggestions('RESCHEDULE', 'reschedule', businessContext, null, { requiresAuth: reschedule.requiresAuth }),
            meta: {
              intent: 'RESCHEDULE', actionMap: ACTION_MAP.RESCHEDULE,
              ...(reschedule.requiresAuth ? { requiresAuth: true, pendingIntent: 'RESCHEDULE' } : {})
            }
          }
        };
      } else if (intent === 'CANCELLATION') {
        const cancel = await this.handleCancellationRequest(businessContext, conversationHistory, message, intentResult);
        aiResponse = { response: cancel.response };
        queryType = 'cancellation';
      } else if (intent === 'BOOKING') {
        aiResponse = await this.handleServiceFirstBooking(businessContext, conversationHistory, message);
        queryType = 'booking';
      } else if (['SERVICES', 'HOURS', 'COMBOS', 'PROMOTIONS', 'GIFT_CARDS', 'LOCATION'].includes(intent)) {
        const functionPlan = await this.analyzeFunctionsToCall(businessContext, conversationHistory, message);
        if (functionPlan && Array.isArray(functionPlan.functions) && functionPlan.functions.length > 0) {
          const functionResults = await this.executeSelectedFunctions(businessContext, functionPlan.functions);
          aiResponse = await this.composeResponseFromFunctions(businessContext, conversationHistory, message, functionResults, !!functionPlan.need_booking_instructions);
          const fnNames = functionPlan.functions.map(f => f.name);
          if (fnNames.includes('get_operating_hours')) queryType = 'business_info';
          else if (fnNames.includes('get_combo_services')) queryType = 'combos';
          else if (fnNames.includes('get_services')) queryType = 'services';
          else if (fnNames.includes('get_technicians')) queryType = 'booking';
          else queryType = intent.toLowerCase();
        } else {
          queryType = intent.toLowerCase();
          aiResponse = await this.generateContextualResponse(businessContext, conversationHistory, message, queryType);
        }
      } else {
        const functionPlan = await this.analyzeFunctionsToCall(businessContext, conversationHistory, message);
        if (functionPlan && Array.isArray(functionPlan.functions) && functionPlan.functions.length > 0) {
          const functionResults = await this.executeSelectedFunctions(businessContext, functionPlan.functions);
          aiResponse = await this.composeResponseFromFunctions(businessContext, conversationHistory, message, functionResults, !!functionPlan.need_booking_instructions);
          const fnNames = functionPlan.functions.map(f => f.name);
          if (fnNames.includes('get_operating_hours')) queryType = 'business_info';
          else if (fnNames.includes('get_combo_services')) queryType = 'combos';
          else if (fnNames.includes('get_services')) queryType = 'services';
          else if (fnNames.includes('get_technicians')) queryType = 'booking';
        } else {
          queryType = 'general';
          aiResponse = await this.generateContextualResponse(businessContext, conversationHistory, message, queryType);
        }
      }

      // Format into guided content + question
      const guided = await this.formatGuidedResponse(aiResponse.response, queryType, businessContext, conversationHistory);

      conversationHistory.messages.push({
        role: 'assistant',
        content: guided.response,
        queryType: queryType,
        timestamp: new Date()
      });

      await this.updateConversationHistory(sessionId, conversationHistory);

      return {
        success: true,
        data: {
          sessionId: sessionId,
          response: guided.response,
          content: guided.content,
          question: guided.question,
          queryType: queryType,
          businessInfo: {
            name: businessContext.name,
            category: businessContext.category_name
          },
          conversationTurn: Math.ceil(conversationHistory.messages.length / 2),
          maxTurns: this.maxTurns,
          suggestions: this.buildSuggestions(intent, queryType, businessContext, conversationHistory.booking, { requiresAuth: aiResponse?.requiresAuth }),
          meta: {
            intent,
            actionMap: ACTION_MAP[intent] || ACTION_MAP.GENERAL,
            ...(aiResponse?.requiresAuth ? { requiresAuth: true, pendingIntent: aiResponse.pendingIntent } : {})
          }
        }
      };

    } catch (error) {
      console.error('Error in business chat:', error);
      throw error;
    }
  }

  async handleCheckInRequest(business, history, message) {
    // Require phone number on session to locate user's appointments
    const sessionPhone = history.phoneNumber || null;
    if (!sessionPhone) {
      history.pendingIntent = 'CHECK_IN';
      return { response: 'To check you in, please log in or provide the phone number on your appointment.', requiresAuth: true, pendingIntent: 'CHECK_IN' };
    }

    // Find eligible appointments within ±120 minutes in business timezone (today)
    let candidates = [];
    try {
      candidates = await aiCheckInService.findEligibleAppointmentsByPhone(sessionPhone, business.id, 120);
    } catch (e) {
      return { response: 'Sorry, I ran into an issue checking your appointment. Please try again in a moment.' };
    }

    if (!Array.isArray(candidates) || candidates.length === 0) {
      return { response: 'I couldn’t find an appointment within the last or next 2 hours. If we might’ve missed it, reply with the time (e.g., “today 3:30 pm”).' };
    }

    if (candidates.length === 1) {
      // Perform check-in immediately
      const apt = candidates[0];
      const result = await aiCheckInService.checkInAppointment(apt.id, { source: 'chatbot', phoneNumber: sessionPhone });
      if (result?.alreadyCheckedIn) {
        return { response: 'You’re all set! We’ve notified your stylist that you’ve arrived.' };
      }
      const name = result?.customerName || 'there';
      const service = result?.serviceName || 'appointment';
      return { response: `Welcome back, ${name}! We’ve checked you in for your ${service}. Please take a seat — your technician will be with you shortly.` };
    }

    // Multiple candidates: ask user to choose
    const lines = candidates.slice(0, 5).map((a, idx) => {
      const primaryService = a?.participants?.[0]?.services?.[0]?.service?.name || 'Service';
      const time = (a?.start_time || '').slice(0, 5);
      return `${idx + 1}. ${primaryService} at ${time} (#${a.id})`;
    });

    history.checkin = {
      step: 'awaiting_selection',
      candidates: candidates.map(a => a.id),
      createdAt: Date.now()
    };

    return { response: `I found multiple appointments today. Which one should I check you in for?\n${lines.join('\n')}\nPlease reply with the number.` };
  }

  async handleCheckInFlow(business, history, message) {
    const state = history.checkin || { step: 'done' };
    if (state.step === 'awaiting_selection') {
      const maxOpts = state.candidates?.length || 0;
      const sel = await this.extractSelectionFromMessage(message, maxOpts);
      if (!sel) {
        return { response: 'Please reply with the number of the appointment to check in.' };
      }
      const idx = sel - 1;
      if (idx < 0 || idx >= maxOpts) {
        return { response: 'That selection is out of range. Please choose a valid number from the list.' };
      }
      const appointmentId = state.candidates[idx];
      const result = await aiCheckInService.checkInAppointment(appointmentId, { source: 'chatbot' });
      history.checkin = { step: 'done', completedAt: Date.now() };
      if (result?.alreadyCheckedIn) {
        return { response: 'You’re all set! We’ve notified your stylist that you’ve arrived.' };
      }
      const name = result?.customerName || 'there';
      const service = result?.serviceName || 'appointment';
      return { response: `Welcome back, ${name}! We’ve checked you in for your ${service}. Please take a seat — your technician will be with you shortly.` };
    }
    return { response: 'How can I help you today?' };
  }

  /**
   * Handle appointment status check — read-only lookup, no mutations
   */
  async handleAppointmentStatusRequest(business, history, message) {
    const sessionPhone = history.phoneNumber || null;
    if (!sessionPhone) {
      history.pendingIntent = 'APPOINTMENT_STATUS';
      return { response: 'To check on your appointment, I need to verify your identity. Please log in or provide your phone number.', requiresAuth: true, pendingIntent: 'APPOINTMENT_STATUS' };
    }

    let upcoming = [];
    try {
      upcoming = await appointmentManagement.findAppointmentsByPhone(sessionPhone, business.id, { lookbackDays: 1, lookaheadDays: 180 });
    } catch (_) {}

    if (!Array.isArray(upcoming) || upcoming.length === 0) {
      return { response: 'I couldn\'t find any upcoming appointments for your number. Would you like to book a new appointment?' };
    }

    if (upcoming.length === 1) {
      const summary = appointmentManagement.getAppointmentSummary(upcoming[0]);
      return { response: `Here's your upcoming appointment:\n${summary}\n\nWould you like to reschedule, cancel, or is there anything else I can help with?` };
    }

    const lines = upcoming.slice(0, 5).map((a, idx) => {
      const summary = appointmentManagement.getAppointmentSummary(a);
      return `${idx + 1}. ${summary}`;
    });
    return { response: `Here are your upcoming appointments:\n${lines.join('\n')}\n\nWould you like to reschedule or cancel any of these, or is there anything else I can help with?` };
  }

  /**
   * Handle reschedule request — lookup + suggest reschedule options
   */
  async handleRescheduleRequest(business, history, message) {
    const sessionPhone = history.phoneNumber || null;
    if (!sessionPhone) {
      history.pendingIntent = 'RESCHEDULE';
      return { response: 'To reschedule your appointment, I need to verify your identity. Please log in or provide your phone number.', requiresAuth: true, pendingIntent: 'RESCHEDULE' };
    }

    let upcoming = [];
    try {
      upcoming = await appointmentManagement.findAppointmentsByPhone(sessionPhone, business.id, { lookbackDays: 1, lookaheadDays: 180 });
    } catch (_) {}

    if (!Array.isArray(upcoming) || upcoming.length === 0) {
      return { response: 'I couldn\'t find any upcoming appointments to reschedule. Would you like to book a new appointment instead?' };
    }

    const appUrl = process.env.PUBLIC_APP_URL || process.env.APP_URL || null;
    const myBookingsUrl = appUrl ? `${appUrl.replace(/\/$/, '')}/my-bookings` : null;
    const manageHint = myBookingsUrl
      ? `You can reschedule directly at My Bookings (${myBookingsUrl}), or I can cancel the current one and help you book a new time.`
      : 'I can cancel the current appointment and help you book a new time slot if you\'d like.';

    if (upcoming.length === 1) {
      const summary = appointmentManagement.getAppointmentSummary(upcoming[0]);
      return { response: `Here's your current appointment:\n${summary}\n\n${manageHint}\n\nWhat would you prefer?` };
    }

    const lines = upcoming.slice(0, 5).map((a, idx) => {
      const summary = appointmentManagement.getAppointmentSummary(a);
      return `${idx + 1}. ${summary}`;
    });
    return { response: `Here are your upcoming appointments:\n${lines.join('\n')}\n\n${manageHint}\n\nWhich appointment would you like to reschedule?` };
  }

  async handleServiceFirstBooking(business, history, message) {
    const firstName = (name) => (name || '').split(/\s+/)[0] || name || '';
    // Minimal conversational state machine: ensure services first; then tech/time branching
    const sessionPhone = history.phoneNumber || null;
    const baseUrl = process.env.PUBLIC_BASE_URL || process.env.BASE_URL || 'https://salon-admin-api.vietlist.com';
    const state = history.booking || { step: 'services', services: [], technicianId: null, date: null, time: null };

    if (!sessionPhone) {
      history.pendingIntent = 'BOOKING';
      return { response: 'To book an appointment, I just need to verify your identity. Please log in or provide your phone number.', requiresAuth: true, pendingIntent: 'BOOKING' };
    }

    const lower = message.toLowerCase();
    const nat = await this.parseNaturalDateTime(message, business.id, history);

    if (state.step === 'services') {
      const NON_SVC = /^(technician\s*tip|tip|gratuity|deposit|cancel(lation)?\s*fee|no\s*show|misc|test)$/i;
      const realServices = (business.services || []).filter(s => s.name && !NON_SVC.test(s.name.trim()));

      // Walk-in: if user replies with a number, map to the walk-in menu order
      let picked = null;
      const walkinServices = history.walkinContext?.availableServices;
      if (walkinServices?.length && /^\d+$/.test(message.trim())) {
        const idx = parseInt(message.trim()) - 1;
        if (idx >= 0 && idx < walkinServices.length) {
          const walkinPick = walkinServices[idx];
          picked = realServices.find(s => s.id === walkinPick.id) || null;
        }
      }

      if (!picked) {
        const lastBookedService = this._getLastBookedServiceName(history);
        picked = await this._llmExtractService(message, realServices, lastBookedService);
      }

      if (!picked) {
        const uniqueServiceNames = [];
        for (const svc of realServices) {
          const nm = (svc?.name || '').trim();
          if (nm && !uniqueServiceNames.includes(nm)) uniqueServiceNames.push(nm);
          if (uniqueServiceNames.length >= 10) break;
        }
        const more = Math.max(0, realServices.length - uniqueServiceNames.length);
        const list = uniqueServiceNames.join(', ');
        const suffix = more > 0 ? ` (+${more} more)` : '';
        const prompt = uniqueServiceNames.length
          ? `Which service would you like to book? For example: ${list}${suffix}.`
          : 'Which service would you like to book?';
        return { response: prompt };
      }

      state.services = [{ id: picked.id, name: picked.name, duration: picked.duration || 0, amount: picked.amount || 0 }];
      state.totalDuration = state.services.reduce((sum, s) => sum + (s.duration || 0), 0);

      // Walk-in auto-assignment: skip branch, auto-pick technician + NOW slot
      if (history.walkinContext?.isWalkin) {
        const tz = await TimezoneService.getBusinessTimezone(business.id);
        const bizNow = new Date(new Date().toLocaleString('en-US', { timeZone: tz }));
        const todayStr = `${bizNow.getFullYear()}-${String(bizNow.getMonth() + 1).padStart(2, '0')}-${String(bizNow.getDate()).padStart(2, '0')}`;
        const roundedMins = Math.ceil(bizNow.getMinutes() / 15) * 15;
        const startDate = new Date(bizNow);
        startDate.setMinutes(roundedMins, 0, 0);
        const nowTime = `${String(startDate.getHours()).padStart(2, '0')}:${String(startDate.getMinutes()).padStart(2, '0')}`;
        const duration = state.totalDuration || 60;
        const endMins = startDate.getHours() * 60 + startDate.getMinutes() + duration;
        const endTime = `${String(Math.floor(endMins / 60)).padStart(2, '0')}:${String(endMins % 60).padStart(2, '0')}`;
        const todayUTC = new Date(`${todayStr}T00:00:00.000Z`);

        let assignedTech = null;

        // Try chia turn first (rotation-based assignment)
        try {
          const chiaTurnEngine = require('../../../services/chiaTurnEngine');
          const isChia = await chiaTurnEngine.isChiaTurnEnabled(business.id);
          if (isChia) {
            const result = await chiaTurnEngine.assignNext(business.id, picked.id, todayUTC, {
              startTime: nowTime + ':00',
              endTime: endTime + ':00'
            });
            if (result.success && result.technicianId) {
              assignedTech = { id: result.technicianId, name: firstName(result.technician?.full_name) || 'your technician' };
            }
          }
        } catch (e) {
          console.error('[WalkinAutoAssign] Chia turn error:', e.message);
        }

        // Fallback: find first available active technician for this service
        if (!assignedTech) {
          const userAvailabilityService = require('../../../user/services/availability.service');
          const activeTechs = (business.technicians || []).filter(t =>
            t.status === 'active' && t.allow_online_booking !== false
          );
          console.log(`[WalkinAutoAssign] todayStr=${todayStr}, nowTime=${nowTime}, duration=${duration}, activeTechs=${activeTechs.length} (${activeTechs.map(t => t.id + ':' + t.full_name).join(',')})`);
          for (const tech of activeTechs) {
            try {
              const free = await userAvailabilityService.isTechnicianAvailableAtTime(business.id, tech.id, todayStr, nowTime, duration);
              console.log(`[WalkinAutoAssign] Tech ${tech.id} (${tech.full_name}): ${free ? 'FREE' : 'BUSY'}`);
              if (free) {
                assignedTech = { id: tech.id, name: firstName(tech.full_name) || 'your technician' };
                break;
              }
            } catch (availErr) {
              console.error(`[WalkinAutoAssign] Error checking tech ${tech.id}:`, availErr.message);
            }
          }
        }

        if (assignedTech) {
          state.technicianId = assignedTech.id;
          state.date = todayStr;
          state.time = nowTime;
          state.step = 'confirm';
          history.booking = state;
          const pretty = await this.formatDisplayDateTime(business.id, todayStr, nowTime + ':00');
          return { response: `${picked.name} with ${assignedTech.name}, ${pretty}. Shall I book it for you?` };
        }

        // No technician available right now — let user pick manually
        state.step = 'branch';
        history.booking = state;
        const techNames = (business.technicians || [])
          .filter(t => t.status === 'active' && t.allow_online_booking !== false && t.full_name)
          .map(t => firstName(t.full_name));
        const techList = techNames.length ? ` Available technicians: ${techNames.join(', ')}.` : '';
        return { response: `No technician is free right now for ${picked.name}.${techList} Would you like to pick one, or choose a time?` };
      }

      state.step = 'branch';
      history.booking = state;
      return { response: 'Thank you. Would you like to choose a technician, a time, or both?' };
    }

    if (state.step === 'branch') {
      const serviceIds = state.services.map(s => s.id);
      const isWalkin = !!(history.walkinContext?.isWalkin);
      let openDays = await this.booking.computeNextOpenDays(business.id, 7, null, { baseUrl, serviceIds });
      let walkinTodayStr = null;
      if (isWalkin) {
        const tz = await TimezoneService.getBusinessTimezone(business.id);
        const bizNow = new Date(new Date().toLocaleString('en-US', { timeZone: tz }));
        walkinTodayStr = `${bizNow.getFullYear()}-${String(bizNow.getMonth() + 1).padStart(2, '0')}-${String(bizNow.getDate()).padStart(2, '0')}`;
        openDays = openDays.filter(d => d === walkinTodayStr);
      }
      const branchIntent = await this.classifyBookingStepIntent(message, 'branch', { technicians: business.technicians });
      const mentionedTechId = branchIntent.technician_id || null;

      if (mentionedTechId && !nat?.date) {
        // Technician-first
        if (isWalkin) {
          // Walk-in: book for NOW with the chosen technician, ignore closing hours
          const tz = await TimezoneService.getBusinessTimezone(business.id);
          const bizNow = new Date(new Date().toLocaleString('en-US', { timeZone: tz }));
          const todayStr = walkinTodayStr;
          const mins = bizNow.getMinutes();
          const roundedMins = Math.ceil(mins / 15) * 15;
          const startDate = new Date(bizNow);
          startDate.setMinutes(roundedMins, 0, 0);
          const nowTime = `${String(startDate.getHours()).padStart(2, '0')}:${String(startDate.getMinutes()).padStart(2, '0')}`;
          const duration = state.totalDuration || 60;
          const userAvailabilityService = require('../../../user/services/availability.service');
          const techFree = await userAvailabilityService.isTechnicianAvailableAtTime(business.id, mentionedTechId, todayStr, nowTime, duration);
          if (techFree) {
            state.technicianId = mentionedTechId;
            state.date = todayStr;
            state.time = nowTime;
            state.step = 'confirm';
            history.booking = state;
            const tech = (business.technicians || []).find(t => t.id === mentionedTechId);
            const pretty = await this.formatDisplayDateTime(business.id, todayStr, nowTime + ':00');
            const withTech = tech?.full_name ? ` with ${firstName(tech.full_name)}` : '';
            return { response: `Got it — I'll get you in for ${state.services[0].name}${withTech} at ${pretty}. Want me to lock that in?` };
          }
          // Technician busy right now — try next 15-min increments today
          for (let offset = 15; offset <= 180; offset += 15) {
            const tryDate = new Date(startDate.getTime() + offset * 60000);
            const tryTime = `${String(tryDate.getHours()).padStart(2, '0')}:${String(tryDate.getMinutes()).padStart(2, '0')}`;
            const canDo = await userAvailabilityService.isTechnicianAvailableAtTime(business.id, mentionedTechId, todayStr, tryTime, duration);
            if (canDo) {
              state.technicianId = mentionedTechId;
              state.date = todayStr;
              state.time = tryTime;
              state.step = 'confirm';
              history.booking = state;
              const tech = (business.technicians || []).find(t => t.id === mentionedTechId);
              const pretty = await this.formatDisplayDateTime(business.id, todayStr, tryTime + ':00');
              const withTech = tech?.full_name ? ` with ${firstName(tech.full_name)}` : '';
              return { response: `${firstName(tech?.full_name) || 'That technician'} is with a client right now. Earliest today is ${pretty}. Want me to book ${state.services[0].name}${withTech} then?` };
            }
          }
          const techName = firstName((business.technicians || []).find(t => t.id === mentionedTechId)?.full_name) || 'that technician';
          return { response: `Sorry, ${techName} is fully booked for the rest of today. Would you like to try a different technician?` };
        }
        const slots = baseUrl ? await this.booking.fetchTechnicianFirstAvailability(baseUrl, business.id, serviceIds, mentionedTechId, openDays) : [];
        if (slots.length) {
          const top = slots[0];
          state.technicianId = mentionedTechId;
          state.date = top.date;
          state.time = top.startTime;
          state.step = 'confirm';
          history.booking = state;
          const tech = (business.technicians || []).find(t => t.id === mentionedTechId);
          const pretty = await this.formatDisplayDateTime(business.id, state.date, state.time);
          const withTech = tech?.full_name ? ` with ${firstName(tech.full_name)}` : '';
          return { response: `Got it — earliest I can get you in for ${state.services[0].name}${withTech} is ${pretty}. Want me to lock that in?` };
        }
        return { response: 'No available slots found in the next 7 working days. Would you like to try a different technician or date?' };
      }
      if (!mentionedTechId && nat?.date) {
        // Date-first
        const date = nat.date;
        if (isWalkin && !openDays.includes(date)) {
          return { response: 'Since you\'re here as a walk-in, we can only book for today. What time would you like?' };
        }
        if (!openDays.includes(date)) {
          const prettyDays = await Promise.all(openDays.map(async d => {
            const p = await this.formatDisplayDateTime(business.id, d, '12:00:00');
            return p.replace(/,\s*\d{1,2}:\d{2}\s*(AM|PM)$/i, '').trim();
          }));
          return { response: `Please choose a date within the next 7 working days: ${prettyDays.join(', ')}` };
        }
        if (!nat?.time) {
          state.date = date;
          history.booking = state;
          if (isWalkin) {
            return { response: `What time would you like today?` };
          }
          const prettyDate = await this.formatDisplayDateTime(business.id, date, '12:00:00');
          const dateOnly = prettyDate.replace(/,\s*\d{1,2}:\d{2}\s*(AM|PM)$/i, '').trim();
          return { response: `Got it. What time would you like on ${dateOnly}?` };
        }

        // Walk-in with date + time: bypass availability API, use direct conflict check
        if (isWalkin) {
          const userAvailabilityService = require('../../../user/services/availability.service');
          const tz = await TimezoneService.getBusinessTimezone(business.id);
          const bizNow = new Date(new Date().toLocaleString('en-US', { timeZone: tz }));
          const duration = state.totalDuration || 60;
          const requestedTime = nat.time.slice(0, 5);
          const [rH, rM] = requestedTime.split(':').map(Number);
          const requestedMins = rH * 60 + rM;
          const nowMins = bizNow.getHours() * 60 + bizNow.getMinutes();

          let startTime = requestedTime;
          let isPast = false;
          if (requestedMins < nowMins) {
            isPast = true;
            const roundedMins = Math.ceil(bizNow.getMinutes() / 15) * 15;
            const sd = new Date(bizNow); sd.setMinutes(roundedMins, 0, 0);
            startTime = `${String(sd.getHours()).padStart(2, '0')}:${String(sd.getMinutes()).padStart(2, '0')}`;
          }

          const activeTechs = (business.technicians || []).filter(t =>
            t.status === 'active' && t.allow_online_booking !== false
          );
          for (let attempt = 0; attempt < 12; attempt++) {
            const [aH, aM] = startTime.split(':').map(Number);
            const tryMins = aH * 60 + aM + attempt * 15;
            const tryTime = `${String(Math.floor(tryMins / 60)).padStart(2, '0')}:${String(tryMins % 60).padStart(2, '0')}`;
            for (const tech of activeTechs) {
              const free = await userAvailabilityService.isTechnicianAvailableAtTime(business.id, tech.id, date, tryTime, duration);
              if (free) {
                state.technicianId = tech.id;
                state.date = date;
                state.time = tryTime;
                state.step = 'confirm';
                history.booking = state;
                const pretty = await this.formatDisplayDateTime(business.id, date, tryTime + ':00');
                const withTech2 = tech.full_name ? ` with ${firstName(tech.full_name)}` : '';
                if (isPast || tryTime !== requestedTime) {
                  const reason = isPast ? `That time has already passed` : `That time is taken`;
                  return { response: `${reason}, but I can get you in${withTech2} at ${pretty} for ${state.services[0].name}. Want me to book that?` };
                }
                return { response: `${state.services[0].name}${withTech2}, ${pretty}. Shall I book it for you?` };
              }
            }
          }
          history.booking = state;
          return { response: `No technician is available for the rest of today. Would you like to try a different service?` };
        }

        let slots = baseUrl ? await this.booking.fetchTimeFirstAvailability(baseUrl, business.id, serviceIds, date) : [];
        if (slots.length) {
          const targetTime = nat?.time || null;
          const isBookable = (tech) => {
            if (!tech) return true;
            const online = tech.allow_online_booking !== false && tech.allowOnlineBooking !== false;
            const active = !tech.status || tech.status === 'active';
            const visible = tech.display_on_website !== false && tech.displayOnWebsite !== false;
            return online && active && visible;
          };
          const pickFirstBookable = (list) => {
            for (const s of list) {
              const t = (business.technicians || []).find(t => t.id === s.technicianId);
              if (isBookable(t)) return s;
            }
            return list[0];
          };
          let top = pickFirstBookable(slots);
          if (targetTime) {
            const toMin = (t) => { const [H, M] = t.split(':').map(Number); return H * 60 + M; };
            const tgt = toMin(targetTime.slice(0,5));
            top = slots.reduce((best, s) => {
              const diff = Math.abs(toMin(s.startTime) - tgt);
              const bestDiff = Math.abs(toMin(best.startTime) - tgt);
              return diff < bestDiff ? s : best;
            }, top);
          }
          state.technicianId = top.technicianId;
          state.date = top.date;
          state.time = top.startTime;
          state.step = 'confirm';
          history.booking = state;
          const tech = (business.technicians || []).find(t => t.id === top.technicianId);
          const pretty = await this.formatDisplayDateTime(business.id, top.date, top.startTime);
          const withTech2 = tech?.full_name ? ` with ${firstName(tech.full_name)}` : '';
          if (targetTime && top.startTime.slice(0,5) !== targetTime.slice(0,5)) {
            const requestedPretty = await this.formatDisplayDateTime(business.id, date, targetTime);
            return { response: `${requestedPretty} isn't open, but I can get you in${withTech2} at ${pretty} for ${state.services[0].name}. Want me to book that, or try a different time?` };
          }
          return { response: `${state.services[0].name}${withTech2}, ${pretty}. Shall I book it for you?` };
        }
        // If no same-day recs, try next 7 open days immediately
        for (const d of openDays) {
          const daySlots = await this.booking.fetchTimeFirstAvailability(baseUrl, business.id, serviceIds, d);
          if (daySlots && daySlots.length) {
            const isBookable = (tech) => {
              if (!tech) return true;
              const online = tech.allow_online_booking !== false && tech.allowOnlineBooking !== false;
              const active = !tech.status || tech.status === 'active';
              const visible = tech.display_on_website !== false && tech.displayOnWebsite !== false;
              return online && active && visible;
            };
            let top = daySlots[0];
            for (const s of daySlots) {
              const t = (business.technicians || []).find(t => t.id === s.technicianId);
              if (isBookable(t)) { top = s; break; }
            }
            state.technicianId = top.technicianId;
            state.date = top.date;
            state.time = top.startTime;
            state.step = 'confirm';
            history.booking = state;
            const tech = (business.technicians || []).find(t => t.id === top.technicianId);
            const pretty = await this.formatDisplayDateTime(business.id, top.date, top.startTime);
            const withTech3 = tech?.full_name ? ` with ${firstName(tech.full_name)}` : '';
            return { response: `That time's taken, but the next opening${withTech3} is ${pretty} for ${state.services[0].name}. Want me to grab that spot?` };
          }
        }
        const phone1 = business.phone_number || business.phoneNumber || null;
        const callUs1 = phone1 ? ` You can also call us at ${phone1} to check availability.` : '';
        history.booking = null;
        return { response: `No open slots found in the next 7 days for ${state.services[0]?.name || 'this service'}.${callUs1} Would you like to try a different service or ask about something else?` };
      }
      // Handle generic confirmations or requests for time suggestions
      if (!mentionedTechId && nat?.time && !nat?.date) {
        if (isWalkin && !state.date) {
          state.date = walkinTodayStr;
          history.booking = state;
        }
        if (state.date) {
          const date = state.date;

          // Walk-in: bypass availability API (it enforces business hours). Use direct conflict check.
          if (isWalkin) {
            const userAvailabilityService = require('../../../user/services/availability.service');
            const tz = await TimezoneService.getBusinessTimezone(business.id);
            const bizNow = new Date(new Date().toLocaleString('en-US', { timeZone: tz }));
            const duration = state.totalDuration || 60;
            const requestedTime = nat.time.slice(0, 5);
            const [rH, rM] = requestedTime.split(':').map(Number);
            const requestedMins = rH * 60 + rM;
            const nowMins = bizNow.getHours() * 60 + bizNow.getMinutes();

            let startTime = requestedTime;
            let isPast = false;
            if (requestedMins < nowMins) {
              isPast = true;
              const roundedMins = Math.ceil(bizNow.getMinutes() / 15) * 15;
              const sd = new Date(bizNow); sd.setMinutes(roundedMins, 0, 0);
              startTime = `${String(sd.getHours()).padStart(2, '0')}:${String(sd.getMinutes()).padStart(2, '0')}`;
            }

            const activeTechs = (business.technicians || []).filter(t =>
              t.status === 'active' && t.allow_online_booking !== false
            );
            for (let attempt = 0; attempt < 12; attempt++) {
              const [aH, aM] = startTime.split(':').map(Number);
              const tryMins = aH * 60 + aM + attempt * 15;
              const tryTime = `${String(Math.floor(tryMins / 60)).padStart(2, '0')}:${String(tryMins % 60).padStart(2, '0')}`;
              for (const tech of activeTechs) {
                const free = await userAvailabilityService.isTechnicianAvailableAtTime(business.id, tech.id, date, tryTime, duration);
                if (free) {
                  state.technicianId = tech.id;
                  state.date = date;
                  state.time = tryTime;
                  state.step = 'confirm';
                  history.booking = state;
                  const pretty = await this.formatDisplayDateTime(business.id, date, tryTime + ':00');
                  const withTech = tech.full_name ? ` with ${firstName(tech.full_name)}` : '';
                  if (isPast || tryTime !== requestedTime) {
                    const reason = isPast ? `${nat.time.slice(0,5).replace(/^0/, '')} PM has already passed` : `That time is taken`;
                    return { response: `${reason}, but I can get you in${withTech} at ${pretty} for ${state.services[0].name}. Want me to book that?` };
                  }
                  return { response: `${state.services[0].name}${withTech}, ${pretty}. Shall I book it for you?` };
                }
              }
            }
            history.booking = state;
            const techNames = activeTechs.map(t => firstName(t.full_name)).filter(Boolean).join(', ');
            return { response: `No technician is available for the rest of today. Would you like to try a different service?` };
          }

          // Non-walk-in: use availability API
          let slots = baseUrl ? await this.booking.fetchTimeFirstAvailability(baseUrl, business.id, serviceIds, date) : [];
          if (slots.length) {
            const targetTime = nat.time;
            const isBookable = (tech) => {
              if (!tech) return true;
              const online = tech.allow_online_booking !== false && tech.allowOnlineBooking !== false;
              const active = !tech.status || tech.status === 'active';
              const visible = tech.display_on_website !== false && tech.displayOnWebsite !== false;
              return online && active && visible;
            };
            const pickFirstBookable = (list) => {
              for (const s of list) {
                const t = (business.technicians || []).find(t => t.id === s.technicianId);
                if (isBookable(t)) return s;
              }
              return list[0];
            };
            let top = pickFirstBookable(slots);
            if (targetTime) {
              const toMin = (t) => { const [H, M] = t.split(':').map(Number); return H * 60 + M; };
              const tgt = toMin(targetTime.slice(0,5));
              top = slots.reduce((best, s) => {
                const diff = Math.abs(toMin(s.startTime) - tgt);
                const bestDiff = Math.abs(toMin(best.startTime) - tgt);
                return diff < bestDiff ? s : best;
              }, top);
            }
            state.technicianId = top.technicianId;
            state.date = top.date;
            state.time = top.startTime;
            state.step = 'confirm';
            history.booking = state;
            const tech = (business.technicians || []).find(t => t.id === top.technicianId);
            const pretty = await this.formatDisplayDateTime(business.id, top.date, top.startTime);
            const withTech = tech?.full_name ? ` with ${firstName(tech.full_name)}` : '';
            if (targetTime && top.startTime.slice(0,5) !== targetTime.slice(0,5)) {
              const requestedPretty = await this.formatDisplayDateTime(business.id, date, targetTime);
              return { response: `${requestedPretty} isn't open, but I can get you in${withTech} at ${pretty} for ${state.services[0].name}. Want me to book that, or try a different time?` };
            }
            return { response: `${state.services[0].name}${withTech}, ${pretty}. Shall I book it for you?` };
          }
          state.date = null;
          history.booking = state;
          const prettyNoSlots = await this.formatDisplayDateTime(business.id, date, '12:00:00');
          const dateOnlyNoSlots = prettyNoSlots.replace(/,\s*\d{1,2}:\d{2}\s*(AM|PM)$/i, '').trim();
          return { response: `No available slots on ${dateOnlyNoSlots}. Would you like to try a different date?` };
        }
        return { response: 'Got it. What date would you like for that time?' };
      }
      if (mentionedTechId && nat?.date) {
        const date = nat.date;
        if (isWalkin && !openDays.includes(date)) {
          return { response: 'Since you\'re here as a walk-in, we can only book for today. What time would you like?' };
        }
        if (!openDays.includes(date)) {
          const prettyRange = await Promise.all(openDays.map(async d => {
            const p = await this.formatDisplayDateTime(business.id, d, '12:00:00');
            return p.replace(/,\s*\d{1,2}:\d{2}\s*(AM|PM)$/i, '').trim();
          }));
          return { response: `That date is out of range. Choose within: ${prettyRange.join(', ')}` };
        }
        if (!nat?.time) {
          return { response: 'What time would you like with that technician?' };
        }
        // Validate exact slot if time provided; otherwise set to confirm
        state.technicianId = mentionedTechId;
        state.date = date;
        state.time = nat?.time;
        if (nat?.time) {
          const ok = await this.booking.validateExactSlot(business.id, mentionedTechId, date, state.time, state.totalDuration || 60);
          if (!ok) {
            return { response: 'That exact slot is not available. Would you like the nearest alternatives?' };
          }
        }
        state.step = 'confirm';
        history.booking = state;
        const tech = (business.technicians || []).find(t => t.id === mentionedTechId);
        const pretty = await this.formatDisplayDateTime(business.id, state.date, state.time);
        const withTech4 = tech?.full_name ? ` with ${firstName(tech.full_name)}` : '';
        return { response: `${state.services[0].name}${withTech4}, ${pretty} — sound good? I'll book it for you.` };
      }
      if (branchIntent.preference === 'CHOOSE_TIME') {
        if (isWalkin) {
          const userAvailabilityService = require('../../../user/services/availability.service');
          const tz = await TimezoneService.getBusinessTimezone(business.id);
          const bizNow = new Date(new Date().toLocaleString('en-US', { timeZone: tz }));
          const duration = state.totalDuration || 60;
          const roundedMins = Math.ceil(bizNow.getMinutes() / 15) * 15;
          const sd = new Date(bizNow); sd.setMinutes(roundedMins, 0, 0);
          const startTime = `${String(sd.getHours()).padStart(2, '0')}:${String(sd.getMinutes()).padStart(2, '0')}`;
          const activeTechs = (business.technicians || []).filter(t =>
            t.status === 'active' && t.allow_online_booking !== false
          );
          for (let attempt = 0; attempt < 12; attempt++) {
            const [aH, aM] = startTime.split(':').map(Number);
            const tryMins = aH * 60 + aM + attempt * 15;
            const tryTime = `${String(Math.floor(tryMins / 60)).padStart(2, '0')}:${String(tryMins % 60).padStart(2, '0')}`;
            for (const tech of activeTechs) {
              const free = await userAvailabilityService.isTechnicianAvailableAtTime(business.id, tech.id, walkinTodayStr, tryTime, duration);
              if (free) {
                state.technicianId = tech.id;
                state.date = walkinTodayStr;
                state.time = tryTime;
                state.step = 'confirm';
                history.booking = state;
                const pretty = await this.formatDisplayDateTime(business.id, walkinTodayStr, tryTime + ':00');
                const withTech5 = tech.full_name ? ` with ${firstName(tech.full_name)}` : '';
                return { response: `First opening is ${pretty} for ${state.services[0].name}${withTech5}. Want me to book it?` };
              }
            }
          }
          return { response: `No technician is available for the rest of today. Would you like to try a different service?` };
        }
        const earliest = await this.booking.findEarliestTimeFirstSlot(baseUrl, business.id, serviceIds, openDays);
        if (earliest) {
          state.technicianId = earliest.technicianId;
          state.date = earliest.date;
          state.time = earliest.startTime;
          state.step = 'confirm';
          history.booking = state;
          const tech = (business.technicians || []).find(t => t.id === earliest.technicianId);
          const pretty = await this.formatDisplayDateTime(business.id, earliest.date, earliest.startTime);
          const withTech5 = tech?.full_name ? ` with ${firstName(tech.full_name)}` : '';
          return { response: `First opening is ${pretty} for ${state.services[0].name}${withTech5}. Want me to book it?` };
        }
        const phone2 = business.phone_number || business.phoneNumber || null;
        const callUs2 = phone2 ? ` You can also call us at ${phone2} to check availability.` : '';
        history.booking = null;
        return { response: `No open slots found in the next 7 days for ${state.services[0]?.name || 'this service'}.${callUs2} Would you like to try a different service or ask about something else?` };
      }
      if (branchIntent.preference === 'CHOOSE_TECH') {
        const bookableTechs = (business.technicians || [])
          .filter(t => t.full_name && t.allow_online_booking !== false && (!t.status || t.status === 'active'))
          .map(t => firstName(t.full_name))
          .slice(0, 8);
        if (bookableTechs.length) {
          return { response: `Here are our available technicians: ${bookableTechs.join(', ')}. Who would you prefer?` };
        }
      }

      // UNCLEAR preference and no date/time/tech extracted — check if off-topic question
      const offTopicIntent = await this.classifyIntent(message, history, business);
      const breakOutIntents = ['CANCELLATION', 'CHECK_IN', 'APPOINTMENT_STATUS', 'RESCHEDULE'];
      const inlineIntents = ['HOURS', 'SERVICES', 'LOCATION', 'PROMOTIONS', 'COMBOS', 'GIFT_CARDS', 'GENERAL'];

      if (breakOutIntents.includes(offTopicIntent.intent)) {
        history.booking = null;
        return { response: null, breakOut: offTopicIntent.intent };
      }

      if (inlineIntents.includes(offTopicIntent.intent) && offTopicIntent.intent !== 'GENERAL') {
        try {
          const functionPlan = await this.analyzeFunctionsToCall(business, history, message);
          let inlineAnswer = null;
          if (functionPlan && Array.isArray(functionPlan.functions) && functionPlan.functions.length > 0) {
            const functionResults = await this.executeSelectedFunctions(business, functionPlan.functions);
            inlineAnswer = await this.composeResponseFromFunctions(business, history, message, functionResults, false);
          } else {
            inlineAnswer = await this.generateContextualResponse(business, history, message, offTopicIntent.intent.toLowerCase());
          }
          if (inlineAnswer?.response) {
            const svcName = state.services[0]?.name || 'your service';
            return { response: `${inlineAnswer.response}\n\nBy the way, we're still setting up your ${svcName} booking — would you like to pick a technician, a time, or both?` };
          }
        } catch (e) {
          console.error('Inline off-topic answer error:', e.message);
        }
      }

      return { response: 'Would you like to choose a technician, a specific time, or should I find the best available?' };
    }

    if (state.step === 'confirm') {
      const confirmIntent = await this.classifyBookingStepIntent(message, 'confirm');
      if (confirmIntent.decision !== 'CONFIRM') {
        state.step = 'branch';
        state.technicianId = null;
        state.date = null;
        state.time = null;
        history.booking = state;
        const isWalkinDecline = !!(history.walkinContext?.isWalkin);
        if (isWalkinDecline) {
          const techNames = (business.technicians || [])
            .filter(t => t.status === 'active' && t.allow_online_booking !== false && t.full_name)
            .map(t => firstName(t.full_name));
          const techList = techNames.length ? ` Our available technicians are: ${techNames.join(', ')}.` : '';
          return { response: `No problem.${techList} Would you like a specific technician, a different time, or should I find the next available?` };
        }
        return { response: 'No problem. Would you like to try a different time or technician?' };
      }

      // Compose create-cash payload
      const serviceIds = state.services.map(s => s.id);
      const duration = state.totalDuration || state.services.reduce((sum, s) => sum + (s.duration || 0), 0);
      const startTime = (state.time && state.time.length === 5) ? `${state.time}:00` : (state.time || '09:00:00');
      const endTime = this.addMinutesToTime(startTime, duration);

      // Final guard: revalidate exact slot to avoid double booking and respect hours/holidays
      if (state.technicianId) {
        const available = await this.booking.validateExactSlot(business.id, state.technicianId, state.date, startTime, duration);
        if (!available) {
          // Offer earliest alternative immediately
          let openDays = await this.booking.computeNextOpenDays(business.id, 7, null, { baseUrl, serviceIds });
          const isWalkinRevalidate = !!(history.walkinContext?.isWalkin);
          if (isWalkinRevalidate && openDays.length) {
            const tz = await TimezoneService.getBusinessTimezone(business.id);
            const bizNow = new Date(new Date().toLocaleString('en-US', { timeZone: tz }));
            const todayStr = `${bizNow.getFullYear()}-${String(bizNow.getMonth() + 1).padStart(2, '0')}-${String(bizNow.getDate()).padStart(2, '0')}`;
            openDays = openDays.filter(d => d === todayStr);
          }
          for (const d of openDays) {
            const alt = await this.booking.fetchTimeFirstAvailability(baseUrl, business.id, serviceIds, d);
            if (alt && alt.length) {
              const top = alt[0];
              state.technicianId = top.technicianId;
              state.date = top.date;
              state.time = top.startTime;
              const tech = (business.technicians || []).find(t => t.id === top.technicianId);
              const pretty = await this.formatDisplayDateTime(business.id, top.date, top.startTime + ':00');
              history.booking = state;
              return { response: `That slot was just taken. Earliest available: ${state.services[0].name} with ${firstName(tech?.full_name) || 'a technician'} — ${pretty}. Say “book” to confirm.` };
            }
          }
          return { response: isWalkinRevalidate
            ? 'That slot was just taken and no more availability today. Would you like to try a different technician?'
            : 'That slot is no longer available and I could not find alternative slots in the next 7 working days. Would you like a different date or service?' };
        }
      }

      // Resolve userId by phone if available
      let userId = null;
      if (sessionPhone && baseUrl) {
        try {
          const r = await fetch(`${baseUrl}/api/v1/user-lookup?phone=${encodeURIComponent(sessionPhone)}&businessId=${business.id}`);
          if (r.ok) {
            const d = await r.json();
            userId = d?.data?.user_id || null;
          }
        } catch (_) {}
      }

      // Fallback: resolve directly from DB and attach to business if missing
      if (!userId && sessionPhone) {
        try {
          // Normalize phone to last 10 digits for matching (consistent with rest of codebase)
          const cleanPhone = String(sessionPhone).replace(/\D/g, '');
          const last10 = cleanPhone.slice(-10);
          
          // First try business_customer -> user lookup (preferred)
          const bc = await prisma.business_customer.findFirst({
            where: {
              business_id: business.id,
              user: {
                phoneNumber: { endsWith: last10 }
              }
            },
            include: { user: true }
          });
          
          if (bc?.user) {
            userId = bc.user.id;
            console.log(`✅ SMS Booking: Resolved user via business_customer: user_id=${userId}`);
          } else {
            // Fallback: any registered user by phone
            const user = await prisma.user.findFirst({ 
              where: { phoneNumber: { endsWith: last10 } } 
            });
            if (user) {
              userId = user.id;
              // Attach to business if not already
              const existing = await prisma.business_customer.findFirst({ 
                where: { business_id: business.id, user_id: user.id } 
              });
              if (!existing) {
                await prisma.business_customer.create({ 
                  data: { business_id: business.id, user_id: user.id } 
                });
                console.log(`✅ SMS Booking: Created business_customer link for user_id=${userId}`);
              }
              console.log(`✅ SMS Booking: Resolved user by phone: user_id=${userId}`);
            }
          }
        } catch (e) {
          console.warn('⚠️ SMS Booking: User resolution by phone failed:', e?.message);
        }
      }

      // Build single-service payload — technicianId may be null (Chia-Turn assigns at check-in)
      const primaryService = state.services[0];
      let technicianId = state.technicianId || null;
      if (!technicianId) {
        try {
          const daySlots = await this.booking.fetchTimeFirstAvailability(baseUrl, business.id, [primaryService.id], state.date);
          if (daySlots && daySlots.length) technicianId = daySlots[0].technicianId;
        } catch (_) {}
      }

      const servicePayload = {
        serviceId: primaryService.id,
        technicianId: technicianId,
        isAddon: false,
        amount: parseFloat(primaryService.amount) || 0,
        durationMinutes: primaryService.duration || duration,
        serviceStartTime: startTime,
        serviceEndTime: endTime,
        notes: primaryService.name
      };

      const participants = [ userId ? { userId, services: [servicePayload] } : { guestName: 'Guest', guestPhone: sessionPhone || undefined, services: [servicePayload] } ];

      // Create appointment (cash)
      if (baseUrl) {
        try {
          const isWalkinCreate = !!(history.walkinContext?.isWalkin);
          const cashPayload = {
            businessId: business.id,
            scheduledDate: state.date,
            startTime,
            endTime,
            participants,
            notes: isWalkinCreate ? 'Walk-in check-in booking' : 'AI Chat booking - Pay at venue',
            ...(isWalkinCreate && { status: 'checked_in' })
          };
          console.log('🔍 Chat booking create-cash payload:', JSON.stringify(cashPayload, null, 2));
          const r = await fetch(`${baseUrl}/api/v1/user/appointments/create-cash`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(cashPayload)
          });
          const d = await r.json();
          if (r.ok && d?.success) {
            history.lastBookedServiceName = state.services[0]?.name || null;
            history.booking = null;
            const tech = (business.technicians || []).find(t => t.id === state.technicianId);
            const pretty = await this.formatDisplayDateTime(business.id, state.date, startTime);
            const refId = d?.data?.id || d?.data?.appointmentId || '';
            const isWalkinBooking = !!(history.walkinContext?.isWalkin);
            const svcName = state.services[0].name;
            const techLine = tech?.full_name ? `\nwith ${firstName(tech.full_name)}` : '';
            const prettyParts = pretty.split(', ');
            const prettyDow = prettyParts[0] || '';
            const prettyDate = prettyParts[1] || '';
            const prettyTime = prettyParts.slice(2).join(', ') || '';
            const dateLine = `${prettyDow}, ${prettyDate} • ${prettyTime}`;

            if (isWalkinBooking) {
              const techName = firstName(tech?.full_name) || 'your technician';
              return { response: `✅ You're checked in!\n\n${svcName}${techLine}\n${dateLine}\n\nReference: #${refId || '—'}\n\nPlease have a seat — ${techName} will be with you shortly!` };
            }
            return { response: `✅ Your appointment is confirmed\n\n${svcName}${techLine}\n${dateLine}\n\nReference: #${refId || '—'}\n\nWe look forward to seeing you.\n\nReply CANCEL to modify this appointment.` };
          }
          if (r.status === 409) {
            state.step = 'branch';
            history.booking = state;
            return { response: 'That time slot was just taken by someone else. Would you like me to find the next available time, or would you prefer a different date?' };
          }
          console.error('Booking API error:', d?.message, JSON.stringify({ businessId: business.id, date: state.date, services: state.services }));
          state.step = 'branch';
          history.booking = state;
          return { response: 'Sorry, I could not complete that booking. Want me to try the next available time, or would you prefer to call us directly?' };
        } catch (e) {
          console.error('Booking network error:', e.message);
          state.step = 'branch';
          history.booking = state;
          return { response: 'Sorry, something went wrong while booking. Want me to try the next available time?' };
        }
      }
      return { response: 'Booking endpoint unavailable in this environment.' };
    }

    return { response: 'Which service would you like to book? You may select multiple.' };
  }

  /**
   * LLM-based service extraction — replaces the n-gram + fuzzy + AI-pick pipeline.
   * Sends the full service menu to the LLM and asks which one the user wants.
   */
  async _llmExtractService(userMessage, services, lastBookedServiceName) {
    if (!services.length) return null;

    try {
      const serviceList = services.map((s, i) => {
        const price = s.advertised_price ?? s.pricing?.advertised_price ?? s.amount ?? '';
        const dur = s.duration?.total_minutes ?? s.duration ?? '';
        const priceStr = price ? `, $${price}` : '';
        const durStr = dur ? `, ${dur} min` : '';
        return `${i + 1}. ${s.name} (ID: ${s.id}${priceStr}${durStr})`;
      }).join('\n');

      const prevCtx = lastBookedServiceName
        ? `\nPreviously booked in this session: "${lastBookedServiceName}" — if the user says "another", "same", "again", or "one more", prefer this service.`
        : '';

      const prompt = `You are a salon booking assistant. Identify which service the user wants to book.

Available services:
${serviceList}
${prevCtx}
User message: "${userMessage}"

Return STRICT JSON only: {"service_id": <number>} or {"service_id": null} if unclear.

Rules:
- Pick the BEST matching service from the available list — users speak casually
- Prefer adult/standard services over kids or specialty variants unless the user explicitly says "kids", "child", "french", etc.
- "another one" / "same thing" / "again" / "one more" = previously booked service
- Partial/colloquial names count (e.g., "nails" → nail service, "polish" → polish change, "extension" → nail extension, "manicure" → any manicure-type or hand service)
- Only return null if the user didn't mention ANY service at all (e.g., "I want to book" with no service hint)`;

      const ai = await AIService.generateText(prompt, { maxTokens: 50, temperature: 0.1, model: 'sonnet' });
      if (ai.success && ai.data?.response) {
        const raw = ai.data.response.trim().replace(/^```[a-zA-Z]*\n?|```$/g, '');
        let parsed = null;
        try { parsed = JSON.parse(raw); } catch (_) {
          const m = raw.match(/\{[\s\S]*\}/);
          if (m) parsed = JSON.parse(m[0]);
        }
        if (parsed?.service_id) {
          const found = services.find(s => s.id === parsed.service_id);
          if (found) {
            return {
              id: found.id,
              name: found.name,
              duration: found.duration?.total_minutes ?? found.duration ?? 0,
              amount: found.advertised_price ?? found.pricing?.advertised_price ?? found.amount ?? 0
            };
          }
        }
      }
    } catch (e) {
      console.error('LLM service extraction error:', e.message);
    }
    return null;
  }

  /**
   * Extract the last successfully booked service name from conversation history.
   */
  _getLastBookedServiceName(history) {
    if (history.lastBookedServiceName) return history.lastBookedServiceName;
    const msgs = history.messages || [];
    for (let i = msgs.length - 1; i >= 0; i--) {
      const m = msgs[i];
      if (m.role === 'assistant' && m.queryType === 'booking' && m.content && (m.content.includes("You're all set") || m.content.includes("Your appointment is confirmed") || m.content.includes("You're checked in"))) {
        const match = m.content.match(/(?:You're all set!\s+|confirmed\n\n|checked in!\n\n)(.+?)(?:,\s|\n)/);
        if (match) return match[1].trim();
      }
    }
    return null;
  }

  async parseNaturalDateTime(message, businessId, history = null) {
    try {
      const tz = await TimezoneService.getBusinessTimezone(businessId);
      const nowLocal = new Date(new Date().toLocaleString('en-US', { timeZone: tz }));
      const nowDisplay = nowLocal.toLocaleString('en-US', {
        timeZone: tz,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        hour12: true
      });

      const recent = (history?.messages || [])
        .slice(-6)
        .map(m => `${m.role}: ${m.content}`)
        .join('\n');

      const summary = history?.summary ? `Conversation summary: ${history.summary}\n` : '';

      const prompt = `You are a scheduling assistant. Extract the date and time the user wants for an appointment.
Business timezone: ${tz}
Current local datetime: ${nowDisplay}

${summary}Recent conversation:
${recent}

User message: "${message}"

Return STRICT JSON only with this schema:
{
  "date": "YYYY-MM-DD" | null,
  "time": "HH:MM:SS" | null,
  "confidence": 0.0
}

Rules:
- If the user mentions only a time (e.g., "2pm"), return time and null date.
- If the user mentions only a date (e.g., "tomorrow", "next Monday"), return date and null time.
- Use the business timezone and current datetime for relative phrases like "tomorrow" or "next Friday".
- If unclear, return both null with low confidence.`;

      const ai = await AIService.generateText(prompt, { maxTokens: 160, temperature: 0.1, model: 'sonnet' });
      if (!ai.success || !ai.data?.response) return null;

      const raw = ai.data.response.trim().replace(/^```[a-zA-Z]*\n?|```$/g, '');
      let parsed = null;
      try {
        parsed = JSON.parse(raw);
      } catch (_) {
        const m = raw.match(/\{[\s\S]*\}/);
        if (m) parsed = JSON.parse(m[0]);
      }
      if (!parsed || (!parsed.date && !parsed.time)) return null;

      const normalized = { date: parsed.date || null, time: parsed.time || null };
      if (normalized.time && normalized.time.length === 5) {
        normalized.time = `${normalized.time}:00`;
      }
      return normalized;
    } catch (_) {
      return null;
    }
  }

  addMinutesToTime(timeHHMMSS, minutesToAdd) {
    const [h, m, s] = timeHHMMSS.split(':').map(Number);
    const total = h * 60 + m + (minutesToAdd || 0);
    const hh = String(Math.floor(total / 60)).padStart(2, '0');
    const mm = String(total % 60).padStart(2, '0');
    return `${hh}:${mm}:${String(s ?? 0).padStart(2, '0')}`;
  }

  /**
   * Handle cancellation request from scratch
   */
  async handleCancellationRequest(business, history, message, intentData = null) {
    // Require phone number on session to locate user's appointments
    const sessionPhone = history.phoneNumber || null;
    if (!sessionPhone) {
      history.pendingIntent = 'CANCELLATION';
      return { response: 'To cancel an appointment, please log in so I can find your bookings.', requiresAuth: true, pendingIntent: 'CANCELLATION' };
    }

    // 1) Try appointment ID from AI or fallback extractor
    let appointmentId = intentData?.extracted?.appointment_id || null;
    if (!appointmentId) {
      appointmentId = appointmentManagement.extractAppointmentId(message);
    }
    if (appointmentId) {
      const result = await appointmentManagement.cancelAppointment(appointmentId, 'Customer requested via chat', 'customer');
      return { response: result.message };
    }

    // 2) Try datetime phrase (e.g., "tomorrow 4 pm")
    const nat = await this.parseNaturalDateTime(message || '', business.id, history);

    // Fetch upcoming appointments by phone (scoped to business)
    let upcoming = [];
    try {
      upcoming = await appointmentManagement.findAppointmentsByPhone(sessionPhone, business.id, { lookbackDays: 1, lookaheadDays: 180 });
    } catch (_) {}

    if (!Array.isArray(upcoming) || upcoming.length === 0) {
      return { response: 'I could not find any upcoming appointments for your number. If you have a reference ID, please share it.' };
    }

    let candidates = upcoming;
    if (nat?.date) {
      candidates = candidates.filter(a => String(new Date(a.scheduled_date).toISOString().slice(0,10)) === nat.date);
    }
    if (nat?.time) {
      const t5 = nat.time.slice(0,5);
      candidates = candidates.filter(a => a.start_time?.slice(0,5) === t5);
    }

    // If no exact date match but user mentioned a weekday, broaden to any upcoming matching that weekday
    if ((!candidates || candidates.length === 0) && message) {
      const weekdayNames = ['sunday','monday','tuesday','wednesday','thursday','friday','saturday'];
      const lowerMsg = String(message).toLowerCase();
      const foundDay = weekdayNames.find(day => lowerMsg.includes(day));
      if (foundDay) {
        const targetIdx = weekdayNames.indexOf(foundDay);
        candidates = upcoming.filter(a => {
          const d = new Date(a.scheduled_date);
          return d.getDay() === targetIdx;
        });
      }
    }

    if (candidates.length === 1) {
      const summary = appointmentManagement.getAppointmentSummary(candidates[0]);
      history.cancellation = {
        step: 'awaiting_confirmation',
        appointmentId: candidates[0].id,
        createdAt: Date.now()
      };
      return { response: `I found your appointment:\n${summary}\n\nAre you sure you want to cancel this appointment? Reply "yes" to confirm or "no" to keep it.` };
    }

    if (candidates.length > 1) {
      // Ask user to choose
      const lines = candidates.slice(0, 5).map((a, idx) => {
        const summary = appointmentManagement.getAppointmentSummary(a);
        return `${idx + 1}. ${summary}`;
      });
      history.cancellation = {
        step: 'awaiting_selection',
        candidates: candidates.map(a => a.id),
        createdAt: Date.now()
      };
      return { response: `I found multiple appointments. Which one should I cancel?\n${lines.join('\n')}\nPlease reply with the number.` };
    }

    // No matches to the date/time; show the next upcoming as options
    const lines = upcoming.slice(0, 5).map((a, idx) => {
      const summary = appointmentManagement.getAppointmentSummary(a);
      return `${idx + 1}. ${summary}`;
    });
    history.cancellation = {
      step: 'awaiting_selection',
      candidates: upcoming.map(a => a.id),
      createdAt: Date.now()
    };
    return { response: `I couldn't match the time exactly. Here are your upcoming appointments:\n${lines.join('\n')}\nPlease reply with the number to cancel.` };
  }

  /**
   * Continue cancellation flow awaiting user selection
   */
  async handleCancellationFlow(business, history, message) {
    const state = history.cancellation || { step: 'done' };
    
    if (state.step === 'awaiting_confirmation') {
      const yes = /^(yes|yeah|yep|confirm|y|sure|ok|cancel it|do it)$/i.test(message.trim());
      const no = /^(no|nope|nah|n|keep|nevermind|never mind|don't)$/i.test(message.trim());
      if (yes) {
        const result = await appointmentManagement.cancelAppointment(state.appointmentId, 'Customer requested via chat', 'customer');
        history.cancellation = { step: 'done', completedAt: Date.now() };
        return { response: result.message };
      }
      if (no) {
        history.cancellation = { step: 'done', completedAt: Date.now() };
        return { response: 'No problem! Your appointment has been kept. Is there anything else I can help with?' };
      }
      return { response: 'Please reply "yes" to cancel or "no" to keep your appointment.' };
    }
    
    if (state.step === 'awaiting_selection') {
      const maxOpts = state.candidates?.length || 0;
      const sel = await this.extractSelectionFromMessage(message, maxOpts);
      if (!sel) {
        return { response: 'Please reply with the number of the appointment to cancel.' };
      }
      const idx = sel - 1;
      if (idx < 0 || idx >= maxOpts) {
        return { response: 'That selection is out of range. Please choose a valid number from the list.' };
      }
      const appointmentId = state.candidates[idx];
      const result = await appointmentManagement.cancelAppointment(appointmentId, 'Customer requested via chat', 'customer');
      history.cancellation = { step: 'done', completedAt: Date.now() };
      return { response: result.message };
    }
    return { response: 'How can I help you today?' };
  }

  async formatDisplayDateTime(businessId, dateYYYYMMDD, timeHHMMSS) {
    try {
      // Human-friendly without changing the provided local business time
      const days = ['Sun','Mon','Tue','Wed','Thu','Fri','Sat'];
      const d = new Date(dateYYYYMMDD);
      const dow = days[d.getDay()];
      const dateObj = new Date(dateYYYYMMDD + 'T00:00:00');
      const monthNames = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
      const month = monthNames[dateObj.getMonth()];
      const day = String(dateObj.getDate()).padStart(2,'0');
      const [h, m] = (timeHHMMSS || '09:00:00').split(':');
      const hour = parseInt(h,10);
      const ampm = hour >= 12 ? 'PM' : 'AM';
      const hour12 = ((hour + 11) % 12) + 1;
      const time = `${hour12}:${m} ${ampm}`;
      return `${dow}, ${month} ${day}, ${time}`;
    } catch (_) {
      const [h, m] = (timeHHMMSS || '09:00:00').split(':');
      const hour = parseInt(h,10);
      const ampm = hour >= 12 ? 'PM' : 'AM';
      const hour12 = ((hour + 11) % 12) + 1;
      return `${dateYYYYMMDD} ${hour12}:${m} ${ampm}`;
    }
  }

  /**
   * Load comprehensive business context
   * @param {number} businessId - Business ID
   * @returns {Promise<Object>} Business context
   */
  async getBusinessContext(businessId) {
    try {
      // Check Redis cache first
      const cacheKey = `business_context:${businessId}`;
      const cachedContext = await tokenManager.getKey(cacheKey);
      
      if (cachedContext) {
        try {
          const parsed = JSON.parse(cachedContext);
          const hasServices = Array.isArray(parsed.services) && parsed.services.length > 0;
          const hasHours = (
            (parsed.formatted_hours && parsed.formatted_hours.length > 0) ||
            (Array.isArray(parsed.calling_hours) && parsed.calling_hours.length > 0) ||
            !!parsed.operating_hours_text
          );
          if (hasServices && hasHours) {
            return parsed;
          }
          console.warn(`BusinessChatService: Cached context incomplete for business ${businessId} (services: ${parsed.services?.length || 0}, hoursPresent: ${hasHours}). Refreshing from DB...`);
        } catch (e) {
          console.warn('BusinessChatService: Failed to parse cached context, refreshing from DB...');
        }
      }

      // Load fresh business context from database
      const business = await prisma.new_business.findUnique({
        where: { id: parseInt(businessId) },
        include: {
          custom_services: {
            where: { status: 'active', is_active: true },
            select: {
              id: true,
              name: true,
              description: true,
              advertised_price: true,
              duration: true,
              category: true
            }
          },
          combo_services: {
            where: { status: 'active' },
            select: {
              id: true,
              name: true,
              description: true,
              advertised_price: true,
              real_price: true
            }
          },
          coupons: {
            where: { 
              status: 'active',
              valid_from: { lte: new Date() },
              valid_to: { gte: new Date() }
            },
            select: {
              id: true,
              name: true,
              description: true,
              discount_type: true,
              discount_value: true,
              minimum_order_amount: true
            }
          },
          technicians: {
            where: { 
              status: 'active',
              display_on_website: true 
            },
            select: {
              id: true,
              full_name: true,
              status: true,
              rating: true,
              allow_online_booking: true
            }
          },
          calling_hours: {
            select: {
              day_of_week: true,
              start_time: true,
              end_time: true,
              is_active: true
            },
            where: { is_active: true },
            orderBy: { day_of_week: 'asc' }
          },
          testimonials: {
            where: {},
            select: {
              full_name: true,
              content: true,
              rating: true
            },
            take: 5
          }
        }
      });

      if (!business) {
        throw new Error('Business not found');
      }

      // Get available time slots (next 7 days)
      const availableSlots = await this.getAvailableTimeSlots(businessId);

      const context = {
        // Basic business info
        id: business.id,
        name: business.name,
        category_name: business.category_name,
        subcategory_name: business.subcategory_name,
        description: business.description,
        address: business.address,
        phone_number: business.phone_number,
        email: business.email,
        website_url: business.website_url,
        
        // Services
        services: business.custom_services,
        combos: business.combo_services,
        
        // Offers & Promotions
        coupons: business.coupons,
        
        // Staff
        technicians: business.technicians,
        
        // Hours
        calling_hours: business.calling_hours || [],
        operating_hours_text: business.operating_hours || null,
        formatted_hours: this.formatBusinessHours(business.calling_hours || [], business.operating_hours),

        // Social proof
        testimonials: business.testimonials,
        
        // Availability
        availableSlots: availableSlots,
        
        // Metadata
        loadedAt: new Date(),
        totalServices: business.custom_services.length,
        totalCombos: business.combo_services.length,
        totalCoupons: business.coupons.length,
        avgRating: this.calculateAverageRating(business.testimonials)
      };

      console.log(`BusinessChatService: Loaded context for business ${businessId} -> services=${context.totalServices}, combos=${context.totalCombos}, coupons=${context.totalCoupons}, technicians=${context.technicians?.length || 0}, hours=${context.formatted_hours ? 'yes' : 'no'}`);

      // Cache for 15 minutes
      await tokenManager.setKey(cacheKey, JSON.stringify(context), 15 * 60);

      return context;

    } catch (error) {
      console.error('Error loading business context:', error);
      throw error;
    }
  }

  /**
   * Ask the AI to decide which functions to call, returning strict JSON only
   * @param {Object} business - Business context
   * @param {Object} history - Conversation history
   * @param {string} message - User message
   * @returns {Promise<Object|null>} Parsed plan: { functions: [{name, args}], need_booking_instructions }
   */
  async analyzeFunctionsToCall(business, history, message) {
    try {
      const toolCatalog = `
TOOLS YOU CAN CALL (choose any combination):
- get_services: Returns list of services with price and duration
- get_combo_services: Returns combo packages
- get_technicians: Returns available technicians with basic info
- get_operating_hours: Returns formatted operating hours
- get_booking_instructions: Returns instructions on how to book and pay
 - get_gift_card_offerings: Returns gift card offerings available to purchase
 - get_gift_card_benefits: Returns brief explanation of how gift cards help users

Return STRICT JSON only, no prose. JSON schema:
{
  "functions": [{ "name": "get_services" | "get_combo_services" | "get_technicians" | "get_operating_hours" | "get_booking_instructions" | "get_gift_card_offerings" | "get_gift_card_benefits", "args": {} }],
  "need_booking_instructions": boolean
}`;

      const conversationContext = history.messages.slice(-4).map(m => `${m.role}: ${m.content}`).join('\n');

      const prompt = `You are deciding which tools to call to answer the user's question about a business. 
Business name: ${business.name}
User message: "${message}"

Recent conversation (most recent last):
${conversationContext}

${toolCatalog}

Decide minimally which tools are necessary to answer the question. Prefer including get_booking_instructions when the user asks about booking, availability, pricing, services, combos, technicians, or timings.`;

      const ai = await AIService.generateText(prompt, { maxTokens: 180, temperature: 0.1, model: 'sonnet' });
      if (!ai.success || !ai.data || !ai.data.response) return null;

      // Attempt to parse JSON from the response (strip fences if present)
      const raw = ai.data.response.trim().replace(/^```[a-zA-Z]*\n?|```$/g, '');
      try {
        const parsed = JSON.parse(raw);
        if (parsed && Array.isArray(parsed.functions)) return parsed;
      } catch (e) {
        // Try to extract a JSON object using a simple regex fallback
        const match = raw.match(/\{[\s\S]*\}/);
        if (match) {
          const parsed2 = JSON.parse(match[0]);
          if (parsed2 && Array.isArray(parsed2.functions)) return parsed2;
        }
      }
      return null;
    } catch (error) {
      console.error('Error in analyzeFunctionsToCall:', error);
      return null;
    }
  }

  /**
   * Execute selected functions against available context/DB
   * @param {Object} business - Business context
   * @param {Array} functionsToCall - [{ name, args }]
   * @returns {Promise<Object>} Result map keyed by function name
   */
  async executeSelectedFunctions(business, functionsToCall) {
    const results = {};

    const want = (name) => functionsToCall.some(f => f.name === name);

    try {
      if (want('get_services')) {
        const NON_SERVICE_FILTER = /^(technician\s*tip|tip|gratuity|deposit|cancel(lation)?\s*fee|no\s*show|misc|test)$/i;
        let servicesList = (business.services || [])
          .filter(s => s.name && !NON_SERVICE_FILTER.test(s.name.trim()))
          .map(s => ({
            id: s.id,
            name: s.name,
            price: s.advertised_price,
            duration: s.duration,
            category: s.category,
            description: s.description || ''
          }));

        if (!servicesList || servicesList.length === 0) {
          try {
            const serviceService = require('../../../user/services/service.service');
            const svcResp = await serviceService.getMainServicesByBusinessId(business.id, { limit: 20 });
            servicesList = (svcResp?.data?.services || [])
              .filter(s => s.name && !NON_SERVICE_FILTER.test(s.name.trim()))
              .map(s => ({
                id: s.id,
                name: s.name,
                price: s.pricing?.advertised_price ?? s.pricing?.real_price ?? null,
                duration: s.duration?.total_minutes ?? s.duration?.service_minutes ?? null,
                category: s.category,
                description: s.description || ''
              }));
          } catch (fallbackErr) {
            console.warn('get_services fallback failed:', fallbackErr?.message);
          }
        }
        results.get_services = servicesList;
      }

      if (want('get_combo_services')) {
        let combosList = (business.combos || []).map(c => ({
          id: c.id,
          name: c.name,
          price: c.advertised_price || c.real_price,
          description: c.description || ''
        }));

        if (!combosList || combosList.length === 0) {
          try {
            const comboService = require('../../../user/services/comboService.service');
            const comboResp = await comboService.getComboServicesByBusinessId(business.id, { limit: 20 });
            combosList = (comboResp?.data?.comboServices || []).map(c => ({
              id: c.id,
              name: c.name,
              price: c.pricing?.advertised_price ?? c.pricing?.real_price ?? null,
              description: c.description || ''
            }));
          } catch (fallbackErr) {
            console.warn('get_combo_services fallback failed:', fallbackErr?.message);
          }
        }
        results.get_combo_services = combosList;
      }

      if (want('get_technicians')) {
        results.get_technicians = (business.technicians || []).map(t => ({
          id: t.id,
          fullName: t.full_name,
          rating: t.rating,
          allowOnlineBooking: t.allow_online_booking
        }));
      }

      if (want('get_operating_hours')) {
        let formatted = business.formatted_hours;
        if (!formatted) {
          try {
            const BusinessConfigManager = require('../../../prompts/managers/businessConfigManager');
            const bcm = new BusinessConfigManager(business.id);
            formatted = await bcm.getFormattedHours();
          } catch (fallbackErr) {
            console.warn('get_operating_hours fallback failed:', fallbackErr?.message);
          }
        }
        results.get_operating_hours = {
          formatted: formatted,
          raw: business.calling_hours || [],
          text: business.operating_hours_text || null
        };
      }

      if (want('get_booking_instructions')) {
        results.get_booking_instructions = this.getBookingInstructions();
      }

      if (want('get_gift_card_offerings')) {
        try {
          const GiftCardService = require('../../../modules/gift-card/services/giftCard.service');
          const giftCardService = new GiftCardService();
          const offerings = await giftCardService.listPublicOfferings(business.id, { templates_limit: 10, policies_limit: 10 });
          results.get_gift_card_offerings = {
            templates: (offerings.templates || []).map(t => ({ id: t.id, title: t.title, amount: t.amount, remaining: t.remaining, image: t.image })),
            policies: (offerings.policies || []).map(p => ({ id: p.id, title: p.title, max_amount: p.amount }))
          };
        } catch (e) {
          console.warn('get_gift_card_offerings failed:', e?.message);
          results.get_gift_card_offerings = null;
        }
      }

      if (want('get_gift_card_benefits')) {
        results.get_gift_card_benefits = this.getGiftCardBenefits();
      }
    } catch (error) {
      console.error('Error in executeSelectedFunctions:', error);
    }

    return results;
  }

  /**
   * Compose a conversational response from function results
   */
  async composeResponseFromFunctions(business, history, message, results, includeBooking) {
    try {
      const summary = {
        services: results.get_services || [],
        combos: results.get_combo_services || [],
        technicians: results.get_technicians || [],
        hours: results.get_operating_hours || null,
        booking: includeBooking ? (results.get_booking_instructions || this.getBookingInstructions()) : null,
        giftCards: results.get_gift_card_offerings || null,
        giftCardBenefits: results.get_gift_card_benefits || null
      };

      // Only use the static list for generic "list services" requests.
      // Contextual questions like "what makes nails shiny?" go to the LLM for relevant picks.
      const lowerMsg = String(message || '').toLowerCase();
      const isGenericListing = (
        summary.services?.length > 0 && (
          lowerMsg.includes('list') ||
          lowerMsg.includes('what do you have') ||
          lowerMsg.includes('what you have') ||
          lowerMsg.includes('what do you offer') ||
          lowerMsg.includes('what services') ||
          lowerMsg.includes('show me your services') ||
          lowerMsg.includes('all services') ||
          lowerMsg.includes('menu')
        )
      );

      if (isGenericListing) {
        // Build concise list: top 3 services (+X more) and top 3 combos (+Y more), names only
        const dedupe = (arr) => {
          const out = [];
          for (const item of arr || []) {
            const name = (item?.name || '').trim();
            if (name && !out.includes(name)) out.push(name);
          }
          return out;
        };

        const serviceNames = dedupe(summary.services);
        const comboNames = dedupe(summary.combos);

        const svcShown = serviceNames.slice(0, 10);
        const svcMore = Math.max(0, serviceNames.length - svcShown.length);
        const comboShown = comboNames.slice(0, 10);
        const comboMore = Math.max(0, comboNames.length - comboShown.length);

        const bullets = [];
        if (svcShown.length) {
          const suffix = svcMore > 0 ? ` (+${svcMore} more)` : '';
          bullets.push(`- Services: ${svcShown.join(', ')}${suffix}`);
        }
        if (comboShown.length) {
          const suffix = comboMore > 0 ? ` (+${comboMore} more)` : '';
          bullets.push(`- Combos: ${comboShown.join(', ')}${suffix}`);
        }

        const opening = 'Certainly. Here’s a quick overview:';
        const closing = 'Would you like details or pricing on any of these?';
        const body = bullets.join('\n');
        const text = body ? `${opening}\n${body}\n${closing}` : 'We offer a range of services and combos. Would you like recommendations or pricing?';
        return { response: text, contextUsed: 'function_calls_listed_services' };
      }

      const sys = `Answer using a formal, receptionist tone. Be concise and clear. Do not include prices unless the user explicitly asks about price or cost. If hours/services/technicians/combos are provided, summarize the most relevant items rather than listing everything. If gift card info is present, mention what options exist and why they are helpful. Keep under 180 words.`;

      const prompt = `${sys}

Business: ${business.name}
User: ${message}

DATA:
${JSON.stringify(summary)}

Write the final answer in natural language.`;

      const ai = await AIService.generateText(prompt, { maxTokens: 320, temperature: 0.4, model: 'sonnet' });
      if (ai.success && ai.data && ai.data.response) {
        return { response: ai.data.response, contextUsed: 'function_calls' };
      }
    } catch (error) {
      console.error('Error in composeResponseFromFunctions:', error);
    }
      // Fallback minimal composition if AI fails
    let parts = [];
      if (results.get_services?.length) parts.push(`We offer services including ${results.get_services.map(s=>s.name).join(', ')}.`);
    if (results.get_combo_services?.length) parts.push(`We also have combo packages such as ${results.get_combo_services.map(c=>c.name).join(', ')}.`);
    if (results.get_technicians?.length) parts.push(`Our technicians include ${results.get_technicians.map(t=>t.fullName).join(', ')}.`);
    if (results.get_operating_hours?.formatted) parts.push(`Hours: ${results.get_operating_hours.formatted}.`);
    if (results.get_gift_card_offerings && (results.get_gift_card_offerings.templates?.length || results.get_gift_card_offerings.policies?.length)) {
      const tCount = results.get_gift_card_offerings.templates?.length || 0;
      const pCount = results.get_gift_card_offerings.policies?.length || 0;
      parts.push(`Gift cards are available (${tCount} templates${pCount?` and ${pCount} custom options`:''}) — great for gifts and flexible payment.`);
    }
    if (results.get_gift_card_benefits) parts.push(results.get_gift_card_benefits);
    if (includeBooking) parts.push(this.getBookingInstructions());
    const text = parts.join(' ');
    return { response: text || `How can I help you with ${business.name}?`, contextUsed: 'function_calls_fallback' };
  }

  /**
   * Format business hours from calling_hours or free text
   */
  formatBusinessHours(callingHours = [], operatingHoursText = null) {
    try {
      if (operatingHoursText && typeof operatingHoursText === 'string' && operatingHoursText.trim().length > 0) {
        return operatingHoursText.trim();
      }
      if (!Array.isArray(callingHours) || callingHours.length === 0) return null;
      
      const daysShort = ['Sun','Mon','Tue','Wed','Thu','Fri','Sat'];
      const daysLong = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
      
      // Sort and filter active hours
      const sortedHours = callingHours
        .filter(h => h.is_active !== false)
        .sort((a,b) => (a.day_of_week||0) - (b.day_of_week||0));
      
      if (sortedHours.length === 0) return null;
      
      // Group consecutive days with same hours
      const groups = [];
      let currentGroup = null;

      for (const hour of sortedHours) {
        const timeSlot = `${hour.start_time?.slice(0,5) || '00:00'}-${hour.end_time?.slice(0,5) || '00:00'}`;
        const dayNum = hour.day_of_week || 0;
        
        if (!currentGroup) {
          currentGroup = {
            days: [dayNum],
            timeSlot: timeSlot
          };
        } else if (currentGroup.timeSlot === timeSlot && 
                   currentGroup.days[currentGroup.days.length - 1] === dayNum - 1) {
          // Same hours and consecutive day
          currentGroup.days.push(dayNum);
        } else {
          // Different hours or non-consecutive day
          groups.push(currentGroup);
          currentGroup = {
            days: [dayNum],
            timeSlot: timeSlot
          };
        }
      }
      
      if (currentGroup) {
        groups.push(currentGroup);
      }

      // Format groups - use short names for text
      const formattedGroups = groups.map(group => {
        if (group.days.length === 1) {
          return `${daysLong[group.days[0]]} ${group.timeSlot}`;
        } else if (group.days.length === 2) {
          return `${daysLong[group.days[0]]} & ${daysLong[group.days[1]]} ${group.timeSlot}`;
        } else {
          return `${daysLong[group.days[0]]}-${daysLong[group.days[group.days.length - 1]]} ${group.timeSlot}`;
        }
      });

      return formattedGroups.join(', ');
    } catch (e) {
      return null;
    }
  }

  /**
   * Static booking instructions text
   */
  getBookingInstructions() {
    return (
      'How to book: Click “Book Now”, choose your service (or combo), then pick either a time slot or a specific technician. Finally, choose to pay online before your visit or pay at arrival.'
    );
  }

  /**
   * Static gift card benefits blurb
   */
  getGiftCardBenefits() {
    return 'Gift cards let you prepay for yourself or share with someone else, can be applied at checkout, and work great for birthdays, holidays, and thank‑you gifts.';
  }

  /**
   * Get conversation history from Redis
   * @param {string} sessionId - Session ID
   * @returns {Promise<Object>} Conversation history
   */
  async getConversationHistory(sessionId) {
    try {
      const historyKey = `chat_session:${sessionId}`;
      const history = await tokenManager.getKey(historyKey);
      
      if (history) {
        return JSON.parse(history);
      }

      // Initialize new conversation
      return {
        sessionId: sessionId,
        messages: [],
        summary: null,
        createdAt: new Date(),
        lastActivity: new Date()
      };

    } catch (error) {
      console.error('Error getting conversation history:', error);
      return {
        sessionId: sessionId,
        messages: [],
        summary: null,
        createdAt: new Date(),
        lastActivity: new Date()
      };
    }
  }

  /**
   * Update conversation history in Redis
   * @param {string} sessionId - Session ID
   * @param {Object} history - Conversation history
   */
  async updateConversationHistory(sessionId, history) {
    try {
      history.lastActivity = new Date();
      const historyKey = `chat_session:${sessionId}`;
      await tokenManager.setKey(historyKey, JSON.stringify(history), this.sessionTimeout);
    } catch (error) {
      console.error('Error updating conversation history:', error);
    }
  }

  /**
   * Summarize conversation after max turns
   * @param {string} sessionId - Session ID
   * @param {Object} conversationHistory - Current history
   */
  async summarizeConversation(sessionId, conversationHistory) {
    try {
      const messages = conversationHistory.messages.slice(-this.maxTurns * 2);
      const conversationText = messages.map(m => `${m.role}: ${m.content}`).join('\n');

      const summaryPrompt = `Summarize this conversation between a customer and a business assistant. Focus on:
1. Customer's main interests/needs
2. Services or bookings discussed
3. Important details to remember

Conversation:
${conversationText}

Provide a concise summary (max 200 characters):`;

      const summaryResponse = await AIService.generateText(summaryPrompt, {
        maxTokens: 100,
        temperature: 0.3,
        model: 'sonnet'
      });

      if (summaryResponse.success) {
        conversationHistory.summary = summaryResponse.data.response;
        // Keep only recent messages + summary
        conversationHistory.messages = conversationHistory.messages.slice(-4);
      }

    } catch (error) {
      console.error('Error summarizing conversation:', error);
    }
  }

  /**
   * Generate contextual AI response
   * @param {Object} businessContext - Business data
   * @param {Object} conversationHistory - Chat history
   * @param {string} message - User message
   * @param {string} queryType - Query category
   * @returns {Promise<Object>} AI response
   */
  async generateContextualResponse(businessContext, conversationHistory, message, queryType) {
    try {
      let prompt = this.buildContextualPrompt(businessContext, conversationHistory, message, queryType);
      
      const aiResponse = await AIService.generateText(prompt, {
        maxTokens: 300,
        temperature: 0.7,
        model: 'sonnet'
      });

      if (!aiResponse.success) {
        throw new Error('AI service failed');
      }

      return {
        response: aiResponse.data.response,
        contextUsed: queryType
      };

    } catch (error) {
      console.error('Error generating AI response:', error);
      return {
        response: `I'm here to help you with ${businessContext.name}! Could you please rephrase your question?`,
        contextUsed: 'fallback'
      };
    }
  }

  /**
   * Build contextual prompt based on query type
   * @param {Object} business - Business context
   * @param {Object} history - Conversation history
   * @param {string} message - User message
   * @param {string} queryType - Query type
   * @returns {string} Formatted prompt
   */
  buildContextualPrompt(business, history, message, queryType) {
    let businessInfo = `Business: ${business.name}
Category: ${business.category_name}
Location: ${business.address}
Phone: ${business.phone_number}`;

    let conversationContext = '';
    if (history.summary) {
      conversationContext = `Previous conversation summary: ${history.summary}\n`;
    }
    if (history.messages.length > 0) {
      const recentMessages = history.messages.slice(-4);
      conversationContext += `Recent conversation:\n${recentMessages.map(m => `${m.role}: ${m.content}`).join('\n')}\n`;
    }

    let specificContext = '';
    
    switch (queryType) {
      case 'booking':
        specificContext = `Available booking information:
- Technicians: ${business.technicians.map(t => (t.full_name || '').split(/\s+/)[0]).filter(Boolean).join(', ')}
- Available slots: ${business.availableSlots.join(', ')}
- Total services: ${business.totalServices}
- All services: ${business.services.map(s => s.name).join(', ')}`;
        break;
        
      case 'services':
        specificContext = `All services offered (names only, no prices):
${business.services.map(s => `- ${s.name}`).join('\n')}`;
        break;
        
      case 'promotions':
        specificContext = `Current promotions:
${business.coupons.map(c => `- ${c.name}: ${c.discount_value}${c.discount_type === 'percentage' ? '%' : '$'} off`).join('\n')}`;
        break;
        
      case 'combos':
        specificContext = `Combo packages:
${business.combos.map(c => `- ${c.name}: $${c.advertised_price || c.real_price}`).join('\n')}`;
        break;
        
      case 'reviews':
        specificContext = `Customer testimonials:
${business.testimonials.slice(0, 5).map(t => `- ${t.full_name}: "${t.content}" (${t.rating}/5 stars)`).join('\n')}
Average rating: ${business.avgRating}/5`;
        break;
        
      default:
        specificContext = `Quick facts:
- Services: ${business.totalServices} available
- Combos: ${business.totalCombos} packages  
- Current offers: ${business.totalCoupons} active
- Rating: ${business.avgRating}/5 stars
- All services: ${business.services.map(s => s.name).join(', ')}`;
    }

    return `You are a helpful assistant for ${business.name}, a ${business.category_name} business.

${businessInfo}

${conversationContext}

${specificContext}

Customer question: "${message}"

Provide a helpful, friendly response that:
1. Directly answers their question using the business information
2. Suggests relevant services/bookings if appropriate
3. Mentions current promotions when relevant
4. Keeps response under 200 words
5. Maintains a conversational, helpful tone

Response:`;
  }

  /**
   * Get available time slots for the business
   * @param {number} businessId - Business ID
   * @returns {Promise<Array>} Available time slots
   */
  async getAvailableTimeSlots(businessId) {
    try {
      // This is a simplified version - you'd integrate with your actual booking system
      const today = new Date();
      const slots = [];
      
      for (let i = 0; i < 7; i++) {
        const date = new Date(today);
        date.setDate(today.getDate() + i);
        
        // Sample morning and afternoon slots
        slots.push(
          `${date.toDateString()} 9:00 AM`,
          `${date.toDateString()} 2:00 PM`
        );
      }
      
      return slots; // Return all available slots
      
    } catch (error) {
      console.error('Error getting time slots:', error);
      return ['Today 9:00 AM', 'Today 2:00 PM', 'Tomorrow 10:00 AM'];
    }
  }

  /**
   * Calculate average rating from testimonials
   * @param {Array} testimonials - Testimonials array
   * @returns {number} Average rating
   */
  calculateAverageRating(testimonials) {
    if (!testimonials || testimonials.length === 0) return 5;
    
    const sum = testimonials.reduce((acc, t) => acc + t.rating, 0);
    return Math.round((sum / testimonials.length) * 10) / 10;
  }

  /**
   * Generate unique session ID
   * @returns {string} Session ID
   */
  generateSessionId() {
    return `chat_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
  }

  /**
   * Get chat session info
   * @param {string} sessionId - Session ID
   * @returns {Promise<Object>} Session info
   */
  async getSessionInfo(sessionId) {
    try {
      const history = await this.getConversationHistory(sessionId);
      return {
        sessionId: sessionId,
        messageCount: history.messages.length,
        turnCount: Math.ceil(history.messages.length / 2),
        maxTurns: this.maxTurns,
        hasReachedLimit: history.messages.length >= this.maxTurns * 2,
        summary: history.summary,
        lastActivity: history.lastActivity,
        createdAt: history.createdAt
      };
    } catch (error) {
      console.error('Error getting session info:', error);
      throw error;
    }
  }

  async classifyIntent(message, history, businessContext) {
    try {
      const recent = (history.messages || []).slice(-6).map(m => `${m.role}: ${m.content}`).join('\n');

      const systemPrompt = `You classify a salon customer's message into exactly one intent.

INTENTS:
- BOOKING: wants to book, schedule, reserve, make an appointment, get nails done, get a pedicure, etc.
- CHECK_IN: arrived at the salon, "I'm here", "checking in", "here for my appointment"
- APPOINTMENT_STATUS: wants to check, view, or look up an existing appointment/booking, "check on my booking", "when is my appointment", "appointment status", "do I have anything booked"
- RESCHEDULE: wants to move, change, or reschedule an existing appointment to a different date/time, "can I move my appointment", "change my booking"
- CANCELLATION: explicitly wants to cancel or remove an existing appointment — ONLY use when the customer clearly states they want to CANCEL
- SERVICES: asking about services, treatments, prices, what you offer
- HOURS: asking about operating hours, when open/closed, business hours
- LOCATION: asking for the salon address, directions, where are you located, how to get there
- PROMOTIONS: asking about deals, coupons, discounts, offers
- COMBOS: asking about combo packages, bundles
- GIFT_CARDS: asking about gift cards, gift certificates
- GENERAL: greetings, chitchat, or anything that doesn't fit above

IMPORTANT: If the customer wants to CHECK or VIEW their booking, use APPOINTMENT_STATUS — NOT CANCELLATION.

Return STRICT JSON only:
{"intent":"INTENT_NAME","confidence":0.0,"extracted":{"appointment_id":null,"datetime_phrase":null}}

For CANCELLATION, APPOINTMENT_STATUS, or RESCHEDULE, extract appointment_id (number) or datetime_phrase (string) if mentioned.`;

      const userPrompt = `Business: ${businessContext.name} (${businessContext.category_name || 'salon'})
Recent conversation:
${recent}

Customer message: "${message}"`;

      const ai = await AIService.generateTextWithSystem(systemPrompt, userPrompt, {
        maxTokens: 150,
        temperature: 0.1,
        model: 'sonnet'
      });

      if (!ai.success || !ai.data?.response) {
        return { intent: 'GENERAL', confidence: 0, extracted: {} };
      }

      const raw = ai.data.response.trim().replace(/^```[a-zA-Z]*\n?|```$/g, '');
      let parsed = null;
      try {
        parsed = JSON.parse(raw);
      } catch (_) {
        const m = raw.match(/\{[\s\S]*\}/);
        if (m) parsed = JSON.parse(m[0]);
      }

      if (!parsed || !parsed.intent) {
        return { intent: 'GENERAL', confidence: 0, extracted: {} };
      }

      const validIntents = ['BOOKING', 'CHECK_IN', 'APPOINTMENT_STATUS', 'RESCHEDULE', 'CANCELLATION', 'SERVICES', 'HOURS', 'LOCATION', 'PROMOTIONS', 'COMBOS', 'GIFT_CARDS', 'GENERAL'];
      if (!validIntents.includes(parsed.intent)) {
        return { intent: 'GENERAL', confidence: parsed.confidence || 0, extracted: parsed.extracted || {} };
      }

      return {
        intent: parsed.intent,
        confidence: parsed.confidence || 0.5,
        extracted: parsed.extracted || {}
      };
    } catch (error) {
      console.error('Error in classifyIntent:', error);
      return { intent: 'GENERAL', confidence: 0, extracted: {} };
    }
  }

  async classifyAuthResponse(message, pendingIntent, phase = 'phone') {
    try {
      const intentLabel = pendingIntent === 'BOOKING' ? 'booking an appointment' : pendingIntent === 'CHECK_IN' ? 'checking in' : pendingIntent === 'APPOINTMENT_STATUS' ? 'checking on an appointment' : pendingIntent === 'RESCHEDULE' ? 'rescheduling an appointment' : 'cancelling an appointment';

      let systemPrompt;
      if (phase === 'otp') {
        systemPrompt = `You are a salon assistant. The customer wants to ${intentLabel}. We sent a verification code (OTP) to their phone and are waiting for them to provide it.

Classify their response into ONE of these categories:
- OTP_PROVIDED: The message contains a verification code (typically 4-6 digits, sometimes with spaces). Extract the digits only.
- RESEND_OTP: The customer is asking to resend the code, didn't receive it, or wants a new code.
- OTHER: The customer is asking about something else entirely, ignoring the verification, or changing the topic.

Return STRICT JSON only:
If OTP_PROVIDED: {"action":"OTP_PROVIDED","otp":"<digits only>"}
If RESEND_OTP: {"action":"RESEND_OTP"}
If OTHER: {"action":"OTHER"}`;
      } else {
        systemPrompt = `You are a salon assistant. The customer wants to ${intentLabel} but we asked them to log in or provide a phone number for verification.

Classify their response into ONE of these categories:
- PHONE_PROVIDED: The message contains a phone number (any format: digits, dashes, parentheses, spaces, country code, "my number is...", etc.). Extract the 10-digit US phone number.
- LOGIN_CONSENT: The customer is agreeing to log in, signing in, or saying yes/ok/sure/continue/go ahead — any affirmative response to the login request.
- OTHER: The customer is asking about something else entirely, ignoring the login request, or changing the topic.

Return STRICT JSON only:
If PHONE_PROVIDED: {"action":"PHONE_PROVIDED","phone":"<10 digits only, no formatting>"}
If LOGIN_CONSENT: {"action":"LOGIN_CONSENT"}
If OTHER: {"action":"OTHER"}`;
      }

      const ai = await AIService.generateText(
        `${systemPrompt}\n\nCustomer says: "${message}"`,
        { maxTokens: 80, temperature: 0.1, model: 'sonnet' }
      );

      if (!ai.success || !ai.data?.response) {
        return { action: 'OTHER' };
      }

      const raw = ai.data.response.trim().replace(/^```[a-zA-Z]*\n?|```$/g, '');
      let parsed;
      try { parsed = JSON.parse(raw); } catch (_) {
        const m = raw.match(/\{[\s\S]*\}/);
        if (m) parsed = JSON.parse(m[0]);
      }

      if (!parsed || !parsed.action) return { action: 'OTHER' };

      if (parsed.action === 'PHONE_PROVIDED' && parsed.phone) {
        const digits = String(parsed.phone).replace(/\D/g, '');
        const normalized = digits.length === 11 && digits.startsWith('1') ? digits.slice(1) : digits;
        if (normalized.length === 10) return { action: 'PHONE_PROVIDED', phone: normalized };
        return { action: 'OTHER' };
      }

      if (parsed.action === 'OTP_PROVIDED' && parsed.otp) {
        const otpDigits = String(parsed.otp).replace(/\D/g, '');
        if (otpDigits.length >= 4 && otpDigits.length <= 6) return { action: 'OTP_PROVIDED', otp: otpDigits };
        return { action: 'OTHER' };
      }

      return parsed;
    } catch (e) {
      console.error('classifyAuthResponse error:', e.message);
      return { action: 'OTHER' };
    }
  }

  async classifyBookingStepIntent(message, step, context = {}) {
    try {
      let systemPrompt;
      if (step === 'confirm') {
        systemPrompt = `You are a booking assistant. The customer was shown a booking proposal and asked to confirm.
Classify their response:
- CONFIRM: agreeing, accepting (yes, ok, sure, book it, go ahead, sounds good, perfect, do it, confirm, absolutely, let's do it, please, yep, yeah)
- DECLINE: declining, changing mind, wanting something different (no, cancel, never mind, change, different, not that one, wait, actually)
Return STRICT JSON only: {"decision":"CONFIRM"|"DECLINE"}`;
      } else {
        const techList = (context.technicians || [])
          .filter(t => t.full_name)
          .map(t => `${t.full_name.split(/\s+/)[0]} (ID: ${t.id})`)
          .slice(0, 20)
          .join(', ');

        systemPrompt = `You are a salon booking assistant. The customer was asked: "Would you like to choose a technician, a time, or both?"
${techList ? `\nAvailable technicians: ${techList}` : ''}
Classify their response:
- CHOOSE_TIME: wants to pick a time, says flexible/whenever/anytime/best available, gives a general affirmative (yes, sure, ok, please), or any response meaning "find me something available"
- CHOOSE_TECH: wants to choose a specific technician by name, or says "technician"/"stylist" without specifying a time
- BOTH: mentions both a technician (by name) and a time/date preference
- UNCLEAR: response doesn't clearly relate to choosing a time or technician

If a technician is mentioned by name, extract their ID from the list above.
Return STRICT JSON only: {"preference":"CHOOSE_TIME"|"CHOOSE_TECH"|"BOTH"|"UNCLEAR","technician_id":null,"technician_name":null}`;
      }

      const ai = await AIService.generateTextWithSystem(systemPrompt, `Customer says: "${message}"`, {
        maxTokens: 100,
        temperature: 0.1,
        model: 'sonnet'
      });

      if (!ai.success || !ai.data?.response) {
        return step === 'confirm' ? { decision: 'DECLINE' } : { preference: 'UNCLEAR', technician_id: null };
      }

      const raw = ai.data.response.trim().replace(/^```[a-zA-Z]*\n?|```$/g, '');
      let parsed;
      try { parsed = JSON.parse(raw); } catch (_) {
        const m = raw.match(/\{[\s\S]*\}/);
        if (m) parsed = JSON.parse(m[0]);
      }

      if (!parsed) {
        return step === 'confirm' ? { decision: 'DECLINE' } : { preference: 'UNCLEAR', technician_id: null };
      }

      if (parsed.technician_id) parsed.technician_id = parseInt(parsed.technician_id);
      return parsed;
    } catch (e) {
      console.error('classifyBookingStepIntent error:', e.message);
      return step === 'confirm' ? { decision: 'DECLINE' } : { preference: 'UNCLEAR', technician_id: null };
    }
  }

  async extractSelectionFromMessage(message, maxOptions) {
    try {
      const systemPrompt = `Extract which numbered item (1 to ${maxOptions}) the user is selecting from a list.
Examples: "1", "#2", "the first one", "second", "number 3", "option 2", "last one" (=${maxOptions}), "the third one".
Return STRICT JSON only: {"selection": <number>} or {"selection": null} if unclear.`;

      const ai = await AIService.generateTextWithSystem(systemPrompt, `User says: "${message}"`, {
        maxTokens: 30,
        temperature: 0.1,
        model: 'sonnet'
      });

      if (!ai.success || !ai.data?.response) return null;
      const raw = ai.data.response.trim().replace(/^```[a-zA-Z]*\n?|```$/g, '');
      let parsed;
      try { parsed = JSON.parse(raw); } catch (_) {
        const m = raw.match(/\{[\s\S]*\}/);
        if (m) parsed = JSON.parse(m[0]);
      }
      const sel = parsed?.selection;
      if (typeof sel === 'number' && sel >= 1 && sel <= maxOptions) return sel;
      return null;
    } catch (_) {
      return null;
    }
  }

  async formatGuidedResponse(rawText, queryType, businessContext, conversationHistory) {
    if (!rawText || typeof rawText !== 'string') {
      return { response: rawText || '', content: rawText || '', question: '' };
    }

    try {
      const systemPrompt = `You reformat a salon assistant's reply into two parts.

RULES:
- "content": the informational part, max 2 sentences. Keep it concise and helpful.
- "question": exactly 1 short guiding question for the customer's next step. Always end with "?"
- Do NOT repeat information between content and question.
- Tone: friendly, fast, like the best front-desk helper.
- If the original already has a clear question at the end, extract it as-is.

Return STRICT JSON only:
{"content":"...","question":"..."}`;

      const userPrompt = `Business: ${businessContext.name}
Query type: ${queryType}

Original reply:
${rawText}`;

      const ai = await AIService.generateTextWithSystem(systemPrompt, userPrompt, {
        maxTokens: 200,
        temperature: 0.3,
        model: 'sonnet'
      });

      if (!ai.success || !ai.data?.response) {
        return this._splitContentQuestion(rawText);
      }

      const raw = ai.data.response.trim().replace(/^```[a-zA-Z]*\n?|```$/g, '');
      let parsed = null;
      try {
        parsed = JSON.parse(raw);
      } catch (_) {
        const m = raw.match(/\{[\s\S]*\}/);
        if (m) parsed = JSON.parse(m[0]);
      }

      if (!parsed || !parsed.content) {
        return this._splitContentQuestion(rawText);
      }

      const content = (parsed.content || '').trim();
      const question = (parsed.question || '').trim();
      return {
        response: question ? `${content}\n${question}` : content,
        content,
        question
      };
    } catch (error) {
      console.error('Error in formatGuidedResponse:', error);
      return this._splitContentQuestion(rawText);
    }
  }

  async _resumeAfterAuth(resumeIntent, originalRequest, businessContext, conversationHistory) {
    if (resumeIntent === 'BOOKING') {
      const resumeMsg = originalRequest || 'book an appointment';
      conversationHistory.booking = { step: 'services', services: [], technicianId: null, date: null, time: null };
      const cont = await this.handleServiceFirstBooking(businessContext, conversationHistory, resumeMsg);
      return { response: cont.response, queryType: 'booking', intent: 'BOOKING' };
    }
    if (resumeIntent === 'CHECK_IN') {
      const checkIn = await this.handleCheckInRequest(businessContext, conversationHistory, originalRequest || 'check in');
      return { response: checkIn.response, queryType: 'checkin', intent: 'CHECK_IN' };
    }
    if (resumeIntent === 'APPOINTMENT_STATUS') {
      const status = await this.handleAppointmentStatusRequest(businessContext, conversationHistory, originalRequest || 'check my appointment');
      return { response: status.response, queryType: 'appointment_status', intent: 'APPOINTMENT_STATUS' };
    }
    if (resumeIntent === 'RESCHEDULE') {
      const reschedule = await this.handleRescheduleRequest(businessContext, conversationHistory, originalRequest || 'reschedule appointment');
      return { response: reschedule.response, queryType: 'reschedule', intent: 'RESCHEDULE' };
    }
    if (resumeIntent === 'CANCELLATION') {
      const cancel = await this.handleCancellationRequest(businessContext, conversationHistory, originalRequest || 'cancel appointment', {});
      return { response: cancel.response, queryType: 'cancellation', intent: 'CANCELLATION' };
    }
    return { response: 'You\'re verified! How can I help you today?', queryType: 'general', intent: 'GENERAL' };
  }

  _splitContentQuestion(text) {
    if (!text) return { response: '', content: '', question: '' };

    const sentences = text.split(/(?<=[.?!])\s+/);
    const lastSentence = sentences[sentences.length - 1] || '';

    if (lastSentence.includes('?') && sentences.length > 1) {
      const content = sentences.slice(0, -1).join(' ').trim();
      const question = lastSentence.trim();
      return { response: text, content, question };
    }

    return { response: text, content: text.trim(), question: '' };
  }

  buildSuggestions(intent, queryType, businessContext, bookingState, options = {}) {
    if (options.requiresAuth) {
      return [
        { label: 'Log in', action: 'LOGIN' },
        { label: 'View services', action: 'VIEW_SERVICES' },
        { label: 'Check hours', action: 'CHECK_HOURS' }
      ];
    }

    if ((intent === 'BOOKING' || queryType === 'booking') && bookingState) {
      const NON_SVC = /^(technician\s*tip|tip|gratuity|deposit|cancel(lation)?\s*fee|no\s*show|misc|test)$/i;

      if (bookingState.step === 'services') {
        const topServices = (businessContext.services || [])
          .filter(s => s.name && !NON_SVC.test(s.name.trim()))
          .slice(0, 4);
        if (topServices.length) {
          return topServices.map(s => ({
            label: s.name,
            action: 'BOOK_SERVICE',
            payload: { serviceId: s.id }
          }));
        }
      }

      if (bookingState.step === 'branch') {
        return [
          { label: 'Best available', action: 'CHOOSE_TIME' },
          { label: 'Choose a technician', action: 'CHOOSE_TECH' },
          { label: 'Pick a specific time', action: 'CHOOSE_TIME' }
        ];
      }

      if (bookingState.step === 'confirm') {
        return [
          { label: 'Yes, book it', action: 'CONFIRM_BOOKING' },
          { label: 'Different time', action: 'CHANGE_TIME' },
          { label: 'Different technician', action: 'CHANGE_TECH' }
        ];
      }
    }

    if (intent === 'CANCELLATION' && bookingState?.step === 'awaiting_confirmation') {
      return [
        { label: 'Yes, cancel it', action: 'CONFIRM_CANCEL' },
        { label: 'No, keep it', action: 'KEEP_APPOINTMENT' }
      ];
    }

    if (intent === 'CANCELLATION' && bookingState?.step === 'awaiting_selection') {
      return [
        { label: 'Yes, cancel it', action: 'CONFIRM_CANCEL' },
        { label: 'No, keep it', action: 'KEEP_APPOINTMENT' }
      ];
    }

    const actions = ACTION_MAP[intent] || ACTION_MAP.GENERAL;
    return actions.map(action => ({
      label: SUGGESTION_LABELS[action] || action,
      action
    })).slice(0, 4);
  }
}

module.exports = new BusinessChatService(); 