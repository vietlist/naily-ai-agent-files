const prisma = require('../../../../config/database');

async function handle(session, message, analysis, fileData) {
  const subStep = session.state.subStep;

  if (session.flags.logoUploaded && !subStep?.startsWith('logo:')) {
    return {
      responseTpl: { action: 'logo_already_set', data: {} },
      stateUpdates: { phase: 'IDLE', activeIntent: null },
    };
  }

  // File was attached
  if (fileData?.url) {
    await _save(session.businessId, fileData.url);
    return {
      responseTpl: { action: 'logo_saved', data: {} },
      stateUpdates: { subStep: 'logo:done', phase: 'IDLE', activeIntent: null, awaitingField: null, awaitingType: null },
      flagUpdates: { logoUploaded: true },
      snapshotUpdates: { logoUrl: fileData.url },
    };
  }

  if (subStep === 'logo:awaiting_file') {
    if (analysis.skipped || analysis.declined) {
      return {
        responseTpl: { action: 'chitchat', data: {} },
        stateUpdates: { subStep: 'logo:done', phase: 'IDLE', activeIntent: null, awaitingField: null, awaitingType: null },
      };
    }
    return {
      responseTpl: { action: 'logo_awaiting', data: {} },
      stateUpdates: { phase: 'AWAITING_RESPONSE', awaitingField: 'logoFile', awaitingType: 'file' },
      uiPayload: { ui: 'file_upload', field: 'logo', accept: 'image/*', maxSizeMB: 5 },
    };
  }

  if (subStep === 'logo:ask') {
    if (analysis.confirmed) {
      return {
        responseTpl: { action: 'logo_awaiting', data: {} },
        stateUpdates: { subStep: 'logo:awaiting_file', phase: 'AWAITING_RESPONSE', awaitingField: 'logoFile', awaitingType: 'file' },
        uiPayload: { ui: 'file_upload', field: 'logo', accept: 'image/*', maxSizeMB: 5 },
      };
    }
    if (analysis.declined || analysis.skipped) {
      return {
        responseTpl: { action: 'chitchat', data: {} },
        stateUpdates: { subStep: 'logo:done', phase: 'IDLE', activeIntent: null, awaitingField: null, awaitingType: null },
      };
    }
  }

  // Entry point — if user already confirmed (e.g. "okay" to WHATS_NEXT suggestion), skip re-asking
  if (analysis.confirmed) {
    return {
      responseTpl: { action: 'logo_awaiting', data: {} },
      stateUpdates: { activeIntent: 'SETUP_LOGO', subStep: 'logo:awaiting_file', phase: 'AWAITING_RESPONSE', awaitingField: 'logoFile', awaitingType: 'file' },
      uiPayload: { ui: 'file_upload', field: 'logo', accept: 'image/*', maxSizeMB: 5 },
    };
  }

  return {
    responseTpl: { action: 'ask_logo', data: {} },
    stateUpdates: { activeIntent: 'SETUP_LOGO', subStep: 'logo:ask', phase: 'AWAITING_RESPONSE', awaitingField: 'logoWant', awaitingType: 'confirm' },
  };
}

async function _save(businessId, url) {
  if (!businessId) return;
  try {
    await prisma.new_business.update({ where: { id: Number(businessId) }, data: { logo_url: url } });
  } catch (err) {
    console.error('[AppHub:SetupLogo] DB update failed:', err.message);
  }
}

module.exports = { handle };
