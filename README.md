# 口岸访客数字通信包的换机与计费

本项目的资料台提供演练使用的合成记录。源记录按各提供方原样保留。

使用 Node.js 22，无 npm 第三方依赖。执行 `npm test` 检查记录结构、业务口径和接口，执行 `npm start` 在本地启动口岸服务。
默认监听本机 8091 端口，可用环境变量 `PORT` 改端口。资料台仍可单独启动：`npm run records`，默认 8090 端口。

## 来源记录

- `data/people.json`。付款与代办授权分别登记，空 agent 表示仅自己可办。字段为 `id`, `payer`, `member`, `agent`, `group`。
- `data/plans.json`。运营方发行的计划，capacity 单位 MB。字段为 `id`, `issuer`, `product`, `regions`, `deviceTypes`, `capacity`, `portable`。
- `data/switches.json`。运营商切换状态，order 与 generation 分别为业务单号和终端使用周期。字段为 `id`, `member`, `plan`, `order`, `generation`, `at`, `state`, `prior`, `priorEndsAt`。`member` 引用 `people` 的记录标识。`plan` 引用 `plans` 的记录标识。
- `data/usage.json`。计费用量与实际终端代次，reportedAt 允许乱序。字段为 `id`, `member`, `generation`, `amount`, `usedAt`, `reportedAt`。`member` 引用 `people` 的记录标识。

`id` 是资料台记录标识。业务系统的编号和回执序号按各来源声明的范围解释。

## 资料接口

`GET /records` 或 `GET /` 列出资料名称，`GET /records/<名称>` 返回该类原始记录（原样透传，供外部侧联调）。
资料台单独启动时行为相同。

## 口岸服务

两个渠道（`desk` 门店、`kiosk` 自助）接入同一个服务，共用同一份切换承诺和计费口径。

- `GET /api`：服务说明与端点清单。
- `GET /api/orders`、`GET /api/orders/:order`：按业务单号看切换承诺；同一 order 的多条回执合成一条。
- `POST /api/switches`：办理换机。请求体 `{ order, member, generation, prior?, plan?, channel, actor }`。
  只有使用人或其获准代办者（`x-actor` 或 `body.actor`）可以发起；同一 order 重复提交不会重复建单，
  同一游客同一目标终端的第二个渠道会并入已有承诺。新申请只登记为 `requested`，生效时间等运营方回执。
- `GET /api/visitors/:member/status`：使用人或获准代办者可看。返回此刻可用终端、已确认用量、
  待核用量及原因、各计划已确认/占用/剩余额度。
- `GET /api/visitors/:member/charges`：付款人或本人可看费用口径（不含终端状态与待核原因）。
- `GET /api/payers/:payer/charges`：付款人名下各成员的用量、占用与剩余。
- `GET /api/visitors/:member/replacements?region=&deviceType=`：满足设备类型和区域要求的替代计划，
  并单列可跨设备迁移（`carryable`）与只能留在原区域（`retained`）的额度。
- `GET /api/ops/queue?operator=&now=&timeout=`：运营队列，列出超时未确认的切换、待核用量、
  匹配不上的终端代次和跨日补报。
- `POST /api/ops/orders/:order/retry`：重放运营方回执；不新建承诺、不冲正已扣额度、不重复收费。

## 业务口径

- 生效时间以运营方受理结果为准。`prepared` 只是新卡资料备好，既不代表旧卡已停，也不给新终端放出可用凭据；
  预约开通不产生用量。
- 已确认切换的 `priorEndsAt` 同时是旧周期计费终点和新周期生效点。用量按 `usedAt` 归属周期：
  切换后晚到的旧端用量仍记在旧周期和旧计划，不记作新终端话费；为它占住的待核额度不会被释放给另一笔用量。
- 匹配不上的终端代次只进待核并附原因（`unknown-generation`），不猜归属。
- 替代计划只计入支持所需设备类型、覆盖所需区域的候选；仅本地可用的权益不当作外地可用，
  可迁移的额度也不会在新计划里重复扣。
- 付款人可见费用，改机权限仍只属于使用人或其获准代办者。
