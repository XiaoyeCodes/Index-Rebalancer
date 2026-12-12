// Cash flows are measured in USD for the invested holdings; uninvested cash is excluded.
const Ledger = (() => {
  function changes(before, after, price) {
    return [...new Set([...Object.keys(before), ...Object.keys(after)])].sort().flatMap(id => {
      const quantity = Number(((after[id] || 0) - (before[id] || 0)).toFixed(8));
      if (!quantity) return [];
      return [{id, quantity, price:price(id)}];
    });
  }
  const net = trades => trades.reduce((sum, row) => sum + row.quantity * row.price, 0);
  function open(holdings, date, priceDate, price, cost, legacy) {
    const positions = changes({}, holdings, price);
    return {date, priceDate, positions, cost:cost ?? (positions.length ? null : 0),
      holdings:{...holdings}, entries:[], legacy:legacy && !legacy.example ? {date:legacy.confirmedOn, note:legacy.note} : null};
  }
  function append(book, holdings, entry) {
    book.entries.push(entry);
    book.holdings = {...holdings};
  }
  // Past fills describe positions already in the opening snapshot. Use their
  // cash flows only when the user confirms the entire pre-opening history.
  function pastDays(book) {
    if (!book.past?.length) return null;
    const quantities = {}, days = new Map();
    for (const fill of book.past) {
      const day = days.get(fill.date) || {flow:0, shares:{}};
      day.flow += fill.flow;
      day.shares[fill.id] = (day.shares[fill.id] || 0) + fill.quantity;
      days.set(fill.date,day);
    }
    for (const date of [...days.keys()].sort()) {
      for (const [id,change] of Object.entries(days.get(date).shares)) {
        quantities[id] = (quantities[id] || 0) + change;
        if (quantities[id] < -1e-8) return null;
      }
    }
    const opening = Object.fromEntries(book.positions.map(row=>[row.id,row.quantity]));
    if (changes(opening,quantities,()=>0).length) return null;
    return days;
  }
  function pastFlows(book) {
    const days = pastDays(book);
    if (!days) return null;
    const flows = [...days.values()].map(day=>day.flow);
    return {invested:flows.reduce((n,x)=>n+Math.max(0,x),0),netPaid:flows.reduce((n,x)=>n+x,0)};
  }
  function summary(book, price) {
    const value = net(changes({}, book.holdings, price));
    const past = book.usePast && pastFlows(book);
    if (!past && book.cost == null) return {value};
    let invested = past ? past.invested : book.cost, netPaid = past ? past.netPaid : book.cost;
    for (const entry of book.entries) {
      netPaid += entry.flow;
      invested += Math.max(0, entry.flow);
    }
    const profit = value - netPaid;
    return {value, invested, netPaid, profit, rate:invested > 0 ? profit / invested : null};
  }
  // A partial window starts with the previous close, excluding gains already
  // earned before the window. Use the same allocation rules as the full ledger.
  function byAsset(book, price, from = '', openingValues = {}) {
    const rows = new Map();
    function row(id) {
      if (!rows.has(id)) rows.set(id, {id, quantity:0, invested:0, proceeds:0, value:0, estimated:false});
      return rows.get(id);
    }
    for (const {id,quantity,price:current} of changes({},book.holdings,price)) {
      Object.assign(row(id), {quantity, value:quantity * current});
    }
    function record(id, flow) {
      const asset = row(id);
      if (flow > 0 && asset.invested != null) asset.invested += flow;
      if (flow < 0 && asset.proceeds != null) asset.proceeds -= flow;
    }
    // Only the signed total is known for opening costs and manual adjustments.
    // Split the difference from the recorded prices by absolute trade value so
    // a cash-neutral rebalance still retains both its buy and its sell.
    let unassigned = false;
    function allocate(trades, flow, manual) {
      if (!trades?.length) {
        if (flow) unassigned = true;
        return;
      }
      const reference = net(trades);
      const difference = flow - reference;
      const split = trades.length > 1 && (manual || difference !== 0);
      const gross = trades.reduce((sum,t) => sum + Math.abs(t.quantity * t.price), 0);
      const mixed = trades.some(t => t.quantity > 0) && trades.some(t => t.quantity < 0);
      // Do not let a large correction turn a sale into a purchase or vice versa.
      const missing = flow == null || (split && trades.some(t => !t.price)) ||
        (mixed ? Math.abs(difference) >= gross : trades[0].quantity * flow < 0);
      for (const {id,quantity,price} of trades) {
        if (missing) {
          row(id)[quantity > 0 ? 'invested' : 'proceeds'] = null;
          continue;
        }
        const amount = quantity * price;
        if (split) {
          row(id).estimated = true;
          const weight = Math.abs(amount) / gross;
          record(id, mixed ? amount + difference * weight : flow * weight);
        } else {
          record(id, trades.length === 1 ? flow : amount);
        }
      }
    }
    for (const [id,value] of Object.entries(openingValues)) row(id).invested = value;
    if (book.usePast && pastFlows(book)) {
      for (const fill of book.past) if (!from || fill.date >= from) record(fill.id,fill.flow);
    } else if (!from || book.date >= from) {
      allocate(book.positions,book.cost,true);
    }
    for (const entry of book.entries) {
      if (!from || entry.date >= from) allocate(entry.trades,entry.flow,entry.kind === '股数核对');
    }
    for (const asset of rows.values()) {
      if (unassigned) asset.invested = asset.proceeds = null;
      asset.incomplete = asset.invested == null || asset.proceeds == null;
      asset.profit = asset.incomplete ? null : asset.value + asset.proceeds - asset.invested;
      asset.rate = !asset.incomplete && asset.invested > 0 ? asset.profit / asset.invested : null;
    }
    return [...rows.values()].sort((a,b) => b.value - a.value || a.id.localeCompare(b.id));
  }
  function rangeStart(end, range) {
    if (range === 'ytd') return end.slice(0,4) + '-01-01';
    const months = {month:1, quarter:3, year:12}[range];
    if (!months) return '';
    const [y,m,d] = end.split('-').map(Number);
    const last = new Date(Date.UTC(y,m-months,0)).getUTCDate();
    return new Date(Date.UTC(y,m-1-months,Math.min(d,last))).toISOString().slice(0,10);
  }

  // Replay dated quantities, not today's holdings. Cash totals use summary's
  // convention: net each backfill day, then each confirmed operation separately.
  function history(book, {dates,priceAt,currentPrice}, range = 'all') {
    const past = book.usePast && pastDays(book);
    const days = past || new Map();
    if (past) for (const day of days.values()) day.invested = Math.max(0,day.flow);
    const unknownCost = !past && book.cost == null;
    const incomplete = {error:'成交明细与持仓无法核对，暂时不能还原历史。请检查期初股数和买卖记录。'};
    function add(date,trades,flow,priceDate) {
      const day = days.get(date) || {flow:0,invested:0,shares:{}};
      day.flow += flow;
      day.invested += Math.max(0,flow);
      for (const {id,quantity,price} of trades) {
        day.shares[id] = (day.shares[id] || 0) + quantity;
        // A saved midweek quote can be newer than the prior weekly close.
        if (priceDate && priceDate<=date && price>0) {
          day.quotes ??= {};
          if (!day.quotes[id] || priceDate>=day.quotes[id].date) day.quotes[id]={date:priceDate,price};
        }
      }
      days.set(date,day);
    }
    if (!past) add(book.date,book.positions,book.cost ?? 0,book.priceDate);
    for (const entry of book.entries) {
      if (!entry.date || entry.date < book.date || (!entry.trades?.length && entry.flow)) return incomplete;
      add(entry.date,entry.trades || [],entry.flow,entry.priceDate);
    }
    const events = [...days.keys()].sort();
    const end = [dates.at(-1)||book.date,book.date,events.at(-1)].sort().at(-1);
    const from = [events[0],rangeStart(end,range)].sort().at(-1);
    const timeline = new Set([from,end,...events,...dates.filter(date=>date>=events[0])]);
    const quantities = {}, quotes = {}, points = [];
    let invested = 0, paid = 0, week = -1, openingValues = {}, openingProfit = unknownCost ? null : 0;
    // Use the last available price on or before each date. The terminal
    // valuation shares the ledger's current FX setting and rounded quantities.
    for (const date of [...timeline].sort()) {
      const day = days.get(date);
      if (day) {
        invested += day.invested;
        paid += day.flow;
        for (const [id,quote] of Object.entries(day.quotes || {})) {
          if (!quotes[id] || quote.date>=quotes[id].date) quotes[id]=quote;
        }
        for (const [id,change] of Object.entries(day.shares)) {
          const amount = (quantities[id] || 0) + change;
          if (amount < -1e-8) return incomplete;
          if (Math.abs(amount)<1e-9) delete quantities[id];
          else quantities[id] = amount;
        }
      }
      while (week+1 < dates.length && dates[week+1] <= date) week++;
      const values = {};
      let value = 0;
      for (const [id,qty] of Object.entries(quantities)) {
        let quote = week < 0 ? null : priceAt(id,week);
        if (quotes[id] && (week<0 || quotes[id].date>dates[week])) quote = quotes[id].price;
        if (date===end) quote = currentPrice(id);
        values[id] = Number.isFinite(quote) && quote > 0 ? +qty.toFixed(8) * quote : null;
        if (values[id] == null) value = null;
        else if (value != null) value += values[id];
      }
      // When both ends are observable, their difference cancels an unknown
      // opening cost. Cumulative amounts still require the actual basis.
      const balance = value == null ? null : value - paid;
      if (date < from) {
        openingValues = values;
        openingProfit = balance;
      } else {
        points.push({date, value, invested:unknownCost ? null : invested,
          netPaid:unknownCost ? null : paid, profit:unknownCost ? null : balance});
      }
    }
    if (changes(quantities,book.holdings,()=>0).length) return incomplete;
    const contributions = byAsset(book,currentPrice,from,openingValues)
      .sort((a,b) => Number(a.incomplete)-Number(b.incomplete) || b.profit-a.profit || a.id.localeCompare(b.id));
    const last = points.at(-1);
    const intervalProfit = openingProfit == null || last.value == null ? null : last.value - paid - openingProfit;
    return {points,contributions,intervalProfit,from,end,unknownCost};
  }
  return {changes,net,open,append,summary,pastFlows,byAsset,history};
})();
