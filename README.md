# 口岸访客数字通信包的换机与计费

本项目的资料台提供演练使用的合成记录。源记录按各提供方原样保留。

使用 Node.js 22，无 npm 第三方依赖。执行 `npm test` 检查记录结构和资料接口，执行 `npm start` 在本地启动资料台。
默认监听本机 8090 端口，可用环境变量 `PORT` 改端口。向根路径或 `/records` 发送 GET 可查可用资料名称，`/records/<名称>` 返回该类原始记录的 JSON 数组。

## 来源记录

- `data/people.json`。付款与代办授权分别登记，空 agent 表示仅自己可办。字段为 `id`, `payer`, `member`, `agent`, `group`。
- `data/plans.json`。运营方发行的计划，capacity 单位 MB。字段为 `id`, `issuer`, `product`, `regions`, `deviceTypes`, `capacity`, `portable`。
- `data/switches.json`。运营商切换状态，order 与 generation 分别为业务单号和终端使用周期。字段为 `id`, `member`, `plan`, `order`, `generation`, `at`, `state`, `prior`, `priorEndsAt`。`member` 引用 `people` 的记录标识。`plan` 引用 `plans` 的记录标识。
- `data/usage.json`。计费用量与实际终端代次，reportedAt 允许乱序。字段为 `id`, `member`, `generation`, `amount`, `usedAt`, `reportedAt`。`member` 引用 `people` 的记录标识。

`id` 是资料台记录标识。业务系统的编号和回执序号按各来源声明的范围解释。
