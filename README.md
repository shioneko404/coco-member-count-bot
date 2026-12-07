# 🟢 澤渡可可（人數看板機器人）

> 粉絲自製，與《魔法少女ノ魔女裁判》官方無關；角色圖片版權屬於原作，這裡不附頭像。其他魔女在 [witch-bots](https://github.com/shioneko404/witch-bots)。

把伺服器的人數掛在頻道列表最上面，大家一眼就看得到。在線人數破紀錄時，可可會到指定頻道慶祝（一天最多一次）。

## 怎麼運作

- 看板是一個**不能進去的語音頻道**，名稱就是人數，每 10 分鐘更新一次。
- Discord 規定同一個頻道 10 分鐘內最多改名 2 次，所以更新間隔不要設低於 10 分鐘；可可也有內建防撞機制。

## 指令

| 指令 | 誰能用 | 說明 |
|---|---|---|
| `/coco-board create 類型 [頻道]` | 管理伺服器 | 開一個看板。類型：可可直播觀眾（線上人數）、語音中人數、總觀眾（成員總數） |
| `/coco-board remove 類型` | 管理伺服器 | 收掉看板 |
| `/coco-board list` | 管理伺服器 | 查看目前的看板和最高紀錄 |
| `/coco-board record-channel [頻道]` | 管理伺服器 | 破紀錄時在哪慶祝（不填就不慶祝） |

## 架設

照 [共通架設教學](https://github.com/shioneko404/witch-bots#共通架設教學nodejs-的機器人) 做，這隻要注意：

- **特權 Intent**：不用開。
  「線上人數」用的是 Discord 直接提供的大約人數，所以不需要 Presence Intent。
- **邀請權限數字**：`269503504`（管理頻道、管理身分組、看頻道、發訊息、連線）
- `.env` 填 `DISCORD_TOKEN`、`CLIENT_ID`。

## 調整格式和台詞

都在 `config.json`：

- `updateIntervalMinutes`：幾分鐘更新一次（最少 10）。
- `boards`：每種看板的名稱格式，`{count}` 會換成人數。
- `createdLines`、`removedLines`、`recordLines`：開看板、收看板、破紀錄時的台詞。

各伺服器的看板和最高紀錄存在 `guildConfig.json`。

## 授權

MIT
