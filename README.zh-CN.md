# pi-company-consent

Pi 扩展：默认使用个人通道，只有显式授权才使用公司模型；私人会话可用 `/ask-company` 单次调用公司模型。

## 安装

```bash
pi install git:github.com/zhaochunqi/pi-company-consent
```

需要 Magpie 中两个路由组：

- `group/personal`：只包含个人 provider。
- `group/company-first`：公司模型优先，个人通道兜底。推荐配置：

```bash
magpie group add company-first \
  models=api-local/local-deepseek-flash,group/personal \
  routing=order
magpie pi group/personal
```

## 会话通道

```bash
pi                              # 交互式新会话先询问，默认 PERSONAL
pi --personal                   # 不询问，纯个人通道（rex-dispatch 默认）
pi --company                    # 公司优先，个人兜底
pi --company-research=web       # 公司模型 + 仅网页搜索/抓取工具
pi --company-research=local     # 再加当前目录内只读文件工具
```

规则：

- 最新通道标记生效；参数不能升级未知或已有历史，但 `/company` 在存在对话时会先确认再升级。
- resume、reload、fork 和非交互续跑沿用已记录的通道标记，不再重新询问；显式 `--personal` 仍可覆盖。没有标记的已有历史只在交互式 TUI 询问一次，非交互默认 PERSONAL。
- `/private` 降级为个人并恢复原始工具集；`/company` 可再次升级。
- 个人通道下 `/model` 和 Ctrl+P 不能切到 `group/company-first`；公司通道可以自由切回 `group/personal`，再切回 `group/company-first`。
- footer 显示 `PERSONAL` / `COMPANY`，不改写用户会话名；遗留的纯标记名称会被清除。

调研限制：

- `web` 只允许 `mcp__parallel_search__web_search` 和 `mcp__parallel_search__web_fetch`。
- `local` 增加 `read`、`grep`、`find`、`ls`，只能读取当前工作目录真实路径内的文件。
- shell、codemode、写入和符号链接逃逸都会被阻止；首次请求前若工具不可用，自动降级为个人通道。

## 单次公司提问

任意会话内输入：

```text
/ask-company 解释一下 Rust 的生命周期
```

只用 `group/company-first` 发送你输入的这条问题，不带会话历史、启动上下文、工作目录、技能或工具。答案作为本地自定义消息保存到当前会话，不触发新一轮对话，也不改变会话通道；用量记为 `ask-company`。公司模型不可用时仍按路由组的个人兜底执行。

扩展无法判断问题文本是否包含私人内容；主动粘贴私人内容即视为授权发送。

## 测试

```bash
node --test company-consent.test.ts
```

测试使用 mock Pi API，不调用模型或网络。
