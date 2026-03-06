const prisma = require('../../../../config/database');

async function handle(session, message, analysis) {
  const subStep = session.state.subStep;
  const fields = analysis?.extractedFields || {};

  const address = fields.address || (message.trim().length > 10 ? message.trim() : null);

  // If address found in message, always save (even if one exists — user wants to update)
  if (address && address.length > 5) {
    const geo = await _geocode(address);
    await _save(session.businessId, address, geo);
    return {
      responseTpl: { action: 'address_saved', data: { address, timezone: geo?.timezone } },
      stateUpdates: { subStep: 'address:done', phase: 'IDLE', activeIntent: null, awaitingField: null, awaitingType: null },
      flagUpdates: { addressSet: true },
      snapshotUpdates: { address },
    };
  }

  if (session.flags.addressSet && session.businessSnapshot.address && subStep !== 'address:ask') {
    return {
      responseTpl: { action: 'address_already_set', data: { address: session.businessSnapshot.address } },
      stateUpdates: { phase: 'IDLE', activeIntent: null },
    };
  }

  if (analysis.skipped) {
    return {
      responseTpl: { action: 'chitchat', data: {} },
      stateUpdates: { phase: 'IDLE', activeIntent: null, awaitingField: null, awaitingType: null },
    };
  }

  return {
    responseTpl: { action: 'ask_address', data: {} },
    stateUpdates: { activeIntent: 'SETUP_ADDRESS', subStep: 'address:ask', phase: 'AWAITING_RESPONSE', awaitingField: 'address', awaitingType: 'text' },
  };
}

async function _geocode(address) {
  try {
    const url = `https://nominatim.openstreetmap.org/search?q=${encodeURIComponent(address)}&format=json&limit=1`;
    const resp = await fetch(url, {
      headers: { 'User-Agent': 'NailySalonApp/1.0' },
      signal: AbortSignal.timeout(8000),
    });
    if (!resp.ok) return null;
    const data = await resp.json();
    if (!data || data.length === 0) return null;
    const { lat, lon } = data[0];
    const timezone = _guessTimezone(parseFloat(lat), parseFloat(lon));
    return { lat: parseFloat(lat), lng: parseFloat(lon), timezone };
  } catch (err) {
    console.error('[AppHub:SetupAddress] Geocoding failed:', err.message);
    return null;
  }
}

function _guessTimezone(lat, lng) {
  // Simple US timezone estimation from longitude
  if (lng > -80) return 'America/New_York';
  if (lng > -90) return 'America/Chicago';
  if (lng > -105) return 'America/Denver';
  if (lng > -125) return 'America/Los_Angeles';
  return 'America/New_York';
}

async function _save(businessId, address, geo) {
  if (!businessId) return;
  try {
    const data = { address };
    if (geo) {
      data.latitude = geo.lat;
      data.longitude = geo.lng;
      if (geo.timezone) data.timezone = geo.timezone;
    }
    await prisma.new_business.update({ where: { id: Number(businessId) }, data });
  } catch (err) {
    console.error('[AppHub:SetupAddress] DB update failed:', err.message);
  }
}

module.exports = { handle };
