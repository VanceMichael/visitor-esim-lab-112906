/**
 * 口岸访客数字通信包服务。
 *
 * 门店与自助两个渠道共用同一个服务：都能办理换机、查询游客状态，
 * 也共用同一份切换承诺和计费口径。读取的资料来自资料台（tools/records.mjs），
 * 全部为演练用合成记录。
 */

import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';
import { loadRecords } from './records.mjs';
import {
    canChangeDevice,
    canViewCharges,
    canViewStatus,
    memberLedger,
    opsQueue,
    payerLedger,
    replacementOptions,
    resolveOrders,
} from './domain.mjs';

const CHANNELS = new Set(['desk', 'kiosk']);
const ORDER_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

function send(response, status, body, headers = {}) {
    const payload = body === undefined ? '' : JSON.stringify(body);
    response.writeHead(status, {
        'Content-Type': 'application/json; charset=utf-8',
        ...headers,
    }).end(payload);
}

async function readBody(request, limit = 64 * 1024) {
    const parts = [];
    let size = 0;
    for await (const chunk of request) {
        size += chunk.length;
        if (size > limit) throw Object.assign(new Error('请求体过大'), { status: 413 });
        parts.push(chunk);
    }
    if (!parts.length) return {};
    try {
        return JSON.parse(Buffer.concat(parts).toString('utf8'));
    } catch {
        throw Object.assign(new Error('请求体不是合法 JSON'), { status: 400 });
    }
}

/**
 * 数据在每次请求时从资料台重新载入：资料台是唯一事实来源。
 * 通过本服务新受理的换机申请只记在内存里，与资料台的运营商回执合并解释；
 * 其状态一律是“已受理”，在运营方给出回执前不会变成可用。
 */
export async function openService({ loader = loadRecords, now = clockNow } = {}) {
    const requests = [];
    const state = { loader, now, requests };
    const server = createServer(async (request, response) => {
        try {
            await route(request, response, state);
        } catch (error) {
            send(response, error.status ?? 500, { error: error.message ?? '服务内部错误' });
        }
    });
    return server;
}

function clockNow() {
    const date = new Date();
    return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
}

function materialize(streams, requests = []) {
    return {
        people: streams.get('people').records,
        plans: streams.get('plans').records,
        // 本服务受理的申请排在同一份切换记录末尾；运营商回执优先由 state 决定。
        switches: [...streams.get('switches').records, ...requests],
        usage: streams.get('usage').records,
    };
}

/** 资料台原样透传：外部侧以演练中的计划和使用回执作为联调资料。 */
function serveRecords(request, response, streams, segments) {
    if (request.method !== 'GET') {
        send(response, 405, { error: '资料只读' }, { Allow: 'GET' });
        return;
    }
    if (segments.length === 1) {
        send(response, 200, [...streams.keys()]);
        return;
    }
    const name = segments[1].match(/^[a-z][a-z0-9-]+$/)?.[0];
    const source = name ? streams.get(name) : null;
    if (!source || segments.length > 2) {
        send(response, 404, { error: '没有这类资料' });
        return;
    }
    response.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' }).end(source.raw);
}

async function route(request, response, { loader, now, requests }) {
    const url = new URL(request.url, 'http://localhost');
    const segments = url.pathname.split('/').filter(Boolean);

    if (segments[0] === 'records') {
        serveRecords(request, response, await loader(), segments);
        return;
    }

    if (segments[0] !== 'api') {
        send(response, 404, { error: '未知路径' });
        return;
    }

    const streams = await loader();
    const data = materialize(streams, requests);

    if (request.method === 'GET' && segments.length === 1) {
        send(response, 200, {
            service: '口岸访客数字通信包',
            channels: [...CHANNELS],
            endpoints: [
                'GET /api/orders',
                'GET /api/orders/:order',
                'POST /api/switches',
                'GET /api/visitors/:member/status',
                'GET /api/visitors/:member/charges',
                'GET /api/visitors/:member/replacements',
                'GET /api/payers/:payer/charges',
                'GET /api/ops/queue',
                'POST /api/ops/orders/:order/retry',
            ],
        });
        return;
    }

    if (request.method === 'GET' && segments[1] === 'orders' && segments.length === 2) {
        send(response, 200, resolveOrders(data.switches).map(order => publicOrder(order)));
        return;
    }

    if (request.method === 'GET' && segments[1] === 'orders' && segments.length === 3) {
        const order = resolveOrders(data.switches).find(row => row.order === segments[2]);
        if (!order) {
            send(response, 404, { error: '没有这个业务单号' });
            return;
        }
        send(response, 200, publicOrder(order));
        return;
    }

    if (request.method === 'POST' && segments[1] === 'switches' && segments.length === 2) {
        await handleSwitch(request, response, data, { requests, now });
        return;
    }

    if (request.method === 'GET' && segments[1] === 'visitors' && segments.length === 4) {
        handleVisitor(response, data, decodeURIComponent(segments[2]), segments[3], request, url);
        return;
    }

    if (request.method === 'GET' && segments[1] === 'payers' && segments.length === 4
        && segments[3] === 'charges') {
        const payer = decodeURIComponent(segments[2]);
        const actor = actorOf(request, url);
        if (actor && actor !== payer && !data.people.some(row => row.member === actor && row.payer === payer)) {
            send(response, 403, { error: '无权查看该付款人的费用' });
            return;
        }
        send(response, 200, payerLedger({ ...data, payer }));
        return;
    }

    if (request.method === 'GET' && segments[1] === 'ops' && segments[2] === 'queue' && segments.length === 3) {
        handleOps(response, data, request, url);
        return;
    }

    if (request.method === 'POST' && segments[1] === 'ops' && segments[2] === 'orders'
        && segments.length === 5 && segments[4] === 'retry') {
        handleRetry(response, data, request, url, segments[3]);
        return;
    }

    send(response, 405, { error: '不支持的请求方法或路径' }, { Allow: 'GET, POST' });
}

function publicOrder(order) {
    return {
        order: order.order,
        member: order.member,
        plan: order.plan,
        generation: order.generation,
        prior: order.prior,
        state: order.state,
        effectiveAt: order.effectiveAt,
        priorEndsAt: order.priorEndsAt,
        channels: order.channels,
    };
}

function actorOf(request, url) {
    return request.headers['x-actor'] ?? url.searchParams.get('actor') ?? '';
}

function handleVisitor(response, data, member, view, request, url) {
    const actor = actorOf(request, url);
    // 状态类信息只给使用人或获准代办者；费用给付款人或本人。
    if (view === 'status') {
        if (!canViewStatus(data.people, member, actor)) {
            send(response, 403, { error: '无权查看该游客的状态' });
            return;
        }
        const ledger = memberLedger({ ...data, member });
        send(response, 200, {
            member,
            usableTerminal: ledger.usableTerminal,
            terminals: ledger.terminals,
            confirmed: ledger.confirmed.map(summaryUsage),
            pending: ledger.pending.map(summaryUsage),
            plans: ledger.plans,
            totals: ledger.totals,
        });
        return;
    }
    if (view === 'charges') {
        if (!canViewCharges(data.people, member, actor)) {
            send(response, 403, { error: '无权查看该游客的费用' });
            return;
        }
        const ledger = memberLedger({ ...data, member });
        send(response, 200, {
            member,
            plans: ledger.plans.map(row => ({
                plan: row.plan,
                capacity: row.capacity,
                used: row.used,
                reserved: row.reserved,
                remaining: row.remaining,
            })),
            totals: ledger.totals,
        });
        return;
    }
    if (view === 'replacements') {
        if (!canViewStatus(data.people, member, actor)) {
            send(response, 403, { error: '无权查看该游客的可选计划' });
            return;
        }
        const ledger = memberLedger({ ...data, member });
        const region = url.searchParams.get('region') ?? undefined;
        const deviceType = url.searchParams.get('deviceType') ?? undefined;
        send(response, 200, {
            member,
            ...replacementOptions({ plans: data.plans, ledger, region, deviceType }),
        });
        return;
    }
    send(response, 404, { error: '未知视图' });
}

function summaryUsage(row) {
    return {
        id: row.id,
        generation: row.generation,
        amount: row.amount,
        usedAt: row.usedAt,
        reportedAt: row.reportedAt,
        period: row.period,
        crossDay: row.crossDay,
        lateReport: row.lateReport,
        reason: row.reason,
    };
}

/**
 * 办理换机。门店与自助提交同一个 order 只形成一条承诺：
 * 已存在的 order 不再新建，只按运营方已给出的受理结果回答。
 * 新受理的申请只在内存中登记为 requested，绝不自行推成 prepared/confirmed。
 */
async function handleSwitch(request, response, data, { requests, now }) {
    const body = await readBody(request);
    const actor = request.headers['x-actor'] ?? body.actor ?? '';
    const channel = body.channel ?? request.headers['x-channel'] ?? '';
    const { order, member, generation, prior, plan } = body;

    if (!CHANNELS.has(channel)) {
        send(response, 400, { error: 'channel 必须是 desk 或 kiosk' });
        return;
    }
    if (typeof order !== 'string' || !ORDER_ID.test(order)) {
        send(response, 400, { error: 'order 缺失或格式不合法' });
        return;
    }
    if (typeof member !== 'string' || typeof generation !== 'string') {
        send(response, 400, { error: 'member 与 generation 必填' });
        return;
    }
    const person = data.people.find(row => row.id === member);
    if (!person) {
        send(response, 404, { error: '没有这个游客' });
        return;
    }
    if (!canChangeDevice(data.people, member, actor)) {
        send(response, 403, { error: '只有使用人或其获准代办者可以改动终端' });
        return;
    }

    const existing = resolveOrders(data.switches).find(row => row.order === order);
    if (existing) {
        // 同一业务单：渠道合并为一条承诺，不因重试或双渠道而重复建单。
        if (existing.member !== member) {
            send(response, 409, { error: '该业务单已属于其他游客' });
            return;
        }
        send(response, 200, {
            created: false,
            duplicate: true,
            order: publicOrder(existing),
            message: '已有同一业务单，未重复发起',
        });
        return;
    }

    // 同一游客、同一目标终端若已有承诺（无论在办还是已确认），新渠道的申请
    // 并入它，不另起第二条承诺（业务单号可能不同）。
    const open = resolveOrders(data.switches).find(row => (
        row.member === member
        && row.generation === generation
    ));
    if (open) {
        send(response, 200, {
            created: false,
            joined: true,
            order: publicOrder(open),
            requestedOrder: order,
            message: '同一目标终端已有承诺，本渠道并入同一条承诺',
        });
        return;
    }

    // 新单只能登记为“已受理、待运营方确认”。资料备好不放出新终端凭据，
    // 也不停止旧终端；没有运营方回执前不再对外声称可用。
    const at = now();
    requests.push({ at, member, plan: plan ?? null, order, generation, prior: prior ?? null, state: 'requested' });
    send(response, 202, {
        created: true,
        order: {
            order,
            member,
            plan: plan ?? null,
            generation,
            prior: prior ?? null,
            state: 'requested',
            effectiveAt: null,
            priorEndsAt: null,
            channels: [channel],
        },
        message: '切换申请已受理，生效时间以运营方受理结果为准',
    });
}

function handleOps(response, data, request, url) {
    const operator = request.headers['x-operator'] ?? url.searchParams.get('operator') ?? '';
    if (!operator) {
        send(response, 403, { error: '需要运营人员' });
        return;
    }
    const now = url.searchParams.get('now') ?? '23:59';
    const timeout = Number(url.searchParams.get('timeout') ?? 60);
    const queue = opsQueue({ ...data, now, timeout });
    send(response, 200, {
        operator,
        ...queue,
        // 重试确认或解除只重放同一承诺，不冲正已扣额度，也不重复收费。
        retrySafe: true,
    });
}

/**
 * 运营重试：对同一业务单重放运营方已给出的受理结果。
 * 不新建承诺、不改生效点、不冲正已扣额度，也不把待核额度放回可用。
 * 运营方尚未给出更新回执时，结果仍是原来的状态。
 */
function handleRetry(response, data, request, url, orderId) {
    const operator = request.headers['x-operator'] ?? url.searchParams.get('operator') ?? '';
    if (!operator) {
        send(response, 403, { error: '需要运营人员' });
        return;
    }
    const order = resolveOrders(data.switches).find(row => row.order === decodeURIComponent(orderId));
    if (!order) {
        send(response, 404, { error: '没有这个业务单号' });
        return;
    }
    send(response, 200, {
        operator,
        retried: true,
        order: publicOrder(order),
        // 已确认的不会再次计费；待处理的保持原状态。
        chargedAgain: false,
        message: '已重放运营方回执，未改变已扣额度',
    });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    const port = Number(process.env.PORT ?? 8091);
    const server = await openService();
    server.listen(port, '127.0.0.1', () => {
        console.log(`口岸服务 http://127.0.0.1:${server.address().port}/api`);
    });
}
