/**
 * Booking conflict checks and per-unit slot claims.
 *
 * A plain "read bookings, then push" lets two members book the same PC at the
 * same moment. Each PC (or console) and date has a claim list at
 * booking_slots/{date}/{unit}. Claiming runs a Firebase transaction, so of two
 * overlapping claims only the first one commits.
 */

export const BOOKING_SLOTS_PATH = "booking_slots";

const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;

/** Legacy rows name the first PlayStation "PS" or "PS1". */
export function normalizeUnit(unit) {
  const u = String(unit || "").trim().toUpperCase();
  if (u === "PS" || u === "PS1") return "PS-1";
  if (u === "PS2") return "PS-2";
  return u;
}

export function bookingUnits(booking) {
  const raw = Array.isArray(booking?.pcs) ? booking.pcs : (booking?.pc ? [booking.pc] : []);
  const units = raw.map(normalizeUnit).filter(Boolean);
  if (!units.length && booking?.deviceType && booking.deviceType !== "PC") {
    units.push(normalizeUnit(booking.deviceType));
  }
  return [...new Set(units)];
}

export function istDateKey(iso) {
  return new Date(new Date(iso).getTime() + IST_OFFSET_MS).toISOString().slice(0, 10);
}

function rangesOverlap(aStart, aEnd, bStart, bEnd) {
  return new Date(aStart) < new Date(bEnd) && new Date(aEnd) > new Date(bStart);
}

function holdsSlot(booking) {
  return !!booking && booking.status !== "Declined" && booking.start && booking.end;
}

/** Units in `booking` that an existing, non-declined booking already holds for an overlapping time. */
export function findBookingConflicts(bookings, booking, { ignoreId = null } = {}) {
  const want = new Set(bookingUnits(booking));
  const taken = new Set();
  for (const [id, other] of Object.entries(bookings || {})) {
    if (id === ignoreId || !holdsSlot(other)) continue;
    if (!rangesOverlap(booking.start, booking.end, other.start, other.end)) continue;
    for (const unit of bookingUnits(other)) {
      if (want.has(unit)) taken.add(unit);
    }
  }
  return [...taken];
}

function pruneEnded(claims, now) {
  const kept = {};
  for (const [id, c] of Object.entries(claims || {})) {
    if (c && c.end && new Date(c.end).getTime() > now) kept[id] = c;
  }
  return kept;
}

async function claimUnit(db, date, unit, claimId, booking) {
  const ref = db.ref(`${BOOKING_SLOTS_PATH}/${date}/${unit}`);
  // Firebase calls this with null before the server data arrives; returning a
  // value then is fine because a mismatch re-runs it with the real data.
  const tx = await ref.transaction((current) => {
    const claims = pruneEnded(current, Date.now());
    for (const [id, c] of Object.entries(claims)) {
      if (id !== claimId && rangesOverlap(booking.start, booking.end, c.start, c.end)) return;
    }
    claims[claimId] = { start: booking.start, end: booking.end, name: booking.name || "" };
    return claims;
  });
  return !!tx.committed;
}

export async function releaseBookingClaims(db, date, units, claimId) {
  await Promise.all(units.map((unit) =>
    db.ref(`${BOOKING_SLOTS_PATH}/${date}/${unit}/${claimId}`).remove().catch(() => {})
  ));
}

/**
 * Save a booking only if every unit is still free for that time.
 * Resolves { ok: true, id } or { ok: false, conflicts: [unit] }.
 */
export async function bookWithSlotCheck(db, bookingsPath, booking) {
  const units = bookingUnits(booking);
  if (!units.length) throw new Error("No PC or console selected");
  const date = istDateKey(booking.start);
  const id = db.ref(bookingsPath).push().key;
  const claimed = [];

  try {
    for (const unit of units) {
      if (!(await claimUnit(db, date, unit, id, booking))) {
        await releaseBookingClaims(db, date, claimed, id);
        return { ok: false, conflicts: [unit] };
      }
      claimed.push(unit);
    }

    // Bookings made before slot claims existed have no claim, so check them too.
    const snap = await db.ref(bookingsPath).once("value");
    const conflicts = findBookingConflicts(snap.val() || {}, booking);
    if (conflicts.length) {
      await releaseBookingClaims(db, date, claimed, id);
      return { ok: false, conflicts };
    }

    await db.ref(`${bookingsPath}/${id}`).set(booking);
    return { ok: true, id };
  } catch (err) {
    await releaseBookingClaims(db, date, claimed, id);
    throw err;
  }
}
