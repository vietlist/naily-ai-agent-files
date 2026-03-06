const prisma = require('../../../../config/database');

async function handle(session, message, analysis) {
  const snap = session.businessSnapshot;
  const subStep = session.state.subStep;
  const fields = analysis?.extractedFields || {};

  if (!session.flags.servicesExist) {
    return {
      responseTpl: { action: 'needs_services', data: {} },
      stateUpdates: { returnToIntent: 'SETUP_TECHNICIAN', phase: 'IDLE' },
    };
  }

  // Entry — if user already confirmed (e.g. from WHATS_NEXT), skip to asking name
  if (!subStep || subStep === 'technician:entry') {
    if (analysis.confirmed) {
      return {
        responseTpl: { action: 'ask_technician_name', data: {} },
        stateUpdates: { activeIntent: 'SETUP_TECHNICIAN', subStep: 'technician:ask_name', phase: 'AWAITING_RESPONSE', awaitingField: 'technicianName', awaitingType: 'text' },
      };
    }
    return {
      responseTpl: { action: 'ask_technician', data: { businessName: snap.name } },
      stateUpdates: { activeIntent: 'SETUP_TECHNICIAN', subStep: 'technician:soft_ask', phase: 'AWAITING_RESPONSE', awaitingField: 'hasTechnicians', awaitingType: 'confirm' },
    };
  }

  if (subStep === 'technician:soft_ask') {
    if (analysis.declined || analysis.skipped) {
      // Ensure default tech exists
      if (!session.flags.defaultTechnicianCreated) {
        await _createDefaultTechnician(session.businessId, snap);
      }
      return {
        responseTpl: { action: 'technician_default_ok', data: { businessName: snap.name } },
        stateUpdates: { subStep: 'technician:done', phase: 'IDLE', activeIntent: null, awaitingField: null, awaitingType: null },
        flagUpdates: { defaultTechnicianCreated: true },
      };
    }
    if (analysis.confirmed) {
      return {
        responseTpl: { action: 'ask_technician_name', data: {} },
        stateUpdates: { subStep: 'technician:ask_name', phase: 'AWAITING_RESPONSE', awaitingField: 'technicianName', awaitingType: 'text' },
      };
    }
    return {
      responseTpl: { action: 'ask_technician', data: { businessName: snap.name } },
      stateUpdates: { phase: 'AWAITING_RESPONSE', awaitingField: 'hasTechnicians', awaitingType: 'confirm' },
    };
  }

  if (subStep === 'technician:ask_name') {
    const name = fields.technicianName || (analysis.isAnsweringQuestion ? message.trim() : null);
    if (name && name.length >= 2) {
      await _createTechnician(session.businessId, name, snap);
      return {
        responseTpl: { action: 'technician_added_ask_more', data: { name } },
        stateUpdates: { subStep: 'technician:ask_more', phase: 'AWAITING_RESPONSE', awaitingField: 'moreTechnicians', awaitingType: 'confirm' },
        flagUpdates: { defaultTechnicianCreated: true },
      };
    }
    return {
      responseTpl: { action: 'ask_technician_name', data: {} },
      stateUpdates: { phase: 'AWAITING_RESPONSE', awaitingField: 'technicianName', awaitingType: 'text' },
    };
  }

  if (subStep === 'technician:ask_more') {
    if (analysis.confirmed) {
      return {
        responseTpl: { action: 'ask_technician_name', data: {} },
        stateUpdates: { subStep: 'technician:ask_name', phase: 'AWAITING_RESPONSE', awaitingField: 'technicianName', awaitingType: 'text' },
      };
    }
    return {
      responseTpl: { action: 'technician_done', data: {} },
      stateUpdates: { subStep: 'technician:done', phase: 'IDLE', activeIntent: null, awaitingField: null, awaitingType: null },
    };
  }

  return {
    responseTpl: { action: 'ask_technician', data: { businessName: snap.name } },
    stateUpdates: { activeIntent: 'SETUP_TECHNICIAN', subStep: 'technician:soft_ask', phase: 'AWAITING_RESPONSE', awaitingField: 'hasTechnicians', awaitingType: 'confirm' },
  };
}

async function _createDefaultTechnician(businessId, snap) {
  if (!businessId) return;
  try {
    const existing = await prisma.technician.findFirst({ where: { business_id: Number(businessId), status: 'active' } });
    if (existing) return;
    await _createTechnician(businessId, snap.name || 'Salon', snap);
  } catch (err) {
    console.error('[AppHub:SetupTechnician] Default creation failed:', err.message);
  }
}

async function _createTechnician(businessId, name, snap) {
  if (!businessId) return;
  try {
    const tech = await prisma.technician.create({
      data: {
        business_id: Number(businessId),
        full_name: name,
        email_address: snap?.email || `${name.replace(/\s+/g, '.').toLowerCase()}@placeholder.naily`,
        phone_number: snap?.phone || '0000000000',
        status: 'active',
        allow_online_booking: true,
        display_on_website: true,
      },
    });

    // Assign all active services
    const services = await prisma.business_custom_service.findMany({
      where: { business_id: Number(businessId), is_active: true },
      select: { id: true },
    });
    if (services.length > 0) {
      await prisma.service_assigned_technician.createMany({
        data: services.map(s => ({ service_id: s.id, technician_id: tech.id })),
        skipDuplicates: true,
      });
    }
  } catch (err) {
    console.error('[AppHub:SetupTechnician] Technician creation failed:', err.message);
  }
}

module.exports = { handle, _createDefaultTechnician };
