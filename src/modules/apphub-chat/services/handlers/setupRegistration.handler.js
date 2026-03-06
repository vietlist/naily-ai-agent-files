const prisma = require('../../../../config/database');

async function handle(session, message, analysis, fileData) {
  const subStep = session.state.subStep;

  if (session.flags.registrationUploaded && !subStep?.startsWith('registration:')) {
    return {
      responseTpl: { action: 'registration_already_set', data: {} },
      stateUpdates: { phase: 'IDLE', activeIntent: null },
    };
  }

  // File was attached
  if (fileData?.url) {
    await _save(session.businessId, fileData.url);
    return {
      responseTpl: { action: 'registration_saved', data: {} },
      stateUpdates: { subStep: 'registration:done', phase: 'IDLE', activeIntent: null, awaitingField: null, awaitingType: null },
      flagUpdates: { registrationUploaded: true },
    };
  }

  if (subStep === 'registration:awaiting_file') {
    if (analysis.skipped || analysis.declined) {
      return {
        responseTpl: { action: 'chitchat', data: {} },
        stateUpdates: { subStep: 'registration:done', phase: 'IDLE', activeIntent: null, awaitingField: null, awaitingType: null },
      };
    }
    return {
      responseTpl: { action: 'registration_awaiting', data: {} },
      stateUpdates: { phase: 'AWAITING_RESPONSE', awaitingField: 'registrationFile', awaitingType: 'file' },
      uiPayload: { ui: 'file_upload', field: 'registration', accept: 'image/*,.pdf', maxSizeMB: 10 },
    };
  }

  if (subStep === 'registration:ask') {
    if (analysis.confirmed) {
      return {
        responseTpl: { action: 'registration_awaiting', data: {} },
        stateUpdates: { subStep: 'registration:awaiting_file', phase: 'AWAITING_RESPONSE', awaitingField: 'registrationFile', awaitingType: 'file' },
        uiPayload: { ui: 'file_upload', field: 'registration', accept: 'image/*,.pdf', maxSizeMB: 10 },
      };
    }
    if (analysis.declined || analysis.skipped) {
      return {
        responseTpl: { action: 'chitchat', data: {} },
        stateUpdates: { subStep: 'registration:done', phase: 'IDLE', activeIntent: null, awaitingField: null, awaitingType: null },
      };
    }
  }

  if (analysis.confirmed) {
    return {
      responseTpl: { action: 'registration_awaiting', data: {} },
      stateUpdates: { activeIntent: 'SETUP_REGISTRATION', subStep: 'registration:awaiting_file', phase: 'AWAITING_RESPONSE', awaitingField: 'registrationFile', awaitingType: 'file' },
      uiPayload: { ui: 'file_upload', field: 'registration', accept: 'image/*,.pdf', maxSizeMB: 10 },
    };
  }

  return {
    responseTpl: { action: 'ask_registration', data: {} },
    stateUpdates: { activeIntent: 'SETUP_REGISTRATION', subStep: 'registration:ask', phase: 'AWAITING_RESPONSE', awaitingField: 'registrationWant', awaitingType: 'confirm' },
  };
}

async function _save(businessId, url) {
  if (!businessId) return;
  try {
    await prisma.new_business.update({
      where: { id: Number(businessId) },
      data: {
        w9_form_url: url,
        w9_form_status: 'pending_review',
        w9_form_submitted_at: new Date(),
        verification_document_type: 'business_registration',
      },
    });
  } catch (err) {
    console.error('[AppHub:SetupRegistration] DB update failed:', err.message);
  }
}

module.exports = { handle };
