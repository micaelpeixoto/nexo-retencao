// experiments/firebase-copies/retention-worker.mjs
import { pathToFileURL } from "node:url";

// v2/src/shared/dates/civil-date.ts
var FIRST_YEAR = 1;
var LAST_YEAR = 9999;
var MONTHS_PER_YEAR = 12;
function validateYear(year) {
  if (!Number.isSafeInteger(year) || year < FIRST_YEAR || year > LAST_YEAR) {
    throw new RangeError("O ano civil deve estar entre 0001 e 9999.");
  }
}
function isLeapYear(year) {
  validateYear(year);
  return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
}
function daysInMonth(year, month) {
  const leap = isLeapYear(year);
  if (!Number.isSafeInteger(month) || month < 1 || month > MONTHS_PER_YEAR) {
    throw new RangeError("O m\xEAs deve estar entre 1 e 12.");
  }
  if (month === 2) return leap ? 29 : 28;
  return [4, 6, 9, 11].includes(month) ? 30 : 31;
}
function civilDate(value) {
  if (typeof value !== "string" || value.length !== 10 || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    throw new TypeError("Data interna deve usar o formato AAAA-MM-DD.");
  }
  const [year, month, day] = value.split("-").map(Number);
  if (day < 1 || day > daysInMonth(year, month)) {
    throw new RangeError("O dia n\xE3o existe no m\xEAs informado.");
  }
  return value;
}
function monthlyDueDate(original, monthOffset) {
  const [year, month, day] = civilDate(original).split("-").map(Number);
  if (!Number.isSafeInteger(monthOffset)) throw new RangeError("O deslocamento em meses deve ser inteiro.");
  const target = (year - FIRST_YEAR) * MONTHS_PER_YEAR + month - 1 + monthOffset;
  if (!Number.isSafeInteger(target) || target < 0 || target >= LAST_YEAR * MONTHS_PER_YEAR) {
    throw new RangeError("O m\xEAs calculado est\xE1 fora da faixa de datas civis.");
  }
  const targetYear = Math.floor(target / MONTHS_PER_YEAR) + FIRST_YEAR;
  const targetMonth = target % MONTHS_PER_YEAR + 1;
  const targetDay = Math.min(day, daysInMonth(targetYear, targetMonth));
  return civilDate(`${String(targetYear).padStart(4, "0")}-${String(targetMonth).padStart(2, "0")}-${String(targetDay).padStart(2, "0")}`);
}

// v2/src/shared/money/money.ts
var MAX_CENTS = 99999999999;
var MAX_INSTALLMENTS = 120;
function cents(value) {
  if (!Number.isSafeInteger(value) || Math.abs(value) > MAX_CENTS) {
    throw new RangeError("Valor deve ser um n\xFAmero inteiro de centavos dentro do limite monet\xE1rio.");
  }
  return value === 0 ? 0 : value;
}
function positiveCents(value) {
  const amount = cents(value);
  if (amount <= 0) throw new RangeError("O lan\xE7amento deve ter pelo menos um centavo.");
  return amount;
}
function addCents(left, right) {
  return cents(cents(left) + cents(right));
}
function subtractCents(left, right) {
  return cents(cents(left) - cents(right));
}
function validateInstallmentCount(total, count) {
  const amount = positiveCents(total);
  if (!Number.isSafeInteger(count) || count < 1 || count > MAX_INSTALLMENTS) {
    throw new RangeError("A quantidade de parcelas deve ser um inteiro de 1 a 120.");
  }
  if (amount < count) throw new RangeError("Cada parcela deve ter pelo menos um centavo.");
}
function splitInstallments(value, count) {
  const total = positiveCents(value);
  validateInstallmentCount(total, count);
  const remainder = cents(total % count);
  const base = positiveCents(subtractCents(total, remainder) / count);
  return Array.from({ length: count }, (_, index) => index < remainder ? positiveCents(addCents(base, 1)) : base);
}

// v2/src/modules/financeiro/application/installment-preview.ts
function previewUserId(context) {
  const id = context?.userId;
  if (typeof id !== "string" || id.trim() === "") {
    throw new TypeError("Informe um contexto fict\xEDcio de usu\xE1rio com identificador n\xE3o vazio.");
  }
  return id;
}
function validatePreviewInput(input) {
  const totalCents = positiveCents(input.totalCents);
  const { count } = input;
  validateInstallmentCount(totalCents, count);
  const firstDueDate = civilDate(input.firstDueDate);
  monthlyDueDate(firstDueDate, count - 1);
  return { totalCents, count, firstDueDate };
}

// v2/src/modules/financeiro/domain/reserve.ts
var WalletRuleError = class extends Error {
};
function invalid(message) {
  throw new WalletRuleError(message);
}
function requiredText(value) {
  if (typeof value !== "string" || value.trim() === "") invalid("Informe um identificador ou texto v\xE1lido.");
  return value;
}
function reserveDestination(value) {
  if (value === "free" || value === "reserve") return value;
  return invalid("Escolha o saldo livre ou a reserva geral como destino.");
}
function validateReserveOperation(o, id) {
  const effectiveDate = civilDate(o.effectiveDate);
  switch (o.kind) {
    case "goal-create":
    case "goal-edit":
      return {
        id,
        kind: o.kind,
        effectiveDate,
        goalId: requiredText(o.goalId),
        name: requiredText(o.name).trim(),
        target: positiveCents(o.target),
        dueDate: o.dueDate === void 0 ? void 0 : civilDate(o.dueDate)
      };
    case "reserve-transfer": {
      const transfer = o.transfer;
      if (transfer !== "save" && transfer !== "withdraw" && transfer !== "contribute" && transfer !== "allocate" && transfer !== "return-to-reserve") invalid("Movimenta\xE7\xE3o de reserva inv\xE1lida.");
      const usesGoal = transfer !== "save" && transfer !== "withdraw";
      if (!usesGoal && o.goalId !== void 0) invalid("Esta movimenta\xE7\xE3o s\xF3 envolve a reserva geral e o saldo livre.");
      return {
        id,
        kind: o.kind,
        effectiveDate,
        transfer,
        amount: positiveCents(o.amount),
        goalId: usesGoal ? requiredText(o.goalId) : void 0
      };
    }
    case "goal-close":
      if (o.status !== "completed" && o.status !== "cancelled") invalid("Encerramento de meta inv\xE1lido.");
      return {
        id,
        kind: o.kind,
        effectiveDate,
        goalId: requiredText(o.goalId),
        status: o.status,
        destination: o.destination === void 0 ? void 0 : reserveDestination(o.destination)
      };
    default:
      return invalid("Tipo de opera\xE7\xE3o da carteira inv\xE1lido.");
  }
}
function reserveProjection() {
  const goals = /* @__PURE__ */ new Map();
  const events = [];
  let reserve = cents(0);
  let saved = cents(0);
  const debit = (balance, amount) => {
    if (amount > balance) invalid("O valor excede o saldo dispon\xEDvel na origem.");
    return subtractCents(balance, amount);
  };
  function activeGoal(id) {
    const goal = goals.get(id);
    if (!goal || goal.status !== "active") invalid("Escolha uma meta ativa.");
    return goal;
  }
  function creditGoal(goal, amount) {
    goal.balance = addCents(goal.balance, amount);
    saved = addCents(saved, amount);
  }
  function debitGoal(goal, amount) {
    goal.balance = debit(goal.balance, amount);
    saved = subtractCents(saved, amount);
  }
  const free = (patrimony) => subtractCents(patrimony, addCents(reserve, saved));
  function apply(operation, patrimony) {
    let freeEffect = 0;
    let amount;
    switch (operation.kind) {
      case "goal-create": {
        const { goalId, name, target, dueDate } = operation;
        if (goals.has(goalId)) invalid("Identificador de meta j\xE1 utilizado.");
        goals.set(goalId, { id: goalId, name, target, dueDate, balance: 0, status: "active" });
        break;
      }
      case "goal-edit": {
        const { goalId, name, target, dueDate } = operation;
        Object.assign(activeGoal(goalId), { name, target, dueDate });
        break;
      }
      case "reserve-transfer": {
        amount = operation.amount;
        const goal = operation.goalId === void 0 ? void 0 : activeGoal(operation.goalId);
        switch (operation.transfer) {
          case "save":
            debit(free(patrimony), amount);
            reserve = addCents(reserve, amount);
            freeEffect = -amount;
            break;
          case "withdraw":
            reserve = debit(reserve, amount);
            freeEffect = amount;
            break;
          case "contribute":
            debit(free(patrimony), amount);
            creditGoal(goal, amount);
            freeEffect = -amount;
            break;
          case "allocate":
            reserve = debit(reserve, amount);
            creditGoal(goal, amount);
            break;
          case "return-to-reserve":
            debitGoal(goal, amount);
            reserve = addCents(reserve, amount);
            break;
        }
        break;
      }
      case "goal-close": {
        const goal = activeGoal(operation.goalId);
        amount = goal.balance;
        if (amount && !operation.destination) invalid("Escolha o destino do saldo restante da meta.");
        debitGoal(goal, amount);
        if (operation.destination === "reserve") reserve = addCents(reserve, amount);
        if (operation.destination === "free") freeEffect = amount;
        goal.status = operation.status;
        break;
      }
    }
    addCents(reserve, saved);
    events.push({ operation, freeEffect, amount });
  }
  return {
    apply,
    free,
    events,
    goals,
    spend(id, amount) {
      debitGoal(activeGoal(id), amount);
    },
    refund(id, destination, amount) {
      const goal = goals.get(id);
      if (!goal || goal.status === "active" !== (destination === "goal")) {
        invalid("Use a meta original se ativa. Para uma meta encerrada, escolha outro destino.");
      }
      if (destination === "goal") creditGoal(goal, amount);
      if (destination === "reserve") reserve = addCents(reserve, amount);
      addCents(reserve, saved);
    },
    figures() {
      return { reserve, savedInGoals: saved, totalSaved: addCents(reserve, saved), goals: [...goals.values()] };
    }
  };
}

// v2/src/modules/financeiro/domain/series.ts
function isSeriesOperation(operation) {
  return operation.kind === "series-create" || operation.kind === "series-edit" || operation.kind === "series-cancel" || operation.kind === "series-edit-future" || operation.kind === "series-cancel-future" || operation.kind === "series-end";
}
function ordinal(value) {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1 || value > 119988) {
    invalid("Selecione uma ocorr\xEAncia v\xE1lida.");
  }
  return value;
}
var occurrencePrefix = (seriesId) => `series/${encodeURIComponent(seriesId)}/`;
var occurrenceId = (seriesId, index) => occurrencePrefix(seriesId) + index;
function validateSeriesOperation(o, id, categories) {
  const seriesId = requiredText(o.seriesId);
  if (o.kind === "series-create") {
    const { mode } = o;
    if (o.ruleVersion !== 1 || !categories.includes(o.category)) invalid("Regra ou pilar da s\xE9rie inv\xE1lido.");
    const firstDueDate = civilDate(o.firstDueDate);
    const amount = positiveCents(o.amount);
    const common = {
      kind: "series-create",
      id,
      seriesId,
      ruleVersion: 1,
      category: o.category,
      description: requiredText(o.description).trim(),
      amount,
      firstDueDate
    };
    if (mode === "installments") {
      const count = o.count;
      splitInstallments(amount, count);
      monthlyDueDate(firstDueDate, count - 1);
      return { ...common, mode, count };
    }
    if (mode !== "monthly" && mode !== "yearly") invalid("Escolha recorr\xEAncia mensal ou anual.");
    const endDate = o.endDate === void 0 ? void 0 : civilDate(o.endDate);
    if (endDate && endDate < firstDueDate) invalid("O t\xE9rmino deve ser igual ou posterior ao primeiro vencimento.");
    return { ...common, mode, endDate };
  }
  const target = { id, seriesId, ordinal: ordinal(o.ordinal) };
  if (o.kind === "series-cancel") return { ...target, kind: o.kind };
  if (o.kind === "series-edit") return {
    ...target,
    kind: o.kind,
    description: requiredText(o.description).trim(),
    amount: positiveCents(o.amount),
    dueDate: civilDate(o.dueDate)
  };
  const reviewedOn = civilDate(o.reviewedOn);
  if (o.kind === "series-end") {
    if (!Array.isArray(o.exceptions)) invalid("Identifique as exce\xE7\xF5es do encerramento.");
    const exceptions = Array.from(o.exceptions, ordinal).sort((a, b) => a - b);
    if (new Set(exceptions).size !== exceptions.length) invalid("Exce\xE7\xF5es repetidas no encerramento.");
    return { ...target, kind: o.kind, reviewedOn, exceptions };
  }
  if (o.kind === "series-cancel-future") return { ...target, kind: o.kind, reviewedOn };
  if (o.kind !== "series-edit-future" || !o.changes || typeof o.changes !== "object" || Array.isArray(o.changes)) return invalid("Altera\xE7\xE3o da s\xE9rie inv\xE1lida.");
  const raw = o.changes;
  const changes = {};
  if (raw.description !== void 0) changes.description = requiredText(raw.description).trim();
  if (raw.amount !== void 0) changes.amount = positiveCents(raw.amount);
  if (!Object.keys(changes).length) invalid("Informe o novo valor ou descri\xE7\xE3o.");
  return { ...target, kind: o.kind, reviewedOn, changes };
}
function createSeries(operation) {
  const step = operation.mode === "yearly" ? 12 : 1;
  const initialAmounts = operation.mode === "installments" ? splitInstallments(operation.amount, operation.count) : void 0;
  const nominalDate = (index) => monthlyDueDate(operation.firstDueDate, (index - 1) * step);
  const lastDate = operation.mode === "installments" ? nominalDate(operation.count) : operation.endDate ?? "9999-12-31";
  const monthIndex = (date) => Number(date.slice(0, 4)) * 12 + Number(date.slice(5, 7));
  const nearest = (date) => Math.floor((monthIndex(date) - monthIndex(operation.firstDueDate)) / step) + 1;
  const candidate = nearest(lastDate);
  const count = candidate - Number(nominalDate(candidate) > lastDate);
  function firstAtOrAfter(date) {
    const index = Math.min(count + 1, Math.max(1, nearest(date)));
    return index + Number(index <= count && nominalDate(index) < date);
  }
  function firstAfter(date) {
    const index = firstAtOrAfter(date);
    return index + Number(index <= count && nominalDate(index) === date);
  }
  const ranges = [];
  function terms(index) {
    if (index < 1 || index > count) return void 0;
    const dueDate = nominalDate(index);
    let description = operation.description;
    let amount = initialAmounts?.[index - 1] ?? operation.amount;
    let cancelled = false;
    let suppressed = false;
    for (const change of ranges) {
      if (index < change.ordinal || dueDate <= change.reviewedOn || cancelled) continue;
      if (change.kind === "series-edit-future") {
        description = change.changes.description ?? description;
        amount = change.changes.amount ?? amount;
      } else {
        cancelled = true;
        suppressed = change.kind === "series-end";
      }
    }
    return { operation: {
      kind: "entry",
      id: occurrenceId(operation.seriesId, index),
      category: operation.category,
      amount,
      description,
      dueDate
    }, cancelled, suppressed };
  }
  return { definition: operation, count, nominalDate, firstAtOrAfter, firstAfter, terms, ranges };
}

// v2/src/modules/financeiro/domain/wallet.ts
var incomeCategories = ["Sal\xE1rio", "Extra"];
var expenseCategories = ["Despesas", "Lazer", "Reserva e Metas"];
function isIncome(category) {
  return category === "Sal\xE1rio" || category === "Extra";
}
function isReserveOperation(operation) {
  return operation.kind.startsWith("goal-") || operation.kind === "reserve-transfer" || operation.kind === "reverse" && operation.goalDestination !== void 0;
}
function walletObject(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) invalid("Registro de carteira inv\xE1lido.");
  return value;
}
function validateWalletOperation(value) {
  const o = walletObject(value);
  const id = requiredText(o.id);
  if (isSeriesOperation({ kind: o.kind })) return validateSeriesOperation(o, id, expenseCategories);
  const entries = [...incomeCategories, ...expenseCategories];
  switch (o.kind) {
    case "opening":
      if (typeof o.confirmed !== "boolean") invalid("Confirma\xE7\xE3o do saldo inicial inv\xE1lida.");
      return { id, kind: o.kind, amount: cents(o.amount), referenceDate: civilDate(o.referenceDate), confirmed: o.confirmed };
    case "entry":
      if (!entries.includes(o.category)) invalid("Selecione uma categoria da carteira.");
      return {
        id,
        kind: o.kind,
        category: o.category,
        description: requiredText(o.description).trim(),
        amount: positiveCents(o.amount),
        dueDate: civilDate(o.dueDate)
      };
    case "settle":
      return { id, kind: o.kind, entryId: requiredText(o.entryId), effectiveDate: civilDate(o.effectiveDate) };
    case "cancel":
      return { id, kind: o.kind, entryId: requiredText(o.entryId) };
    case "undo":
      return { id, kind: o.kind, settlementId: requiredText(o.settlementId) };
    case "reverse":
      if (o.reason !== "estorno" && o.reason !== "reembolso") invalid("Informe o tipo da revers\xE3o.");
      return {
        id,
        kind: o.kind,
        settlementId: requiredText(o.settlementId),
        amount: positiveCents(o.amount),
        effectiveDate: civilDate(o.effectiveDate),
        reason: o.reason,
        ...o.goalDestination === void 0 ? {} : {
          goalDestination: o.goalDestination === "goal" ? "goal" : reserveDestination(o.goalDestination)
        }
      };
    case "goal-pay": {
      const payment = {
        id,
        kind: o.kind,
        goalId: requiredText(o.goalId),
        effectiveDate: civilDate(o.effectiveDate),
        amount: positiveCents(o.amount)
      };
      if (o.entry === void 0) return { ...payment, entryId: requiredText(o.entryId) };
      if (o.entryId !== void 0) invalid("Escolha uma compra direta ou um lan\xE7amento existente.");
      const rawEntry = walletObject(o.entry);
      if (rawEntry.kind !== "entry") invalid("Dados da compra direta incompat\xEDveis com o pagamento.");
      const entry = validateWalletOperation(rawEntry);
      if (entry.kind !== "entry" || entry.amount !== payment.amount || entry.dueDate !== payment.effectiveDate || isIncome(entry.category)) invalid("Dados da compra direta incompat\xEDveis com o pagamento.");
      return { ...payment, entry };
    }
    default:
      return validateReserveOperation(o, id);
  }
}
function projectWallet(history) {
  const entries = /* @__PURE__ */ new Map();
  const settlements = /* @__PURE__ */ new Map();
  const movements = [];
  const ids = /* @__PURE__ */ new Set();
  const series = /* @__PURE__ */ new Map();
  let opening;
  const reserve = reserveProjection();
  let running = 0;
  const useId = (id) => {
    if (ids.has(id) || findSeriesId(id)) invalid("Hist\xF3rico cont\xE9m um identificador repetido.");
    ids.add(id);
  };
  function findSeriesId(id) {
    const match = /^series\/([^/]+)\/(\d+)$/.exec(id);
    if (!match) return void 0;
    try {
      const definition = series.get(decodeURIComponent(match[1]));
      const ordinal2 = Number(match[2]);
      return definition && id === occurrenceId(definition.definition.seriesId, ordinal2) && ordinal2 >= 1 && ordinal2 <= definition.count ? { definition, ordinal: ordinal2 } : void 0;
    } catch {
      return void 0;
    }
  }
  function occurrence(definition, ordinal2) {
    const existing = entries.get(occurrenceId(definition.definition.seriesId, ordinal2));
    if (existing) return existing;
    const value = definition.terms(ordinal2);
    if (!value || value.suppressed) return void 0;
    return {
      operation: value.operation,
      cancelled: value.cancelled,
      series: {
        id: definition.definition.seriesId,
        ordinal: ordinal2,
        nominalDate: value.operation.dueDate,
        ...definition.definition.mode === "installments" ? { total: definition.count } : {}
      }
    };
  }
  function findEntry(id) {
    const existing = entries.get(id);
    if (existing) return existing;
    const link = findSeriesId(id);
    return link && occurrence(link.definition, link.ordinal);
  }
  function editable(entry) {
    return Boolean(entry && !entry.cancelled && !entry.hasSettlement && !entry.settlement);
  }
  function endExceptions(id, start, date) {
    return [...entries.values()].filter((e) => e.series?.id === id && e.series.ordinal >= start && e.operation.dueDate > date && editable(e)).map((e) => e.series.ordinal).sort((a, b) => a - b);
  }
  function rangeStart(change, date) {
    const definition = series.get(change.seriesId);
    if (!definition) return invalid("S\xE9rie financeira inexistente.");
    return Math.max(change.ordinal, definition.firstAfter(date));
  }
  function seriesWindows(definition, first) {
    const materialized = [...entries.values()].filter((e) => e.series?.id === definition.definition.seriesId && e.series.ordinal >= first);
    const excluded = new Set(materialized.map((e) => e.series.ordinal));
    const end = definition.count + 1;
    const breaks = /* @__PURE__ */ new Set([first, end]);
    for (const previous of definition.ranges) {
      const start = rangeStart(previous, previous.reviewedOn);
      if (start > first && start < end) breaks.add(start);
    }
    for (const index of excluded) {
      breaks.add(index);
      breaks.add(index + 1);
    }
    if (definition.definition.mode === "installments") {
      for (let i = first + 1; i < end; i++) breaks.add(i);
    }
    const ordered = [...breaks].sort((a, b) => a - b);
    return { materialized, ranges: ordered.slice(0, -1).flatMap((start, i) => {
      const row = definition.terms(start);
      if (!row || row.cancelled || excluded.has(start)) return [];
      const last = ordered[i + 1] - 1;
      return [{
        first: start,
        last,
        dueDate: row.operation.dueDate,
        lastDueDate: definition.nominalDate(last),
        previous: row.operation.amount,
        description: row.operation.description,
        openEnd: definition.definition.mode !== "installments" && !definition.definition.endDate && last === definition.count
      }];
    }) };
  }
  function seriesImpact(change) {
    const definition = series.get(change.seriesId);
    if (!definition) return invalid("S\xE9rie financeira inexistente.");
    const first = rangeStart(change, change.reviewedOn);
    const ranges = seriesWindows(definition, first).ranges.map((row) => change.kind === "series-edit-future" ? { ...row, amount: change.changes.amount ?? row.previous, nextDescription: change.changes.description ?? row.description } : { ...row, amount: void 0, nextDescription: void 0 });
    const exceptions = change.kind === "series-end" ? endExceptions(change.seriesId, change.ordinal, change.reviewedOn).map((i) => entries.get(occurrenceId(change.seriesId, i))) : [];
    return { ranges, exceptions, count: ranges.reduce((count, r) => count + r.last - r.first + 1, exceptions.length) };
  }
  function seriesPreserved(change) {
    const definition = series.get(change.seriesId);
    if (!definition) return invalid("S\xE9rie financeira inexistente.");
    const exceptions = new Set(change.kind === "series-end" ? change.exceptions : []);
    return [...entries.values()].filter((entry) => entry.series?.id === change.seriesId && !exceptions.has(entry.series.ordinal)).sort((a, b) => a.series.ordinal - b.series.ordinal).map((entry) => ({
      ordinal: entry.series.ordinal,
      operation: entry.operation,
      reason: entry.hasSettlement ? "Hist\xF3rico de baixa" : entry.cancelled ? "J\xE1 cancelada" : entry.series.ordinal < change.ordinal ? "Ordinal anterior ao corte" : entry.operation.dueDate <= change.reviewedOn ? "Vencimento at\xE9 o corte" : "Exce\xE7\xE3o individual preservada"
    }));
  }
  function seriesSummary(id) {
    const definition = series.get(id);
    if (!definition) return void 0;
    const { mode } = definition.definition;
    const { ranges, materialized } = seriesWindows(definition, 1);
    let paid = 0n;
    let current = ranges.reduce((sum2, row) => sum2 + BigInt(row.previous) * BigInt(row.last - row.first + 1), 0n);
    for (const entry of materialized) {
      if (entry.cancelled) continue;
      current += BigInt(entry.operation.amount);
      if (entry.settlement) paid += BigInt(entry.operation.amount);
    }
    const totalKnown = mode === "installments" || Boolean(definition.definition.endDate) || definition.ranges.some((range) => range.kind === "series-end");
    const original = mode === "installments" ? BigInt(definition.definition.amount) : definition.definition.endDate ? BigInt(definition.definition.amount) * BigInt(definition.count) : void 0;
    return { original, paid, current: totalKnown ? current : void 0, pending: totalKnown ? current - paid : void 0 };
  }
  const seriesEvents = /* @__PURE__ */ new Map();
  function recordSeriesEvent(event) {
    const events = seriesEvents.get(event.operation.seriesId) ?? [];
    events.push(event);
    seriesEvents.set(event.operation.seriesId, events);
  }
  function applySeries(operation) {
    if (operation.kind === "series-create") {
      const prefix = occurrencePrefix(operation.seriesId);
      if ([...ids].some((id) => id.startsWith(prefix))) invalid("Identificador em conflito com as ocorr\xEAncias da s\xE9rie.");
      useId(operation.seriesId);
      series.set(operation.seriesId, createSeries(operation));
      recordSeriesEvent({ operation });
      return;
    }
    const definition = series.get(operation.seriesId);
    if (!definition || operation.ordinal > definition.count) return invalid("Ocorr\xEAncia da s\xE9rie inexistente.");
    if ("reviewedOn" in operation) {
      const impact = seriesImpact(operation);
      if (!impact.count) invalid("Nenhuma ocorr\xEAncia futura eleg\xEDvel nesse intervalo.");
      recordSeriesEvent({ operation, impact: { ...impact, exceptions: impact.exceptions.map((entry2) => ({ ...entry2 })) } });
      if (operation.kind === "series-end") {
        if (definition.definition.mode === "installments") invalid("Encerre somente uma recorr\xEAncia.");
        const expected = endExceptions(operation.seriesId, operation.ordinal, operation.reviewedOn);
        if (expected.join(",") !== operation.exceptions.join(",")) invalid("Revise as exce\xE7\xF5es futuras antes de encerrar.");
        for (const ordinal2 of expected) {
          const entry2 = entries.get(occurrenceId(operation.seriesId, ordinal2));
          entry2.cancelled = true;
        }
      }
      definition.ranges.push(operation);
      return;
    }
    const entry = occurrence(definition, operation.ordinal);
    if (!editable(entry)) return invalid("A ocorr\xEAncia est\xE1 cancelada ou possui hist\xF3rico de baixa.");
    const previous = entry.operation;
    if (operation.kind === "series-cancel") entry.cancelled = true;
    else {
      const { description, amount, dueDate } = operation;
      entry.operation = { ...entry.operation, description, amount, dueDate };
    }
    entries.set(entry.operation.id, entry);
    recordSeriesEvent({ operation, previous, current: entry.cancelled ? void 0 : entry.operation });
  }
  const inPeriod = (date) => !opening || date >= opening.referenceDate;
  function settle(operation, entry, goalId) {
    const settlement = { operation, reversed: cents(0), undone: false, goalId };
    const effect = cents(isIncome(entry.operation.category) ? entry.operation.amount : -entry.operation.amount);
    const movement = { operation, entry: entry.operation, effect, undone: false, goalId };
    entry.settlement = settlement;
    if (entry.series) {
      entry.hasSettlement = true;
      entries.set(entry.operation.id, entry);
    }
    settlements.set(operation.id, { entry, settlement, movement });
    movements.push(movement);
    if (inPeriod(operation.effectiveDate)) running += effect;
  }
  for (const operation of history) {
    useId(operation.id);
    if (isSeriesOperation(operation)) {
      applySeries(operation);
      if (series.get(operation.seriesId)?.definition.mode === "installments") seriesTotals(operation.seriesId);
      continue;
    }
    if (isReserveOperation(operation) && "effectiveDate" in operation && !inPeriod(operation.effectiveDate)) {
      invalid("A movimenta\xE7\xE3o da reserva n\xE3o pode anteceder o saldo inicial.");
    }
    switch (operation.kind) {
      case "opening":
        if (opening && !operation.confirmed) invalid("Confirme a altera\xE7\xE3o do saldo inicial.");
        if (reserve.events.some((event) => event.operation.effectiveDate < operation.referenceDate) || movements.some((m) => m.goalId && m.operation.effectiveDate < operation.referenceDate)) {
          invalid("A refer\xEAncia sobrep\xF5e movimenta\xE7\xF5es de reserva existentes.");
        }
        opening = operation;
        running = movements.reduce((sum2, move) => !move.undone && inPeriod(move.operation.effectiveDate) ? sum2 + move.effect : sum2, operation.amount);
        break;
      case "entry":
        entries.set(operation.id, { operation, cancelled: false });
        break;
      case "cancel":
      case "settle": {
        const entry = findEntry(operation.entryId);
        if (!entry || entry.cancelled || entry.settlement) invalid("A opera\xE7\xE3o exige um lan\xE7amento pendente.");
        if (operation.kind === "cancel") {
          if (entry.series) invalid("Cancele no fluxo da s\xE9rie financeira.");
          entry.cancelled = true;
        } else settle(operation, entry);
        break;
      }
      case "goal-pay": {
        const entryId = "entry" in operation ? operation.entry.id : operation.entryId;
        if ("entry" in operation) {
          useId(entryId);
          entries.set(entryId, { operation: operation.entry, cancelled: false });
        }
        const entry = findEntry(entryId);
        if (!entry || entry.cancelled || entry.settlement || isIncome(entry.operation.category) || entry.operation.amount !== operation.amount) invalid("A meta s\xF3 pode quitar integralmente uma despesa pendente.");
        reserve.spend(operation.goalId, operation.amount);
        settle({ id: operation.id, kind: "settle", entryId, effectiveDate: operation.effectiveDate }, entry, operation.goalId);
        break;
      }
      case "undo":
      case "reverse": {
        const original = settlements.get(operation.settlementId);
        if (!original || original.settlement.undone) invalid("A opera\xE7\xE3o exige uma baixa ativa.");
        const { entry, settlement, movement } = original;
        if (operation.kind === "undo") {
          if (settlement.goalId) invalid("Use a revers\xE3o vinculada para uma baixa paga por meta.");
          if (settlement.reversed !== 0) invalid("A baixa j\xE1 possui revers\xF5es vinculadas.");
          settlement.undone = true;
          movement.undone = true;
          entry.settlement = void 0;
          if (inPeriod(movement.operation.effectiveDate)) running -= movement.effect;
          break;
        }
        if (operation.effectiveDate < settlement.operation.effectiveDate) invalid("A revers\xE3o n\xE3o pode anteceder a baixa.");
        if (operation.amount > subtractCents(entry.operation.amount, settlement.reversed)) invalid("O valor excede o dispon\xEDvel para revers\xE3o.");
        if (settlement.goalId && operation.goalDestination) {
          reserve.refund(settlement.goalId, operation.goalDestination, operation.amount);
        } else if (settlement.goalId || operation.goalDestination) {
          invalid("Confira o destino da revers\xE3o e o v\xEDnculo com a meta original.");
        }
        settlement.reversed = addCents(settlement.reversed, operation.amount);
        const effect = cents(isIncome(entry.operation.category) ? -operation.amount : operation.amount);
        movements.push({ operation, entry: entry.operation, effect, undone: false, goalId: settlement.goalId });
        if (inPeriod(operation.effectiveDate)) running += effect;
        break;
      }
      default:
        if (operation.kind === "goal-create") useId(operation.goalId);
        reserve.apply(operation, running);
    }
  }
  let balance = cents(opening?.amount ?? 0);
  let income = cents(0);
  let expenses = cents(0);
  let adjustments = cents(0);
  for (const m of movements) {
    if (m.undone || opening && m.operation.effectiveDate < opening.referenceDate) continue;
    balance = addCents(balance, m.effect);
    if (m.operation.kind === "reverse") adjustments = addCents(adjustments, m.effect);
    else if (isIncome(m.entry.category)) income = addCents(income, m.effect);
    else expenses = subtractCents(expenses, m.effect);
  }
  function seriesPage(id, start = 1, limit = 24) {
    const definition = series.get(id);
    const rows = [];
    if (!definition) return rows;
    for (let ordinal2 = Math.max(1, start); ordinal2 <= definition.count && rows.length < limit; ordinal2++) {
      const entry = occurrence(definition, ordinal2);
      if (entry) rows.push(entry);
      else if (definition.ranges.some((r) => r.kind === "series-end" && ordinal2 >= r.ordinal && definition.nominalDate(ordinal2) > r.reviewedOn)) {
        for (const saved of [...entries.values()].filter((e) => e.series?.id === id && e.series.ordinal >= ordinal2).sort((a, b) => a.series.ordinal - b.series.ordinal).slice(0, limit - rows.length)) rows.push(saved);
        break;
      }
    }
    return rows;
  }
  function seriesTotals(id) {
    const definition = series.get(id)?.definition;
    if (!definition || definition.mode !== "installments") return void 0;
    let current = cents(0), paid = cents(0), pending = cents(0);
    for (const entry of seriesPage(id, 1, definition.count)) {
      if (entry.cancelled) continue;
      current = addCents(current, entry.operation.amount);
      if (entry.settlement) paid = addCents(paid, entry.operation.amount);
      else pending = addCents(pending, entry.operation.amount);
    }
    return { original: definition.amount, current, paid, pending };
  }
  function seriesReview(change, today) {
    if (today !== change.reviewedOn && JSON.stringify(seriesImpact(change)) !== JSON.stringify(seriesImpact({ ...change, reviewedOn: today }))) {
      invalid("A data mudou e os alvos s\xE3o diferentes. Descarte a tentativa e fa\xE7a nova revis\xE3o.");
    }
  }
  function commitments(from, through, options) {
    const before = options?.after;
    const date = before && before.date > from ? before.date : from;
    const eligible = (e) => {
      const { dueDate, id, category } = e.operation;
      return !e.cancelled && !e.settlement && !isIncome(category) && dueDate >= from && dueDate <= through && (!before || dueDate > before.date || dueDate === before.date && id > before.id);
    };
    const result = [...entries.values()].filter(eligible);
    for (const definition of series.values()) {
      const id = definition.definition.seriesId;
      const last = definition.firstAfter(through);
      let found = 0;
      for (let ordinal2 = definition.firstAtOrAfter(date); ordinal2 < last && found < (options?.limit ?? Infinity); ordinal2++) {
        const key = occurrenceId(id, ordinal2);
        if (entries.has(key)) continue;
        const entry = occurrence(definition, ordinal2);
        if (!entry || entry.cancelled) break;
        if (eligible(entry)) {
          result.push(entry);
          found++;
        }
      }
    }
    result.sort((a, b) => a.operation.dueDate.localeCompare(b.operation.dueDate) || (a.operation.id < b.operation.id ? -1 : a.operation.id === b.operation.id ? 0 : 1));
    return options ? result.slice(0, options.limit) : result;
  }
  return {
    opening,
    entries: [...entries.values()],
    movements,
    findEntry,
    commitments,
    seriesPage,
    seriesTotals,
    seriesSummary,
    seriesPreserved,
    seriesHistory: (id) => seriesEvents.get(id) ?? [],
    series: [...series.values()].map((s) => s.definition),
    endExceptions,
    seriesReview,
    seriesImpact,
    balance: reserve.free(balance),
    patrimony: balance,
    ...reserve.figures(),
    reserveEvents: reserve.events,
    income,
    expenses,
    adjustments
  };
}

// v2/src/modules/financeiro/domain/budget.ts
var pillars = expenseCategories;
var PERCENT_SCALE = 1e4;
var byPillar = (value) => ({
  Despesas: value("Despesas"),
  Lazer: value("Lazer"),
  "Reserva e Metas": value("Reserva e Metas")
});
function budgetMonth(value) {
  if (typeof value !== "string" || value.length !== 7) throw new TypeError("Informe um m\xEAs v\xE1lido.");
  return civilDate(value + "-01").slice(0, 7);
}
function validateBudgetPlan(input) {
  const { mode, values } = walletObject(input);
  if (mode !== "fixed" && mode !== "percent") throw new TypeError("Escolha um modo de or\xE7amento.");
  const fields = walletObject(values);
  if (Object.keys(fields).length !== pillars.length) throw new TypeError("Informe os tr\xEAs pilares.");
  const normalized = byPillar((pillar) => {
    const value = cents(fields[pillar]);
    if (value < 0) throw new RangeError("Os valores dos pilares devem ser n\xE3o negativos.");
    if (mode === "percent" && value > PERCENT_SCALE) throw new RangeError("Cada percentual deve estar entre 0% e 100%.");
    return value;
  });
  if (mode === "percent" && sum(normalized) !== PERCENT_SCALE) throw new RangeError("Os percentuais devem somar exatamente 100%.");
  if (mode === "fixed") sum(normalized);
  return { mode, values: normalized };
}
function sum(values) {
  return pillars.reduce((total, pillar) => addCents(total, values[pillar]), cents(0));
}

// v2/src/modules/financeiro/application/wallet-store.ts
function historyVersion(history) {
  return history.some(isSeriesOperation) ? 3 : history.some(isReserveOperation) ? 2 : 1;
}
var WalletStoreError = class extends Error {
  constructor(code, message, cause) {
    super(message, { cause });
    this.code = code;
  }
};
function validateWalletRecord(value, ownerId) {
  return validateStoredData(() => {
    const r = walletObject(value);
    if (r.ownerId !== ownerId) throw new WalletStoreError("invalid-data", "Titularidade da carteira incompat\xEDvel.");
    if (r.schemaVersion !== 1 && r.schemaVersion !== 2 && r.schemaVersion !== 3) throw new WalletStoreError("incompatible-version", "Vers\xE3o do registro de carteira incompat\xEDvel.");
    const revision = r.revision;
    if (typeof revision !== "number" || !Number.isSafeInteger(revision) || revision < 1 || !Array.isArray(r.operations) || r.operations.length !== revision) {
      throw new WalletStoreError("invalid-data", "Revis\xE3o e hist\xF3rico da carteira incompat\xEDveis.");
    }
    const operations = Array.from(r.operations, validateWalletOperation);
    projectWallet(operations);
    if (r.schemaVersion !== historyVersion(operations)) {
      throw new WalletStoreError(
        r.schemaVersion === 1 ? "invalid-data" : "incompatible-version",
        "O formato do hist\xF3rico diverge das opera\xE7\xF5es da carteira."
      );
    }
    return { ownerId, schemaVersion: r.schemaVersion, revision, operations };
  });
}
function validateStoredData(validate) {
  try {
    return validate();
  } catch (error) {
    if (error instanceof WalletStoreError) throw error;
    throw new WalletStoreError("invalid-data", error instanceof Error ? error.message : "Dados inv\xE1lidos na carteira.", error);
  }
}

// v2/src/modules/financeiro/application/budget-store.ts
var BudgetStoreError = class extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
};
function invalid2(message) {
  throw new BudgetStoreError("invalid-data", message);
}
function validateBudgetOperation(value) {
  const { id, expectedRevision, submittedOn, month, scope, correction, plan } = walletObject(value);
  if (typeof id !== "string" || !id.trim()) invalid2("Identificador de or\xE7amento inv\xE1lido.");
  if (typeof expectedRevision !== "number" || !Number.isSafeInteger(expectedRevision) || expectedRevision < 0 || expectedRevision === Number.MAX_SAFE_INTEGER) invalid2("Revis\xE3o de or\xE7amento inv\xE1lida.");
  if (scope !== "month" && scope !== "following") invalid2("Selecione o alcance do or\xE7amento.");
  const date = civilDate(submittedOn);
  const period = budgetMonth(month);
  if (correction !== void 0 && (typeof correction !== "string" || !correction.trim())) invalid2("Informe uma justificativa.");
  if (period < date.slice(0, 7) && correction === void 0) invalid2("Confirme a corre\xE7\xE3o hist\xF3rica e informe a justificativa.");
  return {
    id,
    expectedRevision,
    submittedOn: date,
    month: period,
    scope,
    plan: validateBudgetPlan(plan),
    ...typeof correction === "string" ? { correction: correction.trim() } : {}
  };
}
function readBudgetRecord(context, value) {
  const ownerId = previewUserId(context);
  if (value === void 0) return { ownerId, schemaVersion: 1, revision: 0, changes: [] };
  const r = walletObject(value);
  if (r.ownerId !== ownerId) invalid2("Titularidade do or\xE7amento incompat\xEDvel.");
  if (r.schemaVersion !== 1) throw new BudgetStoreError("incompatible-version", "Vers\xE3o do or\xE7amento incompat\xEDvel.");
  if (typeof r.revision !== "number" || !Number.isSafeInteger(r.revision) || !Array.isArray(r.changes) || r.changes.length !== r.revision) invalid2("Revis\xE3o e hist\xF3rico de or\xE7amento incompat\xEDveis.");
  const ids = /* @__PURE__ */ new Set();
  const changes = Array.from(r.changes, (item, index) => {
    const op = validateBudgetOperation(item);
    if (op.expectedRevision !== index || ids.has(op.id)) invalid2("Hist\xF3rico de or\xE7amento incompat\xEDvel.");
    ids.add(op.id);
    return op;
  });
  const pending = r.pending === void 0 ? void 0 : validateBudgetOperation(r.pending);
  if (pending && (ids.has(pending.id) || pending.expectedRevision !== r.revision)) invalid2("Tentativa de or\xE7amento incompat\xEDvel.");
  return { ownerId, schemaVersion: 1, revision: r.revision, changes, pending };
}

// v2/src/modules/financeiro/application/persistent-installment-preview.ts
var PREVIEW_SCHEMA_VERSION = 1;
var PreviewPersistenceError = class extends Error {
  constructor(code, message, options) {
    super(message, options);
    this.name = "PreviewPersistenceError";
    this.code = code;
  }
};
function persistentPreviewInput(value) {
  try {
    return validatePreviewInput(value);
  } catch (cause) {
    throw new PreviewPersistenceError("invalid-data", "Entrada da pr\xE9via inv\xE1lida.", { cause });
  }
}
function validatePersistedPreview(value, ownerId) {
  const record = value;
  if (!record || record.ownerId !== ownerId) {
    throw new PreviewPersistenceError("invalid-data", "Titularidade da pr\xE9via incompat\xEDvel com o contexto.");
  }
  if (record.schemaVersion !== PREVIEW_SCHEMA_VERSION) {
    throw new PreviewPersistenceError("incompatible-version", "Vers\xE3o do registro de pr\xE9via incompat\xEDvel.");
  }
  const revision = record.revision;
  if (typeof revision !== "number" || !Number.isSafeInteger(revision) || revision < 1) {
    throw new PreviewPersistenceError("invalid-data", "Revis\xE3o persistida inv\xE1lida.");
  }
  return { ownerId, schemaVersion: PREVIEW_SCHEMA_VERSION, revision, input: persistentPreviewInput(record.input) };
}

// v2/src/modules/financeiro/application/backup.ts
var BACKUP_MIB = 8;
var BACKUP_LIMIT = BACKUP_MIB * 1024 * 1024;
var BACKUP_NODE_LIMIT = 5e5;
var BACKUP_WALLET_LIMIT = 32e3;
var BACKUP_BUDGET_LIMIT = 2400;
function checkBackupSize(bytes) {
  if (bytes > BACKUP_LIMIT) invalid3(`O backup excede ${BACKUP_MIB} MiB.`);
}
function invalid3(message) {
  throw new Error(message);
}
function exactObject(value, keys) {
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).length !== keys.length || keys.some((key) => !Object.hasOwn(value, key))) {
    invalid3("Estrutura do backup incompat\xEDvel.");
  }
  return value;
}
function canonicalBackupJson(value) {
  let nodes = 0;
  function encode(item, depth) {
    if (++nodes > BACKUP_NODE_LIMIT || depth > 24) invalid3("O backup excede o limite de complexidade.");
    if (item === null || typeof item === "boolean" || typeof item === "string") return JSON.stringify(item);
    if (typeof item === "number" && Number.isSafeInteger(item)) return JSON.stringify(item);
    if (Array.isArray(item)) return "[" + Array.from(item, (v) => encode(v, depth + 1)).join(",") + "]";
    if (item && typeof item === "object" && Object.getPrototypeOf(item) === Object.prototype) {
      const record = item;
      return "{" + Object.keys(record).sort().filter((k) => record[k] !== void 0).map((k) => JSON.stringify(k) + ":" + encode(record[k], depth + 1)).join(",") + "}";
    }
    return invalid3("Valor incompat\xEDvel com o formato JSON do backup.");
  }
  return encode(value, 0);
}
function validateBackupData(ownerId, input) {
  const { wallet, budget, preview } = exactObject(input, ["wallet", "budget", "preview"]);
  if (Array.isArray(wallet?.operations) && wallet.operations.length > BACKUP_WALLET_LIMIT || Array.isArray(budget?.changes) && budget.changes.length > BACKUP_BUDGET_LIMIT) {
    invalid3("O hist\xF3rico excede o limite de opera\xE7\xF5es do backup.");
  }
  const source = canonicalBackupJson(input);
  checkBackupSize(new TextEncoder().encode(source).length);
  if (budget === void 0) invalid3("Registro de or\xE7amento ausente no arquivo.");
  const validBudget = budget === null ? null : readBudgetRecord({ userId: ownerId }, budget);
  if (validBudget?.pending) invalid3("O backup cont\xE9m uma tentativa de or\xE7amento n\xE3o confirmada.");
  const data = {
    wallet: wallet === null ? null : validateWalletRecord(wallet, ownerId),
    budget: validBudget,
    preview: preview === null ? null : validatePersistedPreview(preview, ownerId)
  };
  if (source !== canonicalBackupJson(data)) invalid3("Campos inesperados ou registros fora do formato can\xF4nico.");
  return data;
}
function serialized(value) {
  const text = canonicalBackupJson(value);
  checkBackupSize(new TextEncoder().encode(text).length);
  return text;
}
async function sha256(payload) {
  const result = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(serialized(payload)));
  return Array.from(new Uint8Array(result), (value) => value.toString(16).padStart(2, "0")).join("");
}
function validExportedAt(value) {
  if (typeof value !== "string" || !Number.isFinite(Date.parse(value)) || new Date(value).toISOString() !== value) {
    invalid3("Data do backup inv\xE1lida.");
  }
  return value;
}
async function encodeBackup(ownerId, data, exportedAt = (/* @__PURE__ */ new Date()).toISOString()) {
  previewUserId({ userId: ownerId });
  const payload = {
    format: "nexo-backup",
    version: 1,
    exportedAt: validExportedAt(exportedAt),
    ownerId,
    modules: { financeiro: validateBackupData(ownerId, data) }
  };
  return serialized({ ...payload, digest: await sha256(payload) });
}
async function decodeBackup(ownerId, input) {
  previewUserId({ userId: ownerId });
  checkBackupSize(input.length);
  checkBackupSize(new TextEncoder().encode(input).length);
  let raw;
  try {
    raw = JSON.parse(input);
  } catch {
    return invalid3("O arquivo n\xE3o cont\xE9m JSON v\xE1lido.");
  }
  const { format, version, exportedAt, ownerId: fileOwner, modules, digest } = exactObject(raw, ["format", "version", "exportedAt", "ownerId", "modules", "digest"]);
  if (format !== "nexo-backup" || version !== 1) invalid3("Vers\xE3o ou formato de backup incompat\xEDvel.");
  if (fileOwner !== ownerId) invalid3("O arquivo pertence a outro contexto.");
  if (typeof digest !== "string" || !/^[a-f0-9]{64}$/.test(digest)) invalid3("SHA-256 do backup inv\xE1lido.");
  const data = validateBackupData(ownerId, exactObject(modules, ["financeiro"]).financeiro);
  const payload = { format, version, exportedAt: validExportedAt(exportedAt), ownerId, modules: { financeiro: data } };
  if (digest !== await sha256(payload)) invalid3("A verifica\xE7\xE3o SHA-256 do arquivo falhou.");
  return { ...payload, digest };
}

// v2/src/modules/financeiro/infrastructure/firebase-copies-rest.ts
var COPY_CAPS = { reads: 1e3, writes: 200, deletes: 50, auth: 20, hostingBytes: 25e6 };
var quotaCalendar = new Intl.DateTimeFormat("sv-SE", { timeZone: "America/Los_Angeles" });

// experiments/firebase-copies/retention-worker.mjs
var partBytes = 196608;
var retained = 3;
var liveLimit = 6;
var idPattern = /^[a-f0-9]{32}$/;
var isUid = (value) => typeof value === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(value);
var projectId = /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/;
var transportCodes = /* @__PURE__ */ new Set(["TRANSPORT", "ABORTED", "FAILED_PRECONDITION", "PERMISSION_DENIED", "UNAUTHENTICATED", "RESOURCE_EXHAUSTED", "NOT_FOUND"]);
var automationRepo = "micaelpeixoto/nexo-retencao";
var minimumMargin = { reads: 25, writes: 5, deletes: 1, auth: 1, hostingBytes: 5e5 };
var RetentionError = class extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
};
function requireValid(value, code = "INVALID_DATA") {
  if (!value) throw new RetentionError(code);
}
function operationalVector(vector) {
  return vector && Object.keys(vector).length === Object.keys(COPY_CAPS).length && Object.keys(COPY_CAPS).every((name) => Object.hasOwn(vector, name) && Number.isSafeInteger(vector[name]) && vector[name] >= 0 && vector[name] <= COPY_CAPS[name]);
}
function dailyEnvelope(application, margin) {
  requireValid(operationalVector(application) && operationalVector(margin), "BUDGET_CONFIG");
  const limits = {};
  for (const [name, cap] of Object.entries(COPY_CAPS)) {
    requireValid(margin[name] >= minimumMargin[name] && application[name] + margin[name] <= cap, "BUDGET_CONFIG");
    limits[name] = cap - application[name] - margin[name];
  }
  return { ...limits, hostingBytes: 0 };
}
function retentionMeter(budget = COPY_CAPS.reads) {
  const spent = { reads: 0, writes: 0, deletes: 0, auth: 0, hostingBytes: 0 };
  const limits = typeof budget === "number" ? { ...COPY_CAPS, reads: budget } : { ...budget };
  requireValid(operationalVector(limits), "BUDGET_CONFIG");
  return {
    reserve(delta) {
      for (const [name, value] of Object.entries(delta)) {
        requireValid(name in spent && Number.isSafeInteger(value) && value >= 0 && spent[name] + value <= limits[name], "BUDGET");
      }
      for (const [name, value] of Object.entries(delta)) spent[name] += value;
    },
    totals: () => ({ ...spent })
  };
}
async function connectRetention({ mode, project, apiKey, email, password, expectedUid }, meter) {
  requireValid(mode === "emulator" ? project === "demo-nexo-ap03" : mode === "spark" && typeof project === "string" && projectId.test(project) && !project.startsWith("demo-") && !!apiKey, "CONFIG");
  requireValid(typeof email === "string" && email.includes("@") && typeof password === "string" && password.length >= 6 && isUid(expectedUid), "CONFIG");
  const firestore = mode === "emulator" ? "http://127.0.0.1:8189" : "https://firestore.googleapis.com";
  const auth = mode === "emulator" ? "http://127.0.0.1:9299/identitytoolkit.googleapis.com" : "https://identitytoolkit.googleapis.com";
  const resource = `projects/${project}/databases/(default)/documents`;
  const lifetime = AbortSignal.timeout(17e4);
  let token;
  async function request(url, body) {
    let response2;
    try {
      response2 = await fetch(url, {
        method: body === void 0 ? "GET" : "POST",
        redirect: "error",
        cache: "no-store",
        signal: AbortSignal.any([lifetime, AbortSignal.timeout(12e3)]),
        headers: { ...body !== void 0 && { "Content-Type": "application/json" }, ...token && { Authorization: `Bearer ${token}` } },
        body: body === void 0 ? void 0 : JSON.stringify(body)
      });
    } catch {
      throw new RetentionError("TRANSPORT");
    }
    const data = await response2.json().catch(() => {
      throw new RetentionError("TRANSPORT");
    });
    if (!response2.ok) {
      const status = data?.error?.status;
      throw new RetentionError(transportCodes.has(status) ? status : "SERVICE");
    }
    return data;
  }
  const login = new URL(auth + "/v1/accounts:signInWithPassword");
  login.searchParams.set("key", mode === "emulator" ? project : apiKey);
  meter.reserve({ auth: 1 });
  const response = await request(login, { email, password, returnSecureToken: true });
  requireValid(response.localId === expectedUid && typeof response.idToken === "string" && response.idToken.length > 0, "IDENTITY");
  token = response.idToken;
  const endpoint = (suffix) => `${firestore}/v1/${resource}${suffix}`;
  const unpack = (path, doc) => {
    requireValid(doc?.name === `${resource}/${path}` && doc.fields && typeof doc.updateTime === "string");
    const data = Object.fromEntries(Object.entries(doc.fields).map(([key, field]) => {
      if (typeof field.stringValue === "string") return [key, field.stringValue];
      if (typeof field.integerValue === "string" && /^-?\d+$/.test(field.integerValue) && Number.isSafeInteger(Number(field.integerValue))) return [key, Number(field.integerValue)];
      throw new RetentionError("INVALID_DATA");
    }));
    return { path, data, updateTime: doc.updateTime };
  };
  return {
    async get(path) {
      meter.reserve({ reads: 3 });
      try {
        return unpack(path, await request(endpoint("/" + path)));
      } catch (error) {
        if (error.code !== "NOT_FOUND") throw error;
      }
    },
    async commit({ head, receipt, fields, removals, protectedDocs = [] }) {
      const preconditions = [head, ...protectedDocs];
      const revisions = new Map(preconditions.map((doc) => [`${resource}/${doc.path}`, doc.updateTime]));
      requireValid(revisions.size === preconditions.length && preconditions.length <= 133);
      meter.reserve({
        writes: 1,
        deletes: removals.length,
        reads: 5 * (1 + removals.length) + 3 * (removals.length + 2 + preconditions.length)
      });
      const begin = await request(endpoint(":beginTransaction"), { options: { readWrite: {} } });
      requireValid(typeof begin.transaction === "string" && begin.transaction.length > 0);
      const transaction = begin.transaction;
      let committed = false;
      try {
        const rows = await request(endpoint(":batchGet"), {
          documents: [...revisions.keys()],
          transaction,
          mask: { fieldPaths: ["r06RevisionOnly"] }
        });
        requireValid(Array.isArray(rows) && rows.length === revisions.size, "ABORTED");
        for (const row of rows) {
          const name = row.found?.name;
          requireValid(revisions.has(name) && row.found.updateTime === revisions.get(name), "ABORTED");
          revisions.delete(name);
        }
        const writes = [
          {
            update: { name: `${resource}/${receipt.path}`, fields: Object.fromEntries(Object.entries(fields).map(
              ([key, value]) => [key, typeof value === "number" ? { integerValue: String(value) } : { stringValue: value }]
            )) },
            currentDocument: receipt.updateTime ? { updateTime: receipt.updateTime } : { exists: false }
          },
          ...removals.map((doc) => ({ delete: `${resource}/${doc.path}`, currentDocument: { updateTime: doc.updateTime } }))
        ];
        const result = await request(endpoint(":commit"), { transaction, writes });
        requireValid(Array.isArray(result.writeResults) && result.writeResults.length === writes.length, "TRANSPORT");
        committed = true;
      } finally {
        if (!committed) {
          try {
            await request(endpoint(":rollback"), { transaction });
          } catch {
          }
        }
      }
    },
    async postGet(path) {
      try {
        return unpack(path, await request(endpoint("/" + path)));
      } catch (error) {
        if (error.code !== "NOT_FOUND") throw error;
      }
    }
  };
}
async function retainPass({ db, ownerId, project, workerUid }, proof) {
  requireValid(isUid(ownerId) && ownerId !== workerUid && isUid(workerUid), "CONFIG");
  const prefix = `copies/${ownerId}`;
  const headPath = prefix + "/state/head";
  const receiptPath = prefix + "/state/retention";
  const versionPath = (id2) => prefix + "/versions/" + id2;
  const head = await db.get(headPath);
  if (proof.head) requireValid(head?.updateTime === proof.head.updateTime, "ABORTED");
  if (!head) return { state: "empty" };
  const { id, sequence } = head.data;
  requireValid(idPattern.test(id) && Number.isSafeInteger(sequence) && sequence > 0);
  const receipt = await db.get(receiptPath);
  const through = receipt?.data.through ?? 0;
  requireValid(Number.isSafeInteger(through) && through >= 0 && through <= Math.max(0, sequence - retained));
  if (proof.head) requireValid(through === proof.through && receipt?.updateTime === proof.receiptRevision, "ABORTED");
  if (sequence - through <= retained) return { state: "current" };
  requireValid(sequence - through <= liveLimit);
  const oldest = through + 1;
  let next = id;
  let removals = [];
  const protectedDocs = [];
  const protectedVersions = /* @__PURE__ */ new Map();
  for (let position = sequence; position >= oldest; position--) {
    requireValid(idPattern.test(next));
    const previouslyChecked = proof.versions?.get(position);
    if (previouslyChecked) {
      requireValid(previouslyChecked.id === next, "ABORTED");
      protectedDocs.push(...previouslyChecked.checks);
      next = previouslyChecked.parent;
      continue;
    }
    const path = versionPath(next);
    const version = await db.get(path);
    requireValid(version);
    const metadata = version.data;
    requireValid(metadata.ownerId === ownerId && metadata.version === 1 && metadata.sequence === position && (position === 1 ? metadata.parent === "" : idPattern.test(metadata.parent)) && Number.isSafeInteger(metadata.bytes) && metadata.bytes > 0 && metadata.bytes <= BACKUP_LIMIT && metadata.parts === Math.ceil(metadata.bytes / partBytes));
    if (position > sequence - retained || position === oldest) {
      const fragments = [];
      const bytes = [];
      for (let index = 0; index < metadata.parts; index++) {
        const part = await db.get(path + "/parts/p" + index);
        const size = Math.min(partBytes, metadata.bytes - index * partBytes);
        const payload = part?.data.payload;
        requireValid(typeof payload === "string" && payload.length === 4 * Math.ceil(size / 3));
        const decoded2 = Buffer.from(payload, "base64");
        requireValid(decoded2.length === size && decoded2.toString("base64") === payload);
        fragments.push(part);
        bytes.push(decoded2);
      }
      const decoded = await decodeBackup(ownerId, new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(bytes)));
      requireValid(decoded.digest === metadata.digest && decoded.exportedAt === metadata.exportedAt);
      if (position === oldest) {
        const upload = await db.get(prefix + "/uploads/" + next);
        requireValid(!upload || upload.data.stage === "sealed" && upload.data.parts === metadata.parts && (upload.data.sequence === void 0 || upload.data.sequence === position));
        removals = [version, ...fragments, ...upload ? [upload] : []];
      } else {
        const restoreOwner = `firebase:${project}:${ownerId}`;
        const adapted = Object.fromEntries(Object.entries(decoded.modules.financeiro).map(([key, value]) => [key, value === null ? null : { ...value, ownerId: restoreOwner }]));
        const file = await decodeBackup(restoreOwner, await encodeBackup(restoreOwner, adapted, decoded.exportedAt));
        requireValid(canonicalBackupJson(file.modules.financeiro) === canonicalBackupJson(adapted));
        const checks = [version, ...fragments].map(({ path: path2, updateTime }) => ({ path: path2, updateTime }));
        protectedVersions.set(position, { id: next, parent: metadata.parent, checks });
        protectedDocs.push(...checks);
      }
    }
    next = metadata.parent;
  }
  requireValid(removals.length >= 2 && removals.length <= 45);
  requireValid(protectedVersions.size === retained || proof.versions?.size === retained);
  const fields = { through: oldest, removedId: removals[0].path.split("/").at(-1), headId: id, headSequence: sequence };
  await db.commit({ head, receipt: { path: receiptPath, updateTime: receipt?.updateTime }, fields, removals, protectedDocs });
  const confirmed = await db.postGet(receiptPath);
  requireValid(confirmed?.data.through === oldest && confirmed.data.removedId === fields.removedId, "UNVERIFIED");
  const after = await db.postGet(headPath);
  requireValid(after?.data.sequence >= sequence && (after.data.sequence !== sequence || after.updateTime === head.updateTime), "UNVERIFIED");
  for (const doc of removals) requireValid(!await db.postGet(doc.path), "UNVERIFIED");
  proof.head = head;
  proof.through = oldest;
  proof.receiptRevision = confirmed.updateTime;
  proof.versions ??= protectedVersions;
  return { state: "retained", deleted: removals.length, protected: retained };
}
var retainOnce = (args) => retainPass(args, {});
async function retainDaily(args) {
  const proof = {};
  let confirmedVersions = 0;
  let deleted = 0;
  try {
    for (let pass = 0; pass < liveLimit - retained; pass++) {
      const result = await retainPass(args, proof);
      if (result.state !== "retained") return { ...result, confirmedVersions, deleted };
      confirmedVersions++;
      deleted += result.deleted;
      if (proof.head.data.sequence - proof.through === retained) break;
    }
    return { state: "retained", confirmedVersions, deleted, protected: retained };
  } catch (error) {
    return { state: "stopped", confirmedVersions, deleted, reason: error instanceof RetentionError ? error.code : "VALIDATION" };
  }
}
function parseEnvelope(raw) {
  try {
    return JSON.parse(raw);
  } catch {
    throw new RetentionError("BUDGET_CONFIG");
  }
}
async function main() {
  const env = process.env;
  requireValid(env.NEXO_RETENTION_MODE === "emulator" || env.NEXO_RETENTION_MODE === "spark" && env.NEXO_RETENTION_ENABLED === "true" && env.NEXO_RETENTION_COST_CONFIRMED === "true" && env.GITHUB_ACTIONS === "true" && env.GITHUB_EVENT_NAME === "schedule" && env.GITHUB_RUN_ATTEMPT === "1" && env.GITHUB_REPOSITORY?.toLowerCase() === automationRepo && env.GITHUB_REF === "refs/heads/retencao", "CONFIG");
  const project = env.NEXO_RETENTION_PROJECT;
  const workerUid = env.NEXO_RETENTION_WORKER_UID;
  const ownerId = env.NEXO_RETENTION_OWNER_UID;
  requireValid(isUid(ownerId) && ownerId !== workerUid, "CONFIG");
  const meter = retentionMeter(dailyEnvelope(
    parseEnvelope(env.NEXO_RETENTION_APP_RESERVE),
    parseEnvelope(env.NEXO_RETENTION_MARGIN)
  ));
  const db = await connectRetention({
    mode: env.NEXO_RETENTION_MODE,
    project,
    apiKey: env.NEXO_RETENTION_API_KEY,
    email: env.NEXO_RETENTION_EMAIL,
    password: env.NEXO_RETENTION_PASSWORD,
    expectedUid: workerUid
  }, meter);
  const result = await retainDaily({ db, ownerId, project, workerUid });
  console.log(JSON.stringify({ ...result, reserved: meter.totals() }));
  if (result.state === "stopped") process.exitCode = 1;
}
if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main().catch((error) => {
    console.error("Reten\xE7\xE3o interrompida. C\xF3digo:", error instanceof RetentionError ? error.code : "VALIDATION");
    process.exitCode = 1;
  });
}
export {
  canonicalBackupJson,
  decodeBackup,
  encodeBackup,
  connectRetention,
  dailyEnvelope,
  retainDaily,
  retainOnce,
  retentionMeter
};
