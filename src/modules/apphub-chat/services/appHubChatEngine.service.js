const prisma = require('../../../config/database');
const sessionManager = require('./sessionManager.service');
const { analyzeMessage, isPhaseNow, isPhaseLater } = require('./intentDetector.service');
const { resolveCategory, parseOperatingHours, parsePrice, parseDuration } = require('./fieldExtractor.service');
const { formatResponse, _getFallback } = require('./responseFormatter.service');
const { getHandler } = require('./handlers');
const stateValidator = require('./stateValidator.service');
const autopilotReadiness = require('./autopilotReadiness.service');
const intelligenceBridge = require('./intelligenceBridge.service');
const setupProgress = require('./setupProgress.service');

class AppHubChatEngine {
  async processMessage(userId, businessId, message, fileData) {
    const startTime = Date.now();
    let session;

    try {
      session = await sessionManager.load(userId, businessId);
      session.state.turnCount += 1;
      sessionManager.addMessage(session, 'user', message);

      // ONE LLM call — always runs, understands everything
      const analysis = await analyzeMessage(message, session);

      // Language stickiness: once established (after turn 1), only switch on
      // high-confidence detection with clearly different-language content.
      // Short inputs like names ("Lily Nails") shouldn't flip vi→en.
      if (analysis.language && analysis.language !== session.state.language) {
        const isFirstTurn = session.state.turnCount <= 1;
        const isLongEnough = message.trim().split(/\s+/).length >= 4;
        if (isFirstTurn || isLongEnough) {
          session.state.language = analysis.language;
        }
      }

      analysis._rawMessage = message;
      await _enrichFields(analysis, session.businessId);

      // Always absorb useful fields (name, category, etc.) before routing
      const absorbed = await _saveAnyExtractedFields(session, analysis);

      let handlerResult;
      const inFlow = session.state.phase === 'AWAITING_RESPONSE' && session.state.activeIntent;

      // If we absorbed a field (e.g. phone number) and intent is otherwise unrecognized, confirm silently
      if (!inFlow && absorbed && (analysis.intent === 'UNKNOWN' || analysis.intent === 'FIELD_RESPONSE')) {
        handlerResult = { responseTpl: { action: 'field_absorbed', data: { field: absorbed } }, stateUpdates: { phase: 'IDLE' } };
      }
      // ── Global skip: user wants to pause/abandon the current flow ──
      else if (inFlow && analysis.skipped) {
        session.state.pausedFlow = {
          activeIntent: session.state.activeIntent,
          subStep: session.state.subStep,
          awaitingField: session.state.awaitingField,
          awaitingType: session.state.awaitingType,
        };
        session.state.phase = 'IDLE';
        session.state.activeIntent = null;
        session.state.subStep = null;
        session.state.awaitingField = null;
        session.state.awaitingType = null;
        handlerResult = { responseTpl: { action: 'flow_paused', data: {} }, stateUpdates: {} };
      }
      // ── Route A: User is answering the current question ──
      else if (inFlow && (analysis.intent === 'FIELD_RESPONSE' || analysis.isAnsweringQuestion)) {
        const handler = getHandler(session.state.activeIntent);
        if (handler) {
          handlerResult = await handler.handle(session, message, analysis, fileData);
        } else {
          handlerResult = _fallbackResult('error');
        }
      }
      // ── Route B: User changed topic while in a flow ──
      else if (inFlow && analysis.intent !== 'FIELD_RESPONSE') {
        session.state.phase = 'IDLE';
        session.state.awaitingField = null;
        session.state.awaitingType = null;
        session.state.previousSubStep = session.state.subStep;
        session.state.subStep = null;
        handlerResult = await _routeIntent(analysis, session, message, fileData);
      }
      // ── Route C: No active flow — fresh intent ──
      else {
        if (analysis.intent === 'FIELD_RESPONSE') {
          const inferred = _inferIntentFromFields(analysis);
          if (inferred) analysis.intent = inferred;
        }
        session.state.subStep = null;
        handlerResult = await _routeIntent(analysis, session, message, fileData);
      }

      // Auto-fill askedAbout for prerequisite redirects so responses bridge to the user's goal
      _enrichPrerequisiteResponse(handlerResult, message);

      // Merge handler state updates into session
      sessionManager.mergeUpdates(session, handlerResult);

      // Silent state validation — prevent impossible flag combinations
      stateValidator.validate(session);

      // Persist flags to DB so they survive Redis session expiry
      if (handlerResult.flagUpdates && Object.keys(handlerResult.flagUpdates).length > 0) {
        setupProgress.saveFlags(session.businessId, { ...session.flags }).catch(() => {});
      }

      // ── Auto-suggest next step when a setup handler just completed ──
      // If the handler returned to IDLE and set new flags, chain into WHATS_NEXT
      const justCompletedSetup = handlerResult.flagUpdates
        && Object.keys(handlerResult.flagUpdates).length > 0
        && session.state.phase === 'IDLE'
        && !handlerResult.handoff;

      let followUpResult = null;
      if (justCompletedSetup) {
        const whatsNextHandler = getHandler('WHATS_NEXT');
        if (whatsNextHandler) {
          const dummyAnalysis = { intent: 'WHATS_NEXT', confirmed: false, declined: false, skipped: false };
          followUpResult = await whatsNextHandler.handle(session, '', dummyAnalysis);
        }
      }

      // Format response via LLM
      let responseText;
      try {
        responseText = await formatResponse(
          handlerResult.responseTpl,
          session.state.language,
          session,
        );
      } catch {
        responseText = _getFallback(
          handlerResult.responseTpl?.action || 'error',
          handlerResult.responseTpl?.data || {},
          session.state.language,
        );
      }

      // Append follow-up suggestion if available
      if (followUpResult && followUpResult.responseTpl) {
        try {
          const followUpText = await formatResponse(
            followUpResult.responseTpl,
            session.state.language,
            session,
          );
          if (followUpText) responseText = responseText.trim() + ' ' + followUpText.trim();
        } catch {}
        sessionManager.mergeUpdates(session, followUpResult);
      }

      sessionManager.addMessage(session, 'assistant', responseText);
      await sessionManager.save(session);

      const durationMs = Date.now() - startTime;
      console.log(`[AppHub:Engine] ${durationMs}ms | intent=${analysis.intent} | lang=${session.state.language} | phase=${session.state.phase} | sub=${session.state.subStep}`);

      const autopilot = autopilotReadiness.calculate(session, session.state.language);

      const metadata = {
        intent: analysis.intent,
        language: session.state.language,
        phase: session.state.phase,
        subStep: session.state.subStep,
        awaitingField: session.state.awaitingField,
        turnCount: session.state.turnCount,
        flags: { ...session.flags },
        autopilot: {
          ready: autopilot.ready,
          score: autopilot.score,
          missing: autopilot.missing.map(m => m.id),
        },
        durationMs,
      };

      if (handlerResult.handoff) metadata.handoff = handlerResult.handoff;
      if (handlerResult.taskSummary) metadata.taskSummary = handlerResult.taskSummary;
      if (handlerResult.uiPayload) metadata.uiPayload = handlerResult.uiPayload;

      return { success: true, response: responseText, metadata };
    } catch (err) {
      console.error('[AppHub:Engine] Fatal error:', err);
      if (session) { try { await sessionManager.save(session); } catch {} }
      const lang = session?.state?.language || 'en';
      return {
        success: false,
        response: lang === 'vi'
          ? 'Có lỗi xảy ra. Anh/chị thử lại giúp em nha.'
          : 'Something went wrong. Please try again.',
        metadata: { error: err.message, durationMs: Date.now() - startTime },
      };
    }
  }

  async getConversation(userId, businessId) {
    const session = await sessionManager.load(userId, businessId);

    // Persist the hydrated session so flags survive across calls
    await sessionManager.save(session);

    const autopilot = autopilotReadiness.calculate(session, session.state.language);

    let taskSummary = null;
    if (businessId) {
      try { taskSummary = await intelligenceBridge.getTaskSummary(businessId); } catch {}
    }

    // Generate a welcome message for the frontend to display as first bubble
    let welcomeMessage = null;
    if (!session.messages || session.messages.length === 0) {
      welcomeMessage = await _generateWelcomeMessage(session);
    }

    return {
      messages: session.messages,
      welcomeMessage,
      state: {
        phase: session.state.phase,
        language: session.state.language,
        turnCount: session.state.turnCount,
        awaitingField: session.state.awaitingField,
      },
      flags: session.flags,
      businessSnapshot: session.businessSnapshot,
      autopilot,
      taskSummary,
    };
  }

  async resetSession(userId) {
    await sessionManager.clear(userId);
    return { success: true };
  }
}

async function _generateWelcomeMessage(session) {
  const flags = session.flags || {};
  const snap = session.businessSnapshot || {};
  const lang = session.state?.language || 'en';

  const hasProgress = flags.profileComplete || flags.servicesExist || flags.hoursSet || snap.name;

  if (hasProgress) {
    const doneCount = [snap.name, snap.categoryName, flags.servicesExist, flags.hoursSet, flags.couponCreated].filter(Boolean).length;
    const salonName = snap.name || null;

    const responseTpl = { action: 'welcome_back', data: { salonName, doneCount } };
    try {
      return await formatResponse(responseTpl, lang, session);
    } catch {
      return lang === 'vi'
        ? `Dạ chào anh/chị${salonName ? ` (${salonName})` : ''}. Hôm nay mình xử lý gì nha?`
        : `Welcome back${salonName ? ` to ${salonName}` : ''}. What needs attention today?`;
    }
  }

  // New user — standard greeting
  const responseTpl = { action: 'greet', data: {} };
  try {
    return await formatResponse(responseTpl, lang, session);
  } catch {
    return lang === 'vi'
      ? 'Dạ em là Naily, em ở đây hỗ trợ cho tiệm. Anh/chị cần gì cứ nói với em nha.'
      : "Hi, I'm Naily. I'm here to help with your salon whenever you need. You can ask me anything, or we can set up a few basics when you're ready.";
  }
}

async function _routeIntent(analysis, session, message, fileData) {
  const { intent } = analysis;

  if (isPhaseLater(intent)) {
    return { responseTpl: { action: 'phase_later', data: { intent } }, stateUpdates: { phase: 'IDLE', activeIntent: null } };
  }
  if (intent === 'CHITCHAT') {
    return { responseTpl: { action: 'chitchat', data: { userMessage: message } }, stateUpdates: { phase: 'IDLE' } };
  }
  if (intent === 'UNKNOWN') {
    return { responseTpl: { action: 'unknown', data: { userMessage: message } }, stateUpdates: { phase: 'IDLE' } };
  }

  if (isPhaseNow(intent)) {
    const handler = getHandler(intent);
    if (handler) {
      return handler.handle(session, message, analysis, fileData);
    }
  }

  return { responseTpl: { action: 'unknown', data: {} }, stateUpdates: { phase: 'IDLE' } };
}

const PREREQUISITE_ACTIONS = new Set([
  'needs_profile', 'needs_services', 'google_not_ready',
]);

function _enrichPrerequisiteResponse(handlerResult, userMessage) {
  const action = handlerResult?.responseTpl?.action;
  if (!action || !PREREQUISITE_ACTIONS.has(action)) return;

  const data = handlerResult.responseTpl.data || {};
  if (data.askedAbout) return; // handler already set it

  // Derive a short goal phrase from the user's message
  const msg = (userMessage || '').trim();
  if (msg.length < 5) return;

  const maxLen = 60;
  data.askedAbout = msg.length > maxLen ? msg.slice(0, maxLen) + '...' : msg;
  handlerResult.responseTpl.data = data;
}

async function _enrichFields(analysis, businessId) {
  const fields = analysis.extractedFields;
  if (!fields) return;

  if (fields.category && !fields._categoryResolved) {
    const resolved = resolveCategory(fields.category);
    fields._categoryResolved = resolved;
  }

  if (fields.hours && !fields._hoursParsed) {
    const parsed = await parseOperatingHours(fields.hours, businessId);
    fields._hoursParsed = parsed;
  }

  if (fields.servicePrice !== undefined) {
    fields.servicePrice = parsePrice(fields.servicePrice);
  }
  if (fields.serviceDuration !== undefined) {
    fields.serviceDuration = parseDuration(fields.serviceDuration);
  }
  if (fields.discountValue !== undefined) {
    fields.discountValue = parsePrice(fields.discountValue);
  }

  // Fallback: detect phone numbers from raw message if LLM missed it
  if (!fields.phoneNumber && analysis._rawMessage) {
    const digits = analysis._rawMessage.replace(/\D/g, '');
    if (digits.length >= 10 && digits.length <= 11 && /^\d+$/.test(analysis._rawMessage.trim().replace(/[\s\-().+]/g, ''))) {
      fields.phoneNumber = digits;
    }
  }
}

async function _saveAnyExtractedFields(session, analysis) {
  const fields = analysis.extractedFields || {};
  const snap = session.businessSnapshot;
  const bizId = session.businessId;
  let absorbed = null;

  if (fields.name && !snap.name) {
    snap.name = fields.name;
    if (bizId) {
      try { await prisma.new_business.update({ where: { id: Number(bizId) }, data: { name: fields.name } }); } catch {}
    }
  }
  if (fields._categoryResolved?.categoryId && !snap.categoryId) {
    const r = fields._categoryResolved;
    snap.categoryId = String(r.categoryId);
    snap.categoryName = r.categoryName;
    const data = { category_id: String(r.categoryId), category_name: r.categoryName };
    if (r.subcategoryId) {
      snap.subcategoryId = String(r.subcategoryId);
      snap.subcategoryName = r.subcategoryName;
      data.subcategory_id = String(r.subcategoryId);
      data.subcategory_name = r.subcategoryName;
    }
    if (bizId) {
      try { await prisma.new_business.update({ where: { id: Number(bizId) }, data }); } catch {}
    }
  }
  if (fields.email && !snap.email) {
    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (emailRegex.test(fields.email)) {
      snap.email = fields.email;
      absorbed = 'email';
      if (bizId) {
        try { await prisma.new_business.update({ where: { id: Number(bizId) }, data: { email: fields.email } }); } catch {}
      }
    }
  }
  if (fields.phoneNumber) {
    const digits = String(fields.phoneNumber).replace(/\D/g, '');
    if (digits.length >= 10) {
      snap.phone = digits;
      absorbed = 'phone';
      if (bizId) {
        try { await prisma.new_business.update({ where: { id: Number(bizId) }, data: { phone_number: digits } }); } catch {}
      }
    }
  }
  return absorbed;
}

function _inferIntentFromFields(analysis) {
  const f = analysis.extractedFields || {};
  if (f.hours || f._hoursParsed) return 'SETUP_HOURS';
  if (f.name || f.category) return 'SETUP_PROFILE';
  if (f.serviceName) return 'SETUP_SERVICES';
  if (f.discountValue || f.discountType) return 'RETENTION_HELP';
  if (f.slowDays) return 'SLOW_DAYS';
  if (f.email) return 'SETUP_EMAIL';
  if (f.address) return 'SETUP_ADDRESS';
  if (f.websiteUrl || f.facebookUrl || f.instagramUrl || f.tiktokUrl) return 'SETUP_SOCIAL';
  if (f.operatingSince) return 'SETUP_OPERATING_SINCE';
  if (f.lastMinuteHours) return 'SETUP_LAST_MINUTE_BOOKING';
  if (f.technicianName) return 'SETUP_TECHNICIAN';
  return null;
}

function _fallbackResult(action) {
  return { responseTpl: { action, data: {} }, stateUpdates: { phase: 'IDLE' } };
}

module.exports = new AppHubChatEngine();
