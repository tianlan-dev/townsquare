# 钟楼谜团魔典

这是一个非官方的线上工具，用来辅助在语音软件中体验染·钟楼谜团。
这个工具可以帮助说书人和玩家有创建房间、记录进程、投票等，有更好的游戏体验。

## 运行

首次运行先安装依赖：

```bash
npm install
```

本地启动配置放在两个 Git 忽略的环境文件里：

- `.env.production.local`: production Docker 启动配置。
- `.env.development.local`: local development 启动配置。

两个文件都需要定义 `APP_HOST` 和 `APP_PORT`。

### Production in Docker

先创建本地 production 环境文件。这个文件会被 Git 忽略：

```bash
cat > .env.production.local <<'EOF'
APP_HOST=0.0.0.0
APP_PORT=<production-port>
EOF
```

然后用 Docker 构建并启动 production container：

```bash
./production-docker.sh
```

镜像基于 `node:22-bookworm-slim`（两阶段构建）。容器以 `node` 用户运行，使用只读根文件系统、
`--tmpfs /tmp`、`--cap-drop ALL`、`--security-opt no-new-privileges:true`，并限制
`--memory 512m`、`--cpus 1`、`--pids-limit 128`；端口只绑定 `127.0.0.1`，唯一可写的挂载是
`local-data/`。

### Local Development

先创建本地 development 环境文件。这个文件会被 Git 忽略：

```bash
cat > .env.development.local <<'EOF'
APP_HOST=0.0.0.0
APP_PORT=<local-dev-port>
EOF
```

```bash
./development-server.sh
```

development 启动脚本会读取 `.env.development.local`，停止占用同一端口的旧进程，执行 `npm run build`，然后在后台启动本地服务端。具体监听地址和端口由本地环境文件提供。

本地服务端提供页面、静态资源、头像上传、房间 WebSocket 和大厅 WebSocket。

玩家上传的头像会保存到本机 `local-data/avatars`，该目录不会提交到仓库。`public/avatars` 只用于内置默认头像。

### 服务端安全限制

以下默认值都可以用同名环境变量覆盖（写在 `.env.production.local` 中）：

| 环境变量 | 默认值 | 作用 |
| --- | --- | --- |
| `WS_MAX_PAYLOAD_BYTES` | 512 KB | 房间 WebSocket 单条消息上限，超限直接断开 |
| `LOBBY_MAX_PAYLOAD_BYTES` | 16 KB | 大厅 WebSocket 单条消息上限，超限直接断开 |
| `INVALID_MESSAGE_LIMIT` | 5 | 单个连接发送无法解析的消息达到该次数即断开 |
| `MAX_AVATAR_BYTES` | 256 KB | 单个头像文件上限 |
| `MAX_AVATAR_DIR_BYTES` | 200 MB | `local-data/avatars` 总配额，超出后拒绝新上传 |
| `LOG_MAX_BYTES` | 5 MB | 访问日志单文件上限，超过后轮转 |
| `LOG_KEEP_FILES` | 3 | 访问日志保留的旧文件数（`.1` 到 `.3`） |
| `WS_HEARTBEAT_INTERVAL_MS` | 25 秒 | WebSocket 协议层 `ping/pong` 探活周期 |
| `PLAYER_HEARTBEAT_TTL_MS` | 8 小时 | 玩家与活跃房间无心跳保留时长（适配中场休息） |
| `EMPTY_ROOM_TTL_MS` | 30 分钟 | 无人加入且说书人离线的空房自动清理时长 |

其他行为：

- 每条消息先计入限流再解析 JSON；连续 3 次被限流的连接会被断开。
- 头像必须是 webp、png 或 jpeg，服务端按文件头校验真实格式；每个玩家只保留一个头像文件。
  说书人只能删除自己房间内玩家的头像。
- 服务端会清洗玩家消息：代词最多 40 个字符，投票只接受布尔值或 0–99 的票数，
  `joinCheck`、`passwordCheck`、`usingRole` 只转发白名单字段，座位号限制在 0–30。
- 头像地址只接受本站资源：头像文件名（可带 `?v=`）、`/avatars/...`、
  `/scripts/assets/<剧本>/<sha256>.<ext>` 和较短的位图 data URL；外部网址和 `//` 开头的地址会被清空。
- 房间是否需要密码只在建房时确定，密码用定长比较校验。
- 访问日志写在 `local-data/logs/`，按大小轮转。
- HTTP 响应带 `X-Content-Type-Options: nosniff`、`X-Frame-Options: SAMEORIGIN`、
  `Content-Security-Policy: frame-ancestors 'self'` 和 `Referrer-Policy: strict-origin-when-cross-origin`，
  不再返回 `X-Powered-By`。

## Package scripts

```bash
npm run build
npm run start
npm run postbuild
```

- `npm run build`: 构建前端到 `dist/`。构建完成后 npm 会自动触发 `npm run postbuild`。
- `npm run postbuild`: `npm run build` 完成后由 npm 自动触发，执行 `generate-sitemap.js` 生成站点地图。不需要手动运行。
- `npm run start`: 启动 `server/local-server.js`。需要通过环境变量提供 `APP_PORT`，可选提供 `APP_HOST`。

## Startup scripts

- `./production-docker.sh [start|stop|restart]`: 读取 `.env.production.local`，构建 Docker image，并替换同名 production container。
- `./development-server.sh [start|stop|restart]`: 读取 `.env.development.local`，停止占用 development 端口的旧进程，执行 `npm run build`，然后在后台运行 `npm run start`。

脚本日志写入 `.server-logs/`，该目录不会提交到 Git。

## 特点

- 免费的城镇广场/魔典！
- 支持自定义JSON！可以上传本地 JSON 文件、从剪切板粘贴，或加载本地/互联网 JSON URL。
- 实时共享的魔典，可供玩家投票使用！
- 夜间行动顺序和提醒可以帮助说书人和玩家。
- 支持所有自定义原创角色和剧本。

### 自定义剧本支持

任何符合剧本格式的JSON剧本文件都被支持，可以上传完整JSON文件、从剪切板粘贴，或加载本地/互联网 JSON URL。URL 可以是当前服务的相对路径，例如 `/scripts/your-script.json`，也可以是允许浏览器跨域读取的 `https://...` 地址。如果你想继续自定义剧本，可以加入以下`"_meta"`对象对剧本整体做出调整。

```json
[
  {
    "id": "_meta",
    "name": "无上愉悦",
    "author": "作者",
    "logo": "/scripts/assets/community-wu-shang-yu-yue-xxxxxxxx/<sha256>.png",
    "background": "/scripts/assets/community-wu-shang-yu-yue-xxxxxxxx/<sha256>.jpg",
    "playerAvatars": {
      "male": "/scripts/assets/community-wu-shang-yu-yue-xxxxxxxx/<sha256>.png",
      "female": "/scripts/assets/community-wu-shang-yu-yue-xxxxxxxx/<sha256>.png"
    },
    "phaseBackgrounds": {
      "night": "/scripts/assets/community-wu-shang-yu-yue-xxxxxxxx/<sha256>.jpg",
      "dawn": "/scripts/assets/community-wu-shang-yu-yue-xxxxxxxx/<sha256>.jpg",
      "day": "/scripts/assets/community-wu-shang-yu-yue-xxxxxxxx/<sha256>.jpg",
      "dusk": "/scripts/assets/community-wu-shang-yu-yue-xxxxxxxx/<sha256>.jpg"
    },
    "firstNight": ["dusk","minioninfo","demoninfo","marionette","poisoner","amnesiac","dawn"],
    "otherNight": ["dusk","dawn"],
    "bootlegger": ["私货商人1", "私货商人2"]
  }
]
```

仓库内置的自定义剧本资源统一存放在
`public/scripts/assets/<剧本文件名（不含 .json）>/`。角色图标、剧本 Logo、
玩家男女头像、通用背景和昼夜阶段背景均使用文件内容的完整小写 SHA-256
作为文件名，并保留小写扩展名，例如
`90e1007574150f4a9b6fcb0e1e38050d8d1ef65b4acfdba93512609d463a8232.png`。
资源文件名不使用 `logo-`、`player-avatar-` 或 `background-` 等语义前缀；
资源用途由 JSON 中的 `image`、`logo`、`background`、`playerAvatars` 和
`phaseBackgrounds` 字段确定。

背景按以下优先级显示：如果 `phaseBackgrounds` 同时提供 `night`、`dawn`、
`day` 和 `dusk`，使用这四张阶段背景；否则，如果提供 `background`，四个阶段
均使用该单张剧本背景；两者都不满足时，使用 App 内置的四张默认背景。只提供
部分 `phaseBackgrounds` 不会覆盖单张剧本背景或 App 默认背景。

这些设置可以让剧本的主题更加明确，使用更方便。
- `"firstNight"`、`"otherNight`和`"bootlegger"`是剧本工具常用关键词。
- 包含`"firstNight"`会改写魔典内置角色的首夜行动顺序。
- 包含`"otherNight`会改写魔典内置角色的除首夜外其他夜的行动顺序。
- 其中`"dusk"`、`"dawn"`、`"minioninfo"`和`"demoninfo"`为魔典内置的关键词，请避免和角色`"id"`重复。
- `"firstNight"`和`"otherNight`必须正确包括所有当晚行动的角色才能正常生效，如需修改请在使用前核对夜间顺序表。

### 原创角色支持

自制的原创角色也可以被导入魔典，以下是一个完整的例子。

```json
[
  {
    "id": "balloonist",
    "firstNightReminder": "每个夜晚，唤醒气球驾驶员，并指向一名玩家（存活或死亡皆可），并将“得知”提示标记放置在对应的那名玩家的角色标记旁，以确保不会让气球驾驶员得知与上一晚同一角色类型的玩家。",
    "otherNightReminder": "每个夜晚，唤醒气球驾驶员，并指向一名玩家（存活或死亡皆可），并将“得知”提示标记放置在对应的那名玩家的角色标记旁，以确保不会让气球驾驶员得知与上一晚同一角色类型的玩家。",
    "reminders": ["得知"],
    "remindersGlobal": [],
    "setup": true,
    "name": "气球驾驶员",
    "team": "townsfolk",
    "ability": "每个夜晚，你会得知一名与上个夜晚得知的玩家角色类型不同的玩家。[+0~1外来者]",
    "firstNight": 72,
    "otherNight": 111
  },
  { 
    "id": "investigator" 
  },
  { 
    "id": "imp" 
  }
]
```

这段 JSON 定义包含了一个自定义角色“气球驾驶员”（Acrobat），以及两个基础游戏角色“调查员”（Investigator）和“小恶魔”（Imp）。
对于基础游戏角色，只需提供 ID 即可，这与你在剧本工具中获得的内容类似。

**必要属性：** `id`, `name`, `team`, `ability`

- **id**: 该角色的内部 ID，不含空格或特殊字符（仅英文和数字）。<br>
  _注意_：该 ID 必须是唯一的，不能与现有角色的 ID 重复，否则自定义角色将被现有角色覆盖！
- **image**: 角色标记图标的 PNG 链接（应具有透明背景！）。<br>
  _注意_：只有在“魔典”菜单中开启自定义图像后，这些图像才会显示！
- **edition**: 该角色的版本 ID。可以留空或填写 "custom"。
- **firstNight** / **otherNight**: 该角色在首夜 / 其他夜晚与其他角色相比的行动顺序。<br>
  _注意_：必须为正数或零，零表示“不在夜晚行动”。
- **firstNightReminder** / **otherNightReminder**: 首夜 / 其他夜晚的提示文本。
- **reminders**: 提示标记，如果没有，应为空数组 `[]`。
- **remindersGlobal**: 全局提示标记，无论该角色是否分配给玩家，这些标记始终可用。
- **setup**: 该标记是否影响设置（橙色叶子图标），例如“酒鬼”或“男爵”。
- **name**: 该角色的显示名称。
- **team**: 角色所属阵营，必须是以下之一：`townsfolk`（村民）、`outsider`（外来者）、`minion`（爪牙）、`demon`（恶魔）、`traveler`或`traveller`（旅行者）、 `fabled`（传奇角色）、`loric`（奇遇角色）。<br>
  _注意_：如果你创建了一个自定义的“传奇角色”（Fabled）或“奇遇角色”(Loric)，它将在加载自定义剧本时自动添加到游戏中。
- **isDisguised**（可选，布尔值）：标记该角色是否属于“认知覆盖角色”（例如酒鬼、疯子、提线木偶、悟道者等，玩家拿到角色时以为自己是其他角色或阵营）。当带有 `"isDisguised": true` 的角色仍直接放在玩家座位圆圈上时，说书人执行「发送角色」「发送角色类型」或「发送阵营信息」会收到二次确认提醒。
- **ability**: 该角色的显示能力文本。
- **jinxes**: 自定义角色与其他角色的相克，会在角色技能表中出现，每个id代表跟一个角色的相克。具体如下：
```json
"jinxes":[{"id":"example1_id","reason":"相克1。", "id":"example2_id", "reason":"相克2。"}]
```

本项目及其网站免费提供，不以任何方式隶属于 The Pandemonium Institute。
