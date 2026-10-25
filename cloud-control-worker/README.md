# 云笺集多实例中心服务

该 Worker 负责华为账号身份、邮箱实例目录、实例绑定关系、作用域角色及邮件通知。邮箱和密码仍归各 Cloud Mail 实例管理；第三方实例通知在用户明确授权后加密托管其会话令牌。

## 安全边界

- 邮箱密码由客户端直接发送到目标实例的 `/api/login`，不会发送到本服务。
- 普通登录/绑定仅短暂使用实例令牌核对身份。只有用户明确同意云端代查时，才以 AES-GCM 加密托管当前实例令牌；关闭通知、解绑、设备过期或实例停用/地址改变后清理，源端明确拒绝授权也会清空凭据。
- D1 保存华为身份、实例地址、绑定关系、角色、审计、推送事件与设备令牌；短期保存限长的发件人与主题，有效期为 24 小时，过期后不再用于推送，并由后台定期清理，后台清理可能存在延迟。不保存邮件正文、附件或独立验证码字段。
- 只有 `SUPER_ADMIN` 能登记实例地址，且仅允许标准 HTTPS 公网域名，避免把服务变成任意请求代理。
- 登录前公开的 `/api/platform/public/instances` 仅返回启用实例的名称、地址与 ID，不包含用户邮箱、绑定信息或角色。
- 华为授权码只发送到配置好的主服务身份桥接接口，不发送给所选第三方邮箱实例；新用户无需在主服务注册邮箱。

## 首次部署

1. 复制 `wrangler.jsonc`，把 `database_id` 替换为新建 D1 的 ID。
2. 安装依赖：`npm install`。
3. 执行远程迁移：`npm run db:migrate:remote`。
4. 执行 `npx wrangler secret put PLATFORM_JWT_SECRET` 写入平台签名 Secret；华为应用凭据继续只保存在主服务，不需要复制到本 Worker。Secret 不写入 `wrangler.jsonc`。
5. 在 `SUPER_ADMIN_HUAWEI_IDS` 配置首位超级管理员的 `anchor:主邮箱地址`，或经可信校验取得的完整华为身份 ID；多个值使用英文逗号分隔。不要使用 `/api/huawei/me` 展示用的脱敏 ID。
6. 执行 `npm run deploy`。

`ANCHOR_INSTANCE_API_BASE_URL` 指向保管华为应用凭据的主服务。平台通过该地址交换和校验一次性授权码，只建立平台身份，不会替新用户创建主服务邮箱。第三方实例仍只需提供兼容的 Cloud Mail 服务，不需要新增华为数据表或接口。

## 登录页实例选择升级

部署顺序：先更新主服务 `mail-worker`（新增 `/api/oauth/huawei/platform-login` 与受登录保护的 `/api/huawei/identity`），再部署本 Worker，最后安装新客户端。本次不新增数据库结构，不需要额外 SQL 迁移；首次部署仍需要应用已有 migrations。不要删除现有数据或修改其他实例的配置。

- `POST /api/platform/auth/huawei-anchor`：请求 `{ authorizationCode, targetInstanceId? }`，返回 `{ token, user, anchor: { status, token, email, bindToken } }`。`anchor.status` 为 `BOUND` 或 `UNBOUND`；未绑定主服务也可使用平台令牌验证并绑定其他实例。省略目标时保持旧版主服务流程；外部目标必须是已登记启用的实例，跳过额外的主邮箱信息刷新，但仍调用可信的主服务华为身份桥。身份桥故障时不能绕过验证建立身份；外部邮箱自身仍须独立验证后才能激活。
- `POST /api/platform/auth/huawei`：保留为同一安全桥接的兼容入口，不重复消费授权码。
- `POST /api/platform/auth/anchor`：保留旧客户端的主服务会话换取平台会话能力；完整身份由主服务认证后返回，不接受客户端填写的邮箱或华为 ID。
- 老平台用户的脱敏身份只在完整华为身份与已验证主邮箱同时吻合时原地升级，保留原平台用户 ID 和全部实例绑定；重复或冲突身份拒绝自动合并。
- 平台不保存第三方实例密码；主动授权通知后才加密托管代查会话。退出登录或本地实例会话失效后，访问该实例仍需重新验证。

本地检查：`npm run typecheck`、`npm run test:logic`；主服务另运行 `node --test tests/huawei-platform-login.test.mjs tests/native-mail.test.mjs`。本地测试不代表生产部署或真机验收完成。

`wrangler.jsonc` 是绑定、变量和部署配置的唯一来源；敏感值不得写入该文件或提交到 Git。

## 1.2.2 绑定清理与身份恢复

- 客户端重新获取华为授权时核对完整身份，不替换当前正在使用的第三方邮箱会话；主服务明确返回 `UNBOUND` 后，仅失效的主服务会话与绑定被清除。
- 删除当前邮箱后的中心解绑接口为 `DELETE /api/platform/bindings/:instanceId?email=...&bindingId=...&verifiedTime=...`。三个查询字段均必填，必须来自当前身份已认证获取的绑定记录，按原值 URL 编码。接口只删除完全匹配的旧绑定，防止延迟重试删除后来重新绑定的邮箱。
- 删除响应 `data` 包含 `instanceId` 和数据库当前的 `platformRole`。邮箱派生的管理员角色会随对应绑定清理而更新；显式配置的华为身份超级管理员不受影响。
- 客户端保存不含凭据的待清理记录，可在账号中心重试。第三方邮箱删除与中心解绑不是跨服务原子事务；删除失败不会预先解绑。远端成功与本地记录落盘之间遭遇进程崩溃，仍可能需要重新验证并处理残留绑定。
- 本轮修复仍需更新主服务 `mail-worker` 和本 Worker，无新增 SQL 迁移。部署顺序同上；源代码修改、本地测试及安装包构建不代表线上部署完成。

完整本地回归：本目录执行 `npm run typecheck`、`npm run test:logic` 和 `npm run test:runtime`；主服务执行 `node --test tests/huawei-platform-login.test.mjs tests/huawei-account-lifecycle.test.mjs tests/native-mail.test.mjs`。

`test:runtime` 在本地 Miniflare/workerd 中运行真实 Worker，使用隔离 D1 与模拟上游，不访问生产账号。登录身份请求必须使用 `redirect: 'manual'` 并显式拒绝 3xx；Workers 运行时不支持 `redirect: 'error'`，仅使用 Node fetch mock 无法检出此类兼容性错误。

## 1.2.3 多实例通知与审计修复

华为项目固定为 `101653523864578710`。`riordon-cloud-mail` 通过私有收信事件接入；其他兼容实例需要用户明确同意云端代查，可选 Webhook 事件即时唤醒。1.2.3 仅通知当前实例；1.3.0 可独立订阅同一用户的多个已验证实例，不允许客户端指定目标平台账号或任意抓取地址。需要获批华为 `MAIL` 分类、包含推送能力的签名 Profile 和用户系统通知授权。

本次新增迁移 0004–0008：基础推送、实例生命周期、预览、多实例授权代查、Webhook 配置/唤醒。部署前先备份再应用现有 D1；不需新数据库或队列。先迁移并部署中心，再部署自有邮件 Worker 的预览生产端，最后安装客户端。实际部署与验证状态见 `../release-assets/VALIDATION-1.2.3.md`。

Secret（不写入配置、日志或手机包）：

- `HUAWEI_PUSH_SERVICE_ACCOUNT`：API Console 下载的服务账号 JSON，含 `project_id/key_id/sub_account/private_key`。中心用 WebCrypto PS256 生成一小时 JWT，直接调用 Huawei V3，不执行 OAuth 换 token，也不读取本地密钥文件。
- `PUSH_EVENT_SECRET`：独立随机高熵共享值，至少 32 字符，中心与自有邮件 Worker 相同。邮件 Worker 通过 `PUSH_CONTROL` 服务绑定访问 `yunjianji-cloud-control`，没有公网 URL 回退。
- `PLATFORM_JWT_SECRET`：沿用现有平台会话密钥；旧客户端以域隔离 HMAC 派生仅能撤销一个设备登录代际的凭据，新客户端可提前安全生成并持久化该凭据，数据库仅保存哈希。
- `PUSH_POLL_KEY`：独立随机 32 字节密钥，标准 Base64 编码（44 字符、末尾 `=`）。用于 AES-GCM 加密邮箱会话，AAD 绑定用户、实例地址、邮箱、设备与 profile；勿随意轮换，否则现有授权需重新开启。它不是 Webhook 密钥，也不交给第三方管理员。

接口（均沿用 `{code,message,data}` 响应）：

| 接口 | 认证与精确 JSON 字段 |
| --- | --- |
| `POST /v1/push/devices` | 平台 Bearer；`deviceId,pushToken,appProfileId,enabled:true,instanceId,showPreview,multiMailbox?,unregisterToken?`；第三方还要求 `cloudPollConsent:true,mailboxToken`，实际核对源端身份；返回 `deviceId,appProfileId,expiresAt,unregisterToken` |
| `GET /v1/push/status?deviceId=...&appProfileId=...` | 平台 Bearer；按用户/设备/profile 三重归属返回健康状态，不返回令牌、邮箱地址或邮件 |
| `POST /v1/push/devices/unregister` | 平台 Bearer；`deviceId,appProfileId`；只注销同一用户和同一登录代际 |
| `POST /v1/push/devices/revoke` | 无平台会话；`deviceId,appProfileId,unregisterToken`；供退出时断网后的有限权限重试，不支持注册、查阅邮件或切换所有者 |
| `POST /v1/push/events` | 自有服务绑定 + Bearer `PUSH_EVENT_SECRET`；`eventId,emailId,accountId,localUserId,receivedAt` 及可选 `sender,subject`，旧生产者兼容 |
| `POST /v1/push/webhook` | 原样 `Authorization: 实例专用密钥`，不带 Bearer；忽略正文，只持久合并该实例唤醒任务 |
| `/api/platform/admin/instances/:id/push-webhook` | ACTIVE SUPER_ADMIN Bearer；GET 状态，POST 签发/轮换（仅本次返回密钥），DELETE 停用 |

`localUserId` 是邮箱所有者用户 ID，`accountId` 是实际收件主/副邮箱 ID，不能混用。数字 ID 传十进制字符串，拒绝不安全大整数。可信事件仅接受白名单，预览清理控制字符并限长；`pushOwnerEmail` 来自已验证绑定。第三方普通用户列表可能不含账号 ID，内部代查使用 accountId=0、pushOpenMode=inbox 安全打开收件箱，不猜测副邮箱归属；公开事件接口不开放此捷径。

`deviceId/appProfileId` 使用随机 UUID。每次登录/切号生成新匿名 profile，先在设备绑定，再上报；退出先解除设备 profile，并持有旧 profile 的窄权限撤销凭据重试中心清理。已撤销/无效/过期 profile 在 90 天墓碑期内不可复活，409 时应安全解除旧 profile、处理原注册清理后生成新 profile；不得绕过 token 所有权限制。墓碑删除后同 ID 可由持有当前有效会话的用户重新注册，因此客户端始终生成新随机 ID，服务端不作永久不可复用承诺；此时旧事件和旧平台令牌均已过期。心跳返回稳定 `unregisterToken`；既有 profile 不得替换该凭据。平台签名密钥轮换后，旧 HMAC 客户端须保留并携带原 proof，或先撤销旧 profile 再新建，不能借心跳覆盖旧 proof。

投递与保留策略：

- 事件落 D1 后才应答成功，只为收件时间已存在的 ACTIVE 注册快照创建投递行；后续新登录、重试或新设备不会补发旧邮件。历史 email 型 `local_user_key` 不做猜测匹配，需要正常登录重新验证数字 ID。
- 即时 `waitUntil` 尝试投递，每分钟 cron 兜底。直接收信事件每轮最多 20 条、20 秒起批预算；混合代查/投递任务最多投递 10 条、共享 24 秒起批预算，每次 HTTP 至多 5 秒、60 秒投递租约，最多 6 次指数退避。失败不影响收件；通知不是保证送达的邮件存储渠道。
- 每次发送前重新检查平台用户、实例、绑定 ID/用户 ID/邮箱、profile、token 哈希、设备及事件有效期。解绑/停用通过 D1 trigger 原子撤销；token 轮换取消旧 token 的排队快照。
- 通知默认显示限长发件人与主题，showPreview=false 时只显示通用提醒。正文不展示，但主题本身可能含验证码。`profileId` 抑制旧登录在途通知；确定性 `appMessageId/notifyId` 减少重复。点击仍须客户端再次校验身份与邮箱作用域。
- 事件有效期 24 小时、幂等记录保留 7 天；Huawei 离线缓存至多 1 小时。设备每次注册续期 30 天，无心跳到期停推；非活跃 profile 墓碑保留 90 天（超过平台 JWT 最长 7 天），随后分批清理。每个用户最多 10 个活跃设备。
- 每分钟注册/会话注销每用户最多 30 次、公开窄撤销每来源 IP 哈希最多 30 次、已认证事件源最多 300 次；D1 窗口计数短期保留，不记录原始 IP。超额 429 应退避。公开端点的高强度恶意流量仍应配合 Cloudflare WAF，不把应用内配额描述成抗 DDoS 保证。
- 无效 token 仅按 Huawei 明确 token 格式/平台原因失效；项目/权益/鉴权错误不会误删所有正常设备。日志只有固定阶段标签，绝不记录原始请求、token、JWT、服务账号或上游诊断消息。

审计修复：历史同步按源实例使用带期限的租约，所有写入/清理检查当前租约；实例停用/恢复递增生命周期版本，旧远端验证不能在新生命周期提交绑定；搜索采用 `instr` 字面子串而非受 50-byte 限制的 LIKE；所有带实例凭据的校验/历史读取拒绝重定向并限制响应；损坏 JWT 返回 401，JSON 非对象返回 400，过大输入返回 413。

### 授权代查与 Webhook

普通代查每分钟全局调度一次，以两条一批续取最早到期 source。与 Webhook 兜底共享最多 18 个 source、40 封邮件的工作预算，并发 2；cron 给普通代查预留一半 source/邮件预算与时间，Webhook 未用额度可回流。每次核对 `/my/loginUserInfo` 后访问该用户 `/email/list`；不访问管理员接口或任意请求地址，拒绝重定向，单响应最多 128 KiB。初次注册用最新邮件 ID 建立游标，不补发历史邮件。后续按升序扫描，待完成邮件不跳过；任务失败退避，授权错误清空令牌。未完成工作和游标留在 D1，数量较多或服务异常时仍会超过一分钟，并不承诺实时或固定最大延迟。

Webhook 使用每实例随机 32 字节密钥，数据库只保存哈希，与登记的 API 地址绑定；每分钟最多接受 60 次并合并任务，每实例至多每 5 秒领取一个扫描切片。接收端不读取请求体，不能用伪造收件人触发跨用户推送；只即时检查本实例已经授权且有效的 source。即时任务最多 18 个 source、40 封邮件、并发 2、45 秒租约；cron 按待唤醒实例分配小批次，避免大实例独占全部额度。未尽/繁忙任务保留供后续和 cron 接续；与定时代查共享游标及幂等事件，不重复通知。GET 配置不暴露密钥，轮换和停用会撤销旧密钥。实例地址变化或停用也自动撤销。

原版 Cloud Mail Webhook **仍会传输正文及验证码等字段**，虽然本接收端不解析、保存或记录。管理员须评估告知；不接受该传输范围时可以不用 Webhook 或让源端仅发送空对象。管理员教程：`../release-assets/WEBHOOK-ADMIN-GUIDE.md`。

验证命令：`npm run typecheck`、`npm run test:logic`、`npm run test:runtime`。runtime 使用隔离真实 workerd/D1 和合成凭据，全部源邮箱/Huawei 请求被拦截，不发送真实通知。

## 1.3.0 多邮箱订阅与状态检查

新增迁移 `0009_multi_mailbox_push_status.sql`。先备份并应用迁移，再部署本 Worker，最后安装使用新协议的客户端；旧 Worker 的字段白名单不接受 `multiMailbox`。无需新建付费队列。

2026.10.25 部署验证：`control.riordon.xyz` 已应用 `0009`，无待应用迁移；当前 Worker 版本为 `4ee7ce45-6a86-4815-859b-3e2da9008b66`。保留既有绑定、变量和密钥。健康检查正常，未授权状态查询返回 401；主邮箱真实发送、后台通知预览及通用隐私提醒已验证，华为回执 `80000000`、投递状态 `SENT`。本轮按用户要求仅测主邮箱，不代表双实例、所有设备或全部写操作通过真机验收。

- `multiMailbox:true` 允许同一平台用户、同一设备、同一华为 token 下最多 10 个活跃 profile，每个设备/邮箱绑定仅一个；每用户最多 10 台活跃设备。省略或传 `false` 保持旧客户端单邮箱替换语义。跨用户、跨设备抢占 token 由 D1 原子触发器拒绝，不依赖预读结果。
- token 轮转原子更新同设备同所有者的订阅，并取消旧 token 的排队快照；不会延长其他邮箱授权期限。旧心跳或新 profile 的过时在途注册不得把共享 token 改回旧值。
- 单邮箱退出只撤销对应 profile，其他订阅保留；全退出需要客户端逐一撤销所有 profile。注销仍支持平台令牌过期后的窄权限凭据，不新增所有者可控字段。
- 首次注册前可生成并安全保存 `unregisterToken`（20–64 位 URL 安全字符的高熵随机值），POST 原样携带，既有 profile 的心跳必须继续携带同一个值。响应丢失或平台会话失效仍可用它公开窄撤权。若撤权先于注册到达，中心保留精确 device/profile/proof-hash 屏障 24 小时，原子阻止迟到注册；错误 proof 不影响真实注册。屏障只保存哈希，受现有撤权限流和有界过期清理约束。旧客户端省略时继续派生 HMAC。
- 健康接口只返回 `state,mode,lastSuccessAt,nextRetryAt,failures,pendingDeliveries,checkedAt`；时间为 Unix 毫秒，无记录为 0。`state` 为 `ACTIVE/AUTH_REQUIRED/REVOKED/EXPIRED/NOT_FOUND`，`mode` 为 `direct/poll/webhook`。非本人或设备/profile 不匹配统一 `NOT_FOUND`。外部实例的 `lastSuccessAt` 是最近成功检查时间，直接推送则为最近成功投递时间，均不表示邮件已经阅读；`nextRetryAt` 是计划时间，不是到达保证。每用户每分钟最多查询 120 次。
- 代查明确拒绝授权时保存 `AUTH_REQUIRED`，清除加密会话，客户端应提示重新登录而非仅显示本地“已开启”；不要用自动心跳无限恢复同一个失效授权。代查仅记录固定错误类别，不保存上游错误正文。
- 管理员 Webhook 配置 GET 增加 `pendingSources,authorizationRequired,lastSuccessAt,nextRetryAt,waitingSince,checkedAt` 聚合健康信息；`waitingSince` 保留本轮积压首次出现时间，不因后续 Webhook 突发重置。无邮箱地址、令牌或邮件内容。
