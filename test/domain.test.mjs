import assert from 'node:assert/strict';
import test from 'node:test';
import { once } from 'node:events';
import {
    classifyUsage,
    memberLedger,
    opsQueue,
    replacementOptions,
    resolveOrders,
} from '../tools/domain.mjs';
import { openService } from '../tools/service.mjs';

const people = [
    { id: 'p-a', payer: 'visitor-a', member: 'visitor-a', agent: 'desk-east', group: 'party-8' },
    { id: 'p-b', payer: 'visitor-a', member: 'visitor-b', agent: '', group: 'party-8' },
];
const plans = [
    {
        id: 'pack-a',
        issuer: 'op-r',
        product: 'R-DAY',
        regions: ['port', 'city'],
        deviceTypes: ['sim', 'esim'],
        capacity: 3072,
        portable: true,
    },
    {
        id: 'pack-b',
        issuer: 'op-r',
        product: 'R-FIX',
        regions: ['port'],
        deviceTypes: ['sim'],
        capacity: 1536,
        portable: false,
    },
    {
        id: 'pack-c',
        issuer: 'op-t',
        product: 'T-DAY',
        regions: ['port'],
        deviceTypes: ['esim'],
        capacity: 2048,
        portable: false,
    },
];
const switches = [
    {
        id: 's1',
        member: 'p-a',
        plan: 'pack-a',
        order: 'S-1',
        generation: 'gen-1',
        at: '10:00',
        state: 'active',
        prior: null,
        priorEndsAt: null,
    },
    {
        id: 's2',
        member: 'p-a',
        plan: 'pack-a',
        order: 'S-2',
        generation: 'gen-2',
        at: '11:00',
        state: 'prepared',
        prior: 'gen-1',
        priorEndsAt: null,
    },
];
const usage = [
    { id: 'u1', member: 'p-a', generation: 'gen-1', amount: 100, usedAt: '10:10', reportedAt: '10:12' },
];

const fixture = (extra = {}) => ({
    people: structuredClone(people),
    plans: structuredClone(plans),
    switches: structuredClone(switches),
    usage: structuredClone(usage),
    ...extra,
});

test('资料备好不代表旧卡已停，也不给新终端放出可用凭据', () => {
    const data = fixture();
    const ledger = memberLedger({ ...data, member: 'p-a' });
    assert.equal(ledger.usableTerminal.generation, 'gen-1');
    assert.equal(ledger.usableTerminal.state, 'active');
    const gen2 = ledger.terminals.find(row => row.generation === 'gen-2');
    assert.equal(gen2.usable, false);
    assert.equal(gen2.state, 'prepared');
});

test('用量在生效点之后才报来，仍按 usedAt 归入旧周期', () => {
    const data = fixture({
        switches: [
            ...switches,
            {
                id: 's3',
                member: 'p-a',
                plan: 'pack-a',
                order: 'S-2',
                generation: 'gen-2',
                at: '11:05',
                state: 'confirmed',
                prior: 'gen-1',
                priorEndsAt: '11:05',
            },
        ],
        usage: [
            ...usage,
            { id: 'u2', member: 'p-a', generation: 'gen-1', amount: 50, usedAt: '11:04', reportedAt: '11:30' },
            { id: 'u3', member: 'p-a', generation: 'gen-2', amount: 60, usedAt: '11:06', reportedAt: '11:07' },
        ],
    });
    const rows = classifyUsage(data);
    const late = rows.find(row => row.id === 'u2');
    assert.equal(late.status, 'confirmed');
    assert.equal(late.period, 'prior');
    assert.equal(late.lateReport, true);
    const next = rows.find(row => row.id === 'u3');
    assert.equal(next.period, 'new');
    assert.equal(next.used, 666);
});

test('确认之后旧终端才报来的用量归回旧周期，不记作新端话费', () => {
    const data = fixture({
        switches: [
            switches[0],
            {
                id: 's3',
                member: 'p-a',
                plan: 'pack-a',
                order: 'S-2',
                generation: 'gen-2',
                at: '11:05',
                state: 'confirmed',
                prior: 'gen-1',
                priorEndsAt: '11:05',
            },
        ],
        usage: [
            { id: 'u2', member: 'p-a', generation: 'gen-1', amount: 70, usedAt: '11:09', reportedAt: '11:20' },
            { id: 'u3', member: 'p-a', generation: 'gen-2', amount: 30, usedAt: '11:06', reportedAt: '11:07' },
        ],
    });
    const rows = classifyUsage(data);
    const old = rows.find(row => row.id === 'u2');
    assert.equal(old.status, 'confirmed');
    assert.equal(old.generation, 'gen-1');
    assert.equal(old.period, 'prior');
    assert.equal(old.afterRetirement, true);
    assert.equal(old.lateReport, true);

    const ledger = memberLedger({ ...data, member: 'p-a' });
    const newEnd = ledger.confirmed
        .filter(row => row.generation === 'gen-2')
        .reduce((sum, row) => sum + row.amount, 0);
    assert.equal(newEnd, 30);
    // 旧端的额度按旧周期计账，没有被挪到新终端。
    assert.equal(ledger.totals.used, 100);
});

test('匹配不上的终端代次先留待核帐和原因', () => {
    const data = fixture({
        usage: [{ id: 'u-x', member: 'p-a', generation: 'gen-9', amount: 5, usedAt: '10:10', reportedAt: '10:11' }],
    });
    const [row] = classifyUsage(data);
    assert.equal(row.status, 'pending');
    assert.equal(row.reason, 'unknown-generation');
});

test('同一业务单的门店与自助只形成一条承诺', () => {
    const data = fixture();
    const orders = resolveOrders(data.switches);
    assert.equal(orders.filter(row => row.order === 'S-2').length, 1);
});

test('替代计划不把仅本地可用的权益当成外地可用，也不重复扣跨设备额度', () => {
    const data = fixture();
    const ledger = memberLedger({ ...data, member: 'p-a' });
    const city = replacementOptions({ plans: data.plans, ledger, region: 'city', deviceType: 'esim' });
    // pack-c 只在口岸可用，不能作为外地行程的替代。
    assert.equal(city.candidates.some(row => row.plan === 'pack-c'), false);
    assert.equal(city.candidates.every(row => row.regions.includes('city')), true);

    const port = replacementOptions({ plans: data.plans, ledger, region: 'port', deviceType: 'esim' });
    assert.ok(port.candidates.some(row => row.plan === 'pack-c'));
    assert.equal(port.candidates.every(row => row.chargeableUsed === 0), true);
    assert.equal(port.carryable, ledger.plans[0].remaining);
    assert.equal(port.retained, 0);
});

test('跨日补报会标出，接待站可继续处理', () => {
    const data = fixture({
        switches: [switches[0]],
        usage: [{ id: 'u-d', member: 'p-a', generation: 'gen-1', amount: 9, usedAt: '23:50', reportedAt: '00:10' }],
    });
    const [row] = classifyUsage(data);
    assert.equal(row.crossDay, true);
    const queue = opsQueue({ ...data, now: '01:00' });
    assert.equal(queue.crossDay.length, 1);
});

test('HTTP 入口把两个渠道接到同一份记录，并按角色披露内容', async t => {
    const service = await openService();
    service.listen(0, '127.0.0.1');
    await once(service, 'listening');
    t.after(() => new Promise(resolve => service.close(resolve)));
    const base = `http://127.0.0.1:${service.address().port}`;

    const status = await fetch(`${base}/api/visitors/p-a/status?actor=visitor-a`);
    assert.equal(status.status, 200);
    const body = await status.json();
    assert.equal(body.usableTerminal.generation, 'gen-2');
    assert.equal(body.totals.used, 2000);
    const denied = await fetch(`${base}/api/visitors/p-a/status?actor=visitor-b`);
    assert.equal(denied.status, 403);

    const charges = await fetch(`${base}/api/visitors/p-a/charges?actor=visitor-a`);
    assert.equal(charges.status, 200);
    const payer = await fetch(`${base}/api/payers/visitor-a/charges?actor=visitor-a`);
    assert.equal(payer.status, 200);
    const payerBody = await payer.json();
    assert.equal(payerBody.members.length, 2);
    assert.equal('usableTerminal' in payerBody.members[0], false);

    const ops = await fetch(`${base}/api/ops/queue?operator=op&now=12:00`);
    assert.equal(ops.status, 200);

    const post = await fetch(`${base}/api/switches`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ order: 'S-67', member: 'p-a', generation: 'gen-2', channel: 'kiosk', actor: 'visitor-a' }),
    });
    assert.equal(post.status, 200);
    assert.equal((await post.json()).duplicate, true);
});
