const prisma = require('../../../../config/database');

const ROTATION_FLAG = 'rotationConfigured';

async function handle(session, message, analysis) {
  const businessId = session.businessId;

  if (session.flags[ROTATION_FLAG]) {
    return {
      responseTpl: { action: 'rotation_already_configured', data: { rotationMode: session.flags.rotation_mode || 'normal' } },
      stateUpdates: { phase: 'IDLE', activeIntent: null },
    };
  }

  const subStep = session.state.subStep;

  switch (subStep) {
    case 'rotation:groups':
      return _handleConfigureGroups(session, message, analysis, businessId);
    case 'rotation:weights':
      return _handleConfigureWeights(session, message, analysis, businessId);
    case 'rotation:confirm':
      return _handleConfirm(session, message, analysis, businessId);
    default:
      return _handleAskRotation(session, message, analysis, businessId);
  }
}

async function _handleAskRotation(session, message, analysis, businessId) {
  const normalizedMsg = (message || '').toLowerCase().trim();

  if (!session.state.subStep) {
    return {
      responseTpl: { action: 'ask_rotation', data: {} },
      stateUpdates: {
        activeIntent: 'SETUP_ROTATION',
        subStep: 'rotation:ask',
        phase: 'AWAITING_RESPONSE',
        awaitingField: 'useRotation',
        awaitingType: 'confirm',
      },
    };
  }

  const isYes = analysis.confirmed || /\b(yes|yeah|yep|sure|absolutely|we do|rotation|fair|turn)\b/i.test(normalizedMsg);
  const isNo = analysis.declined || /\b(no|nah|nope|don't|not|manual|skip)\b/i.test(normalizedMsg);

  if (isYes) {
    return {
      responseTpl: { action: 'rotation_enabled', data: {} },
      stateUpdates: {
        activeIntent: 'SETUP_ROTATION',
        subStep: 'rotation:groups',
        phase: 'AWAITING_RESPONSE',
        awaitingField: 'groupType',
        awaitingType: 'confirm',
      },
    };
  }

  if (isNo) {
    await _setRotationMode(businessId, 'normal');
    return {
      responseTpl: { action: 'rotation_skipped', data: {} },
      stateUpdates: { subStep: null, phase: 'IDLE', activeIntent: null, awaitingField: null, awaitingType: null },
      flagUpdates: { [ROTATION_FLAG]: true, rotation_mode: 'normal' },
    };
  }

  return {
    responseTpl: { action: 'ask_rotation_clarify', data: {} },
    stateUpdates: {
      activeIntent: 'SETUP_ROTATION',
      subStep: 'rotation:ask',
      phase: 'AWAITING_RESPONSE',
      awaitingField: 'useRotation',
      awaitingType: 'confirm',
    },
  };
}

async function _handleConfigureGroups(session, message, analysis, businessId) {
  const normalizedMsg = (message || '').toLowerCase().trim();

  const isEveryone = analysis.confirmed || /\b(everyone|every one|all|same|everything|universal)\b/i.test(normalizedMsg);
  const isSpecialized = /\b(specialize|different|separate|some|nail|hair|wax|groups?)\b/i.test(normalizedMsg);

  if (isEveryone) {
    await _createDefaultRotationGroup(businessId);
    return {
      responseTpl: { action: 'rotation_single_group_created', data: {} },
      stateUpdates: {
        activeIntent: 'SETUP_ROTATION',
        subStep: 'rotation:weights',
        phase: 'AWAITING_RESPONSE',
        awaitingField: 'hasWeights',
        awaitingType: 'confirm',
      },
    };
  }

  if (isSpecialized) {
    const groups = await _createCategoryBasedRotationGroups(businessId);
    return {
      responseTpl: {
        action: 'rotation_category_groups_created',
        data: { groupCount: groups.length, groupNames: groups.map(g => g.name).join(', ') },
      },
      stateUpdates: {
        activeIntent: 'SETUP_ROTATION',
        subStep: 'rotation:weights',
        phase: 'AWAITING_RESPONSE',
        awaitingField: 'hasWeights',
        awaitingType: 'confirm',
      },
    };
  }

  return {
    responseTpl: { action: 'rotation_groups_clarify', data: {} },
    stateUpdates: {
      activeIntent: 'SETUP_ROTATION',
      subStep: 'rotation:groups',
      phase: 'AWAITING_RESPONSE',
      awaitingField: 'groupType',
      awaitingType: 'confirm',
    },
  };
}

async function _handleConfigureWeights(session, message, analysis, businessId) {
  const normalizedMsg = (message || '').toLowerCase().trim();

  const noWeights = analysis.declined || /\b(no|same|equal|everyone equal|nah)\b/i.test(normalizedMsg);
  const hasWeights = analysis.confirmed || /\b(yes|senior|junior|different|levels?|seniority)\b/i.test(normalizedMsg);

  if (noWeights) {
    return {
      responseTpl: { action: 'rotation_weights_equal', data: {} },
      stateUpdates: {
        activeIntent: 'SETUP_ROTATION',
        subStep: 'rotation:confirm',
        phase: 'AWAITING_RESPONSE',
        awaitingField: 'confirmRotation',
        awaitingType: 'confirm',
      },
    };
  }

  if (hasWeights) {
    await _setDefaultWeights(businessId);
    return {
      responseTpl: { action: 'rotation_weights_configured', data: {} },
      stateUpdates: {
        activeIntent: 'SETUP_ROTATION',
        subStep: 'rotation:confirm',
        phase: 'AWAITING_RESPONSE',
        awaitingField: 'confirmRotation',
        awaitingType: 'confirm',
      },
    };
  }

  return {
    responseTpl: { action: 'rotation_weights_clarify', data: {} },
    stateUpdates: {
      activeIntent: 'SETUP_ROTATION',
      subStep: 'rotation:weights',
      phase: 'AWAITING_RESPONSE',
      awaitingField: 'hasWeights',
      awaitingType: 'confirm',
    },
  };
}

async function _handleConfirm(session, message, analysis, businessId) {
  const normalizedMsg = (message || '').toLowerCase().trim();

  const isYes = analysis.confirmed || /\b(yes|activate|go|confirm|do it|let's go|sure)\b/i.test(normalizedMsg);
  const isNo = analysis.declined || /\b(no|wait|hold|cancel|not yet)\b/i.test(normalizedMsg);

  if (isYes) {
    await _setRotationMode(businessId, 'chia_turn');
    return {
      responseTpl: { action: 'chia_turn_activated', data: {} },
      stateUpdates: { subStep: null, phase: 'IDLE', activeIntent: null, awaitingField: null, awaitingType: null },
      flagUpdates: { [ROTATION_FLAG]: true, rotation_mode: 'chia_turn' },
    };
  }

  if (isNo) {
    return {
      responseTpl: { action: 'chia_turn_delayed', data: {} },
      stateUpdates: { subStep: null, phase: 'IDLE', activeIntent: null, awaitingField: null, awaitingType: null },
      flagUpdates: { [ROTATION_FLAG]: true, rotation_mode: 'normal' },
    };
  }

  return {
    responseTpl: { action: 'rotation_confirm_clarify', data: {} },
    stateUpdates: {
      activeIntent: 'SETUP_ROTATION',
      subStep: 'rotation:confirm',
      phase: 'AWAITING_RESPONSE',
      awaitingField: 'confirmRotation',
      awaitingType: 'confirm',
    },
  };
}

// ── Helpers ──

async function _setRotationMode(businessId, mode) {
  if (!businessId) return;
  try {
    await prisma.new_business.update({
      where: { id: Number(businessId) },
      data: { rotation_mode: mode },
    });
  } catch (err) {
    console.error('[AppHub:SetupRotation] rotation_mode update failed:', err.message);
  }
}

async function _createDefaultRotationGroup(businessId) {
  if (!businessId) return null;
  try {
    const group = await prisma.rotation_group.create({
      data: { business_id: Number(businessId), name: 'All Services', is_default: true },
    });

    const services = await prisma.business_custom_service.findMany({
      where: { business_id: Number(businessId), status: 'active' },
      select: { id: true },
    });

    if (services.length > 0) {
      await prisma.rotation_group_service.createMany({
        data: services.map(s => ({ rotation_group_id: group.id, service_id: s.id })),
        skipDuplicates: true,
      });
    }

    const technicians = await prisma.technician.findMany({
      where: { business_id: Number(businessId), status: 'active' },
      select: { id: true },
    });

    if (technicians.length > 0) {
      await prisma.rotation_group_technician.createMany({
        data: technicians.map(t => ({ rotation_group_id: group.id, technician_id: t.id })),
        skipDuplicates: true,
      });
    }

    return group;
  } catch (err) {
    console.error('[AppHub:SetupRotation] createDefaultRotationGroup failed:', err.message);
    return null;
  }
}

async function _createCategoryBasedRotationGroups(businessId) {
  if (!businessId) return [];
  try {
    const services = await prisma.business_custom_service.findMany({
      where: { business_id: Number(businessId), status: 'active' },
      select: { id: true, category: true },
    });

    const categoryMap = {};
    for (const service of services) {
      const catName = service.category || 'General';
      if (!categoryMap[catName]) categoryMap[catName] = [];
      categoryMap[catName].push(service.id);
    }

    const groups = [];
    let sortOrder = 0;

    for (const [catName, serviceIds] of Object.entries(categoryMap)) {
      const group = await prisma.rotation_group.create({
        data: {
          business_id: Number(businessId),
          name: catName,
          is_default: sortOrder === 0,
          sort_order: sortOrder++,
        },
      });

      await prisma.rotation_group_service.createMany({
        data: serviceIds.map(sid => ({ rotation_group_id: group.id, service_id: sid })),
        skipDuplicates: true,
      });

      const technicians = await prisma.technician.findMany({
        where: {
          business_id: Number(businessId),
          status: 'active',
          service_assignments: { some: { service_id: { in: serviceIds } } },
        },
        select: { id: true },
      });

      if (technicians.length > 0) {
        await prisma.rotation_group_technician.createMany({
          data: technicians.map(t => ({ rotation_group_id: group.id, technician_id: t.id })),
          skipDuplicates: true,
        });
      }

      groups.push(group);
    }

    return groups;
  } catch (err) {
    console.error('[AppHub:SetupRotation] createCategoryBasedRotationGroups failed:', err.message);
    return [];
  }
}

async function _setDefaultWeights(businessId) {
  if (!businessId) return;
  try {
    const technicians = await prisma.technician.findMany({
      where: { business_id: Number(businessId), status: 'active' },
      select: { id: true, joining_date: true },
    });

    for (const tech of technicians) {
      let seniorityLevel = 'mid';
      let rotationWeight = 1.00;

      if (tech.joining_date) {
        const monthsWorked = Math.floor(
          (Date.now() - new Date(tech.joining_date).getTime()) / (1000 * 60 * 60 * 24 * 30)
        );
        if (monthsWorked > 24) {
          seniorityLevel = 'senior';
          rotationWeight = 1.50;
        } else if (monthsWorked < 6) {
          seniorityLevel = 'junior';
          rotationWeight = 0.80;
        }
      }

      await prisma.technician.update({
        where: { id: tech.id },
        data: { seniority_level: seniorityLevel, rotation_weight: rotationWeight },
      });
    }
  } catch (err) {
    console.error('[AppHub:SetupRotation] setDefaultWeights failed:', err.message);
  }
}

module.exports = { handle, ROTATION_FLAG, _createDefaultRotationGroup };
