async function handle(session, message, analysis) {
  const flags = session.flags;
  const snap = session.businessSnapshot;

  // Returning user — provide contextual welcome back
  if (flags.hasGreeted && session.state.turnCount > 0) {
    const done = [];
    if (snap.name) done.push(snap.name);
    if (flags.servicesExist) done.push('services');
    if (flags.hoursSet) done.push('hours');
    if (flags.couponCreated) done.push('a promotion');

    return {
      responseTpl: {
        action: done.length > 0 ? 'welcome_back' : 'chitchat',
        data: { completedItems: done },
      },
      stateUpdates: { activeIntent: 'GREETING', phase: 'IDLE' },
    };
  }

  return {
    responseTpl: { action: 'greet', data: {} },
    stateUpdates: { activeIntent: 'GREETING', subStep: 'greeting:done', phase: 'IDLE' },
    flagUpdates: { hasGreeted: true },
  };
}

module.exports = { handle };
