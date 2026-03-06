const appointmentReminderReplyService = require('../../../services/appointmentReminderReply.service');
const smsChatbotService = require('../../../services/smsChatbot.service');
const technicianDailyArrivalService = require('../../../services/technicianDailyArrival.service');
const aiService = require('../../../services/ai/aiService');
const prisma = require('../../../config/database');
const twilio = require('twilio');

const SHIFT_INTENT_SYSTEM_PROMPT = `You classify SMS messages from a salon technician into shift intents.
This technician's phone number is registered at a nail/hair salon that uses rotation scheduling.
When they text in, they are most likely announcing arrival or departure.

Classify into EXACTLY one of:
- START_WORK — they have ARRIVED and are physically at the salon now. Examples: "im here", "just got in", "at the salon", "em đây nè", "tới rồi". NOT "on my way" or "running late" (they haven't arrived yet).
- END_WORK — they are leaving or have left. Examples: "im out", "heading home", "done for today", "về rồi", "hết ca".
- NONE — anything else: questions, booking, running late updates, general chat.

The message may be English, Vietnamese, or mixed.

Return ONLY valid JSON: {"intent":"START_WORK"|"END_WORK"|"NONE"}`;

class AppointmentReminderReplyController {
  /**
   * Handle incoming SMS webhook from Twilio
   * POST /api/v1/appointments/sms-reply
   */
  async handleSMSReply(req, res, next) {
    try {
      const { From, To, Body, MessageSid } = req.body;
      
      console.log(`[SMS] From: ${From}, To: ${To}, Body: ${Body}, SID: ${MessageSid}`);
      
      if (!From || !To || !Body) {
        console.error('[SMS] Missing required fields');
        const twiml = new twilio.twiml.MessagingResponse();
        twiml.message('Invalid request.');
        return res.type('text/xml').send(twiml.toString());
      }

      const trimmedBody = Body.trim();
      
      // Step 1: Simple reminder confirmation (1/YES or 2/CANCEL) — but only if no active chat session
      const normalizedReply = trimmedBody.toUpperCase();
      if (trimmedBody === '1' || trimmedBody === '2' || normalizedReply === 'YES' || normalizedReply === 'CANCEL') {
        const { tokenManager } = require('../../../config/redis');
        const normalizedTo = (To || '').replace(/[\s\-\(\)\+]/g, '').replace(/^1(\d{10})$/, '$1');
        const normalizedFrom = (From || '').replace(/[\s\-\(\)\+]/g, '').replace(/^1(\d{10})$/, '$1');
        const twilioPhoneLookup = await prisma.business_twilio_phone.findFirst({
          where: { twilio_phone_number: normalizedTo, is_active: true },
          select: { business_id: true }
        });
        const bizId = twilioPhoneLookup?.business_id;
        const sessionKey = bizId ? `chat_session:sms_${bizId}_${normalizedFrom}` : null;
        const hasActiveChat = sessionKey ? await tokenManager.getKey(sessionKey) : null;
        if (!hasActiveChat) {
          const result = await appointmentReminderReplyService.handleSMSReply(From, To, Body);
          const twiml = new twilio.twiml.MessagingResponse();
          twiml.message(result.message);
          res.type('text/xml');
          return res.send(twiml.toString());
        }
        // Active chat session exists — fall through to chatbot (Step 3)
      }

      // Step 2: Check if sender is a technician — if so, detect shift intent via LLM
      const shiftResult = await this._handleTechnicianShift(From, To, trimmedBody);
      if (shiftResult) {
        const twiml = new twilio.twiml.MessagingResponse();
        twiml.message(shiftResult.message);
        console.log(`[SMS:TechShift] ${shiftResult.action} for tech from ${From}`);
        res.type('text/xml');
        return res.send(twiml.toString());
      }

      // Step 3: Route to chatbot for all other messages
      const chatbotResult = await smsChatbotService.handleSMSMessage(From, To, Body);
      const twiml = new twilio.twiml.MessagingResponse();
      
      if (chatbotResult.messages && chatbotResult.messages.length > 0) {
        twiml.message(chatbotResult.messages[0]);
      } else {
        twiml.message('How can I help you today?');
      }
      
      res.type('text/xml');
      res.send(twiml.toString());
      
    } catch (error) {
      console.error('[SMS] Error handling webhook:', error);
      const twiml = new twilio.twiml.MessagingResponse();
      twiml.message('Sorry, we encountered an error processing your message. Please call us for assistance.');
      res.type('text/xml');
      res.send(twiml.toString());
    }
  }

  /**
   * Identify if the sender is a technician, then use LLM to detect shift intent.
   * Returns null if: not a technician, or message isn't a shift command → falls through to chatbot.
   */
  async _handleTechnicianShift(fromNumber, toNumber, messageBody) {
    try {
      const businessId = await smsChatbotService.findBusinessByTwilioPhone(toNumber);
      if (!businessId) return null;

      const normalizedFrom = smsChatbotService.normalizePhoneNumber(fromNumber);

      const technician = await prisma.technician.findFirst({
        where: {
          business_id: businessId,
          phone_number: { contains: normalizedFrom.slice(-10) },
          status: 'active'
        },
        include: {
          business: { select: { timezone: true, name: true, rotation_mode: true } }
        }
      });

      if (!technician) return null;

      // Only activate shift detection when Chia-Turn is enabled for this business
      if (technician.business?.rotation_mode !== 'chia_turn') return null;

      const shiftIntent = await this._detectShiftIntent(messageBody, businessId);
      if (shiftIntent === 'NONE') return null;

      const timezone = technician.business?.timezone || 'America/New_York';
      const salonName = technician.business?.name || 'the salon';

      if (shiftIntent === 'START_WORK') {
        const result = await technicianDailyArrivalService.startWork(businessId, technician.id, timezone);
        if (!result.success) {
          return { action: 'start_error', message: `Could not start work: ${result.message}` };
        }
        if (result.alreadyStarted) {
          return {
            action: 'already_started',
            message: `Hi ${technician.full_name}, you're already clocked in for today at ${salonName}. You're in the rotation!`
          };
        }
        return {
          action: 'started',
          message: `Hi ${technician.full_name}! You're clocked in at ${salonName}. You're now in today's rotation — turns will be assigned fairly. Have a great day!`
        };
      }

      // END_WORK
      const result = await technicianDailyArrivalService.endWork(businessId, technician.id, timezone);
      if (!result.success) {
        return { action: 'end_error', message: `${technician.full_name}, you haven't started work today so there's nothing to end. Text "start work" when you arrive!` };
      }
      return {
        action: 'ended',
        message: `${technician.full_name}, you're clocked out from ${salonName}. You've been removed from today's rotation. See you next time!`
      };
    } catch (err) {
      console.error('[SMS:TechShift] Error:', err.message);
      return null;
    }
  }

  /**
   * Use LLM to classify a short SMS message as START_WORK, END_WORK, or NONE.
   */
  async _detectShiftIntent(messageBody, businessId = null) {
    try {
      const result = await aiService.generateTextWithSystem(
        SHIFT_INTENT_SYSTEM_PROMPT,
        `Message: "${messageBody}"`,
        { model: 'sonnet', maxTokens: 30, temperature: 0, context: { businessId, feature: 'APPOINTMENT_REMINDER_REPLY' } }
      );

      if (result.success && result.data?.response) {
        const text = result.data.response.trim();
        const start = text.indexOf('{');
        const end = text.lastIndexOf('}');
        if (start !== -1 && end > start) {
          const parsed = JSON.parse(text.slice(start, end + 1));
          if (['START_WORK', 'END_WORK'].includes(parsed.intent)) {
            return parsed.intent;
          }
        }
      }
    } catch (err) {
      console.error('[SMS:TechShift] LLM intent detection failed:', err.message);
    }
    return 'NONE';
  }
}

module.exports = new AppointmentReminderReplyController();


