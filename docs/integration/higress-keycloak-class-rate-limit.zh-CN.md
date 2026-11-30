# higress / keycloak 对接 aisix：按「一类人」限速

> 状态：**方案已与部署方逐轮对齐，未实施**。本文只描述「技术上能不能通」与「怎么通」，不含任何已发生的生产变更。
> 适用的现况：Keycloak 登录已完成；Higress 已能识别身份、验证身份、记日志；**现在缺的是"把身份交给 aisix，由 aisix 按类别限速"这一段**。

---

## 0. 一页结论

| 问题 | 结论 |
|---|---|
| 技术上能不能对接 | **能。** 全链路 6 个前提逐个核过，5 个已实测/源码确认，1 个（插件整体故障时的行为）属设计推理 |
| 唯一的硬约束 | **aisix 只认 `Authorization: Bearer` 里的原始 JWT，不认网关注入的身份头** —— 所以"透传身份"必须指**透传原始 token**，不能是透传 `X-User-*` |
| 这条硬约束现在满足吗 | **满足。** Higress `jwt-auth` 的 `keep_token` 默认 `true`，生产 13 条认证路由实际全部保留 token（6 条显式 `true` + 7 条缺省即 true） |
| 推荐方案 | **A：`claim_mappings` 把"一类人"映射到一把密钥，限速策略挂在密钥上**（见 §3） |
| 备选方案 | **B：不新建密钥，用 `tag_claims` + 条件式策略**（见 §4）；**C：在 Higress 侧限流**（不推荐，见 §5） |
| 还需拍板 | 落点 D1/D3（§6）、`audiences` 钉哪个 client（§7）、一类人是"共用配额"还是"每人一份"（§3.3） |

---

## 1. 需求

> 用户用 Keycloak 登录 → Higress 识别/验证/记录 → 把身份交给 aisix → **aisix 按"一类人"做限流**。

拆成四条可判定的要求：

1. aisix 必须能**自己确认**这个人属于哪一类（不依赖任何上游断言）。
2. 类 A（例如 `default`）有配额，类 B（例如 `vip`）不受限。
3. 配额失效时**不能变成"所有人都不限"**。
4. 现有 13 条业务路由的行为**不能改变**。

---

## 2. 技术判定：全链路逐条核

「等级」按约定：`源码常量` > `实测` > `配置原文` > `文档` > `转述`。

| # | 前提 | 结论 | 等级 | 出处 |
|---|---|---|---|---|
| 1 | aisix 能自己验 JWT（issuer / jwks_uri / audiences） | 能 | **实测**（真二进制 `aisix validate` 接受 `oidc_providers` 含这三项） | `deploy` 探针 p4；注意用 `jwks_uri` 时 `audiences` **必填**，否则整行被拒 |
| 2 | aisix 能从 JWT 里取自定义 claim 做分类 | 能 | 实测 | `claim_mappings` 探针 p1 通过；`oidc_providers.tag_claims` 探针 p4 通过 |
| 3 | aisix 能**信任上游身份头**吗 | **不能** | **源码** | `crates/aisix-core/src/models/tags.rs:3-4,38`：标签只来自 api_key/team/user 文档 + 自己验签的 JWT；全仓搜 `trusted_header` / `from_header` / `header_identity` 零命中 |
| 4 | aisix 从哪里取 token | **只从 `Authorization: Bearer`** | 源码 | `crates/aisix-core/src/models/oidc_provider.rs:5`；`OidcProvider` 无「header 来源」配置项 |
| 5 | Higress 是否把 token 传给下游 | **是，默认就传** | 源码 + **运行态正例自证** | 源码：`jwt-auth/config/config.go:25` `DefaultKeepToken = true`、`config/parser.go:131` 缺省填充、`handler/extractor.go:69` 仅 `!keepToken` 才删头。运行态：14 条规则中 6 条显式 `true`、7 条字段缺省（= true）、第 14 条 `configDisable: true` 不生效 |
| 6 | Keycloak 能否加一个「人类可读的类别」claim | 能 | 配置原文 | 用协议 mapper 写**顶层字符串** claim（如 `rate_tier` 取值 `default` / `vip`）。⚠️ 数组型 claim 在 aisix 侧会被拼成 `"a,b"`，`==` 匹配不上 |
| 7 | Higress 是否校验 `aud` | **不校验** | 源码已核 / **运行时未实测** | `jwt-auth/handler/verify.go` 只验签名、`iss` 精确相等、`exp`/`iat`（±60s）。⇒ `aud` 写错的表现是「Higress 放行、aisix 401」 |
| 8 | aisix 能否表达「一类人一份配额 / 一类人共用一份配额」 | 都能 | 源码 + 实测 | 见 §3.3 的粒度表 |

### 2.1 判定

**可以做。** 但必须先接受一句话：

> **"透传身份"在这套系统里只有一种合法形态：把原始 `Authorization: Bearer` 交给 aisix，由 aisix 自己验签并从 claim 里读类别。**

任何依赖「网关解析出 `tier` 写成 `X-Rate-Tier` 头、aisix 读这个头」的方案都不成立（前提 3）。这不是偏好问题，是 aisix 没有这个能力 —— 它只信任自己验过的 token。

### 2.2 一个必须记住的 fail-open 铁律

`crates/aisix-core/src/models/policy_conditions.rs:660-665`：

```rust
// A request without the dimension matches neither the condition nor
// its negation: it is outside the dimension's universe, not in the
// complement set. (`team ∉ {T}` must not capture team-less keys.)
let Some(var) = input.get(&leaf.dimension) else { return false; };
```

**请求缺少某个维度时，条件叶子一律返回 false，`negate` 不会把它翻成 true。**

⇒ **不能写「排除 VIP 类别 → 其余限速」**。因为"没有该 claim 的人"既不满足条件、也不属于补集，会直接落进「不受该策略约束」= **不限速**。这与需求 3 正好相反。

必须反过来写：**正向圈定受限的那一类**，让不受限的类天然落在策略之外。

---

## 3. 推荐方案 A：`claim_mappings` —— 一类人 = 一把密钥

### 3.1 形状

```
Keycloak  ──(协议 mapper)──>  token.rate_tier = "default" | "vip"
                                      │
Higress   ──(jwt-auth 校验，keep_token 默认 true)──>  Authorization: Bearer <token> 透传
                                      │
aisix     ──(oidc_providers 验签：issuer / jwks_uri / audiences)──>
          ──(claim_mappings 按 claim 分类)──>
                 rate_tier == "vip"      → resolve 到 VIP 密钥      （不挂限速策略 = 不限）
                 rate_tier == "default"  → resolve 到 default 密钥  （挂限速策略）
```

要点：

- `claim_mappings` 的语义就是「**一类身份**映射到一把密钥运行请求」，与需求完全同形。
- 按 `priority` **升序**取第一条全部 `match` 命中的映射；一条都不命中 = **401**（不默认放行，符合需求 3）。
- `match.op` 只有 `exact`（吃字符串 claim）和 `contains`（吃数组 claim）；类型不匹配 = 永不命中且不报错 —— 所以 claim 必须是**字符串**。
- 用 `resolve.api_key_id`（密钥的 UUID）。写 `resolve.api_key` 会被 schema 拒绝：`"api_key_id" is a required property`。

### 3.2 为什么推荐它

1. **用量能按类别看**：控制台的用量页按密钥聚合，类 A / 类 B 各自一条曲线，运维不用猜。
2. **策略挂在密钥上最直观**：`scope: api_key` 就是"这把密钥的总额"，与"一类人一共多少"一一对应。
3. **加减类别 = 加减一条映射**，不需要动条件策略。
4. **类别缺失的人默认 401**，而不是被静默放行。

### 3.3 粒度：一类人是"共用一份"还是"每人一份"

这是需求里唯一没定的点，而它由 `scope` 决定（`crates/aisix-proxy/src/quota.rs`）：

| 想要的效果 | 配置 | 计数器 key |
|---|---|---|
| **一类人共用一个配额** | `scope: api_key`（或 `scope: team`） | `policy:api_key:<key-id>:<policy-id>` （`:213`） |
| **类内每人一份同额配额** | 条件式 + `group_by: ["tag:user"]`，并用 `tag_claims: {user: sub}` | 追加 `:tag:user=…` 维度 |
| 指定某个人 | `scope: member` | 需要该密钥带 `user_id` |
| 每人一份（团队维度） | `scope: team_member` | `:214-216` 追加 `:{member}`，且要求 `input.member` 非空 |

⚠️ 注意：方案 A 里**所有人共用一把密钥**，所以 `scope: api_key` 天然就是"类总额"。如果还要"类内每人一份"，**必须**额外用 `group_by: ["tag:user"]` + `tag_claims: {user: sub}` —— 单靠 `scope: member` / `team_member` 拿不到人（`ApiKey.user_id` 是空、`input.member` 为空），策略会**静默不生效**。

### 3.4 实施步骤（每一步都能单独验证）

| # | 动作 | 在哪做 | 怎么验 |
|---|---|---|---|
| 1 | Keycloak 加协议 mapper，输出顶层字符串 `rate_tier` | Keycloak（需主人授权） | 解一次真 token，`rate_tier` 存在且是字符串 |
| 2 | aisix 配置 `oidc_providers`（issuer / jwks_uri / audiences） | 控制台「资源 → OIDC 提供方」 | `aisix validate` 接受；不带 token 请求 → 401 |
| 3 | 建两把密钥：`tier-default` / `tier-vip` | 控制台「调用方密钥」 | 列表可见；VIP 密钥**不配任何限速策略** |
| 4 | 配 `claim_mappings` 两条（vip 优先） | 控制台 | 规则保存后文件里是 UUID 不是名字 |
| 5 | 只给 default 密钥配一条限速策略 | 控制台「策略」 | `scope: api_key`，填 rpm/tpm |
| 6 | 端到端验证 | 见 §8 验收矩阵 | 逐条 401/200 |

---

## 4. 备选方案 B：`tag_claims` + 条件式策略（不新建密钥）

### 4.1 形状

```
oidc_providers.tag_claims: { tier: rate_tier, user: sub }
        ↓（每个请求的有效标签）
rate_limit_policies:
  - conditions: [{ dimension: "tag:tier", operator: "==", value: "default" }]
    group_by: ["tag:user"]          # 加则每人一份；去掉则全类共用
    limits: { rpm: 60 }
```

### 4.2 与 A 的取舍

| | A：claim_mappings | B：条件式 |
|---|---|---|
| 类别与密钥的关系 | 一类一把密钥 | 不建密钥 |
| 用量归因到"类" | 天然（按密钥聚合） | 需按 tag 维度看 |
| 改类别成本 | 改一条映射 | 改一条条件 |
| 能否按人分桶 | 需再加 `group_by` | 直接 `group_by: ["tag:user"]` |
| 依赖 | `claim_mappings` 分支要能"仅凭 JWT 通过"（**未实测**） | 依赖 `tag:<key>` 的字符串形态（数组会拼成 `"a,b"`，匹配不上） |

### 4.3 什么时候选 B

- 不想为「类别」造密钥（例如类别会频繁增删、或类别数量很多）；
- 需要**类内每人一份**且不想再叠 `group_by`；
- 或者 A 的"仅凭 JWT 通过 key-auth"这一条被实测否定。

---

## 5. 备选方案 C：在 Higress 侧限流（不推荐）

Higress 能做请求数限流，但用它承载本需求有三处硬伤：

1. **没有「不限速」原语** —— 每个 `limit_keys` 都必须给配额，`*` 兜底会把 VIP 也圈进去。要实现"类 B 不限"，只能靠"不匹配该插件"来绕。
2. **`key-rate-limit` 是单实例内存桶** —— 多副本时**实际限额 = 配额 × 副本数**。要集群一致必须上 `cluster-key-rate-limit` + Redis。
3. **生产尚未装这两类插件** —— 目前只有 `ai-token-ratelimit`（按 consumer 限 LLM token），语义不同。

⇒ 可以作为"入口层兜底"（例如给整个租户封顶），但**不该作为本需求的主实现**：它无法表达"一类人不限"，而这正是需求的核心。

---

## 6. 落点：D1 复用现有认证路由（推荐） vs D3 独立入口

| | **D1 复用现有路由** | **D3 独立入口** |
|---|---|---|
| Higress 改动 | **0**（13 条路由的 `keep_token` 已全部保留 token） | 新增 ingress + jwt-auth 规则 + 网络隔离 |
| 风险面 | 与现有业务同入口，配额/故障互相可见 | 隔离，可单独灰度、单独回滚 |
| 回滚 | 删除 aisix 侧配置 | 摘掉 ingress |
| 已知陷阱 | 需在 `ai.ict.cmcc` 的 matchRules 里加 path 前缀，漏加 = 静默不鉴权 | 同左（**新 ingress 未收录进 matchRules 就是不鉴权，且不报错**） |

**给定你所描述的场景（Higress 已完成识别/验证/记录，只需要把身份透传下来），推荐 D1**：`keep_token` 已经默认保留 token，D1 在 Higress 侧是零改动。

**什么时候翻成 D3**：aisix 只服务新业务、且不希望它与现有门户共用入口时。

---

## 7. `audiences` 钉哪个 client

- aisix 的 `audiences` 是 **ANY 语义**（`crates/aisix-proxy/src/jwt.rs:1863`：数组里任一元素命中即可），可以列多个。
- Keycloak 侧 `aud` 的构成：**登录用的 client_id** + 用户持有 client 角色的各 client_id（realm 的 `roles` scope 里那个 audience mapper 是动态解析，`account` 不在其中）。
- ⇒ **必须钉「登录时用的那个 client」**。钉一个"用户偶尔有角色的业务 client"会时灵时不灵 —— 表现为有些人 200、有些人 401，且没有规律。

⚠️ 排障顺序：**看到 aisix 401 先怀疑 `audiences`，不要先怀疑 Keycloak 或签名** —— Higress 不校 `aud`，所以错配只在 aisix 这一侧暴露。

---

## 8. 验收矩阵（谁证明、什么等级）

| 判据 | 谁能证 | 等级 | 状态 |
|---|---|---|---|
| `rate_tier` claim 存在于 token 中 | Keycloak 侧 | 实测 | 未做（mapper 未建） |
| 请求带 token 到达 aisix | 只能走**浏览器 cookie 路径**验证（curl 自带 Authorization 不算） | 实测 | 未做 |
| 不带 token → 401 | 双方 | 实测 | 可在测试实例做 |
| 签名错 / 过期 → 401 | 双方 | 实测 | 可在测试实例做 |
| `aud` 不匹配 → 401 | aisix 侧 | 实测 | 可在测试实例做（**故意写错 audiences，确认 401，再改回**） |
| `iss` 不匹配（另一个 realm 的 token）→ 401 | aisix 侧 | 实测 | 可在测试实例做 |
| 网关接受的 YAML 形状 | aisix 侧 | 实测 | 已做（真二进制 `aisix validate`） |
| 插件整体故障（不跑）时 aisix 仍 401 | **双方都未实测** | **设计推理** | 保持标注，不升级 |
| Higress 运行时确实不校 `aud` | Higress 侧 | 源码已核 / 运行时未实测 | 拆开写，别并成"已确认" |

> 规矩：**判据必须取自运行态，不能取自副本、声明或仓库**。仓库里躺着的 yaml、镜像 tag、文档里的示例值都不是实况。

---

## 9. 变更清单与回滚

**本方案会碰到的三处，只此三处：**

1. Keycloak：新增一个协议 mapper（输出 `rate_tier`）。
2. aisix `resources.yaml`：`oidc_providers` + 两把密钥 + `claim_mappings` + 一条限速策略。
3. （仅 D3）Higress：一条新 ingress + 对应 matchRules 条目。

**不会被改动的：** 现有 13 条路由的 `keep_token`（一个都不动）、Keycloak 现有 client/realm 结构、Higress 现有插件链顺序。

**回滚：**

| 想撤销 | 怎么做 | 验证 |
|---|---|---|
| 只撤销限速 | 删掉那条 `rate_limit_policies` | 请求照常 200，用量页限速曲线消失 |
| 撤销分类 | 删掉两条 `claim_mappings` | 带 token 的请求变 401（符合"不默认放行"） |
| 撤销整个接入 | 摘掉 D3 的 ingress，或删除 `oidc_providers` | 回到接入前行为 |
| 撤销 Keycloak mapper | 删 mapper | token 里不再有 `rate_tier` |

⚠️ **任何一步之前先备份 `resources.yaml`**（控制台每次写入都会留 `.bak`），并记录 `aisix validate` 通过的版本，回滚时以"能过 validate 的旧文件"为准，而不是"记得的那份内容"。

---

## 10. 尚未验证 / 待决策

**未验证（不要当成结论用）：**

1. **"仅凭 JWT 即可通过"** —— 方案 A 里请求不带 `x-api-key`，密钥由 `claim_mappings` 解析而来。schema 接受，但运行时是否需要额外密钥头**未实测**。若不行，方案 A 退化为 B。
2. **插件整体不跑时 aisix 仍 401** —— 设计推理（无认证 → 无 token → aisix 验签失败），未做故障注入。
3. **Higress 运行时确实不校 `aud`** —— 只核了源码。
4. **真实 token 的 `aud` 字面值** —— 需要一次真实登录才能确认，两侧都没有用户凭据。

**待决策（在主人手里）：**

1. 落点 **D1 还是 D3**（§6）。
2. `audiences` **钉哪个 client**（§7）。
3. 一类人是 **共用一份配额** 还是 **每人一份**（§3.3）—— 这条决定 `scope` 怎么写。

---

## 11. 证据索引

| 结论 | 出处 |
|---|---|
| 标签不来自上游头 | `crates/aisix-core/src/models/tags.rs:3-4,38` |
| token 只从 `Authorization: Bearer` 取 | `crates/aisix-core/src/models/oidc_provider.rs:5` |
| `tag_claims` 覆盖有效标签 | `crates/aisix-core/src/models/oidc_provider.rs:290` |
| `PolicyScope` 五个取值 | `crates/aisix-core/src/models/rate_limit_policy.rs:48` |
| 条件维度 / `group_by` 维度 | `crates/aisix-core/src/models/policy_conditions.rs:74`、`:230` |
| 缺维度不翻转 `negate`（fail-open） | `crates/aisix-core/src/models/policy_conditions.rs:660-665` |
| `scope_ref` 按 UUID 比对、不做名字解析 | `crates/aisix-proxy/src/policy_index.rs:73-77` |
| 计数器 key 拼法（组共用 vs 每人） | `crates/aisix-proxy/src/quota.rs:213`、`:214-216`、`:195`、`:200` |
| `audiences` 是 ANY 语义 | `crates/aisix-proxy/src/jwt.rs:1863` |
| Higress `keep_token` 默认 true | `jwt-auth/config/config.go:25`、`config/parser.go:131`、`handler/extractor.go:69` |
| Higress 不校 `aud` | `jwt-auth/handler/verify.go`（源码已核，运行时未实测） |

（aisix 侧行号基于 `api7/aisix` v1.11.0；Higress 侧基于 `alibaba/higress` v2.0.0。）
