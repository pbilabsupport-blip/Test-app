const {
  json,
  readBody,
  requirePost,
  getSupabaseAdmin,
  normalizeEmail,
  verifyWithGumroad,
  isLicenseDead,
  findLicense,
  saveLicense,
  listSeats,
  insertSeat,
  touchSeat,
  publicError
} = require('./_lib');

const REVERIFY_INTERVAL_MS = 24 * 60 * 60 * 1000;

exports.handler = async function handler(event) {
  const methodError = requirePost(event);
  if (methodError) return methodError;

  try {
    const body = readBody(event);
    if (body === null) {
      return json(400, { success: false, code: 'BAD_REQUEST', error: 'Invalid request.' });
    }

    const licenseKey = String(body.licenseKey || '').trim();
    const email = normalizeEmail(body.email);
    const deviceId = String(body.deviceId || '').trim();
    const mode = body.mode || 'activate';

    if (!licenseKey || !email || !deviceId) {
      return json(400, {
        success: false,
        code: 'BAD_REQUEST',
        error: 'Email, license key, and device are required.'
      });
    }

    const supabase = getSupabaseAdmin();

    // 1. Release Mode (Logout)
    if (mode === 'release') {
      await supabase
        .from('device_seats')
        .delete()
        .eq('license_key', licenseKey)
        .eq('device_id', deviceId);
      return json(200, { success: true });
    }

    // 2. Check existing record in Supabase
    const dbLicense = await findLicense(supabase, licenseKey);

    if (dbLicense) {
      const dbEmail = normalizeEmail(dbLicense.email);
      if (dbEmail && dbEmail !== email) {
        return json(401, {
          success: false,
          code: 'EMAIL_MISMATCH',
          error: 'That license is registered to a different email.'
        });
      }
    }

    const dbIsActive = Boolean(dbLicense && dbLicense.is_active !== false && dbLicense.status !== 'inactive');

    // 3. Heartbeat Mode
    if (mode === 'heartbeat') {
      if (!dbLicense || !dbIsActive) {
        return json(401, {
          success: false,
          code: 'INVALID_LICENSE',
          error: 'That license is invalid or no longer active.'
        });
      }

      const updatedAt = dbLicense.updated_at ? new Date(dbLicense.updated_at).getTime() : 0;
      const needsReverify = !updatedAt || (Date.now() - updatedAt > REVERIFY_INTERVAL_MS);

      if (needsReverify) {
        const gumroadData = await verifyWithGumroad(licenseKey);
        if (gumroadData && gumroadData.success === true) {
          if (isLicenseDead(gumroadData)) {
            await saveLicense(supabase, { licenseKey, email: dbLicense.email, active: false });
            await supabase.from('device_seats').delete().eq('license_key', licenseKey);
            return json(401, {
              success: false,
              code: 'INVALID_LICENSE',
              error: 'That license is invalid or no longer active.'
            });
          }
          // Pass the stored email so a heartbeat can never re-bind the
          // license to a different address.
          await saveLicense(supabase, { licenseKey, email: dbLicense.email, active: true });
        } else if (gumroadData && !gumroadData.networkError) {
          // Gumroad answered and rejected the key outright: deactivate instead
          // of letting a refunded or cancelled license keep working for days.
          await saveLicense(supabase, { licenseKey, email: dbLicense.email, active: false });
          await supabase.from('device_seats').delete().eq('license_key', licenseKey);
          return json(401, {
            success: false,
            code: 'INVALID_LICENSE',
            error: 'That license is invalid or no longer active.'
          });
        }
        // networkError: keep the seat alive rather than lock out a paying
        // customer during a temporary Gumroad outage.
      }
    } else {
      // 4. Activate Mode
      const gumroadData = await verifyWithGumroad(licenseKey);

      if (gumroadData && gumroadData.success === true) {
        if (isLicenseDead(gumroadData)) {
          if (dbLicense) {
            await saveLicense(supabase, { licenseKey, email, active: false });
            await supabase.from('device_seats').delete().eq('license_key', licenseKey);
          }
          return json(401, {
            success: false,
            code: 'INVALID_LICENSE',
            error: 'This license was refunded, cancelled, or has expired.'
          });
        }

        const gumroadEmail = normalizeEmail(gumroadData.purchase && gumroadData.purchase.email);
        if (gumroadEmail && gumroadEmail !== email) {
          return json(401, {
            success: false,
            code: 'EMAIL_MISMATCH',
            error: 'That license is registered to a different email.'
          });
        }

        // A license stored without an email is unclaimed: bind it only when
        // Gumroad confirms the purchase email matches the caller, so the key
        // alone is not enough to claim it.
        const storedEmail = normalizeEmail(dbLicense && dbLicense.email);
        if (!storedEmail && !gumroadEmail) {
          return json(401, {
            success: false,
            code: 'EMAIL_MISMATCH',
            error: 'This license must be activated with its purchase email.'
          });
        }

        await saveLicense(supabase, {
          licenseKey,
          email: storedEmail || gumroadEmail || email,
          active: true
        });
      } else if (dbIsActive) {
        // Fallback: License was already verified as active in Supabase (e.g. via Gumroad Ping webhook)
        // Do NOT wipe an active DB record when Gumroad returns a product-config or network mismatch
        console.warn('Gumroad API check skipped/failed for already-active DB license:', gumroadData && gumroadData.message);
      } else {
        const reason = (gumroadData && (gumroadData.message || gumroadData.error)) || '';
        return json(401, {
          success: false,
          code: reason ? 'GUMROAD_REJECTED' : 'INVALID_LICENSE',
          error: reason
            ? `Gumroad verification failed: ${reason}`
            : 'That license key is invalid or no longer active.'
        });
      }
    }

    // 5. Enforce 2-Device Seat Limit
    const seats = await listSeats(supabase, licenseKey);
    const existing = seats.find((seat) => seat.device_id === deviceId);

    if (!existing) {
      if (seats.length >= 2) {
        return json(403, {
          success: false,
          code: 'SEAT_LIMIT',
          error: 'This license already has 2 devices. Release one from Lost Device.'
        });
      }
      const now = new Date().toISOString();
      await insertSeat(supabase, {
        license_key: licenseKey,
        email,
        device_id: deviceId,
        last_ping: now,
        last_seen: now
      });
    } else if (mode === 'heartbeat' || mode === 'activate') {
      await touchSeat(supabase, licenseKey, deviceId);
    }

    return json(200, { success: true, tier: 'pro', email });
  } catch (error) {
    return publicError(error);
  }
};
