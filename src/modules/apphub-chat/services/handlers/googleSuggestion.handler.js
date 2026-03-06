/**
 * Soft Google Suggestion Handler
 *
 * Only activates when:
 *  - servicesExist AND hoursSet
 *  - Owner mentions growth, reviews, visibility, new clients, Google
 *  - googleSuggested is false (don't nag)
 *
 * This is Phase-Now: suggestion only, no OAuth or connection yet.
 */

async function handle(session, message, analysis) {
  const flags = session.flags;
  const subStep = session.state.subStep;

  // Handle confirmation from a previous google_not_ready suggestion
  if (subStep === 'google:awaiting_prereq' && (analysis.confirmed || analysis.isAnsweringQuestion)) {
    if (!flags.servicesExist) {
      const { getHandler } = require('./index');
      const svcHandler = getHandler('SETUP_SERVICES');
      if (svcHandler) return svcHandler.handle(session, message, { ...analysis, confirmed: true });
    }
    if (!flags.hoursSet) {
      const { getHandler } = require('./index');
      const hoursHandler = getHandler('SETUP_HOURS');
      if (hoursHandler) return hoursHandler.handle(session, message, analysis);
    }
  }

  if (!flags.servicesExist || !flags.hoursSet) {
    return {
      responseTpl: { action: 'google_not_ready', data: { needsServices: !flags.servicesExist, needsHours: !flags.hoursSet } },
      stateUpdates: {
        activeIntent: 'GOOGLE_SUGGESTION',
        subStep: 'google:awaiting_prereq',
        phase: 'AWAITING_RESPONSE',
        awaitingField: 'confirm_prereq',
        awaitingType: 'confirm',
        returnToIntent: 'GOOGLE_SUGGESTION',
      },
    };
  }

  if (flags.googleSuggested) {
    return {
      responseTpl: { action: 'google_already_suggested', data: {} },
      stateUpdates: { phase: 'IDLE', activeIntent: null },
    };
  }

  return {
    responseTpl: { action: 'suggest_google', data: {} },
    stateUpdates: { phase: 'IDLE', activeIntent: null },
    flagUpdates: { googleSuggested: true },
  };
}

module.exports = { handle };
