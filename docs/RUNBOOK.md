# CISME local / release runbook

Status: local engineering path is runnable; credentialed WeChat preview/trial/release is fail-closed.

## Prerequisites

- Node.js 24.18 LTS for CI; package policy accepts `>=24.14 <25`.
- Docker-compatible runtime.
- Local development may use the explicit dev identity adapter. Preview/trial/release require real WeChat credentials and a public HTTPS environment.

## Start local stack

```bash
npm ci
docker compose -f infra/compose.yaml up -d --wait
cp .env.example .env
npm run db:migrate
npm run db:seed
npm run dev:api
```

Run `npm run dev:worker` and `npm run dev:admin` in separate terminals. Open `apps/miniprogram` in WeChat DevTools. `project.private.config.json` may disable domain checks only for local DevTools; tracked production `project.config.json` keeps URL checking enabled.

## Same-LAN true-device debugging

This path is for a developer-controlled physical-device session, not an experience version or release. The Mac and phone must be on the same trusted LAN, the API must still be listening on `0.0.0.0:3100`, and the scanning WeChat account must already be authorized for the Mini Program project.

```bash
curl -fsS http://127.0.0.1:3100/health/ready
npm run wechat:device-debug:configure
```

The configure command detects a private IPv4 address, writes only the ignored `apps/miniprogram/project.private.config.json`, enables LAN debugging, and creates the `CISME 真机调试` compile condition. If auto-detection chooses the wrong interface, pass an explicit private-LAN origin, for example `npm run wechat:device-debug:configure -- --origin=http://192.168.1.20:3100`, then confirm the phone can reach that origin before scanning.

In WeChat DevTools, select `CISME 真机调试`, compile, click `真机调试`, enable `局域网模式`, and scan the short-lived QR. The compile query permits this private HTTP origin only when `envVersion=develop`, the runtime is a physical device and `cisme_remote_debug=1`; localhost, public HTTP, paths, trial and release are rejected. Keep the API and DevTools running for the entire session. Record device model, OS, WeChat version, route/state, source hash, console and Network outcome after connection, but never commit the QR itself.

If the device cannot connect, verify in order: authorized project membership, same Wi-Fi/VLAN, Mac firewall, selected LAN IP, `/health/ready`, compile condition, then DevTools/WeChat version. Do not weaken trial/release domain checks to fix a LAN-debug problem. Team members outside the LAN require the separately gated public-HTTPS development/experience path in `docs/WECHAT-DEMO-RELEASE.md`.

## Isolated test database

Fresh local stacks create `cisme_test` separately from preview data. For an existing Docker volume, run `docker compose -f infra/compose.yaml exec postgres createdb -U cisme cisme_test` once if it does not exist. Tests prefer `TEST_DATABASE_URL`, then `DATABASE_URL`, and otherwise use local `cisme_test`. Reset helpers reject database names without a separate `test` segment and check the actual connected database before dropping schemas. Never target the preview or public database.

## Required local gates

```bash
npm run typecheck
npm run lint:contracts
npm run miniprogram:package-gate
npm run design:qa:status
npm test
npm run test:storage-contract
npm run test:integration
npm run build
npm audit --audit-level=low
npm run sbom
npm run license:report
npm run wechat:preflight:local
```

The package gate verifies all 16 route file sets, the four-tab main package and 12 ordinary page subpackages independently, an internal 1.8 MB main-package source budget, a 400 KB per-subpackage budget, an 8 KB global WXSS budget, a 200 KB single-asset budget and a deterministic source SHA-256. These are conservative project gates, not claims about a current WeChat platform limit.

Run the destructive performance smoke only against a dedicated `cisme_*test*` database. It refuses to start without the explicit reset acknowledgement and reports p50/p95/p99, throughput and error rate:

```bash
PERF_ALLOW_RESET=true TEST_DATABASE_URL=postgres://.../cisme_test npm run perf:smoke
```

This is an in-process regression gate, not a production capacity result. Before a deployment gate can pass, run the same route mix through the owned staging HTTPS/CloudBase path with production-like instance and database limits, then record saturation, cold-start and pool-wait percentiles.

`design:qa:status` verifies that the evidence manifest is structurally valid and bound to the current package hash; it may honestly report `releaseReady:false` without failing ordinary push/PR engineering CI. Manual workflow dispatch and `candidate-*` tags add `candidate-design-qa`, which runs the strict gate after the full verify job. `design:qa:gate` is also mandatory for credentialed preview/release: it remains non-zero until current-hash DevTools compile/console/network evidence, all 13 route matrices, iOS and Android proof, and zero open P0/P1 are recorded. Never edit the manifest to green without the referenced files.

After CLI gates, compile inside WeChat DevTools and record: 0 project compile errors, 0 project console errors, 0 failed application requests, package analysis and route-state screenshots. System/base-library warnings must be identified separately; they are not silently counted as app pass or app fail.

## Credentialed preview/trial

Follow `docs/WECHAT-DEMO-RELEASE.md`. The local signed DevTools CLI is the first path. Official `miniprogram-ci` remains an isolated, protected-environment option after the upload key and IP allowlist exist and its advisory tree is accepted. Its standalone entry point repeats AppID, legal/domain/manual and strict current-source Design QA checks, so invoking it outside the workflow is not a bypass. Neither path auto-publishes a formal release.

Required proof before any upload: strict `design:qa:gate` pass, real AppID/project role, public HTTPS API/upload/download domains, privacy guide, approved legal texts, independent test DB/storage, experience members, version/description, commit and source hash. Upload uses an explicit confirmation flag.

## Incidents and recovery

### Community photo uploads return 403

The production private originals use `ugc/<member>/<post>/<media>`, while public checked images use `ugc-derived/`. The previous runtime policies covered `submissions/` and derived/editorial assets but omitted `ugc/`: authorization succeeded and every multipart transfer returned403. On2026-11-16 the owner approved the minimal extension of `CismeCommunityMediaRuntime` for the existing `cisme-storage-runtime` identity, retaining version1 for rollback. The reviewed desired policy is [cisme-community-media-runtime.json](../infra/tencent/policies/cisme-community-media-runtime.json).

Keep the bucket private. Original and derived UGC need GetObject/HeadObject, PutObject with `cos:x-cos-forbid-overwrite=true`, and DeleteObject for the existing owner-data removal workflow; editorial assets retain their original limited operations. This policy does not grant bucket configuration, enumeration, ACL changes or public access. Never fix upload failures with an unrestricted object policy or direct client credentials.

An explicit independent original-prefix canary verified write/read, rejection of changed-byte overwrites and missing-forbid writes, then deletion and404 readback; it wrote no member/database record. The owner also confirmed that the same photograph now uploads from the already-published mini program. This is evidence for the live storage repair, not acceptance of a future package or automatic public posting. Subsequent new-version CI, deployment and WeChat review remain separate checks.

The COS gateway maps its runtime identity's upload denial to503 `STORAGE_UPLOAD_UNAVAILABLE`, rather than a member403. Native uploads retain bounded, safe problem text only from the same API gateway, preserve account state and require explicit retry; provider XML/HTML and SDK details are excluded. The existing byte-identical retry and immutable-object checks continue to apply. See [Tencent's condition-key documentation](https://cloud.tencent.com/document/product/436/71307) for the required write header.

### WeChat preview boundary

On 2026-08-30, WeChat DevTools RC interpreted a shortcut intended for Security Settings as Preview and generated a short-lived QR for the logged-in interface test account. It was not scanned, distributed, promoted to trial, submitted for review or released. The QR-bearing screenshot was deleted; only a non-QR context image remains outside the acceptance manifest. Treat this as an operator incident, not as preview/upload evidence. Do not enable the DevTools CLI service port merely to reproduce it. A controlled preview still requires strict current-source Design QA, verified AppID/project role, approved legal/privacy/domain configuration, public HTTPS test environment and an authorized operator.

Operational switches stop `identity`, `uploads`, `reviews` or `rewards`; business switches independently hold submissions, rewards, redemption and commerce. Read the authoritative switch list first, then update with its expected version, a unique Idempotency-Key and a reason. Only authorized roles may change them; exact replays do not add audit rows. Do not disable unrelated capabilities.

When points rules are approved, set an unexpired `POINTS_FINANCE_APPROVAL_EXPIRES_AT`, 3–5 approved rule IDs, `POINTS_HOLD_DAYS`, `POINTS_EXPIRY_DAYS` and the maker-checker readiness gate. Seed or provision separate `finance_operator` and `finance_approver` principals through the future production IdP; never give one person both roles. Operators use the grant queue to propose a whole-lot action; approvers use the action queue. Rejections advance grant version so corrected evidence can be resubmitted. Redemption stays disabled until spend/debt/refund reconciliation is implemented.

Outbox and media-cleanup delivery use per-item transaction savepoints, capped exponential backoff and dead-letter after five failed attempts. Inspect all unprocessed event counts and explicit implemented/unimplemented handler state through `GET /v1/admin/worker-backlog`; inspect dead letters through `GET /v1/admin/worker-failures` as `review_lead`, `auditor` or `support`. A processed publication row must carry `processing_outcome=applied|suppressed`; `applied` requires a real feed row, while revoked/missing consent may only be `suppressed`. Repair and verify the dependency before redrive. A `review_lead` then calls `POST /v1/admin/worker-failures/{outbox|media_cleanup}/{itemId}/redrive` with a unique `Idempotency-Key` and `{ "reason": "<incident reason>", "expectedAttempts": 5 }`. Redrive is one-item-only, expected-attempt guarded, exact-replay safe and audited; it never resets the attempts counter. Do not update queue rows, campaign rows or points entries by hand. Use `docs/DATA-RECOVERY.md` for backup/restore acceptance.

Eligibility campaign bootstrap remains a migration/seed concern, but live availability, window and capacity are operated through `GET /v1/admin/campaigns` and `PUT /v1/admin/campaigns/{campaignId}`. Updates require a `review_lead`, an Idempotency-Key, expected version, reason code and evidence; capacity cannot fall below active allocations. Reward amount, qualifying milestone and campaign code are immutable through this endpoint. Production IdP ownership and alert routing remain external release requirements.

## 商城购物积分与分享官归属对账

现行口径以产品需求 [PTS-CLUB-05、12、15 和 SO-ATTR-FORWARD-01](product/CISME-产品需求文档-PRD-V2.1-R4.md) 及订单锁定的规则版本为准。预售目录显示的倍数对应符合条件的商品。旧单以确认收货为触发，新单以核验支付为触发。首购、生日和邀请有各自的资格条件。分享官现金佣金沿用独立账本。

使用获授权的只读数据库连接运行以下复核。两份 SQL 只输出汇总和必要的订单尾号。积分 CLI 默认使用只读事务。生产原单、会员标识和支付凭据保存在受控系统。

```sh
psql -X -f scripts/audit-member-points-ledger.sql
npx tsx scripts/reconcile-order-shopping-points.ts --report
psql -X -f scripts/audit-sharing-order-attribution.sql
```

| 复核项 | 核对与处置 |
| --- | --- |
| 会员积分余额 | 逐会员对比余额投影、增减流水、批次余额及订单抵扣分摊，同时检查待处理来源。存在差异时先追溯原始事件和关联分录。 |
| 已有原事实、缺发放任务 | 后台周期复核按原支付或确认收货记录补建原事件。由正常队列按订单规则发放，按订单和奖励类型去重。 |
| 发放任务已处理、缺购物积分分录 | 周期复核与单单恢复复用同一个校验。在订单锁及钱包锁下复核原规则、退款、有效会员和已有分录；符合条件时补购物积分并留审计。`--apply <order-uuid>` 是授权运维的单单补发入口。 |
| 等收货、渠道待核、流水对不上 | 保留原状态。先补齐真实业务凭证；存在金额或已有流水差异时由相应权限人核对，保留原分录和处置审计。 |
| 分享官客户及推广订单 | 核对当前客户归属与关系事件、该订单下单时的原关系／本人选择／同款商品访问及已核验支付。普通换人保留历史快照。已计提订单的授权更正另查下节。存在明确快照却缺佣金流水时查原支付和异常状态；历史补记由独立财务按原单审批。 |
| 只有分享访问或没有来源 | 保留访问线索。按原报价、本人确认记录、当时有效关系及商品订单证据逐笔复核。 |

后台按最多 30 笔一批核对漏掉的购物积分事件或分录，空闲时每五分钟扫描一次。经授权的 `GET /v1/admin/runtime-metrics` 可查看积分事件失败、延迟和钱包差异。分享官后台同时保留近七日结算归属告警，全时段归属用上面的只读 SQL 复核。

### 已计提的直接推广归属更正

仅适用 SO-ATTR-CORRECTION-01。保留原订单、原推荐关系事件、原付款、佣金快照和计提。仅在下单时及当前都具备有效 V2 资格且费率相同的接收人、实付已核验、未释放、无退款和在途争议时使用。现有分享官本人的推荐人和普通邀请积分独立保留。

1. 在受控系统按明确授权逐单固定订单、买家、原推荐人、接收人、当前关系事件、待生效选择（无则为空）、计提 ID、金额分和授权引用。复核身份、客户和两边余额，对输入集合留摘要，不把标识写入仓库。先用新鲜加密备份在隔离库恢复、预演、回滚及重试。
2. 先部署含更正视图的 API 与 Worker，核实应用角色对更正表只有读取权。数据库迁移本身不转账或分配订单。经授权的维护连接加载 `scripts/reassign-sharing-order.sql`，在同一 SERIALIZABLE 事务按买家稳定顺序调用会话内的 `pg_temp.reassign_sharing_order`。按原始快照核对输入摘要、命中数、金额、其他客户、独立积分和审计，任一不符整批回滚。相同输入重放返回 false。
3. 提交后以 `effective_commission_order_snapshot` 与 `effective_commission_ledger_entry` 读回两边客户、订单、唯一有效计提和税前余额。比对原始表未改、后续冲回与解冻受益人一致。检查用户管理、推广明细及全量对账。更正生效前可在同库回退应用。生效后不得切回只识别原始快照的旧应用，如遇异常先暂停相关结算，保全证据，在隔离库核对后通过兼容更正记录的版本前进修复。不得删除更正、覆盖流水或整库回滚。恢复时保留 ACL 并复核运行角色权限。

## 小程序更改分享官客户归属

按 PRD UM-04、SO-ATTR-DIRECT-01、SO-CUSTOMER-CONTROL-01 和 SO-CUSTOMER-TRANSFER-01 执行。部署前保留可恢复备份并在隔离库演练。先应用 `202612260002_sharing_transfer.sql`，核实 API 有新增转归和读取有效视图的权限，Worker 可读，运行角色不可改写已记转归。更新 API 与 Worker 后再交付小程序。迁移不调整任何现有关系。已转归订单不得再用上节单笔维护脚本重新分配。

1. 管理员从「用户管理 → 用户详情 → 名下客户」或客户「当前归属」进入，也可从分享官审核详情进入名下客户。按昵称或编号核对人员。仅 No.00001 与环境配置的最高管理员身份一致且具备用户管理和资料读取权时可修改。涉及未完结佣金还要有结算审批权。不能经办本人相关的归属，不能形成循环。
2. 换人直接点「更改」，勿先移除。核对原、新分享官以及未发放笔数与净额、已发放笔数，填写核实依据并再次确认。预占或付款中的记录交财务按原结算流程核对，退款、争议或支付待核清时先处理原单。未解除阻断前不变更客户或佣金。若资料变化，重新读取预览。超时先核对同一请求结果，避免重复提交。
3. 「移除」保留会员和历史订单。误移除可在「已移除」逐条恢复仍有效且未被会员新选择取代的归属。仅希望更换推荐人时，会员自己的操作仍只影响新建订单。
4. 核对双方客户数、推广订单、净佣金、后续退款和月结。只读运行 `scripts/audit-sharing-order-attribution.sql`，复核 `transfers`、`transferred_orders` 和 `transfer_gaps`。差异应为零。查证时按关系事件关联 `sharing.customer.transfer` 审计和 `sharing_order_transfer`，不得公开人员、原始单号或操作原因。发现差异暂停相关结算，保全证据并在隔离库复现。有转归记录后只使用能读取新视图和转归表的版本，禁止删流水或回退该迁移。

## Shutdown

`docker compose -f infra/compose.yaml stop` preserves volumes. `down -v` destroys local database/object data and is allowed only for an explicitly disposable environment.

## SO-WX 分享官微信零钱结算

本版本沿用直连普通商户小程序支付 APIv3、服务端商户私钥签名和现有受保护的微信支付公钥或平台证书信任清单。分账 API 与商家转账、普通支付、退款权限分开。协议和税务条款须经经营者核准。3% 为经营者指定的同基数预留，税务申报和凭证核对由相应责任人完成。[微信分账介绍](https://pay.weixin.qq.com/doc/v3/merchant/4012067962) [开发指引](https://pay.weixin.qq.com/doc/v3/merchant/4012068033) [个人所得税扣缴申报管理办法](https://fgk.chinatax.gov.cn/zcfgk/c100012/c5194838/content.html)

### 首次部署与结算切换

新推广订单只走微信分账，固定 V2.0.4。资格、原协议或授权不满足时阻止创建带佣金的新单及未标记订单预支付，保留原有订单的查询和回调。旧版 `WECHAT_SHARING_PRE_CUTOVER`、`WECHAT_OFFICER_TRANSFER_ENABLED` 和旧转账时间段开关不得重启。

### 仅限本期 33 笔的佣金补发

- 用户只见同一提取入口。已批准的过渡单使用指定原单的生效策略，不能按发货日、点击日或当前全局版本重分新旧订单。补发原单收货满 7 天才开放。其他非推广订单不得按待发货总数一并登记。以 `effective_commission_order_snapshot` 和受保护清单为准。
- 在微信支付商户平台「产品中心 → 商家转账 → 产品设置 → 接口 IP」核对正式服务出口。查单成功不能证明出资接口白名单已生效。[微信支付接入易错点](https://pay.wechatpay.cn/doc/v3/merchant/4054257704)
- 提交关闭时可在受限进程中校验配置、重算原单指纹和试算金额。未获授权不能改变正式授权、登记原单、代签或转账。核对场景、限额与运营账户可用余额时还应计入同日其他支出。已受理的原单查验确认期限与收款包，缺包时禁止另起单。无本地交易的日期仍可能收到跨日退回，运营账单暂不可用时按既有调度最多尝试 6 次。

- 补发独立于新单分账，其他环境默认关闭。经营者已授权于 2026 年 12 月 27 日启用本期限定补发，V2.0.5 同日生效。仅限核定的 33 笔原支付和 7 位原受益人，按受保护授权记录核对单笔和整批上限。保留公开条款和隐私用途核验、微信商家转账 1005 及有效接口 IP 要求。不得录入生产测试单、试付、代签或代提。[微信支付商家转账](https://pay.wechatpay.cn/doc/v3/merchant/4012711988)
- 登记后验证每个原单只有一条补发路由和一条清单锁定记录。逐单按原支付扣除优惠与运费后的商品实付核算最高收益，核实单人合计和整批累计均未超授权。跨日上限通过固定原单、金额和唯一成功记录约束，日额度不能代替整批上限。续期只沿用经核定的授权范围，保留原有分账与退款权限。
- 在首笔原单确认收货满 7 天前，按本批尚未结付的可付上限备足运营账户可用余额，复核实际可用额度。若微信已明确拒绝出款，充值后先查原单，不能假定会自动补扣。微信建单后本人须在 24 小时内确认收款。超时、取消或状态冲突先核对微信终态与账单，禁止换单重付。[充值](https://pay.wechatpay.cn/doc/v3/merchant/4013747269) · [确认收款时限](https://pay.wechatpay.cn/doc/v3/merchant/4012715211)
- 核对环境中的 `WECHAT_OFFICER_SUPPLEMENT_` 系列配置。`COHORT_FILE` 是受保护的绝对路径，文件仅含 33 个按升序排列的不同小写 SHA-256 指纹，采用 JSON 数组。指纹表达式为 `supplementFingerprintSql`，以受保护副本核对原支付、受益人、微信身份与归属版本。授权中的 `cohortSha256` 和独立配置 `COHORT_SHA256` 均须核对 33 行指纹按 LF 连接且末尾不加换行的 SHA-256。不得自动批准新清单或把明细、收款包放入仓库。
- `CUTOFF` 仅作上界，使用 UTC 毫秒格式。`EFFECTIVE_ON` 为补发确认书单独生效日，按北京时间核对。单笔、单人单日、商户单日上限以分为单位，不能超过商户当前已核额度。双方进程使用同一份受保护配置。首次登记在资金锁内固定批次，禁止替换清单，重新运行不重复登记。
- 只有有效补发配置、授权及 `ENABLED=true` 可提交。分享官亲自确认补发约定，从「全部提取」一次申请本次可提订单。微信要求本人确认的款项从同一位置接续，逐单确认。`request_all_earnings` 由服务端按本人资格分配原单并统一扣减，客户端不指定名单或金额。旧客户端的 `request_all_profit` 只申请分账。原分账协议、普通商户分账接收方授权、历史签约均不能代替补发请求。微信回调只唤醒查询。核对本地实收、退款抵扣与次日账单。
- 暂停时保留完整配置、密钥、回调、原单查询与对账能力，关闭 `ENABLED` 和提交授权。未决状态只查原单，不另起单。终态回调冲突由独立查询任务复核。禁止在仍有在途订单时撤走清单、查询授权或退回不识别该通道的版本。

### 切换条件

1. 从商户平台核对分账产品、个人零钱接收能力、合法业务关系、商户号和小程序绑定、适用最高分账比例及冻结期，保留审批依据。普通商户默认 30 天。小程序交易受微信收货和结算限制。验证实际发货、收货、等待期和最长售后与时限兼容。临近超期需运营跟进，不能伪造收货。核实实名和个人限额、退款备用余额、隐私指引和独立协议生效日。[接入准备](https://pay.weixin.qq.com/doc/v3/merchant/4012067989) [常见问题](https://pay.weixin.qq.com/doc/v3/merchant/4014547102)
2. 在独立恢复副本验证迁移、重放和回退。保留可恢复备份。暂停写入和任务，依次应用 `202612260003_wechat_profit_sharing.sql`、`202612270001_officer_wechat_transfer.sql`。API 与 Worker 同版，核验订单锁、事件序列、受益人视图、账务和敏感表的最小权限。API 准许建单、确认协议和受控复核，Worker 执行分账及对账。不要让旧服务带着新分账记录继续月结。
3. 以获授权的内部只读连接运行 `psql -X -f scripts/audit-sharing-profit.sql` 和原归属审计。前者列出有效政策、历史未付税前额、需核对的订单尾号、原有资料覆盖情况、临期和异常、双付差异及账单状态。用受保护系统核对完整订单号，尾号仅定位。分段处理已支付未标记、待支付旧单、月结占用及已付款后冲回。历史单不能补开微信分账。历史缺少可用凭据的应付款逐单确定合法结付方案，禁止伪造旧收款资料、付款回执或自动转到新通道。现有已锁定的线下款项按原查证流程收尾。正式切换前记录未清余额和负责人。
4. 核准推广政策为 3000 基点，收货等待天数必须短于有效冻结期。核实原有普通支付回调、微信交易管理、证书有效期、密钥版本、合法域名、TLS 和 API/Worker 网络。保留接收方加密使用的密钥版本至在途单和账单核对结束。旧密钥不可读时暂停新单，先恢复正确版本。
5. 将相同的环境配置发给 API 与 Worker。以下值均来自批准的真实资料，示例文件没有启用值。

| 环境项 | 含义 |
|---|---|
| WECHAT_PROFIT_SHARING_EFFECTIVE_ON | 当前获批协议生效日。微信分账采用 V2.0.4。按北京时间 YYYY-MM-DD，不能晚于当天。保留旧版本、日期和签署正文。 |
| WECHAT_PROFIT_SHARING_RELATION | 真实关系对应 PARTNER、DISTRIBUTOR、USER 或 CUSTOM。CUSTOM 的具体关系为分享官。 |
| WECHAT_PROFIT_SHARING_MAX_BPS | 核实的商户限额基点。当前实现要求 2700 至 10000，实际逐笔仍查剩余额度。 |
| WECHAT_PROFIT_SHARING_FREEZE_DAYS | 商户有效期限内的保守处理窗口，1 至 30 天。超过默认窗口的扩期需单独验证。 |
| WECHAT_PROFIT_SHARING_ENABLED | 仅在上述条件及独立授权已就绪时设 true。false 且保留生效日用于暂停，禁止新推广订单、分账提交和银行卡收集。原单查询及对账须保留运行。 |

在既有受保护的 `COMMERCE_FORMAL_COMMERCE_AUTHORIZATION_FILE` 中，除原有精确环境、商户、小程序、有效期、批准编号和必要交易权限外，按批准范围增设 `profitsharing.query` 和 `profitsharing.submit`。提交同时要求可查询。受保护的 `profitSharing` 对象中 `personalOpenid` 为 true，`grossBps` 为 3000，`taxReserveBps` 为 300，`effectiveOn`、`relationType`、`maxBps` 和 `freezeDays` 与环境完全一致。授权涵盖该生效日及之前按同版锁定的在途单，每笔仍核验本人对应的原始签约日期和摘要。沿用独立的原支付恢复授权，含 `bill.read`。现有支付授权或证书本身不会打开分账。先部署支持新旧状态的服务和客户端，再启用业务。验收须有指定订单、金额和次数的真实操作授权，禁止使用任意客户订单试付。

### 历史未结佣金核对

正式、体验部署的新版服务不再允许新增银行卡、按月预占、复核新银行付款或锁定汇款。旧客户端请求同样受服务端约束。已经锁定的旧线下付款只能按凭据核对结果。未锁定的历史占用可由有权人员撤销，不能重开新银行批次。暂停新分账期间不回落到含月结承诺的旧申请协议。

上线切换前后均需复核存量。新迁移在隔离恢复副本应用以后，运行 `scripts/audit-sharing-profit.sql`。独立核对历史订单、旧线下付款批次、退款回收、原单分账和日账单，逐单确认来源、有效受益人、已付、预占和未释放余额。订单号、商户分账单号仅显示末八位，仅用于内部定位。关注无计提、迟到支付、后补归属、转归、已退款、锁款待查以及退款后超占。仅以当前生效的归属和账本事实更新余额，不能按姓名或总额迁移。

历史总欠付 unpaid_gross_cents 是原计提扣除成功冲回及已付后的差额。历史订单展示的未付税前金额还剔除了预占，对应 verified_unreserved_gross_cents。只读试算另列原费率为 30%、金额可核实且未付款、未预占、无争议的来源。先逐单四舍五入得到净收益，再求和。试算含未履约金额，不能用来直接批量付款。原确认协议和原订单佣金比例不得重写。V2.0.4 只授权约定的微信分账。

未携带 `settle_info.profit_sharing=true` 的已支付订单不能补标。[普通商户常见问题](https://pay.wechatpay.cn/doc/v3/merchant/4014547102)中有非分账订单的限制。按原单保留税前待核对金额及退款、争议和履约事实。仅 SO-WX-11 至 14 核定清单可按独立授权补发。其他订单不得转账。禁止拼入别的订单、补造支付或未核实即记为已结清。已发起的付款先核对结果，未付的无标记订单取消或到期后再下单。

### 逐单查证和恢复

- 用内部只读审计查看 `sharing_profit_order`、`sharing_profit_event` 和 `sharing_profit_bill`。在每日业务检查中复核三天内临期单。查验支付、收货、投诉、退款、协议和本人身份。临期不得绕过等待期。原账保留，税费预留须与实际税务处理及调整凭据分别核对。
- `waiting` 不表示已汇出。本人通过「我的 → 分享官」阅读、勾选和单独确认。未派发的接收方核验被明确拒绝时，先排除权限或配置问题，再由独立财务在推广订单详情点「重新核验分账」。仅限未超期、无出款尝试的单。已提交过的单不得复用这一入口。
- `processing` 使用锁定的交易号、商户分账单号、密封接收方和整数分原参数查询。两次验签查无且事实未变才允许有限重发，总提交不超过三次。长时间无结果时改为只查，保留原单预占，等待微信回执。核对商户平台原分账单、扣款记录和账单，必要时通过商户平台工单核实。禁止删除任务、改号、线下补付或手工置成功。查询到成功才原子结清和抵扣。[查询结果](https://pay.weixin.qq.com/doc/v3/merchant/4012525210)
- `review` 须区分尚未派发、接收方已关闭和结果待查。按[失败处理指引](https://pay.weixin.qq.com/doc/v3/merchant/4015505684)核对实名、限额、关系和风险。风险拒绝不重试。超过窗口、已解冻且未付款、渠道确认终态失败的原单不能自动改道。系统保留未清事项并按原单查证，不新增逐单审批。未核实结果时不得发起新付款。已分个人款不调用商户分账回退。原路向买家退款仍须保持商户余额充足。冲回税额和人工收回使用原订单核销及独立凭据。
- 上海次日 10:15 后按出款和未决覆盖日期申请分账账单。核对验签下载地址、原始文件摘要、表头、总数、分出金额、订单、明细、收款人、实付和结清分录。解冻行不算个人到账。缺文件和账单差异不得记为匹配。核对告警及失败日期，修复配置后保留原始记录，限有权限的运维人员按日期重新核查；不依据账单差异自动支付。仅保存汇总、差异和摘要，禁止上传明文账单。[申请分账账单](https://pay.weixin.qq.com/doc/v3/merchant/4012529628) [官方样表](https://pay.weixin.qq.com/doc/v3/merchant/4012289690)
- 紧急停发先撤回 `profitsharing.submit`，保留查询权限、原信任链和配置，暂停新分账。核对暂停时已发出的请求。禁止清空生效日恢复旧银行流程。任何签约、分账订单或账单事实产生后不执行降级迁移，只使用可读取这些事实的服务版本向前修复。

### 到期订单与退款恢复

- 升级到包含 202612280101 和 202612280110 的版本时，先在隔离还原库确认原有迁移摘要、旧表业务列及资金证据。两条迁移只新增调度字段和查询索引。检查服务角色对新增调度列的读写权限、审计表插入权限，确认不扩大账本和付款权限。若已有待执行的日账单复核，先完成该任务再考虑撤销迁移。
- 订单到期按单处理。只读排查 `commerce_order` 中仍待支付且 `expiry_attempt_count>0` 的记录，关注最近的 `expiry_last_error_code` 和下次执行时间。先核实原始收款证据、库存预占和权益，不直接修余额，不把未核清的付款单强制过期。
- 暂停新退款、保留退款查询权时，查询通道只核实已派发且未隔离的原单。记录状态不明、未查到或查询失败均不得据此新建退款。更换或过期的任务租约不能覆盖新的结果。回调与原单查证继续核对身份、渠道和金额。

### 分账账单复核

普通分账账单在认领前和发出请求前各核验一次查询权限。本地授权拒绝不消耗渠道失败次数。新单发放和旧单补发仍由各自原有的条件和权限控制。

如果旧分账日账单已用完尝试次数，先从只读审计核对日期、状态、尝试次数和上次查询时间。仅在问题已处理、具有查询授权和受控运维权限的环境，从与部署一致的检出目录执行 `./node_modules/.bin/tsx scripts/recheck-sharing-profit-bill.ts --request YYYY-MM-DD 已核对的尝试次数`。只受理已到重试时间、未被认领、等待核实且尝试至少六次的普通分账账单。申请和审计记录同一事务提交。已匹配、过期、已排队或计数变化时不入队。受理后由后台任务从原渠道核查当日账单，核对后再次查看状态、摘要与差异数。此操作不触发出款，不补造成功，不适用于商家转账账单。

### 接入复核范围

按微信支付接入技能 1.5.1 的通用清单和[小程序支付用例](https://pay.weixin.qq.com/doc/v3/merchant/4061594155)核对。普通商户分账目录没有单独的开发集成接入用例，补充核对[分账易错点](https://pay.weixin.qq.com/doc/v3/merchant/4054257702)、各接口及官方账单样例。以下是发布前需要区分的证据。

| 事项 | 本地证据与上线复核 |
|---|---|
| 安全实测 | 合成 RSA 签名、错误密钥、过期、探测、密文支付/退款事实和响应绑定由协议与集成用例覆盖。真实商户签名、验签、加解密及回调 echo 未验证。联调时由隔离程序复用 `wechatPayV3.ts` 和真实受保护信任配置，按[官方 echo](https://pay.weixin.qq.com/doc/v3/merchant/4014551946)复核。 |
| 认证和归属 | `wechatPayV3.ts`、`wechatProfitSharingProtocol.ts`、`verifiedPaymentInbox.ts` 复用服务端签名、验签、证书及密钥隔离，按 appid、字符串商户号、交易号、单号、同一付款 OpenID 和分账方本人 OpenID 分别核验。接收方姓名选填，本次不发送，不适用姓名加密。下载文件按签名的申请响应校验哈希。 |
| 订单和金额 | `commerceOrders.ts`、`paymentAttempt.ts`、`sharingProfit.ts` 验证建单防重、复用有效预支付、到期时间、后端确认及整数金额。小程序拉起沿用既有登录身份和 AppID，前端结果不入账。支付、分账的首次发送前持久化，超时按原号核对。未实测真实收银台两小时有效期和实际到期关闭。 |
| 查询、退款与对账 | 原支付和退款恢复、异常退款及到账判定沿用 `formalRecovery.ts`、`verifiedRefundInbox.ts`。分账按原号主动查询，只有实际接收明细确认才入账。分账账单和支付交易账单分开核查。合成测试覆盖字段扩展、错误码、退款重放、跨次抵扣和账单差异。真实交易管理结算时间、退款结果和个人零钱账单待验。 |
| 传输与可观测性 | `formalCommerceAuthorization.ts` 与 `formalPaymentAuthorization.ts` 限定域名、方法、路径、超时和权限，响应日志保留合法 Request-ID，不记密钥或原始收款明文。真实回调公网可达性、来源网络、5 秒内应答及主备切换未验证。现有普通商户出款固定主域名，尚无自动主备切换。异常时保留原号和预占再查询，禁止代理层盲目重放 POST。 |
