// The 48 slots on the counter: listing them, activating a pack into one, and ending a pack.
//
// Who does what: all of this is the owner's. Employees see the slots and mark packs sold out during
// Close Day (submitClose), unless the owner turned on Load packs (sold out, put a pack in, undo a wrong
// slot, put back a sold out pack) or Return packs for them (see PERMISSIONS in Auth.js).
//
// Inventory rules:
// - Activating a pack takes one pack of its game out of back stock (ReserveInventory). The pack
//   is still store inventory — it's now live in the slot instead of in the back.
// - Ending a pack (sold out, or returned to the lottery) logs any sales since the last close
//   and records the pack in PackHistory. A slot with no pack is "out of stock": it adds
//   nothing to sales or inventory, and back stock is untouched.
// - A pack activated into the wrong slot can be undone until that slot's first close: the slot
//   empties, its old price comes back, and the pack goes back to back stock if it came from there.
// - A pack marked sold out or returned by mistake can be put back the same day (owner only),
//   as long as the slot is still empty and the day hasn't been closed.
// - Each pack counts its tickets in its own order (descending or ascending, see Tickets.js), taken from
//   the slot's setting when it was activated. A slot's setting changes only while it's empty (or, with
//   Set all slots, from its next pack).

const END_REASONS = ['sold_out', 'returned'];

function todayLabel() {
  return Utilities.formatDate(new Date(), Session.getScriptTimeZone(), 'yyyy-MM-dd');
}

// Dates typed or copied into the sheet can come back as Date objects; everything else is text.
function dateLabel(value) {
  if (value instanceof Date) return Utilities.formatDate(value, Session.getScriptTimeZone(), 'yyyy-MM-dd');
  return value === '' ? null : String(value);
}

// Whole days from one yyyy-MM-dd label to another (both read as UTC, so daylight saving can't shift it).
// null when either label isn't a date, e.g. a slot whose activation_date is empty.
function daysBetween(fromLabel, toLabel) {
  const day = (label) => (/^\d{4}-\d{2}-\d{2}$/.test(String(label)) ? Date.parse(`${label}T00:00:00Z`) : NaN);
  const days = (day(toLabel) - day(fromLabel)) / 86400000;
  return Number.isFinite(days) ? Math.round(days) : null;
}

function isSlot(box, slot) {
  return (row) => Number(row.box) === Number(box) && Number(row.slot_number) === Number(slot);
}

function slotStateSheet() {
  const sheet = monthSheet('SlotState');
  // A sheet from before ticket_order existed gets the remaining_count formulas that know about it.
  if (ensureHeaders(sheet, MONTHLY_TABS.SlotState).includes('ticket_order')) refreshRemainingFormulas(sheet);
  return sheet;
}

function slotConfigSheet() {
  const sheet = monthSheet('SlotConfig');
  ensureHeaders(sheet, MONTHLY_TABS.SlotConfig);
  return sheet;
}

// SlotState.remaining_count, for the owner reading the sheet (the app doesn't read it): exposed + 1 when
// descending, pack size − exposed when ascending (pack size from ReserveInventory, by game number as
// text or as a number). `headers` is the tab's header row, `row` the sheet row number.
function remainingFormula(headers, row) {
  const col = (h) => `${columnLetter(headers.indexOf(h) + 1)}${row}`;
  const exposed = col('current_exposed_ticket_number');
  const game = col('game_number');
  const size = (key) => `VLOOKUP(${key},ReserveInventory!$A:$C,3,FALSE)`;
  return `=IF(${exposed}="","",IF(${col('ticket_order')}="ascending",`
    + `IFERROR(${size(game)},IFERROR(${size(`VALUE(${game})`)},""))-${exposed},${exposed}+1))`;
}

function refreshRemainingFormulas(sheet) {
  const headers = headersOf(sheet);
  const rows = sheet.getLastRow() - 1;
  if (rows < 1) return;
  const formulas = Array.from({ length: rows }, (_, i) => [remainingFormula(headers, i + 2)]);
  sheet.getRange(2, headers.indexOf('remaining_count') + 1, rows, 1).setFormulas(formulas);
}

function findReserve(gameNumber) {
  return readTable(monthSheet('ReserveInventory')).find((r) => String(r.game_number) === String(gameNumber)) || null;
}

function packsInBack(reserve) {
  return reserve ? Number(reserve.packs_in_reserve) || 0 : 0;
}

// --- Listing ---

function listSlots() {
  const config = readTable(monthSheet('SlotConfig'));
  const state = readTable(monthSheet('SlotState'));
  const reserve = readTable(monthSheet('ReserveInventory'));
  const findSize = packSizeFinder(reserve);
  const today = todayLabel();
  const history = readTable(monthSheet('PackHistory'));
  const endedToday = history.filter((p) => dateLabel(p.end_date) === today);
  const gameInBack = (gameNumber) => reserve.find((r) => String(r.game_number) === String(gameNumber));
  return config.map((c) => {
    const s = state.find(isSlot(c.box, c.slot_number)) || {};
    const hasPack = Boolean(s.pack_key);
    const inBack = gameInBack(s.game_number);
    const ended = hasPack ? null : endedToday.filter(isSlot(c.box, c.slot_number)).pop();
    // An empty slot most likely gets another pack of the game that was last in it. Slots emptied
    // before last_game_number existed fall back to this month's PackHistory.
    const lastEnded = hasPack || s.last_game_number ? null : history.filter(isSlot(c.box, c.slot_number)).pop();
    let lastGame = hasPack ? '' : String(s.last_game_number || (lastEnded ? lastEnded.game_number : ''));
    // No back stock hint for a game the lottery has ended; that slot needs a different game.
    if (lastGame && gameInBack(lastGame) && gameInBack(lastGame).ended_date) lastGame = '';
    const order = orderOf(s);
    return {
      box: Number(c.box),
      slot: Number(c.slot_number),
      slotPrice: Number(c.price_per_ticket),
      // The order the next pack put in this slot will be sold in; a live pack has its own (pack.order).
      slotOrder: orderOf(c),
      pack: hasPack ? {
        gameNumber: String(s.game_number),
        packNumber: String(s.pack_number),
        price: Number(s.price_per_ticket),
        exposedTicket: Number(s.current_exposed_ticket_number),
        remaining: ticketsLeft(order, Number(s.current_exposed_ticket_number), sizeFor(order, s, findSize)),
        order,
        activationDate: dateLabel(s.activation_date),
        lastCloseDate: dateLabel(s.last_close_date),
        // Days since activation (0 on the activation day). The lottery settles a pack 50–60 days after it.
        daysActive: daysBetween(dateLabel(s.activation_date), today),
        packsInBack: packsInBack(inBack),
        ticketsPerPack: inBack ? Number(inBack.tickets_per_pack) : null,
        standardPackSize: STANDARD_PACK_SIZES[Number(s.price_per_ticket)] || null,
      } : null,
      endedToday: ended ? { packKey: `${ended.game_number}-${ended.pack_number}`, reason: ended.end_reason } : null,
      lastGame: lastGame ? { gameNumber: lastGame, packsInBack: packsInBack(gameInBack(lastGame)) } : null,
    };
  });
}

// --- Activating ---

// req: { box, slot, gameNumber, packNumber, ticketNumber,
//        oldPackEnd?: 'sold_out' | 'returned', oldPackTicket? (the old pack's top ticket, for a return),
//        overridePrice? (owner only), gamePrice?, ticketsPerPack? (owner only, for a game not yet in back stock) }
function activatePack(user, req) {
  const ticket = validateTicket(req.gameNumber, req.packNumber, req.ticketNumber);
  return withLock(() => {
    const config = readTable(monthSheet('SlotConfig')).find(isSlot(req.box, req.slot));
    if (!config) throw new ApiError('no_slot', `There's no slot ${req.slot} in box ${req.box}.`);
    const stateSheet = slotStateSheet();
    const states = readTable(stateSheet);
    const current = states.find(isSlot(req.box, req.slot));

    const packKey = `${ticket.gameNumber}-${ticket.packNumber}`;
    const elsewhere = states.find((s) => s.pack_key === packKey);
    if (elsewhere) {
      throw new ApiError('pack_in_use', `Pack ${packKey} is already live in box ${elsewhere.box}, slot ${elsewhere.slot_number}.`);
    }
    if (readTable(monthSheet('PackHistory')).some((p) => `${p.game_number}-${p.pack_number}` === packKey)) {
      throw new ApiError('pack_ended', `Pack ${packKey} was already sold out or returned.`);
    }

    const reserveSheet = monthSheet('ReserveInventory');
    let reserve = findReserve(ticket.gameNumber);
    if (!reserve) reserve = addGameToReserve(user, ticket.gameNumber, req.gamePrice, req.ticketsPerPack);
    const gamePrice = Number(reserve.price_per_ticket);
    const ticketsPerPack = Number(reserve.tickets_per_pack);
    const order = orderOf(config);
    if (ticket.ticketNumber >= ticketsPerPack) {
      const numbered = order === 'ascending' ? `000 to ${ticketsPerPack - 1}` : `${ticketsPerPack - 1} down to 000`;
      throw new ApiError('bad_ticket', `Ticket ${ticket.ticketNumber} can't be in a ${ticketsPerPack}-ticket pack (they're numbered ${numbered}).`);
    }

    const slotPrice = Number(config.price_per_ticket);
    const priceChanged = gamePrice !== slotPrice;
    if (priceChanged) {
      if (!can(user, 'load_packs')) {
        throw new ApiError('price_mismatch', `Game ${ticket.gameNumber} is $${gamePrice}, but this is a $${slotPrice} slot. Ask the owner.`);
      }
      if (req.overridePrice !== true) {
        throw new ApiError('price_mismatch', `Game ${ticket.gameNumber} is $${gamePrice}, but this is a $${slotPrice} slot. Confirm to change the slot to $${gamePrice}.`);
      }
      updateRowsWhere(monthSheet('SlotConfig'), isSlot(req.box, req.slot), { price_per_ticket: gamePrice });
    }

    let oldPack = null;
    if (current && current.pack_key) {
      if (!END_REASONS.includes(req.oldPackEnd)) {
        throw new ApiError('slot_occupied', `This slot still has pack ${current.pack_key}. Was it sold out or returned?`);
      }
      requireEndPermission(user, req.oldPackEnd);
      oldPack = endPackInSlot(user, current, req.oldPackEnd, req.oldPackTicket);
    }

    const before = packsInBack(reserve);
    const after = Math.max(0, before - 1);
    updateRowsWhere(reserveSheet, (r) => String(r.game_number) === ticket.gameNumber, {
      packs_in_reserve: after,
      tickets_in_reserve: after * ticketsPerPack,
      // A pack of an ended game going into a slot means the game is back.
      ...(reserve.ended_date ? { ended_date: '' } : {}),
    });

    const today = todayLabel();
    updateRowsWhere(stateSheet, isSlot(req.box, req.slot), {
      pack_key: packKey,
      game_number: ticket.gameNumber,
      pack_number: ticket.packNumber,
      price_per_ticket: gamePrice,
      current_exposed_ticket_number: ticket.ticketNumber,
      activation_date: today,
      last_close_date: '',
      price_before_activation: priceChanged ? slotPrice : '',
      took_from_reserve: before > 0,
      ticket_order: order,
    });

    return {
      box: Number(req.box),
      slot: Number(req.slot),
      packKey,
      packsInBack: after,
      backWasEmpty: before <= 0,
      oldPack,
    };
  });
}

function validateTicket(gameNumber, packNumber, ticketNumber) {
  gameNumber = String(gameNumber || '');
  packNumber = String(packNumber || '');
  ticketNumber = Number(ticketNumber);
  if (!/^\d{4}$/.test(gameNumber) || !/^\d{7}$/.test(packNumber) || !Number.isInteger(ticketNumber) || ticketNumber < 0 || ticketNumber > 999) {
    throw new ApiError('bad_ticket', "That doesn't look like a ticket number.");
  }
  return { gameNumber, packNumber, ticketNumber };
}

// A game seen for the first time: the owner gives its price, and its pack size unless it's the
// standard one for that price. It starts with nothing in back stock (shipments aren't tracked yet).
function addGameToReserve(user, gameNumber, gamePrice, ticketsPerPack) {
  gamePrice = Number(gamePrice);
  ticketsPerPack = ticketsPerPack === '' || ticketsPerPack == null ? STANDARD_PACK_SIZES[gamePrice] : Number(ticketsPerPack);
  if (!['load_packs', 'receive_shipments', 'count_stock'].some((p) => can(user, p))) {
    throw new ApiError('unknown_game', `Game ${gameNumber} isn't in back stock yet. Ask the owner to activate this pack.`);
  }
  if (!(gamePrice > 0) || !Number.isInteger(ticketsPerPack) || ticketsPerPack <= 0) {
    throw new ApiError('unknown_game', `Game ${gameNumber} is new. Enter its ticket price and how many tickets are in a pack.`);
  }
  const row = { game_number: gameNumber, price_per_ticket: gamePrice, tickets_per_pack: ticketsPerPack, packs_in_reserve: 0, tickets_in_reserve: 0 };
  appendObject(monthSheet('ReserveInventory'), row);
  return row;
}

// --- Ending a pack ---

// Empties a slot without a replacement (it shows as out of stock until a pack is activated).
function endPack(user, req) {
  return withLock(() => {
    const current = readTable(monthSheet('SlotState')).find(isSlot(req.box, req.slot));
    if (!current || !current.pack_key) throw new ApiError('slot_empty', 'This slot has no pack.');
    if (!END_REASONS.includes(req.reason)) throw new ApiError('bad_request', 'Say whether the pack sold out or was returned.');
    requireEndPermission(user, req.reason);
    return endPackInSlot(user, current, req.reason, req.ticketNumber);
  });
}

// Sold out outside Close Day needs Load packs; Returned needs Return packs (owner: both).
function requireEndPermission(user, reason) {
  if (reason === 'returned') requirePermission(user, 'return_packs', 'The owner hasn\'t turned on returning packs for you.');
  else requirePermission(user, 'load_packs', 'Mark it sold out in Close Day. The owner hasn\'t turned on loading packs for you.');
}

// Logs the pack's sales since the last close, records it in PackHistory, and clears the slot.
// Sold out: every remaining ticket sold. Returned: tickets above the scanned top ticket sold,
// the rest go back to the lottery. Call inside withLock.
// onDate: Close Yesterday marking a pack sold out — its sales and end date are yesterday's, not today's.
function endPackInSlot(user, state, reason, topTicket, onDate) {
  const exposed = Number(state.current_exposed_ticket_number);
  const price = Number(state.price_per_ticket);
  const order = orderOf(state);
  const reserve = findReserve(state.game_number);
  const ticketsPerPack = reserve ? Number(reserve.tickets_per_pack) : null;
  const size = ticketsPerPack || STANDARD_PACK_SIZES[price] || null;
  let remaining = 0;
  if (reason === 'returned') {
    topTicket = topTicket === '' || topTicket == null ? NaN : Number(topTicket);
    if (!Number.isInteger(topTicket) || topTicket < 0 || alreadySold(order, exposed, topTicket)
      || (order === 'ascending' && size && topTicket >= size)) {
      const should = order === 'ascending' ? 'or higher' : 'or lower';
      throw new ApiError('bad_ticket', `Scan the top ticket of pack ${state.pack_key} (it should be ${exposed} ${should}).`);
    }
    remaining = ticketsLeft(order, topTicket, size);
  }
  const soldNow = ticketsLeft(order, exposed, size) - remaining;
  const today = onDate || todayLabel();

  appendObject(closeLogSheet(), {
    close_date: onDate || salesDate(),
    box: Number(state.box),
    slot_number: Number(state.slot_number),
    pack_key: state.pack_key,
    previous_exposed_ticket_number: exposed,
    current_exposed_ticket_number: reason === 'returned' ? topTicket : '',
    tickets_sold: soldNow,
    price_per_ticket: price,
    dollars_sold: soldNow * price,
    remaining_after_close: 0,
    close_type: reason,
    late_activation: false,
    performed_by: user.username,
    previous_close_date: dateLabel(state.last_close_date) || '',
    logged_at: nowStamp(),
  });

  const soldTotal = ticketsPerPack ? ticketsPerPack - remaining : '';
  const historySheet = monthSheet('PackHistory');
  ensureHeaders(historySheet, MONTHLY_TABS.PackHistory);
  appendObject(historySheet, {
    game_number: String(state.game_number),
    pack_number: String(state.pack_number),
    box: Number(state.box),
    slot_number: Number(state.slot_number),
    price_per_ticket: price,
    activation_date: dateLabel(state.activation_date) || '',
    end_date: today,
    end_reason: reason,
    final_tickets_sold_total: soldTotal,
    remaining_at_return: remaining,
    total_dollars_sold: soldTotal === '' ? '' : soldTotal * price,
    performed_by: user.username,
    ticket_order: order,
  });

  clearSlot(state.box, state.slot_number, { last_game_number: String(state.game_number) });
  return { packKey: state.pack_key, reason, ticketsSoldToday: soldNow, remainingReturned: remaining };
}

// Empties a slot. last_game_number is left as it was unless `extra` sets it, so undoing a
// wrong activation keeps the game that was really there before.
function clearSlot(box, slot, extra) {
  updateRowsWhere(slotStateSheet(), isSlot(box, slot), {
    pack_key: '', game_number: '', pack_number: '', price_per_ticket: '',
    current_exposed_ticket_number: '', activation_date: '', last_close_date: '',
    price_before_activation: '', took_from_reserve: '', ticket_order: '',
    ...extra,
  });
}

// --- Fixing mistakes ---

// Takes back a pack activated into the wrong slot. Only before the slot's first close, since
// after that its sales are on record. A pack ended to make room for it stays ended.
function undoActivation(user, req) {
  return withLock(() => {
    const state = readTable(slotStateSheet()).find(isSlot(req.box, req.slot));
    if (!state || !state.pack_key) throw new ApiError('slot_empty', 'This slot has no pack.');
    if (state.last_close_date !== '') {
      throw new ApiError('already_closed', `Pack ${state.pack_key} has been through a close, so it can't be undone. Mark it sold out or returned instead.`);
    }

    const reserve = findReserve(state.game_number);
    let inBack = packsInBack(reserve);
    if (state.took_from_reserve === true && reserve) {
      inBack += 1;
      updateRowsWhere(monthSheet('ReserveInventory'), (r) => String(r.game_number) === String(state.game_number), {
        packs_in_reserve: inBack,
        tickets_in_reserve: inBack * Number(reserve.tickets_per_pack),
      });
    }

    let slotPrice = Number(readTable(monthSheet('SlotConfig')).find(isSlot(req.box, req.slot)).price_per_ticket);
    if (state.price_before_activation !== '') {
      slotPrice = Number(state.price_before_activation);
      updateRowsWhere(monthSheet('SlotConfig'), isSlot(req.box, req.slot), { price_per_ticket: slotPrice });
    }

    clearSlot(req.box, req.slot);
    return {
      packKey: state.pack_key,
      gameNumber: String(state.game_number),
      returnedToBack: state.took_from_reserve === true,
      packsInBack: inBack,
      slotPrice,
    };
  });
}

// Owner only: sets a slot's price tier. A live pack keeps its own price; this is the price the
// slot expects from the next pack.
function setSlotPrice(req) {
  const price = Number(req.price);
  if (!(price > 0)) throw new ApiError('bad_price', 'Enter a price above $0.');
  return withLock(() => {
    if (!updateRowsWhere(monthSheet('SlotConfig'), isSlot(req.box, req.slot), { price_per_ticket: price })) {
      throw new ApiError('no_slot', `There's no slot ${req.slot} in box ${req.box}.`);
    }
    return { box: Number(req.box), slot: Number(req.slot), slotPrice: price };
  });
}

// Sets which way the next pack in this slot is sold (owner, or an employee with Ticket order). Only while the
// slot is empty: a pack keeps the order it started with, since a half-sold pack can't be counted the other way.
function setSlotOrder(user, req) {
  requirePermission(user, 'ticket_order', "The owner hasn't turned on changing the ticket order for you.");
  const order = String(req.order || '');
  if (!TICKET_ORDERS.includes(order)) throw new ApiError('bad_request', 'Choose descending or ascending.');
  return withLock(() => {
    const state = readTable(slotStateSheet()).find(isSlot(req.box, req.slot));
    if (state && state.pack_key) {
      throw new ApiError('slot_occupied', `Pack ${state.pack_key} is in this slot. Change the order when the slot is empty.`);
    }
    if (!updateRowsWhere(slotConfigSheet(), isSlot(req.box, req.slot), { ticket_order: order })) {
      throw new ApiError('no_slot', `There's no slot ${req.slot} in box ${req.box}.`);
    }
    return { box: Number(req.box), slot: Number(req.slot), slotOrder: order };
  });
}

// Set all slots (More page): every slot's setting at once. Empty slots switch now; a slot with a pack keeps
// counting that pack its own way and switches from its next pack (activatePack reads SlotConfig).
function setAllSlotsOrder(user, req) {
  requirePermission(user, 'ticket_order', "The owner hasn't turned on changing the ticket order for you.");
  const order = String(req.order || '');
  if (!TICKET_ORDERS.includes(order)) throw new ApiError('bad_request', 'Choose descending or ascending.');
  return withLock(() => {
    const sheet = slotConfigSheet();
    const [headers, ...rows] = sheet.getDataRange().getValues();
    const col = headers.indexOf('ticket_order');
    const slots = rows.filter((r) => r.some((cell) => cell !== '')).length;
    // A slot whose pack is counted the other way switches when that pack ends.
    const waiting = readTable(monthSheet('SlotState')).filter((p) => p.pack_key && orderOf(p) !== order).length;
    // The whole column in one write (a write per slot would be 48 sheet calls).
    if (rows.length) {
      sheet.getRange(2, col + 1, rows.length, 1).setValues(rows.map((r) => [r.some((cell) => cell !== '') ? order : r[col]]));
    }
    return { order, slots, nowSlots: slots - waiting, waitingSlots: waiting };
  });
}

// Puts back a pack marked sold out or returned by mistake today (needs the same permission as ending it).
// Removes that ending's DailyCloseLog and PackHistory rows and restores the slot as it was.
function undoEndPack(user, req) {
  return withLock(() => {
    const today = todayLabel();
    const state = readTable(slotStateSheet()).find(isSlot(req.box, req.slot));
    if (!state) throw new ApiError('no_slot', `There's no slot ${req.slot} in box ${req.box}.`);
    if (state.pack_key) {
      throw new ApiError('slot_occupied', `Pack ${state.pack_key} is in this slot now. Undo that activation first.`);
    }
    const ended = readTable(monthSheet('PackHistory'))
      .filter((p) => isSlot(req.box, req.slot)(p) && dateLabel(p.end_date) === today).pop();
    if (!ended) throw new ApiError('nothing_to_undo', 'No pack was marked sold out or returned in this slot today.');
    requireEndPermission(user, ended.end_reason);
    const packKey = `${ended.game_number}-${ended.pack_number}`;
    const isEnding = (row) => row.pack_key === packKey && END_REASONS.includes(row.close_type);
    const log = readTable(monthSheet('DailyCloseLog')).find(isEnding);
    if (!log) throw new ApiError('nothing_to_undo', `Can't find the sales entry for pack ${packKey}.`);
    if (summaryOn(dateLabel(log.close_date))) {
      throw new ApiError('already_closed', "That day's close already counted this pack's sales, so it can't be undone.");
    }

    deleteRowsWhere(monthSheet('DailyCloseLog'), isEnding);
    deleteRowsWhere(monthSheet('PackHistory'), (p) => `${p.game_number}-${p.pack_number}` === packKey);

    const lastClose = closeBefore(log, readTable(monthSheet('DailyCloseLog')));
    const exposed = Number(log.previous_exposed_ticket_number);
    updateRowsWhere(slotStateSheet(), isSlot(req.box, req.slot), {
      pack_key: packKey,
      game_number: String(ended.game_number),
      pack_number: String(ended.pack_number),
      price_per_ticket: Number(ended.price_per_ticket),
      current_exposed_ticket_number: exposed,
      activation_date: dateLabel(ended.activation_date) || '',
      last_close_date: lastClose,
      ticket_order: orderOf(ended),
    });
    return { packKey, reason: ended.end_reason, exposedTicket: exposed };
  });
}

// --- Rearranging ---

// Every SlotState column that belongs to the pack rather than the position (all but box,
// slot_number, and the remaining_count formula). last_game_number moves too, along with the
// slot's price tier.
const PACK_COLUMNS = MONTHLY_TABS.SlotState.filter((h) => !['box', 'slot_number', 'remaining_count'].includes(h));

// Owner only: swaps everything in two slots — the packs (with their top tickets, dates and order) and
// the slots' price tiers and ticket order settings. Either slot may be empty, which moves a pack. Swapping the same two
// slots again puts things back. Nothing is sold and back stock is untouched.
function swapSlots(req) {
  if (Number(req.box) === Number(req.toBox) && Number(req.slot) === Number(req.toSlot)) {
    throw new ApiError('bad_request', 'Pick a different slot to swap with.');
  }
  return withLock(() => {
    const configSheet = slotConfigSheet();
    const configs = readTable(configSheet);
    const a = configs.find(isSlot(req.box, req.slot));
    const b = configs.find(isSlot(req.toBox, req.toSlot));
    if (!a || !b) throw new ApiError('no_slot', "One of those slots doesn't exist.");

    const stateSheet = slotStateSheet();
    const states = readTable(stateSheet);
    const stateA = states.find(isSlot(req.box, req.slot)) || {};
    const stateB = states.find(isSlot(req.toBox, req.toSlot)) || {};
    const packFields = (s) => Object.fromEntries(PACK_COLUMNS.map((h) => [h, s[h] === undefined ? '' : s[h]]));
    const fieldsA = packFields(stateA);
    const fieldsB = packFields(stateB);
    updateRowsWhere(stateSheet, isSlot(req.box, req.slot), fieldsB);
    updateRowsWhere(stateSheet, isSlot(req.toBox, req.toSlot), fieldsA);
    updateRowsWhere(configSheet, isSlot(req.box, req.slot), { price_per_ticket: Number(b.price_per_ticket), ticket_order: orderOf(b) });
    updateRowsWhere(configSheet, isSlot(req.toBox, req.toSlot), { price_per_ticket: Number(a.price_per_ticket), ticket_order: orderOf(a) });

    return {
      from: { box: Number(req.box), slot: Number(req.slot), packKey: fieldsB.pack_key || null },
      to: { box: Number(req.toBox), slot: Number(req.toSlot), packKey: fieldsA.pack_key || null },
    };
  });
}

// Owner only: corrects a game's pack size (tickets per pack) if it was entered wrong. Every live
// pack of that game must still fit (their top ticket numbers are below the new size).
function setPackSize(req) {
  const gameNumber = String(req.gameNumber || '');
  const size = Number(req.ticketsPerPack);
  if (!Number.isInteger(size) || size <= 0 || size > 1000) throw new ApiError('bad_size', 'Enter the number of tickets in a pack.');
  return withLock(() => {
    const reserve = findReserve(gameNumber);
    if (!reserve) throw new ApiError('unknown_game', `Game ${gameNumber} isn't set up yet.`);
    const tooHigh = readTable(slotStateSheet())
      .find((s) => String(s.game_number) === gameNumber && s.pack_key && Number(s.current_exposed_ticket_number) >= size);
    if (tooHigh) {
      throw new ApiError('bad_size', `Pack ${tooHigh.pack_key} is on ticket ${tooHigh.current_exposed_ticket_number}, so game ${gameNumber} packs have more than ${size} tickets.`);
    }
    updateRowsWhere(monthSheet('ReserveInventory'), (r) => String(r.game_number) === gameNumber, {
      tickets_per_pack: size,
      tickets_in_reserve: packsInBack(reserve) * size,
    });
    return { gameNumber, ticketsPerPack: size };
  });
}

// The day the lottery activated the pack in a slot (owner 2026-10-26). Usually the day it went in, but a slow pack left
// in the back long enough is activated by the lottery on its own, so its settling clock started earlier. Only the days
// counter reads it (Slots, the day-50 mark, Settling); sales always count from the tickets scanned, never from this date.
// Any day from a year ago to today, so a wrong one can be set again.
function setActivationDate(req) {
  const date = String(req.date || '');
  const real = /^\d{4}-\d{2}-\d{2}$/.test(date) && !Number.isNaN(Date.parse(`${date}T00:00:00Z`))
    && new Date(`${date}T00:00:00Z`).toISOString().slice(0, 10) === date;
  if (!real) throw new ApiError('bad_date', 'Pick the day the lottery activated the pack.');
  const days = daysBetween(date, todayLabel());
  if (days < 0) throw new ApiError('bad_date', "The activation date can't be after today.");
  if (days > 365) throw new ApiError('bad_date', 'That date is more than a year ago. Check the year.');
  return withLock(() => {
    if (!readTable(slotConfigSheet()).some(isSlot(req.box, req.slot))) {
      throw new ApiError('no_slot', `There's no slot ${req.slot} in box ${req.box}.`);
    }
    const state = readTable(slotStateSheet()).find(isSlot(req.box, req.slot));
    if (!state || !state.pack_key) throw new ApiError('slot_empty', 'This slot has no pack.');
    updateRowsWhere(slotStateSheet(), isSlot(req.box, req.slot), { activation_date: date });
    return { box: Number(req.box), slot: Number(req.slot), packKey: state.pack_key, activationDate: date, daysActive: days };
  });
}
