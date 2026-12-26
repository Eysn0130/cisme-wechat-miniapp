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
