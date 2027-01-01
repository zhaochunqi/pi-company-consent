# pi-company-consent

Pi 扩展：默认使用个人通道，只有显式授权才使用公司模型；私人会话可用 `/ask-company` 单次调用公司模型。

## 安装

```bash
pi install git:github.com/zhaochunqi/pi-company-consent
```

需要 Magpie 中两个路由组（或用配置指向你自己的模型 id）：

- `group/personal`：只包含个人 provider。
- `group/company-first`：公司模型优先，个人通道兜底。推荐配置：

```bash
magpie group add company-first \
  models=api-local/local-deepseek-flash,group/personal \
  routing=order
magpie pi group/personal
```

## 配置

扩展读取可选的 JSON 配置：优先 `PI_COMPANY_CONSENT_CONFIG`，否则 `<agent-dir>/company-consent.json`（`<agent-dir>` 是 `PI_CODING_AGENT_DIR` 或 `~/.pi/agent`）。缺失的字段保留默认值：

```json
{
  "provider": "magpie",
  "personalModel": "group/personal",
  "companyModel": "group/company-first",
  "companyMatch": ["group/company-first", "group/company", "api-local/*"]
}
```

- `provider`：Pi 里承载路由组模型的 provider id。
- `personalModel` / `companyModel`：两个通道的默认模型 id。
- `companyMatch`：匹配公司侧模型的 glob 模式（对 `provider` 下的模型 id 匹配，例如 `api-local/*`、`group/company*`）。
- `channelPrompt`（可选）：覆盖注入系统提示的通道文本，形如 `{"personal": "...", "company": "..."}`；缺失或类型错误的字段回退为 `Session channel: PERSONAL` / `Session channel: COMPANY`。

除 `companyMatch` 外上述值即内置默认值；`companyMatch` 默认为 `["group/company-first"]`。

## 会话通道

```bash
pi                              # 交互式新会话先询问，默认 PERSONAL
pi --personal                   # 不询问，纯个人通道
pi --company                    # 公司优先，个人兜底
```

规则：

- 最新通道标记生效；参数不能升级未知或已有历史，但 `/company` 在存在对话时会先确认再升级。
- resume、reload、fork 和非交互续跑沿用已记录的通道标记，不再重新询问；显式 `--personal` 仍可覆盖。没有标记的已有历史只在交互式 TUI 询问一次，非交互默认 PERSONAL。
- `/private` 降级为个人并恢复原始工具集；`/company` 可再次升级。
- `/model` 和 Ctrl+P 手动选择的模型始终生效；通道只决定默认模型和不询问时的许可范围：
  - 公司通道可选任意模型（公司或个人），不改变通道；
  - 个人通道可直接选任意非公司模型；
  - 个人通道选到公司模型（按 `companyMatch`）时询问一次；确认后保留所选模型并把会话标记为 COMPANY，拒绝则退回个人默认模型。非交互会话无法确认，会直接退回。
  - 新会话启动时如果已经带了模型（例如调度器传入的 `pi --model …`），就按这个模型判定：匹配公司侧则 COMPANY，否则 PERSONAL，并保留该模型而不是换成通道默认模型。
- footer 显示 `PERSONAL` / `COMPANY`，不改写用户会话名；遗留的纯标记名称会被清除。

## 系统提示中的通道字段

每次运行前，`before_agent_start` 都会在 `systemPromptOptions.sections` 中设置结构化的 `session-channel` 段，内容只有一行：`Session channel: PERSONAL` 或 `Session channel: COMPANY`（Pi 会包装成 `<session-channel>…</session-channel>`，只增量补丁变化的段）。文本直接读取当前通道状态，因此 `/company`、`/private` 以及确认后的公司模型升级会在下一轮自动生效，无需额外记录。可通过配置里的 `channelPrompt` 覆盖任一通道的文本；扩展不会替换整个系统提示。

## 单次公司提问

任意会话内输入：

```text
/ask-company 解释一下 Rust 的生命周期
```

只用公司模型（`companyModel`）发送你输入的这条问题，不带会话历史、启动上下文、工作目录、技能或工具。答案作为本地自定义消息保存到当前会话，不触发新一轮对话，也不改变会话通道；用量记为 `ask-company`。公司模型不可用时仍按路由组的个人兜底执行。

扩展无法判断问题文本是否包含私人内容；主动粘贴私人内容即视为授权发送。

## 测试

```bash
node --test company-consent.test.ts
```

测试使用 mock Pi API，不调用模型或网络。
