const intelligenceBridge = require('../intelligenceBridge.service');

const SUGGESTION_TO_INTENT = {
  setup_profile: 'SETUP_PROFILE',
  setup_services: 'SETUP_SERVICES',
  setup_hours: 'SETUP_HOURS',
  setup_email: 'SETUP_EMAIL',
  setup_address: 'SETUP_ADDRESS',
  setup_description: 'SETUP_DESCRIPTION',
  setup_walkin: 'SETUP_WALKIN',
  setup_technician: 'SETUP_TECHNICIAN',
  setup_rotation: 'SETUP_ROTATION',
  retention_help: 'RETENTION_HELP',
  slow_days: 'SLOW_DAYS',
  setup_social: 'SETUP_SOCIAL',
  setup_last_minute: 'SETUP_LAST_MINUTE_BOOKING',
  setup_testimonials: 'SETUP_TESTIMONIALS',
  setup_logo: 'SETUP_LOGO',
  setup_registration: 'SETUP_REGISTRATION',
  setup_operating_since: 'SETUP_OPERATING_SINCE',
};

async function handle(session, message, analysis) {
  const flags = session.flags;
  const greetFlag = flags.hasGreeted ? {} : { hasGreeted: true };
  const subStep = session.state.subStep;

  // User confirming a previous suggestion — route to that intent's handler
  if (subStep && subStep.startsWith('whats_next:suggest_') && (analysis.confirmed || analysis.isAnsweringQuestion)) {
    const suggestionKey = subStep.replace('whats_next:suggest_', '');
    const intent = SUGGESTION_TO_INTENT[suggestionKey];
    if (intent) {
      // Lazy require to avoid circular dependency with ./index
      const { getHandler } = require('./index');
      const handler = getHandler(intent);
      if (handler) {
        session.state.subStep = null;
        session.state.phase = 'IDLE';
        return handler.handle(session, message, analysis);
      }
    }
  }

  // User declined — find the next suggestion
  if (subStep && subStep.startsWith('whats_next:suggest_') && (analysis.declined || analysis.skipped)) {
    const declinedKey = subStep.replace('whats_next:suggest_', '');
    return _nextSuggestion(session, flags, greetFlag, declinedKey);
  }

  // Resume a paused flow if one exists
  if (session.state.pausedFlow) {
    const paused = session.state.pausedFlow;
    session.state.pausedFlow = null;
    const { getHandler } = require('./index');
    const handler = getHandler(paused.activeIntent);
    if (handler) {
      session.state.activeIntent = paused.activeIntent;
      session.state.subStep = paused.subStep;
      session.state.awaitingField = paused.awaitingField;
      session.state.awaitingType = paused.awaitingType;
      session.state.phase = 'AWAITING_RESPONSE';
      const resumeAnalysis = { ...analysis, confirmed: false, declined: false, skipped: false, isAnsweringQuestion: false };
      return handler.handle(session, '', resumeAnalysis);
    }
  }

  // Fresh WHATS_NEXT — find the first missing thing and suggest it
  return _nextSuggestion(session, flags, greetFlag, null);
}

async function _nextSuggestion(session, flags, greetFlag, skipPast) {
  const suggestions = [
    { flag: 'profileComplete', inv: true, key: 'setup_profile', reason: 'name and category unlock everything' },
    { flag: 'servicesExist', inv: true, key: 'setup_services', reason: 'services unlock most features' },
    { flag: 'hoursSet', inv: true, key: 'setup_hours', reason: 'hours help with scheduling' },
    { flag: 'emailSet', inv: true, key: 'setup_email', reason: 'email lets you reach customers' },
    { flag: 'addressSet', inv: true, key: 'setup_address', reason: 'address helps customers find you' },
    { flag: 'descriptionSet', inv: true, key: 'setup_description', reason: 'a description helps with search' },
    { flag: 'walkinSet', inv: true, key: 'setup_walkin', reason: 'walk-in settings help customers know if they can drop by' },
    { flag: 'defaultTechnicianCreated', inv: true, key: 'setup_technician', reason: 'adding technicians lets you manage your team' },
    { flag: 'rotationConfigured', inv: true, key: 'setup_rotation', reason: 'smart rotation assigns technicians fairly' },
    { flag: 'retentionDiscussed', also: 'couponCreated', inv: true, key: 'retention_help', reason: 'keep customers coming back' },
    { flag: 'slowDaysDiscussed', also: 'couponCreated', inv: true, key: 'slow_days', reason: 'fill quiet days' },
    { flag: 'socialSet', inv: true, key: 'setup_social', reason: 'social links help customers connect' },
    { flag: 'lastMinuteBookingSet', inv: true, key: 'setup_last_minute', reason: 'same-day bookings can fill empty slots' },
    { flag: 'testimonialsGenerated', inv: true, key: 'setup_testimonials', reason: 'testimonials build trust with new clients' },
    { flag: 'logoUploaded', inv: true, key: 'setup_logo', reason: 'a logo makes your page stand out' },
    { flag: 'registrationUploaded', inv: true, key: 'setup_registration', reason: 'registration builds credibility' },
    { flag: 'operatingSinceSet', inv: true, key: 'setup_operating_since', reason: 'shows your experience' },
  ];

  let taskCount = 0;
  let taskSummary = null;
  if (flags.servicesExist && flags.hoursSet && session.businessId) {
    try {
      taskSummary = await intelligenceBridge.getTaskSummary(session.businessId);
      taskCount = taskSummary?.count || 0;
    } catch {}
  }

  // Build a list of what's already done and what's available next
  const done = suggestions.filter(s => flags[s.flag] || (s.also && flags[s.also])).map(s => s.key);
  const available = suggestions.filter(s => s.inv && !flags[s.flag] && !(s.also && flags[s.also]));

  let pastSkipped = !skipPast;
  for (const s of available) {
    if (!pastSkipped) {
      if (s.key === skipPast) pastSkipped = true;
      continue;
    }

    const result = {
      responseTpl: {
        action: 'ask_whats_next',
        data: { suggestion: s.key, reason: s.reason, taskCount, doneCount: done.length, availableCount: available.length },
      },
      stateUpdates: {
        activeIntent: 'WHATS_NEXT',
        phase: 'AWAITING_RESPONSE',
        subStep: `whats_next:suggest_${s.key}`,
        awaitingField: 'confirm_suggestion',
        awaitingType: 'confirm',
      },
      flagUpdates: greetFlag,
    };
    if (taskSummary) result.taskSummary = taskSummary;
    return result;
  }

  const result = {
    responseTpl: { action: 'ask_whats_next', data: { suggestion: 'all_done', reason: 'core setup complete', taskCount } },
    stateUpdates: { activeIntent: 'WHATS_NEXT', phase: 'IDLE' },
    flagUpdates: greetFlag,
  };
  if (taskSummary) result.taskSummary = taskSummary;
  return result;
}

module.exports = { handle };
