# ButaiDCBot 系統架構文件 (Project Architecture)

本文件詳細闡述 ButaiDCBot 的系統架構設計哲學、三層式架構映射、邊緣化資料庫、高防禦性全域異常控制、自治控制器事件流，以及關鍵的技術機制（快取合併與分散式鎖）。

---

## 1. 三層式架構與 Discord Bot 映射

本系統嚴格遵循三層式軟體工程架構，各層職責清晰對稱，邊界明確：

1. **表現層 (Presentation Layer - Controllers & Commands)**
   * **成員**：`interactionController`、`messageController`、`guildMemberUpdateController`、`threadCreateController`、`threadUpdateController`、`guildMemberAddController`、`pingCommand`、`helpCommand`、`roleCommand`、`timeoutCommand`、`forumPollCommand`、`welcomeCommand`、`ticketCommand`、`backToTopCommand`、`electionCommand`、`electionStartCommand`、`electionFileCommand` 等。
   * **職責**：事件接收自治、請求路由分發、解析 Discord 互動與按鈕 (`isButton`) 上下文、組裝與渲染多媒體 UI (Embeds, Buttons, Components)。
2. **業務邏輯層 (Business Logic Layer - Services)**
   * **成員**：`pingService`、`helpService`、`roleService`、`timeoutService`、`cacheService`、`lockService`、`forumPollService`、`welcomeService`、`ticketService`、`threadService`、`pollService`、`electionService`。
   * **職責**：商業邏輯運算、幫助說明反射與 10 行分頁計算、快取生命週期 (TTL/Promise Collapsing)、分散式鎖原子互斥控制、論壇貼文自動投票與 DM/頻道分流排程、新成員歡迎與 3 天按鈕清理、工單私人子區與結案歸檔、訊息回頂百分比定位、選舉自動化排程與開票抽籤。
3. **資料存取層 (Data Access Layer - Repositories)**
   * **成員**：`webhookRepository`、`cacheRepository`、`threadRepository`、`forumPollRepository`、`welcomeRepository`、`ticketRepository`、`discordRepository`、`electionRepository`。
   * **職責**：底層持久化讀寫 (Supabase/PostgreSQL/Redis) 與外部 Discord Rest API 請求封裝（含全服成員快取與防擊穿保護）。

---

## 2. 邊緣化資料庫與自動初始化

* **低頻與輕量儲存**：本專案不儲存任何 Discord 伺服器成員身分或使用者敏感資料。DB 在本專案中屬於「輔助角色」，僅儲存少數業務記錄、伺服器配置、全域快取 (`caches`) 與防並發的分散式鎖 (`distributed_locks`)。
* **零手動自動建表 (dbInit)**：
  機器人啟動時會自動讀取並順序執行 `database/schemas/` 目錄下的獨立 DDL SQL 檔案。完成偵測與表結構建立後自動關閉 TCP 連線，實現完全自動化。
* **無狀態連線池 (Connection Pooling)**：
  對 PostgreSQL 採用無狀態連線池調度，並開啟 SSL 連線，在 Docker 容器內強制解析 IPv4 DNS 優先以防止 IPv6 路由中斷。

---

## 3. 高速全域快取 (Redis Cache & Promise Collapsing)

快取系統實作於 `CacheService` 與 `CacheRepository` 中，旨在減少外部 API 請求與 Supabase DB 存取次數並提升反應速度：

* **Redis 記憶體快取 (Key-Value & TTL)**：採用 Redis `ioredis` 連線，將資料序列化 JSON 儲存，並利用 Redis 原生 `EXPIRE` / `SET EX` 實現 Sub-millisecond 讀取與自動過期清理。同時維護類別 (Category) 索引 Set 實現極速批次刪除。
* **Key 集中管理中心 (`RedisKeys`)**：
  全系統所有快取 Key 均統一於 `src/utils/redisKeys.ts` 之 `RedisKeys.Cache` 工廠宣告，嚴禁硬編碼字串。

---

## 4. Redis 原子分散式鎖與防連點 (Distributed Lock)

為了防範 Discord 使用者對互動元件（按鈕、選單）進行惡意「連點」、快速狂按或並發請求導致的 Race Condition，系統採用基於 Redis 的原子分散式鎖：

* **Key 集中管理中心 (`RedisKeys`)**：
  全系統所有分散式鎖 Key 均統一於 `src/utils/redisKeys.ts` 之 `RedisKeys.Lock` 工廠宣告（底層自動帶入 `lock:` 前綴）。
* **Redis 原子鎖 (`SET key value NX PX ttl`)**：利用 Redis 原生的原子 `SET ... NX PX` 指令。多個請求併發時，僅會有一個請求成功寫入並取得鎖，其餘請求直接失敗退避。
* **Lua 腳本安全解鎖**：解鎖時比對 key 內的唯一標記值 (`lockValue`)，僅解鎖屬於該請求的鎖，防止因超時誤解鎖其他請求的新鎖。
* **防點擊生命週期 (runWithLock)**：
  業務層核心以閉包實作，進入自動寫入鎖、執行完畢在 `finally` 區塊自動刪除鎖。未獲取鎖的並發請求會直接拋出 `429 AppError` 進行安全退避。
* **原生 TTL 自動死鎖防護**：由 Redis 記憶體引擎原生的 TTL 自動釋放過期鎖，無需定時執行掃描任務。

---

## 5. 全域非同步 Handler 裝飾器 (`discordEventHandler`)

為了解決 Node.js 非同步事件監聽中錯誤難以被頂層捕獲的問題，並消除控制器中重複贅餘的 `try-catch` 代碼，系統引進了 `discordEventHandler` 高階裝飾器：

* **自動上下文裝配**：當事件出錯時，裝飾器會自動偵測首個參數的物件型別，從中解析出觸發者 `userId`、`guildId` 以及呼叫的 `commandName`。
* **統一系統警報**：自動抓取 Active Span 的 OpenTelemetry Trace ID，非同步向 Discord Webhook 警報通道發送錯誤 Embed 日誌（非 `AppError` 錯誤）。
* **UI 失敗自動反饋**：若出錯的事件支持回覆，會全自動呼叫 `.reply` 或 `.followUp` 向用戶回饋 `AppError.message` 或預設的「系統發生未知錯誤」安全提示，大幅改善 UX。
* **條件式 OTel 追蹤與 Trace ID 綁定/注入規則**：
  * **指令生命週期**：僅 `InteractionCreate` (指令事件) 執行時會全自動建立 Root Span 並進行 Context 傳播。指令流程中觸發的所有資料庫 (pg) 查詢與手動日誌將共享並自動綁定完全相同的一個 `trace_id`。
  * **高頻普通事件 (如 MessageCreate)**：為了進行性能保護並避免在 Axiom 產生海量無用日誌與費用，普通發言事件預設不建立 OTel Span。若未來有其他特定事件分支需要進行鏈結追蹤，必須在控制器或業務層內部**手動建立 Span/手動進行上下文注入**，或者在未處理異常拋出時，由裝飾器臨時生成短效 Span 以取得隨機 Trace ID 進行警報鏈綁定。

---

## 6. 排程任務系統 (Scheduled Tasks)

排程任務用於定時清理快取、清理過期鎖、定時招呼或巡檢。

* **低耦合調度**：排程調度中心 `src/utils/scheduler.ts` 僅負責 Cron 表達式管理與定時驅動，不包含任何業務邏輯，必須直接委派給業務層 `Service` 執行。

---

## 7. 未來事件監聽擴充指南 (Event Extension Guide)

本專案將 Discord 事件監聽劃入表現層 (Presentation Layer)，並採取「控制器自治」與「全域錯誤裝飾器 (`discordEventHandler`)」設計。未來若因新需求（如人員進出、討論串建立、身分組變更）需要引入更多常駐 Discord 事件監聽，必須嚴格遵守以下三步擴充規範：

### 第一步：補全 Gateway Intents 權限
編輯 `src/bot.ts` 中的 `Client` 宣告，在 `intents` 陣列中新增對應事件的權限：
* **人員進出事件** (`Events.GuildMemberAdd` / `Remove`)：需要 **`GatewayIntentBits.GuildMembers`** (特權 Intent，需在網頁後台手動開啟)。
* **討論串/身分組變更**：需要 **`GatewayIntentBits.Guilds`**。

### 第二步：在 `src/controllers/` 下建立專屬事件控制器
建立一個自治的事件控制器（如 `memberController.ts`），暴露 `setup` 初始化掛載函數。
**開發規範**：
1. **必須**使用 `discordEventHandler('事件名稱', async (參數) => { ... })` 裝飾器包裹回調函數。
2. **禁止**在控制器中重複編寫 `try-catch` 機制，所有未預期異常應直接向外拋出，由 `discordEventHandler` 自動捕獲並發送 Webhook 警報，同時對支援的交互進行失敗反饋。
3. 具體業務邏輯**嚴禁寫在控制器中**，必須引進三層架構委派給 `Service` 處理。

* **範例 (以人員加入 `GuildMemberAdd` 為例)**：
  新建 `src/controllers/memberController.ts`：
  ```typescript
  import { Client, Events, GuildMember } from 'discord.js';
  import { discordEventHandler } from '../utils/discordEventHandler';
  import { authService } from '../services/authService'; // 假設的業務 Service

  /**
   * 處理成員新加入邏輯 (業務邏輯，直接拋出錯誤，無需 try-catch)
   */
  export async function handleMemberAdd(member: GuildMember): Promise<void> {
    console.log(`[MemberController] 👤 新成員加入: ${member.user.tag}`);
    
    // 委派至業務層 (BLL) 進行資料庫記錄或身分組指派
    await authService.setupNewMember(member.id);
  }

  /**
   * 註冊監聽自治 setup
   */
  export const setupMemberController = (client: Client) => {
    client.on(
      Events.GuildMemberAdd,
      discordEventHandler('GuildMemberAdd', async (member) => {
        await handleMemberAdd(member);
      })
    );
  };
  ```

### 第三步：在 `bot.ts` 中一鍵掛載 Controller
編輯 `src/bot.ts` 啟動入口，引入我們剛才實作的 `setup` 函數，傳入 client 實例完成自治事件掛載：
```typescript
import { setupInteractionController } from './controllers/interactionController';
import { setupMessageController } from './controllers/messageController';
import { setupMemberController } from './controllers/memberController'; // 💡 引入新控制器

// 註冊常駐監聽控制器自治 setup
setupInteractionController(client);
setupMessageController(client);
setupGuildMemberUpdateController(client);
setupThreadCreateController(client); // 掛載論壇討論串建立監聽
setupGuildMemberAddController(client); // 掛載新成員加入歡迎監聽
```

---

## 附錄 A：機器人完整初始化與 Help 動態選項部署生命週期 (Bot Initialization Lifecycle)

本附錄詳細記錄機器人啟動時的四階段生命週期，以及零循環依賴下的 `/help` 指令 Choice 選項動態注入與部署流程：

```mermaid
flowchart TD
    subgraph Phase1["階段一：Node.js 模組靜態載入期 (Module Import Phase)"]
        A1[1. 啟動 bot.ts & 載入 dotenv.config] --> A2[2. 載入 commands.ts 與所有 Command 控制器]
        A2 --> A3["3. helpCommand.ts 單純實體化 SlashCommandBuilder<br/>(💡 100% 純潔宣告，不掃描全系統，零循環依賴)"]
    end

    subgraph Phase2["階段二：Client 建立與事件掛載期 (Event Listener Setup Phase)"]
        B1[4. 實體化 Discord Client] --> B2[5. 一鍵自治掛載 Event Controllers]
        B2 --> B3["• setupInteractionController (處理 Slash 指令)<br/>• setupButtonController (處理按鈕 prefix 路由)<br/>• setupMessageController (處理訊息)<br/>• setupGuildMemberUpdateController (處理成員異動)"]
    end

    subgraph Phase3["階段三：Gateway 登入與 Ready 事件觸發期 (ClientReady & Command Deployment)"]
        C1["6. client.login(TOKEN) 進行 Gateway WebSocket 連線"] --> C2["7. 觸發 Events.ClientReady 事件<br/>執行 handleBotInit()"]
        
        C2 --> C3["8. 進入 syncSlashCommands() 準備部署指令"]
        
        C3 --> C4["動態 Choices 注入<br/>呼叫 helpService.injectCategoryChoices(helpCommand)<br/>(此時 commandsList 已 100% 準備好，安全掃描大類並注入 Choices)"]
        
        C4 --> C5["9. 打包 command.data.toJSON() 送往 Discord REST API 部署"]
        
        C5 --> C6["10. initializeDatabase() 自動資料庫建表與遷移"]
        C6 --> C7["11. 啟動健康檢查 HTTP Server (Port 5000)"]
        C7 --> C8["12. initSchedulers() 啟動 Cron 排程任務系統"]
    end

    subgraph Phase4["階段四：線上長續航運行期 (Runtime Execution Phase)"]
        D1["使用者在 Discord 輸入 /help"] --> D2["interactionController 接收<br/>分發給 helpCommand.execute()"]
        D2 --> D3["helpService 生成 Embed 與按鈕<br/>回應隱密訊息 (ephemeral: true)"]
        
        D4["使用者點擊 [上一頁/下一頁] 或 [大類按鈕]"] --> D5["buttonController 接收 (isButton)<br/>解析 CustomId Prefix ('help')"]
        D5 --> D6["分發給 helpService.handleButtonInteraction()<br/>驗證用戶 ID 隨後執行 interaction.update()"]
    end

    Phase1 --> Phase2
    Phase2 --> Phase3
    Phase3 --> Phase4
```

## 8. 自動化功能模組 (Automated Modules)

### A. 論壇發帖自動投票與通知模組 (/forum_poll)
* **指令**：`/forum_poll forum:論壇頻道 action:on/off [mode:私信/頻道通知/無] [role:指定身分組] [notify_channel:文字頻道]` (僅限管理者/技術公務員)
* **流程**：
  1. 監聽 `Events.ThreadCreate`，當指定論壇頻道建立新貼文時觸發。
  2. 於新討論串內自動發起投票（內容與時限與 `/poll` 一致：48小時、支持/反對/棄權）。
  3. 依據 `mode` 進行通知分流：
     - **Mode 私信 (dm)**：針對指定身分組成員發送私訊，拔除 ping 按鈕；為防止觸發 Discord 濫發私信風控，嚴格實施流控限制（第一批立即發送最多 20 人，超過 20 人的剩餘成員推入 Redis 隊列，由排程中心每 5 分鐘發送 20 人）。
     - **Mode 頻道通知 (channel)**：於指定文字頻道發送文字訊息艾特指定身分組，並發送附帶帖子連結的 Embed 卡片。
     - **Mode 無 (none)**：不進行任何通知，僅在貼文內發起投票。
  4. 當 `action: on` 時覆蓋先前設定，`action: off` 時完全關閉該論壇頻道的自動功能。

### B. 新成員加入自動歡迎模組 (/welcome)
* **指令**：`/welcome action:on/off [channel:文字頻道] [context:歡迎詞]` (僅限管理者/技術公務員)
* **流程**：
  1. 支援 `action: on/off`：`action: on` 覆蓋並啟用歡迎設定，`action: off` 完全停用歡迎功能。
  2. 監聽 `Events.GuildMemberAdd`，新成員加入時於指定文字頻道發送歡迎卡片並直接 @ 該成員。
  3. 附帶「打個招呼」按鈕（限制每人僅能打招呼一次），其他成員點擊後機器人將以文字訊息公開發布打招呼內容。
  4. 歡迎按鈕設定 3 天有效時限，透過 Redis Sorted Set 排程紀錄，由排程中心每 10 分鐘自動清理超過 3 天的按鈕組件（僅自刪按鈕，保留歡迎卡片與文字）。

### C. 客服工單系統模組 (/ticket channel)
* **指令**：`/ticket channel channel:文字頻道 action:on/off [roll:身分組] [roll_2 ~ roll_5]` (僅限管理者/技術公務員)
* **流程**：
  1. 支援 `action: on/off`：`action: on` 覆蓋並部署工單申請面板，`action: off` 完全停用該頻道的工單功能。
  2. 於指定文字頻道部署工單申請面板（標題：「建立工单」，內容：「有任何需求，意见，投诉，询问都可以在这里申请」，按鈕：「申请」）。
  3. 使用者點擊「申请」按鈕時，透過分散式鎖防止連點並檢核雙重限制：
     - **單一未關閉限制**：每位使用者同時僅能擁有一筆進行中的工單，若尚有未關閉工單則拒絕重複申請。
     - **關閉後 3 天冷卻**：工單關閉後將進入 3 天申請冷卻期，冷卻期內禁止重新開票。
  4. 檢核通過後自動建立專屬私人子區 (Private Thread)，於子區內提及開票人與指定身分組，並寫入 Redis Sorted Set 排程（7 天到期）。
  5. 進入子區後，僅有指定身分組人員或管理者有權限點擊「關閉工單」按鈕，執行將開票人移出子區、發送結案記錄、寫入 3 天冷卻並歸檔鎖定子區。
  6. 排程中心每 10 分鐘巡檢逾期工單，若工單超過 7 天未關閉則由系統自動結案、移出開票人、歸檔鎖定並觸發 3 天冷卻。

### D. 訊息回頂定位模組 (/back_to_top)
* **指令**：`/back_to_top [progress:百分比] [target_channel:目標頻道/貼文/子區]` (原 `/threads top` 升級改名)
* **流程**：
  1. 支援在文字頻道、貼文或子區內使用，未填寫 `target_channel` 則預設為當前頻道。
  2. 支援 `progress` 百分比參數（例如 50、50%，範圍 1-100%，預設 100%）。
  3. 當進度為 100% 時，精確定位該頻道或貼文的第一則開頭訊息 (Starter Message / Earliest Message)。
  4. 當進度為 1-99% 時，採用 Discord Snowflake 時間軸插值定位法，以 O(1) 效率直接查詢該百分比位置最接近的歷史訊息跳轉連結。

### E. 選舉自動化系統模組 (/election, /election_start, /election_file)
* **指令**：
  - `/election` (僅管理員)：建立、單獨覆蓋或清除單一選舉配置（支援 `election_tag` 區分同論壇多場選舉與東八區時程）。
  - `/election_start` (僅 `manage_role` 或管理員)：透過 Button + Modal + RoleSelectMenu 四步驟精靈發起或終止選舉項目。
  - `/election_file` (僅 `manage_role` 或管理員)：設定選舉結束 5 分鐘後自動歸檔記錄的論壇頻道。
* **流程**：
  1. 登記開始時自動將論壇頻道狀態字樣更新為 `【登记中】`，於公告頻道發起公告並建立鎖定的論壇公告帖。
  2. 監聽 `Events.ThreadCreate` 與 `Events.ThreadUpdate`，命中 `election_tag` 後自動登記候選人編號並提供單次「撤销登记」按鈕；若未選標籤則於首則評論提醒，補上標籤 1 秒後自動登記。
  3. 投票開始時將頻道狀態更新為 `【投票中】`，發送投票公告並建立鎖定的匿名投票所（支援 1~12 票多選、改票與「无」撤票）。
  4. 投票結束時解除鎖定、頻道狀態更新為 `【已结束】`、自動計算 10 格進度條並刷新結果；若遇平票則觸發全員同意抽籤流程，結算 15 秒後發布結果並替換 `election_role` 成員，5 分鐘後歸檔至 `/election_file` 論壇。
