async function handle(session, message, analysis) {
  return {
    responseTpl: { action: 'analytics_handoff', data: {} },
    stateUpdates: { phase: 'IDLE', activeIntent: null },
    handoff: {
      target: 'intelligence_chat',
      context: { message, businessId: session.businessId },
    },
  };
}

module.exports = { handle };
