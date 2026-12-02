// Back stock (the packs in the back, not yet in a slot) — owner only, except what the owner turned on for an
// employee: Receive shipments, Manage Stock count, Full pack sale (see PERMISSIONS in Auth.js; no $ for them).
// The owner scans one ticket per game and types how many packs, instead of scanning every pack.
//
// - Shipment received: adds packs, and logs each game in Shipments.
// - Manage Stock (count mode): sets the packs on hand to what was counted, and logs any difference in
//   ReserveAdjustments (reason "count").
// - Remove packs: takes packs out (returned, damaged…), logged in ReserveAdjustments.
// - Add pack: the + / − dialog on a game. More packs is logged as a shipment (source "add pack"),
//   fewer as an adjustment (reason "adjust").
// A game's price and pack size are entered once; the pack size defaults to the standard one.
// - Game ended: once the lottery stops a game and none is left (back or slots), the owner hides it.

const REMOVE_REASONS = ['returned', 'game expired', 'damaged', 'stolen', 'other'];

// Every game, ended ones included (flagged `ended`, shown apart on the page).
function listBackStock() {
  const live = readTable(monthSheet('SlotState')).filter((s) => s.pack_key);
  return readTable(monthSheet('ReserveInventory'))
    .map((r) => {
      const price = Number(r.price_per_ticket);
      const size = Number(r.tickets_per_pack);
      const packs = packsInBack(r);
      return {
        gameNumber: String(r.game_number),
        price,
        ticketsPerPack: size,
        standardPackSize: STANDARD_PACK_SIZES[price] || null,
        packsInBack: packs,
        ticketsInBack: packs * size,
        valueInBack: packs * size * price,
        endedDate: r.ended_date ? dateLabel(r.ended_date) : null,
        liveSlots: live.filter((s) => String(s.game_number) === String(r.game_number)).length,
        // Where it's on display, e.g. [{ box: 1, slot: 3 }], box 1 first.
        liveIn: live.filter((s) => String(s.game_number) === String(r.game_number))
          .map((s) => ({ box: Number(s.box), slot: Number(s.slot_number) }))
          .sort((a, b) => a.box - b.box || a.slot - b.slot),
      };
    })
    .sort((a, b) => b.price - a.price || a.gameNumber.localeCompare(b.gameNumber));
}

// lines: [{ gameNumber, packs, gamePrice?, ticketsPerPack? }] — price (and optionally pack size)
// only for a game not set up yet.
function saveBackStock(user, mode, lines, notes) {
  if (!['shipment', 'count'].includes(mode)) throw new ApiError('bad_request', 'Unknown back stock action.');
  if (mode === 'shipment') requirePermission(user, 'receive_shipments', 'The owner hasn\'t turned on receiving shipments for you.');
  else requirePermission(user, 'count_stock', 'The owner hasn\'t turned on Manage Stock for you.');
  if (!Array.isArray(lines) || lines.length === 0) throw new ApiError('bad_request', 'Scan at least one game.');
  return withLock(() => {
    // Check every line before writing anything.
    const seen = new Set();
    const checked = lines.map((line) => {
      const gameNumber = String(line.gameNumber || '');
      if (!/^\d{4}$/.test(gameNumber)) throw new ApiError('bad_request', `"${gameNumber}" isn't a game number.`);
      if (seen.has(gameNumber)) throw new ApiError('bad_request', `Game ${gameNumber} is listed twice.`);
      seen.add(gameNumber);
      const packs = Number(line.packs);
      const ok = Number.isInteger(packs) && (mode === 'shipment' ? packs > 0 : packs >= 0) && packs <= 999;
      if (!ok) throw new ApiError('bad_count', `Game ${gameNumber}: enter a number of packs${mode === 'shipment' ? ' above 0' : ''}.`);
      const reserve = findReserve(gameNumber);
      if (!reserve) {
        const price = Number(line.gamePrice);
        if (!(price > 0)) throw new ApiError('unknown_game', `Game ${gameNumber} is new. Enter its ticket price.`);
        const size = line.ticketsPerPack === '' || line.ticketsPerPack == null ? STANDARD_PACK_SIZES[price] : Number(line.ticketsPerPack);
        if (!Number.isInteger(size) || size <= 0) throw new ApiError('unknown_game', `Game ${gameNumber}: enter how many tickets are in a pack.`);
      }
      return { gameNumber, packs, line };
    });

    const today = todayLabel();
    const reserveSheet = monthSheet('ReserveInventory');
    const results = checked.map(({ gameNumber, packs, line }) => {
      const reserve = findReserve(gameNumber) || addGameToReserve(user, gameNumber, line.gamePrice, line.ticketsPerPack);
      // Receiving or counting an ended game means it's back.
      if (reserve.ended_date) updateRowsWhere(reserveSheet, (r) => String(r.game_number) === gameNumber, { ended_date: '' });
      const size = Number(reserve.tickets_per_pack);
      const price = Number(reserve.price_per_ticket);
      const before = packsInBack(reserve);
      const after = mode === 'shipment' ? before + packs : packs;
      updateRowsWhere(reserveSheet, (r) => String(r.game_number) === gameNumber, {
        packs_in_reserve: after,
        tickets_in_reserve: after * size,
      });
      if (mode === 'shipment') {
        appendObject(monthSheet('Shipments'), {
          shipment_date: today,
          game_number: gameNumber,
          price_per_ticket: price,
          tickets_per_pack: size,
          packs_received: packs,
          tickets_received: packs * size,
          source: 'delivery',
          notes: String(notes || ''),
          performed_by: user.username,
        });
      } else if (after !== before) {
        appendObject(monthSheet('ReserveAdjustments'), {
          adjustment_date: today,
          game_number: gameNumber,
          packs_removed: before - after, // negative when the count found more
          tickets_removed: (before - after) * size,
          reason: 'count',
          notes: String(notes || ''),
          performed_by: user.username,
        });
      }
      return { gameNumber, before, after };
    });
    return { results, backStock: listBackStock() };
  });
}

function removeBackStock(user, req) {
  const gameNumber = String(req.gameNumber || '');
  const packs = Number(req.packs);
  const reason = req.reason === 'expired' ? 'game expired' : req.reason;
  if (!REMOVE_REASONS.includes(reason)) throw new ApiError('bad_request', `Pick a reason: ${REMOVE_REASONS.join(', ')}.`);
  if (!Number.isInteger(packs) || packs <= 0) throw new ApiError('bad_count', 'Enter how many packs to remove.');
  return withLock(() => {
    const reserve = findReserve(gameNumber);
    if (!reserve) throw new ApiError('unknown_game', `Game ${gameNumber} isn't in back stock.`);
    const before = packsInBack(reserve);
    if (packs > before) throw new ApiError('bad_count', `There ${before === 1 ? 'is' : 'are'} only ${before} pack${before === 1 ? '' : 's'} of game ${gameNumber} in the back.`);
    const size = Number(reserve.tickets_per_pack);
    updateRowsWhere(monthSheet('ReserveInventory'), (r) => String(r.game_number) === gameNumber, {
      packs_in_reserve: before - packs,
      tickets_in_reserve: (before - packs) * size,
    });
    appendObject(monthSheet('ReserveAdjustments'), {
      adjustment_date: todayLabel(),
      game_number: gameNumber,
      packs_removed: packs,
      tickets_removed: packs * size,
      reason,
      notes: String(req.notes || ''),
      performed_by: user.username,
    });
    return listBackStock();
  });
}

// The Add pack dialog: change = packs added (negative = taken off). Applied to what's in the back now,
// so a pack activated meanwhile isn't lost; never below 0.
function adjustBackStock(user, req) {
  const gameNumber = String(req.gameNumber || '');
  const change = Number(req.change);
  if (!Number.isInteger(change) || change === 0 || Math.abs(change) > 999) throw new ApiError('bad_count', 'Nothing to save: the packs are unchanged.');
  return withLock(() => {
    const reserve = findReserve(gameNumber);
    if (!reserve) throw new ApiError('unknown_game', `Game ${gameNumber} isn't in back stock.`);
    if (reserve.ended_date) throw new ApiError('game_ended', `Game ${gameNumber} is marked ended. Bring it back first.`);
    const before = packsInBack(reserve);
    const after = before + change;
    if (after < 0) throw new ApiError('bad_count', `There ${before === 1 ? 'is' : 'are'} only ${before} pack${before === 1 ? '' : 's'} of game ${gameNumber} in the back.`);
    const size = Number(reserve.tickets_per_pack);
    const price = Number(reserve.price_per_ticket);
    updateRowsWhere(monthSheet('ReserveInventory'), (r) => String(r.game_number) === gameNumber, {
      packs_in_reserve: after,
      tickets_in_reserve: after * size,
    });
    if (change > 0) {
      appendObject(monthSheet('Shipments'), {
        shipment_date: todayLabel(),
        game_number: gameNumber,
        price_per_ticket: price,
        tickets_per_pack: size,
        packs_received: change,
        tickets_received: change * size,
        source: 'add pack',
        notes: '',
        performed_by: user.username,
      });
    } else {
      appendObject(monthSheet('ReserveAdjustments'), {
        adjustment_date: todayLabel(),
        game_number: gameNumber,
        packs_removed: -change,
        tickets_removed: -change * size,
        reason: 'adjust',
        notes: '',
        performed_by: user.username,
      });
    }
    return { before, after, backStock: listBackStock() };
  });
}

// Hides a game the lottery has stopped. Only when none of it is left: no packs in the back and none
// in a slot. Its row stays (with its price and pack size) and so does its history.
function endGame(gameNumber) {
  gameNumber = String(gameNumber || '');
  return withLock(() => {
    const reserve = findReserve(gameNumber);
    if (!reserve) throw new ApiError('unknown_game', `Game ${gameNumber} isn't in back stock.`);
    if (reserve.ended_date) throw new ApiError('already_ended', `Game ${gameNumber} is already marked ended.`);
    const packs = packsInBack(reserve);
    if (packs > 0) {
      throw new ApiError('game_in_stock', `There ${packs === 1 ? 'is' : 'are'} still ${packs} pack${packs === 1 ? '' : 's'} of game ${gameNumber} in the back. Remove them first (e.g. returned).`);
    }
    const live = readTable(monthSheet('SlotState')).filter((s) => s.pack_key && String(s.game_number) === gameNumber);
    if (live.length) {
      const where = live.map((s) => `box ${s.box}, slot ${s.slot_number}`).join('; ');
      throw new ApiError('game_in_slot', `Game ${gameNumber} is still in ${where}. End that pack first.`);
    }
    const sheet = monthSheet('ReserveInventory');
    ensureHeaders(sheet, MONTHLY_TABS.ReserveInventory);
    updateRowsWhere(sheet, (r) => String(r.game_number) === gameNumber, { ended_date: todayLabel() });
    return listBackStock();
  });
}

// Undoes Game ended.
function bringBackGame(gameNumber) {
  gameNumber = String(gameNumber || '');
  return withLock(() => {
    const reserve = findReserve(gameNumber);
    if (!reserve || !reserve.ended_date) throw new ApiError('not_ended', `Game ${gameNumber} isn't marked ended.`);
    updateRowsWhere(monthSheet('ReserveInventory'), (r) => String(r.game_number) === gameNumber, { ended_date: '' });
    return listBackStock();
  });
}
