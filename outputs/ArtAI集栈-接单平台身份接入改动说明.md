# ArtAI 集栈 · 接单平台身份接入改动说明

更新：2026-11-27。本文可直接交给美术工作台项目执行。

## 一、交付目标与当前边界

接单平台独立部署、独立存储，通过 ArtAI 集栈打开。成员沿用美术工作台账号，不注册第二套账号、不安装 MCP、不配置 Token。本机图片由成员主动选择/拖入后在浏览器预览，仅确认交付才发送选定图片。

**OrderPlatform 的验票、身份映射、会话、逐请求在线鉴权和嵌入消息接收端已实现，已做模拟接口回归。本项目不修改美术工作台代码；负责人已安排对应项目处理，进度以该项目为准，真实互通尚待双方验收。不能仅填链接就宣称统一身份完成。**

访问记录、任务业务权限、成员负载、MCP 管理、作品交付与存储，以及接单平台自己的 Cookie、数据库和备份由 OrderPlatform 维护。美术工作台只保留本身的账号、原会话、入口授权和集栈访问事实；双方访问记录互不替代。`orderplatform.work / orderplatform.manage` 是入口授予的能力，具体项目可读、可承接、交付和管理校验仍由 OrderPlatform 服务端执行。

本次只扩展接单平台这个明确登记的入口，不改变其他集栈入口的登录、显示、权限或返回行为。4288/4289 继续归美术工作台，本项目不占用。

## 二、实施位置

按当前美术工作台项目结构，在对应项目中读取基线后最小修改：

- `server/art-ai-stack/index.mjs`：接单平台入口识别、票据接口和后端身份核验接口。
- `server/art-ai-stack/host/main.js`：可信父子窗口身份交接。
- `server/art-ai-stack/host/index.html`：只向接单平台入口注入已登记的来源与入口 ID；不嵌入密码、Cookie 或凭证。
- `server/auth.mjs`：补充只返回必要身份/会话元信息的内部辅助函数。不得修改现有登录流程、密码和会话有效期。
- 当前 HTTPS 网关的 ArtAI 集栈白名单：只补充下述两条接口的精确路径及方法，不开放整个管理后台。
- 集栈登记存储：为接单平台入口增加服务端专用身份配置，普通菜单不返回密钥。

同目录 `ArtAI集栈-接单平台身份桥接参考.mjs` 提供签票和服务请求验签的纯函数参考。它不是已经应用到美术工作台的补丁，必须结合现有鉴权、文件锁和持久化接入后再发布。

## 三、服务端登记配置

开发与正式环境分别配置，不复用真实密钥与会话：

| 配置 | 约定 |
|---|---|
| 入口 | 明确的 `entryId`，必须与 OrderPlatform 配置一致 |
| 目标来源 | 接单平台精确 HTTPS origin，例如 `https://orders.example.com`；禁止通配符 |
| 签发方 | `iss`，双方约定的环境标识 |
| 受众 | `aud`，仅用于本环境接单平台 |
| 身份密钥 | 双方服务端各存一份至少 32 字符随机密钥，不返回浏览器；建议 32 随机字节的 base64url |
| 成员动作 | `orderplatform.work` |
| 管理动作 | `orderplatform.manage`，只授予明确的负责人/管理账号 |

不要直接把美术工作台 `developer/reviewer` 或任意角色映射为接单平台管理员。集栈管理权限、接单平台管理权限与普通承接权限要明确区分。

建议采用同一注册域下的两个独立 HTTPS 子域，例如 art.example.com 与 orders.example.com，并保持双方 Cookie 为 host-only（不设置父域 Domain）。仅同一主机名换端口不能隔离 Cookie，正式配置会拒绝这种用法。当前接单平台不支持带路径前缀的 `/orders/` 部署，不要直接把它挂到子路径。

## 四、票据签发接口

建议美术工作台新增：

```text
POST /api/art-ai-stack/entries/:entryId/orderplatform-ticket
Content-Type: application/json
请求：{ "nonce": "接单平台本轮生成的随机值" }
响应：{ "ticket": "签名票据", "nonce": "原样回传", "entryId": "登记的入口ID" }
```

接口沿用美术工作台本身的 Cookie/CSRF 校验；只允许来自本工作台的请求，禁止跨域开放。

签发前必须重新检查：

1. 当前真实登录会话存在且未过期，账号未停用、非访客。
2. 具有 `menu.artAiStack` 栏目权限。
3. 具体入口已启用，账号在其开放范围内。
4. 入口是已登记的接单平台，目标 origin 与配置一致。
5. 至少有 `orderplatform.work` 动作。

当前工作台的会话记录已经有 `session.id`。可将这个**非 Cookie 的会话记录 ID**用于 `sessionId`，不要传 `session.token`、原始 Cookie 或密码。解析当前请求对应的会话必须在工作台服务端完成，不接受浏览器提交 userId/sessionId/角色。

票据载荷（JSON）：

```json
{
  "iss": "双方约定的签发方",
  "aud": "双方约定的接单平台受众",
  "entryId": "具体入口ID",
  "userId": "工作台稳定用户ID",
  "username": "工作台账号名",
  "displayName": "成员显示名称",
  "sessionId": "工作台当前会话记录ID，不是Cookie",
  "iat": 1795737600,
  "exp": 1795737660,
  "jti": "每次签发的新UUID"
}
```

时间为示意，实际签发使用服务器当前 Unix 秒。有效期不超过 60 秒，一票一次，不写入 URL、浏览器存储、HTML 属性或日志。

签名格式（不是 JWT，不要额外添加 JWT header）：

```text
encoded = base64url(UTF8(JSON.stringify(payload)))
signature = base64url(HMAC-SHA256(sharedSecret, encoded))
ticket = encoded + "." + signature
```

接单平台用 `iss + userId` 映射操作者，不按姓名或可修改的用户名合并历史账号。原本的本机开发账号不会自动与工作台账号合并；需要迁移真实旧数据时另行审核映射，不删库、不凭同名猜测。

## 五、父子窗口消息交接

只在接单平台入口启用这段逻辑，保留其他入口原样。

1. 接单平台加载后向已登记的父来源发送：
   `{type:"ORDERPLATFORM_READY",entryId,nonce}`。
2. 父页检查 `event.origin === 接单平台精确origin`、`event.source === 当前iframe.contentWindow`、入口一致、nonce 为有效随机串。
3. 父页调用第四节签票接口。签票失败不能伪造身份继续打开；显示“当前入口暂不可用，请重新进入”。
4. 父页向同一个 iframe 发送：
   `{type:"ORDERPLATFORM_TICKET",entryId,nonce,ticket}`，`targetOrigin` 必须是接单平台精确 origin，不用 `*`。
5. 接单平台将票据 POST 到自身 `/api/sso/exchange`，建立服务端会话，随后读取 `/api/session` 核验 Cookie 是否真正保留。
6. 成功回传 `{type:"ORDERPLATFORM_AUTHENTICATED",entryId,nonce}`。父页仍保留现有的入口可用性核验和返回逻辑。

父页收到重新握手时，必须重新按当前账号签发新票据，不能重用缓存。不要把主站 Cookie 转发到接单平台，也不要把票据传给外部任务渠道。

嵌入沿用原受限 sandbox。文件选择采用兼容文件夹 input 和拖入，不需要开放任意磁盘读取权限，也不需要在成员电脑安装常驻工具。`showDirectoryPicker` 不能作为跨来源 iframe 中唯一可用方案。

## 六、后端在线身份核验接口（不可省略）

新增：

```text
POST /api/art-ai-stack/orderplatform/introspect
Content-Type: application/json
X-OrderPlatform-Timestamp: 当前Unix秒
X-OrderPlatform-Nonce: 本次随机字符串
X-OrderPlatform-Signature: 签名
```

接单平台实际发送的 body：

```json
{
  "issuer": "约定的签发方",
  "audience": "约定的受众",
  "entryId": "入口ID",
  "userId": "工作台稳定用户ID",
  "sessionId": "原工作台会话记录ID"
}
```

签名覆盖**原始请求体字符串**，不能先重新序列化后验签：

```text
base64url(HMAC-SHA256(sharedSecret,
  timestamp + "\n" + nonce + "\n" + rawBody))
```

本接口是服务端到服务端调用，不依赖浏览器 Cookie，不开放 CORS。独立验签，限制请求体（16 KiB）、时间偏差（建议 30 秒）、频率，并将 nonce 用原子写入方式记为已使用，至少保留 60 秒；开发/稳定或多进程共享时不能只放进某个进程的内存 Set。验证密钥、入口、签名之后才消费 nonce。

核验原始会话 ID 是否还在工作台会话表、是否对应同一 userId、绝对/空闲有效期是否仍有效、账号/栏目/入口授权是否仍有效。**在线核验默认不要 touch 原工作台会话的 lastSeenAt**，避免接单平台轮询无限延长工作台登录。

成功响应：

```json
{
  "active": true,
  "entryId": "入口ID",
  "userId": "同一工作台用户ID",
  "username": "当前工作台登录账号名",
  "displayName": "当前成员显示名称",
  "permissions": ["orderplatform.work"]
}
```

负责人可同时包含 `orderplatform.manage`。`username` 用于接单平台访问审计，不参与角色提升；优先采用在线核验返回的账号名，兼容旧核验接口未提供时使用已验签票据中的账号名，均未提供时只展示稳定 userId，不编造账号名。不允许时返回 `200 {"active":false}`；不可用时返回 5xx，不要默认放行。

OrderPlatform 当前对每次业务请求在线核验，后台图片回传开始、逐张发送前和最终结果回传前也重新核验。核验失败不继续处理；明确撤权时删除本平台关联会话，身份服务断线返回 503。已发出的请求无法收回，已展示的内容也无法“远程抹除”；撤权作用于后续读取/提交，不承诺瞬间撤回正在传输的数据。

## 七、HTTPS 网关与 Cookie

- 网关仅新增票据接口（浏览器身份校验）与 introspect（服务签名校验）的精确路由，不把任意管理 API 一起开放。
- 接单平台仅允许配置过的美术工作台 origin 嵌入，CSP 不用 `*`。
- 接单平台正式 Cookie 为 HttpOnly、Secure、SameSite=None，不把会话保存到 localStorage。
- 同站点 HTTPS 仍须双电脑实测。如果两端跨站点，部分浏览器/企业策略可能屏蔽第三方 Cookie；只允许 iframe 不能解决这个问题。优先调整为同站点部署，不要求成员关闭浏览器安全设置。
- 若必须跨站点且受限浏览器很多，需要另立顶层跳转登录/会话桥接方案；当前版本未声称这一路已经实现。
- 工作台退出、停用账号、移除入口授权、停用入口后，introspect 必须返回 inactive。不能只从菜单隐藏入口而保留可用会话。

## 八、验收与发布

使用隔离数据验证，不操作真实来源任务：

- A/B 账号进入分别识别为 A/B，A 的制作项目/草稿/交付图片不能被 B 读取。
- 无权限账号、访客、停用账号均不能签票或继续访问。
- 修改 userId、entryId、aud、exp 或签名失败；同一票据只能用一次。
- 任意页面伪造 postMessage、错误 origin/source/nonce 都不能建立身份。
- 工作台登出、入口撤权、账号停用后，接单平台下次请求被拒绝。
- 管理权限收回后不能继续调用接单平台管理接口。
- introspect 断线不自动放行、不开始上传；已保存成果保留。
- Mac 与 Windows 各一台：选择/拖入各自目录，完整缩略图预览；确认前无图片上传，确认后仅选定图片进入交付。
- 原 ArtAI 集栈回归与 HTTPS 回归保持通过，其他入口不改变。
- 首先在美术工作台开发版验证。稳定版 4288 的发布与网关启用按原项目流程另行授权，不因本说明直接重启。

## 可直接交给对应项目的执行要求

> 请读取当前项目基线，按照本文件实现“接单平台专用的 ArtAI 集栈可信身份桥接”。只改对应入口的票据签发、父子消息交接、后台在线核验和精确网关白名单；沿用现有账号、双层入口授权、返回按钮及受限 iframe，不给接单平台传密码或 Cookie，不影响其他入口。接单平台端协议以本文件第四至六节为准。先用隔离数据完成撤权、防重放、双账号和 HTTPS 专项回归，完成后报告改动文件和未通过项。不要直接发布稳定版，不要认领真实外部任务。
