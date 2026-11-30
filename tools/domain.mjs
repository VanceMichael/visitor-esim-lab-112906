/**
 * 口岸访客数字通信包的换机与计费：纯业务口径。
 *
 * 资料台（tools/records.mjs）只按各提供方原样给出记录；这里把它们统一成
 * 业务事实：谁可以办、哪个终端此刻可用、两边已确认的实际用量、尚未能兑现的额度。
 *
 * 不可动摇的口径：
 * - 生效时间以运营方的受理结果为准；prepared 只是新卡资料备好，不是旧卡已停，
 *   也不能给新终端放出可用凭据。预约开通不产生用量。
 * - 回执的 priorEndsAt 把旧终端计费终点和新终端生效点分开；用量按 usedAt 归入
 *   使用周期，不因 reportedAt 晚到而改记到新终端。
 * - 同一个 order 是同一个切换承诺。门店与自助同时发起、或重试确认，都只会留下
 *   一条有效承诺，也不会重复收费。
 * - 终端代次对不上时只留待核帐和原因，不猜测归属；待核额度不会被释放给另一笔用量。
 */

const CLOCK = /^(\d{1,2}):(\d{2})$/;

/** 把 "HH:MM" 或 ISO 时间解释为可比较的数值。 */
export function minutesOf(value) {
    const clock = CLOCK.exec(String(value));
    if (clock) return Number(clock[1]) * 60 + Number(clock[2]);
    const epoch = Date.parse(value);
    if (Number.isNaN(epoch)) throw new Error(`无法解释的时间: ${value}`);
    return epoch;
}

/** 使用时刻与上报时刻的跨度。纯钟点跨过午夜时把上报时刻顺延一天。 */
export function reportSpan(usedAt, reportedAt) {
    const used = minutesOf(usedAt);
    let reported = minutesOf(reportedAt);
    const crossed = CLOCK.test(String(usedAt)) && CLOCK.test(String(reportedAt)) && reported < used;
    if (crossed) reported += 1440;
    return { used, reported, crossed, delay: reported - used };
}

const keyOf = (member, generation) => `${member}\u0000${generation}`;

const latestOf = rows => rows.reduce((a, b) => (minutesOf(b.at) >= minutesOf(a.at) ? b : a));

/** 切换承诺：每个 order 至多一条有效承诺。 */
export function resolveOrders(switches) {
    const byOrder = new Map();
    for (const row of switches) {
        if (!byOrder.has(row.order)) byOrder.set(row.order, []);
        byOrder.get(row.order).push(row);
    }
    const rows = [];
    for (const [order, receipts] of byOrder) {
        const latest = receipts.reduce((a, b) => (minutesOf(b.at) >= minutesOf(a.at) ? b : a));
        const confirmed = receipts.filter(row => row.state === 'confirmed');
        // 确认是终态；否则以最晚的受理回执为准。
        const winner = confirmed.length ? latestOf(confirmed) : latest;
        const firstConfirmed = confirmed.sort((a, b) => minutesOf(a.at) - minutesOf(b.at))[0] ?? null;
        const withPrior = receipts.find(row => row.prior) ?? null;
        const channels = [...new Set(receipts.map(row => row.channel).filter(Boolean))];
        rows.push({
            order,
            member: winner.member ?? latest.member,
            plan: winner.plan ?? latest.plan,
            generation: winner.generation ?? latest.generation,
            prior: withPrior?.prior ?? null,
            state: winner.state,
            effectiveAt: firstConfirmed?.at ?? (winner.state === 'active' ? winner.at : null),
            priorEndsAt: firstConfirmed
                ? (firstConfirmed.priorEndsAt ?? firstConfirmed.at)
                : null,
            channels,
            receipts,
        });
    }
    return rows;
}

/**
 * 终端使用周期索引。键为 member + generation。
 * 每条包含：状态、所属计划、业务单号、生效点、旧周期终点、周期归属。
 */
export function generationIndex(switches) {
    const orders = resolveOrders(switches);
    // 旧终端的停用点来自已确认切换回执的 priorEndsAt。
    const retired = new Map();
    for (const order of orders) {
        if (order.state === 'confirmed' && order.prior) {
            const key = keyOf(order.member, order.prior);
            const endsAt = order.priorEndsAt;
            if (!retired.has(key) || minutesOf(endsAt) > minutesOf(retired.get(key))) {
                retired.set(key, endsAt);
            }
        }
    }
    const rank = { confirmed: 6, released: 5, prepared: 4, in_progress: 3, requested: 2, active: 1 };
    const byGeneration = new Map();
    for (const order of orders) {
        const key = keyOf(order.member, order.generation);
        if (!byGeneration.has(key)) byGeneration.set(key, []);
        byGeneration.get(key).push(order);
    }
    for (const order of orders) {
        if (!order.prior) continue;
        const key = keyOf(order.member, order.prior);
        if (!byGeneration.has(key)) byGeneration.set(key, []);
    }
    const index = new Map();
    for (const [key, candidates] of byGeneration) {
        // 已确认的承诺终态优先；同状态取生效点最晚者。
        const confirmed = candidates.filter(order => order.state === 'confirmed');
        const primary = confirmed.length
            ? confirmed.reduce((a, b) => (minutesOf(b.effectiveAt ?? 0) >= minutesOf(a.effectiveAt ?? 0) ? b : a))
            : [...candidates].sort(
                (a, b) => (rank[b.state] ?? 0) - (rank[a.state] ?? 0)
                    || minutesOf(b.effectiveAt ?? 0) - minutesOf(a.effectiveAt ?? 0),
            )[0];
        const [member, generation] = key.split('\u0000');
        // 只作为他人 prior 出现的旧代次，从后继单继承计划。
        const successor = orders.find(order => order.member === member && order.prior === generation) ?? null;
        // 旧代次若只出现在 prior 一侧（没有任何以它为主体的受理回执），
        // 默认它原本可用的状态来自后继单的 prior 声明。
        const inherited = !candidates.length;
        index.set(key, {
            member,
            generation,
            plan: primary?.plan ?? successor?.plan ?? null,
            order: primary?.order ?? successor?.order ?? null,
            prior: primary?.prior ?? null,
            state: inherited ? 'active' : primary?.state ?? 'unknown',
            effectiveAt: primary?.effectiveAt ?? (inherited ? '00:00' : null),
            retiredAt: retired.get(key) ?? null,
            period: primary?.prior ? 'new' : 'prior',
            inherited,
        });
    }
    return index;
}

/** 某代次在某一时刻是否可用。prepared/requested 一律不放行；已停用的不放行。 */
export function isUsable(entry) {
    return Boolean(
        entry
        && entry.retiredAt == null
        && entry.effectiveAt
        && (entry.state === 'confirmed' || entry.state === 'active'),
    );
}

/**
 * 用量归类。已确认的按 usedAt 归入旧/新周期；其余进待核并附原因。
 * 同一 id 只认第一条，重复上报不重复计费。
 */
export function classifyUsage({ usage, switches }) {
    const index = generationIndex(switches);
    const unique = [...new Map(usage.map(row => [row.id, row])).values()];
    return unique.map(row => {
        const span = reportSpan(row.usedAt, row.reportedAt);
        const entry = index.get(keyOf(row.member, row.generation));
        const base = { ...row, ...span, plan: entry?.plan ?? null, order: entry?.order ?? null };
        if (!entry) return { ...base, status: 'pending', reason: 'unknown-generation' };
        if (entry.state === 'released') return { ...base, status: 'pending', reason: 'switch-released' };
        if (entry.state !== 'confirmed' && entry.state !== 'active') {
            return { ...base, status: 'pending', reason: 'switch-not-confirmed' };
        }
        if (entry.effectiveAt && span.used < minutesOf(entry.effectiveAt)) {
            // 新终端生效前发生的用量不属于新周期；待核，不改记到旧端。
            return { ...base, status: 'pending', reason: 'before-effective' };
        }
        // 旧终端在停用点之后仍有实际用量（旧卡未必已停）：仍按 usedAt 归入
        // 旧周期和旧计划，不因回执晚到记成新终端的话费；为它占住的额度也不
        // 会因此放给另一笔用量。
        const afterRetirement = entry.retiredAt != null && span.used > minutesOf(entry.retiredAt);
        const lateReport = entry.period === 'prior' && entry.retiredAt != null
            && span.reported > minutesOf(entry.retiredAt);
        return {
            ...base,
            status: 'confirmed',
            reason: null,
            period: entry.period,
            crossDay: span.crossed,
            afterRetirement,
            lateReport,
        };
    });
}

/**
 * 成员的终端与额度总账。
 * - used：已确认的实际用量；按计划累计。
 * - reserved：待核帐占住的额度，不能释放给另一笔用量。
 * - remaining：容量减去已确认与待核，不把仅本地可用的剩余算到新终端。
 */
export function memberLedger({ plans, switches, usage, member }) {
    const rows = classifyUsage({ usage: usage.filter(row => row.member === member), switches });
    const planById = new Map(plans.map(plan => [plan.id, plan]));
    const index = generationIndex(switches);
    const terminals = [...index.values()]
        .filter(entry => entry.member === member)
        .map(entry => ({
            generation: entry.generation,
            plan: entry.plan,
            order: entry.order,
            state: entry.state,
            effectiveAt: entry.effectiveAt,
            retiredAt: entry.retiredAt,
            usable: isUsable(entry),
        }))
        .sort((a, b) => minutesOf(b.effectiveAt ?? 0) - minutesOf(a.effectiveAt ?? 0));

    const planIds = new Set([
        ...terminals.map(entry => entry.plan),
        ...rows.map(row => row.plan),
    ].filter(Boolean));
    const planRows = [...planIds].filter(id => planById.has(id)).map(id => {
        const plan = planById.get(id);
        const used = rows
            .filter(row => row.status === 'confirmed' && row.plan === id)
            .reduce((sum, row) => sum + row.amount, 0);
        const reserved = rows
            .filter(row => row.status === 'pending' && row.plan === id)
            .reduce((sum, row) => sum + row.amount, 0);
        const remaining = Math.max(plan.capacity - used - reserved, 0);
        return {
            plan: id,
            issuer: plan.issuer,
            capacity: plan.capacity,
            portable: plan.portable,
            regions: plan.regions,
            deviceTypes: plan.deviceTypes,
            used,
            reserved,
            remaining,
            // 可带往新终端的剩余与只能留在原区域的剩余要分开看，
            // 不能把仅本地可用的额度算成外地可用。
            portableRemaining: plan.portable ? remaining : 0,
            localOnlyRemaining: plan.portable ? 0 : remaining,
        };
    });
    const used = rows.filter(row => row.status === 'confirmed').reduce((sum, row) => sum + row.amount, 0);
    const reserved = rows.filter(row => row.status === 'pending').reduce((sum, row) => sum + row.amount, 0);
    const usableTerminal = terminals.find(entry => entry.usable) ?? null;
    return {
        member,
        usableTerminal,
        terminals,
        confirmed: rows.filter(row => row.status === 'confirmed'),
        pending: rows.filter(row => row.status === 'pending'),
        plans: planRows,
        totals: {
            used,
            reserved,
            nonRedeemable: reserved,
            remaining: planRows.reduce((sum, row) => sum + row.remaining, 0),
        },
    };
}

/** 付款人只看费用相关：各成员各计划的用量、占用与剩余，不含终端状态与待核原因。 */
export function payerLedger({ people, plans, switches, usage, payer }) {
    const members = [...new Set(people.filter(row => row.payer === payer).map(row => row.id))];
    return {
        payer,
        members: members.map(member => {
            const ledger = memberLedger({ plans, switches, usage, member });
            return {
                member,
                plans: ledger.plans.map(row => ({
                    plan: row.plan,
                    capacity: row.capacity,
                    used: row.used,
                    reserved: row.reserved,
                    remaining: row.remaining,
                })),
                totals: ledger.totals,
            };
        }),
    };
}

/**
 * 替代计划选择。
 * - 候选计划必须支持所需设备类型并覆盖所需区域。
 * - 只有可跨设备迁移、且原计划覆盖目标区域的剩余才可带过去；
 *   仅本地可用的权益不因换机变成外地可用。带过去的额度记在 carryable，
 *   不再计入新计划的已用量，避免服务方重复扣。
 */
export function replacementOptions({ plans, ledger, region, deviceType }) {
    const current = ledger.plans;
    const currentIds = new Set(current.map(row => row.plan));
    const carryable = current.reduce((sum, row) => (
        row.portable && (!region || row.regions.includes(region)) ? sum + row.remaining : sum
    ), 0);
    const retained = current.reduce((sum, row) => sum + row.remaining, 0) - carryable;
    const candidates = plans
        .filter(plan => !currentIds.has(plan.id))
        .filter(plan => (!deviceType || plan.deviceTypes.includes(deviceType)))
        .filter(plan => (!region || plan.regions.includes(region)))
        .map(plan => ({
            plan: plan.id,
            issuer: plan.issuer,
            capacity: plan.capacity,
            regions: plan.regions,
            deviceTypes: plan.deviceTypes,
            portable: plan.portable,
            // 新计划只对新用量计费；带过去的额度不再扣一次。
            chargeableUsed: 0,
            carryableIn: carryable,
        }));
    return { region: region ?? null, deviceType: deviceType ?? null, candidates, carryable, retained };
}

/** 使用人或其获准代办者才能改动终端。付款人不因代缴而获得改机权限。 */
export function canChangeDevice(people, member, actor) {
    const person = people.find(row => row.id === member);
    if (!person) return false;
    return actor === person.member || (Boolean(person.agent) && actor === person.agent);
}

/** 访客状态只给使用人或其获准代办者。 */
export function canViewStatus(people, member, actor) {
    return canChangeDevice(people, member, actor);
}

/** 费用可见：付款人或使用人本人。 */
export function canViewCharges(people, member, actor) {
    const person = people.find(row => row.id === member);
    if (!person) return false;
    return actor === person.member || actor === person.payer;
}

/**
 * 运营队列：超时未确认的切换、待核用量、跨日补报、匹配不上的终端代次。
 * now 与 timeout 都用分钟口径；默认按当日 23:59、超时 60 分钟。
 * 重试确认或解除只是重放同一承接结果：这里如实列出已扣额度，不做冲正。
 */
export function opsQueue({ people, switches, usage, now = '23:59', timeout = 60 }) {
    const nowMinutes = minutesOf(now);
    const orders = resolveOrders(switches);
    const timeouts = orders
        .filter(order => !['confirmed', 'released', 'active'].includes(order.state))
        .map(order => {
            const receipts = order.receipts.filter(row => row.at);
            const since = receipts.length
                ? receipts.map(row => row.at).sort((a, b) => minutesOf(a) - minutesOf(b))[0]
                : null;
            const waiting = since ? nowMinutes - minutesOf(since) : 0;
            return {
                order: order.order,
                member: order.member,
                generation: order.generation,
                state: order.state,
                since,
                waiting,
            };
        })
        .filter(item => item.waiting >= timeout);

    const pending = [];
    const crossDay = [];
    const unmatched = [];
    for (const person of people) {
        const rows = classifyUsage({ usage: usage.filter(row => row.member === person.id), switches });
        for (const row of rows) {
            if (row.status === 'pending') {
                pending.push({
                    id: row.id,
                    member: row.member,
                    generation: row.generation,
                    amount: row.amount,
                    reason: row.reason,
                    usedAt: row.usedAt,
                    reportedAt: row.reportedAt,
                });
                if (row.reason === 'unknown-generation') {
                    unmatched.push({
                        id: row.id,
                        member: row.member,
                        generation: row.generation,
                        amount: row.amount,
                        reason: row.reason,
                    });
                }
            }
            if (row.crossDay) {
                crossDay.push({ id: row.id, member: row.member, usedAt: row.usedAt, reportedAt: row.reportedAt });
            }
        }
    }
    return { now, timeouts, pending, unmatched, crossDay };
}
