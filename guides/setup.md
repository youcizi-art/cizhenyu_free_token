# Free Token Gateway — 配置说明

## 作用

本机策展型 LLM 网关（默认端口 `20188`）：

1. **商家目录**（静态 `data/providers.json`）：列出常见免费 / 试用 / 廉价 API 入口与注册链接  
2. **我的连接**：你把各家 Key 回填后，网关按策略轮换；遇 429/额度类错误会冷却并切下一家  
3. **接线**：Deploy 启用服务后，临时把 DSH / OpenCode 指向本网关；停止后恢复原配置  

密钥只保存在本工具 `home/config.json`，不会写入 Agent 配置。

- UI：`http://127.0.0.1:20188/`
- OpenAI：`/v1/chat/completions`、`/v1/models`
- Anthropic（DSH）：`/v1/messages`、`/models`

## 步骤

1. 在 Deploy「运营 → 工具箱」安装并**启动** Free Token Gateway。
2. 点**配置**，打开本机配置页（与 CMS/CRM 同款顶级窗口）。
3. **商家目录**：点「去注册」到官网拿免费/试用 Key，再「填入密钥」保存连接。
4. **策略与状态**：默认注入**全部物理模型**到 Agent（`provider/model`）。付费/高级模型可直选，不必走 auto。默认档位 **work**。确认后点「保存策略并重新接线」。
5. **CF AI Gateway** 页（出站通道，不是商家）：只填 Gateway 名并开启。模型/Key 仍只在「我的连接」配一份；work 档经 Gateway 转发，economy 默认直连。可选「同步 Key 到 BYOK」。
   - 若提示 `Authentication error`：当前凭证缺少 **AI Gateway** 权限。请到磁帧鱼「设置 → Cloudflare」用「打开推荐权限 Token 页」或「打开全账号读写 Token 页」**重新生成并粘贴** API Token（须含 AI Gateway Read/Edit/Run；BYOK 另需 Secrets Store）。仅浏览器 OAuth 不够。
6. **重新打开** DSH / OpenCode（接线后请重开窗口刷新模型列表）。
   - 日常可用 **cizhenyu/auto**，或直选 `deepseek/deepseek-chat`、`groq/...` 等物理 id。
   - **项目记忆**页：选择 `object/<项目>` 后点「更新索引」。work 档聊天会自动注入短上下文；已并入本网关，无需另开 project-memory。
   - 也可钉死 **auto-text** / **auto-vision**；视觉池按**单模型**能力过滤。
   - Cloudflare Workers AI：点「一键设置」复用磁帧鱼已登录的 Cloudflare（Account ID + API Token）；未授权时会弹出 Deploy 授权窗。手动填写时 Base URL 须把 `{account_id}` 换成真实 ID，否则该连接不参与路由。
   - 网关不再改写 DSH `.credentials.yaml`；若曾出现 Messages transport failed，先停网关，再重开 DSH 并重新保存官方 DeepSeek Key。
   - 聊天附件：图片 → 视觉；txt/md/csv/json/代码等 → 抽文本；其它类型返回 `unsupported_file`。
   - 生图 API 无上游时返回 `no_image_gen_upstream`（不会用聊天模型假装生图）。
   - **DSH**：接线后仍保留官方 DeepSeek 模型（经网关转发）；停服务后完整恢复 cordis 与官方 Key。首次接线前请先登录过官方 DeepSeek，以便备份 Key。
   - OpenCode：写入 `opencode.json` provider。
6. 用完后在工具箱**停止服务**，Agent 模型配置回退。

## 维护策展目录

编辑工具源码中的 `data/providers.json`（安装/更新后同步到用户副本）。下一期可改为外部信息源或接口；当前刻意保持静态可维护。

## 注意

- 修改端口后需重启网关进程。
- 服务异常退出时，Deploy 下次检测会尝试恢复 Agent 原模型配置。
- 「免费」取决于商家政策，本工具不保证第三方额度。
