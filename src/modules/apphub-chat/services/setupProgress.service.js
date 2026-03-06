const prisma = require('../../../config/database');

/**
 * Persists Naily setup flags to DB so they survive Redis session expiry.
 * One row per business. Flags are stored as a flat JSON object.
 */

async function loadFlags(businessId) {
  if (!businessId) return {};
  try {
    const row = await prisma.naily_setup_progress.findUnique({
      where: { business_id: Number(businessId) },
      select: { flags: true },
    });
    return (row?.flags && typeof row.flags === 'object') ? row.flags : {};
  } catch (err) {
    console.error('[SetupProgress] loadFlags failed:', err.message);
    return {};
  }
}

async function saveFlags(businessId, flags) {
  if (!businessId || !flags) return;
  try {
    await prisma.naily_setup_progress.upsert({
      where: { business_id: Number(businessId) },
      update: { flags, updated_at: new Date() },
      create: { business_id: Number(businessId), flags },
    });
  } catch (err) {
    console.error('[SetupProgress] saveFlags failed:', err.message);
  }
}

module.exports = { loadFlags, saveFlags };
