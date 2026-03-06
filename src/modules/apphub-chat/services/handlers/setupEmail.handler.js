const prisma = require('../../../../config/database');

async function handle(session, message, analysis) {
  const subStep = session.state.subStep;
  const fields = analysis?.extractedFields || {};

  const email = fields.email || _extractEmail(message);

  // If email found in message, always save it (even if one exists — user wants to update)
  if (email && _isValidEmail(email)) {
    await _saveEmail(session.businessId, email);
    return {
      responseTpl: { action: 'email_saved', data: { email } },
      stateUpdates: { subStep: 'email:done', phase: 'IDLE', activeIntent: null, awaitingField: null, awaitingType: null },
      flagUpdates: { emailSet: true },
      snapshotUpdates: { email },
    };
  }

  if (session.flags.emailSet && session.businessSnapshot.email && subStep !== 'email:ask') {
    return {
      responseTpl: { action: 'email_already_set', data: { email: session.businessSnapshot.email } },
      stateUpdates: { phase: 'IDLE', activeIntent: null },
    };
  }

  if (subStep === 'email:ask' && analysis.isAnsweringQuestion) {
    return {
      responseTpl: { action: 'email_invalid', data: {} },
      stateUpdates: { phase: 'AWAITING_RESPONSE', awaitingField: 'email', awaitingType: 'text' },
    };
  }

  return {
    responseTpl: { action: 'ask_email', data: {} },
    stateUpdates: { activeIntent: 'SETUP_EMAIL', subStep: 'email:ask', phase: 'AWAITING_RESPONSE', awaitingField: 'email', awaitingType: 'text' },
  };
}

function _extractEmail(text) {
  const match = String(text).match(/[^\s@]+@[^\s@]+\.[^\s@]+/);
  return match ? match[0].toLowerCase() : null;
}

function _isValidEmail(email) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

async function _saveEmail(businessId, email) {
  if (!businessId) return;
  try {
    await prisma.new_business.update({ where: { id: Number(businessId) }, data: { email } });
  } catch (err) {
    console.error('[AppHub:SetupEmail] DB update failed:', err.message);
  }
}

module.exports = { handle };
