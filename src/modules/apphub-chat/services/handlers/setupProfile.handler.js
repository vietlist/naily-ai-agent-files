const prisma = require('../../../../config/database');
const { resolveCategory } = require('../fieldExtractor.service');

async function handle(session, message, analysis) {
  const snap = session.businessSnapshot;
  const subStep = session.state.subStep;
  const fields = analysis?.extractedFields || {};

  // ── Skip / Decline at any sub-step → close flow gracefully ──
  if (subStep && (analysis.skipped || analysis.declined)) {
    return {
      responseTpl: { action: 'flow_paused', data: {} },
      stateUpdates: { phase: 'IDLE', activeIntent: null, subStep: null, awaitingField: null, awaitingType: null },
    };
  }

  // Always absorb any fields the LLM extracted, regardless of sub-step
  await _absorbFields(session, fields);

  // If currently in a sub-step, handle the user's specific answer
  if (subStep === 'profile:ask_name') {
    if (fields.name || (analysis.isAnsweringQuestion && !analysis.confirmed && !analysis.declined && !analysis.skipped)) {
      const name = fields.name || message.trim();
      if (name && name.length >= 2 && !snap.name) {
        await _updateBusiness(session.businessId, { name });
        snap.name = name;
      }
    }
  }

  if (subStep === 'profile:ask_category') {
    if (!snap.categoryId) {
      const catText = fields.category || (analysis.isAnsweringQuestion ? message.trim() : null);
      if (catText) {
        const resolved = resolveCategory(catText);
        if (resolved.categoryId) {
          await _saveCategoryToBusiness(session.businessId, resolved);
          _applyCategoryToSnapshot(snap, resolved);
        }
      }
    }
  }

  if (subStep === 'profile:ask_description') {
    if (fields.description || analysis.isAnsweringQuestion) {
      const desc = fields.description || message.trim();
      if (desc && desc.length >= 3 && !snap.description) {
        await _updateBusiness(session.businessId, { description: desc });
        snap.description = desc;
      }
    }
  }

  // Determine what's still missing after absorption
  const missingName = !snap.name;
  const missingCategory = !snap.categoryId;

  if (missingName) {
    return {
      responseTpl: {
        action: 'ask_name',
        data: { capturedCategory: snap.categoryName || null },
      },
      stateUpdates: {
        activeIntent: 'SETUP_PROFILE', subStep: 'profile:ask_name', previousSubStep: subStep,
        phase: 'AWAITING_RESPONSE', awaitingField: 'name', awaitingType: 'text',
      },
      flagUpdates: { profileStarted: true },
    };
  }

  if (missingCategory) {
    return {
      responseTpl: { action: 'ask_category', data: {} },
      stateUpdates: {
        activeIntent: 'SETUP_PROFILE', subStep: 'profile:ask_category', previousSubStep: subStep,
        phase: 'AWAITING_RESPONSE', awaitingField: 'category', awaitingType: 'text',
      },
      flagUpdates: { profileStarted: true },
    };
  }

  // Name + category set — profile complete. Offer predefined services if available.
  if (!session.flags.servicesExist && snap.subcategoryId && !session.flags.servicesPredefinedUsed) {
    const PredefinedSvc = require('../../../../services/predefinedServiceAssignment.service');
    const preview = PredefinedSvc.getServicePreview(parseInt(snap.subcategoryId));
    const examples = preview.hasServices
      ? preview.categoryBreakdown.slice(0, 3).map(c => c.name).join(', ')
      : '';

    return {
      responseTpl: {
        action: 'profile_done_offer_services',
        data: { name: snap.name, subcategory: snap.subcategoryName, examples },
      },
      stateUpdates: {
        activeIntent: 'SETUP_SERVICES', subStep: 'services:ask_predefined', previousSubStep: subStep,
        phase: 'AWAITING_RESPONSE', awaitingField: 'usePredefined', awaitingType: 'confirm',
      },
      flagUpdates: { profileStarted: true, profileComplete: true },
    };
  }

  if (!snap.description) {
    return {
      responseTpl: { action: 'ask_description', data: {} },
      stateUpdates: {
        activeIntent: 'SETUP_PROFILE', subStep: 'profile:ask_description', previousSubStep: subStep,
        phase: 'AWAITING_RESPONSE', awaitingField: 'description', awaitingType: 'text',
      },
      flagUpdates: { profileStarted: true, profileComplete: true },
    };
  }

  return {
    responseTpl: { action: 'profile_saved', data: {} },
    stateUpdates: { subStep: 'profile:done', phase: 'IDLE', activeIntent: null, awaitingField: null, awaitingType: null },
    flagUpdates: { profileStarted: true, profileComplete: true },
  };
}

async function _absorbFields(session, fields) {
  const snap = session.businessSnapshot;

  if (fields.name && !snap.name) {
    snap.name = fields.name;
    await _updateBusiness(session.businessId, { name: fields.name });
  }

  if (!snap.categoryId) {
    const resolved = fields._categoryResolved?.categoryId ? fields._categoryResolved : (fields.category ? resolveCategory(fields.category) : null);
    if (resolved?.categoryId) {
      await _saveCategoryToBusiness(session.businessId, resolved);
      _applyCategoryToSnapshot(snap, resolved);
    }
  }

  if (fields.description && !snap.description) {
    snap.description = fields.description;
    await _updateBusiness(session.businessId, { description: fields.description });
  }
}

function _applyCategoryToSnapshot(snap, resolved) {
  snap.categoryId = String(resolved.categoryId);
  snap.categoryName = resolved.categoryName;
  if (resolved.subcategoryId) {
    snap.subcategoryId = String(resolved.subcategoryId);
    snap.subcategoryName = resolved.subcategoryName;
  }
}

async function _saveCategoryToBusiness(businessId, resolved) {
  if (!businessId) return;
  const data = {
    category_id: String(resolved.categoryId),
    category_name: resolved.categoryName,
  };
  if (resolved.subcategoryId) {
    data.subcategory_id = String(resolved.subcategoryId);
    data.subcategory_name = resolved.subcategoryName;
  }
  await _updateBusiness(businessId, data);
}

async function _updateBusiness(businessId, data) {
  if (!businessId) return;
  try {
    await prisma.new_business.update({ where: { id: Number(businessId) }, data });
  } catch (err) {
    console.error('[AppHub:SetupProfile] DB update failed:', err.message);
  }
}

module.exports = { handle };
