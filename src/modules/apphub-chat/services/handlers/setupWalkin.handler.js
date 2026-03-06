const prisma = require('../../../../config/database');

async function handle(session, message, analysis) {
  const subStep = session.state.subStep;

  if (session.flags.walkinSet) {
    const current = session.businessSnapshot.acceptsWalkIns;
    return {
      responseTpl: { action: 'walkin_already_set', data: { current } },
      stateUpdates: { phase: 'IDLE', activeIntent: null },
    };
  }

  // Detect affirmative/negative in initial message (e.g. "We accept walk-ins")
  const affirm = analysis.confirmed || /accept|yes|nhận|có nhận|walk.?in/i.test(message);
  const deny = analysis.declined || /no walk|don't accept|không nhận/i.test(message);

  if (subStep === 'walkin:ask' || affirm || deny) {
    if (affirm && !deny) {
      await _setWalkin(session.businessId, true);
      return {
        responseTpl: { action: 'walkin_saved', data: { value: true } },
        stateUpdates: { subStep: 'walkin:done', phase: 'IDLE', activeIntent: null, awaitingField: null, awaitingType: null },
        flagUpdates: { walkinSet: true },
        snapshotUpdates: { acceptsWalkIns: true },
      };
    }
    if (deny) {
      await _setWalkin(session.businessId, false);
      return {
        responseTpl: { action: 'walkin_saved', data: { value: false } },
        stateUpdates: { subStep: 'walkin:done', phase: 'IDLE', activeIntent: null, awaitingField: null, awaitingType: null },
        flagUpdates: { walkinSet: true },
      };
    }
    return {
      responseTpl: { action: 'ask_walkin', data: {} },
      stateUpdates: { activeIntent: 'SETUP_WALKIN', subStep: 'walkin:ask', phase: 'AWAITING_RESPONSE', awaitingField: 'walkin', awaitingType: 'confirm' },
    };
  }

  return {
    responseTpl: { action: 'ask_walkin', data: {} },
    stateUpdates: { activeIntent: 'SETUP_WALKIN', subStep: 'walkin:ask', phase: 'AWAITING_RESPONSE', awaitingField: 'walkin', awaitingType: 'confirm' },
  };
}

async function _setWalkin(businessId, value) {
  if (!businessId) return;
  try {
    await prisma.new_business.update({ where: { id: Number(businessId) }, data: { accepts_walk_ins: value } });
  } catch (err) {
    console.error('[AppHub:SetupWalkin] DB update failed:', err.message);
  }
}

module.exports = { handle };
