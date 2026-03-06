const prisma = require('../../../../config/database');

async function handle(session, message, analysis, fileData) {
  const snap = session.businessSnapshot;
  const subStep = session.state.subStep;
  const fields = analysis?.extractedFields || {};

  if (!snap.name || !snap.categoryId) {
    return {
      responseTpl: { action: 'needs_profile', data: {} },
      stateUpdates: { activeIntent: 'SETUP_SERVICES', returnToIntent: 'SETUP_SERVICES', phase: 'IDLE' },
    };
  }

  // ── Check for "upload menu" at any point in the services flow ──
  if (_wantsMenuUpload(message, fields)) {
    return {
      responseTpl: { action: 'menu_upload_prompt', data: {} },
      uiPayload: { ui: 'menu_upload' },
      stateUpdates: {
        activeIntent: 'SETUP_SERVICES', subStep: 'services:awaiting_menu_upload',
        phase: 'AWAITING_RESPONSE', awaitingField: 'menuFile', awaitingType: 'file',
      },
    };
  }

  // ── Awaiting menu file upload ──
  if (subStep === 'services:awaiting_menu_upload') {
    if (fileData?.url) {
      return await _startMenuExtraction(session, fileData);
    }
    return {
      responseTpl: { action: 'menu_upload_prompt', data: {} },
      uiPayload: { ui: 'menu_upload' },
      stateUpdates: { phase: 'AWAITING_RESPONSE', awaitingField: 'menuFile', awaitingType: 'file' },
    };
  }

  // ── User confirmed predefined → show service selector UI ──
  if (subStep === 'services:ask_predefined') {
    if (analysis.confirmed) {
      const PredefinedSvc = require('../../../../services/predefinedServiceAssignment.service');
      const preset = PredefinedSvc.getGroupedPreset(parseInt(snap.subcategoryId));
      return {
        responseTpl: { action: 'service_preset_select', data: { subcategory: snap.subcategoryName } },
        uiPayload: { ui: 'service_selector', servicePreset: preset },
        stateUpdates: {
          activeIntent: 'SETUP_SERVICES', subStep: 'services:awaiting_selection',
          phase: 'AWAITING_RESPONSE', awaitingField: 'selectedServiceIndices', awaitingType: 'json',
        },
      };
    }
    if (analysis.declined || analysis.skipped) {
      return {
        responseTpl: { action: 'ask_custom_service', data: {} },
        stateUpdates: { subStep: 'services:ask_name', previousSubStep: 'services:ask_predefined', phase: 'AWAITING_RESPONSE', awaitingField: 'serviceName', awaitingType: 'text' },
      };
    }
    return {
      responseTpl: { action: 'ask_predefined_services', data: { subcategory: snap.subcategoryName } },
      stateUpdates: { phase: 'AWAITING_RESPONSE', awaitingField: 'usePredefined', awaitingType: 'confirm' },
    };
  }

  // ── Awaiting user's selection from the service selector UI ──
  if (subStep === 'services:awaiting_selection') {
    const selectedIndices = _parseSelectedIndices(message, fields);
    if (!selectedIndices || selectedIndices.length === 0) {
      const PredefinedSvc = require('../../../../services/predefinedServiceAssignment.service');
      const preset = PredefinedSvc.getGroupedPreset(parseInt(snap.subcategoryId));
      return {
        responseTpl: { action: 'service_preset_select', data: { subcategory: snap.subcategoryName } },
        uiPayload: { ui: 'service_selector', servicePreset: preset },
        stateUpdates: { phase: 'AWAITING_RESPONSE', awaitingField: 'selectedServiceIndices', awaitingType: 'json' },
      };
    }

    const count = await _assignSelectedAndActivate(session.businessId, snap.subcategoryId, selectedIndices);
    const serviceCount = await _getServiceCount(session.businessId);

    if (!session.flags.defaultTechnicianCreated) {
      try {
        const { _createDefaultTechnician } = require('./setupTechnician.handler');
        await _createDefaultTechnician(session.businessId, snap);
      } catch {}
    }

    return {
      responseTpl: { action: 'services_selected_done', data: { hoursSet: session.flags.hoursSet } },
      stateUpdates: { subStep: 'services:done', phase: 'IDLE', activeIntent: null, awaitingField: null, awaitingType: null },
      flagUpdates: { servicesExist: true, servicesPredefinedUsed: true, defaultTechnicianCreated: true },
      snapshotUpdates: { serviceCount },
    };
  }

  // ── Custom service flow: ask name ──
  if (subStep === 'services:ask_name') {
    const name = fields.serviceName || (analysis.isAnsweringQuestion ? message.trim() : null);
    if (!name || name.length < 2) {
      return {
        responseTpl: { action: 'ask_custom_service', data: {} },
        stateUpdates: { phase: 'AWAITING_RESPONSE', awaitingField: 'serviceName', awaitingType: 'text' },
      };
    }
    const draft = { name };
    if (fields.servicePrice) draft.price = fields.servicePrice;
    if (fields.serviceDuration) draft.duration = fields.serviceDuration;

    if (draft.price && draft.duration) {
      await _createService(session.businessId, draft);
      const serviceCount = await _getServiceCount(session.businessId);
      return {
        responseTpl: { action: 'ask_more_services', data: { serviceName: name } },
        stateUpdates: { subStep: 'services:ask_more', phase: 'AWAITING_RESPONSE', awaitingField: 'addMore', awaitingType: 'confirm' },
        flagUpdates: { servicesExist: true },
        snapshotUpdates: { serviceCount },
        collectionUpdates: { tempServiceDraft: null },
      };
    }

    return {
      responseTpl: { action: 'ask_service_price', data: { serviceName: name } },
      stateUpdates: { subStep: 'services:ask_price', phase: 'AWAITING_RESPONSE', awaitingField: 'servicePrice', awaitingType: 'number' },
      collectionUpdates: { tempServiceDraft: draft },
    };
  }

  if (subStep === 'services:ask_price') {
    const draft = session.collection.tempServiceDraft || {};
    draft.price = fields.servicePrice || _extractNumber(message) || 0;
    return {
      responseTpl: { action: 'ask_service_duration', data: { serviceName: draft.name } },
      stateUpdates: { subStep: 'services:ask_duration', phase: 'AWAITING_RESPONSE', awaitingField: 'serviceDuration', awaitingType: 'number' },
      collectionUpdates: { tempServiceDraft: draft },
    };
  }

  if (subStep === 'services:ask_duration') {
    const draft = session.collection.tempServiceDraft || {};
    draft.duration = fields.serviceDuration || _extractNumber(message) || 30;
    await _createService(session.businessId, draft);
    const serviceCount = await _getServiceCount(session.businessId);
    return {
      responseTpl: { action: 'ask_more_services', data: { serviceName: draft.name } },
      stateUpdates: { subStep: 'services:ask_more', phase: 'AWAITING_RESPONSE', awaitingField: 'addMore', awaitingType: 'confirm' },
      flagUpdates: { servicesExist: true },
      snapshotUpdates: { serviceCount },
      collectionUpdates: { tempServiceDraft: null },
    };
  }

  if (subStep === 'services:ask_more') {
    if (analysis.confirmed) {
      return {
        responseTpl: { action: 'ask_custom_service', data: {} },
        stateUpdates: { subStep: 'services:ask_name', phase: 'AWAITING_RESPONSE', awaitingField: 'serviceName', awaitingType: 'text' },
      };
    }
    return {
      responseTpl: { action: 'service_saved', data: { serviceName: 'all services' } },
      stateUpdates: { subStep: 'services:done', phase: 'IDLE', activeIntent: null, awaitingField: null, awaitingType: null },
    };
  }

  // ── Entry: offer predefined if available ──
  if (snap.subcategoryId && !session.flags.servicesPredefinedUsed) {
    const PredefinedSvc = require('../../../../services/predefinedServiceAssignment.service');
    const preview = PredefinedSvc.getServicePreview(parseInt(snap.subcategoryId));
    const examples = preview.hasServices
      ? preview.categoryBreakdown.slice(0, 3).map(c => c.name).join(', ')
      : '';
    return {
      responseTpl: { action: 'ask_predefined_services', data: { subcategory: snap.subcategoryName, examples } },
      stateUpdates: { activeIntent: 'SETUP_SERVICES', subStep: 'services:ask_predefined', phase: 'AWAITING_RESPONSE', awaitingField: 'usePredefined', awaitingType: 'confirm' },
    };
  }

  return {
    responseTpl: { action: 'ask_custom_service', data: {} },
    stateUpdates: { activeIntent: 'SETUP_SERVICES', subStep: 'services:ask_name', phase: 'AWAITING_RESPONSE', awaitingField: 'serviceName', awaitingType: 'text' },
  };
}

// ── Helpers ──

function _wantsMenuUpload(message, fields) {
  if (fields.uploadMenu) return true;
  const lower = (message || '').toLowerCase();
  return /upload\s*(my\s*)?menu|menu\s*(card|photo|image|picture)|my own (menu|services)|scan\s*(my\s*)?menu/i.test(lower);
}

function _parseSelectedIndices(message, fields) {
  if (fields.selectedServiceIndices) {
    const arr = Array.isArray(fields.selectedServiceIndices)
      ? fields.selectedServiceIndices
      : JSON.parse(fields.selectedServiceIndices);
    return arr.filter(i => typeof i === 'number' && i >= 0);
  }
  if (message && message.startsWith('__service_selection__')) return null;
  try {
    const parsed = JSON.parse(message);
    if (Array.isArray(parsed)) return parsed.filter(i => typeof i === 'number' && i >= 0);
    if (parsed.selectedServiceIndices) return parsed.selectedServiceIndices;
  } catch {}
  return null;
}

async function _assignSelectedAndActivate(businessId, subcategoryId, selectedIndices) {
  const PredefinedSvc = require('../../../../services/predefinedServiceAssignment.service');
  const result = await PredefinedSvc.assignSelectedServices(Number(businessId), parseInt(subcategoryId), selectedIndices);
  return result.servicesCreated || 0;
}

async function _startMenuExtraction(session, fileData) {
  try {
    const menuSvc = require('../../../business/services/menuExtraction/menuExtraction.service');
    const files = [{
      buffer: null,
      originalname: fileData.key?.split('/').pop() || 'menu.jpg',
      mimetype: fileData.type === 'pdf' ? 'application/pdf' : 'image/jpeg',
      s3Url: fileData.url,
      s3Key: fileData.key,
    }];
    const result = await menuSvc.startExtraction(Number(session.businessId), session.userId || 1, files);
    if (result.success) {
      return {
        responseTpl: { action: 'menu_extraction_started', data: {} },
        uiPayload: { ui: 'menu_extraction_polling', jobId: result.job.id, businessId: session.businessId },
        stateUpdates: { subStep: 'services:menu_processing', phase: 'IDLE', activeIntent: null, awaitingField: null, awaitingType: null },
        flagUpdates: { servicesExist: true },
      };
    }
    return {
      responseTpl: { action: 'menu_extraction_failed', data: { error: result.error } },
      stateUpdates: { subStep: 'services:ask_predefined', phase: 'AWAITING_RESPONSE', awaitingField: 'usePredefined', awaitingType: 'confirm' },
    };
  } catch (err) {
    console.error('[AppHub:SetupServices] Menu extraction start failed:', err.message);
    return {
      responseTpl: { action: 'menu_extraction_failed', data: {} },
      stateUpdates: { subStep: 'services:ask_predefined', phase: 'AWAITING_RESPONSE', awaitingField: 'usePredefined', awaitingType: 'confirm' },
    };
  }
}

async function _createService(businessId, draft) {
  if (!businessId) return;
  try {
    await prisma.business_custom_service.create({
      data: {
        business_id: Number(businessId),
        user_id: 1,
        name: draft.name,
        description: draft.name,
        category: 'Custom',
        pricing_type: 'fixed',
        advertised_price: draft.price || 0,
        real_price: draft.price || 0,
        duration: draft.duration || 30,
        is_active: true,
        status: 'active',
      },
    });
  } catch (err) {
    console.error('[AppHub:SetupServices] Service creation failed:', err.message);
  }
}

async function _getServiceCount(businessId) {
  if (!businessId) return 0;
  try {
    return await prisma.business_custom_service.count({ where: { business_id: Number(businessId), is_active: true } });
  } catch { return 0; }
}

function _extractNumber(text) {
  const match = String(text).match(/[\d.]+/);
  return match ? parseFloat(match[0]) : null;
}

module.exports = { handle };
