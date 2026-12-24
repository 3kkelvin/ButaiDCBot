# ButaiDCBot 🤖

這是一個基於 **TypeScript** 與 **discord.ts** (或 **discord.js**) 架構開發的 Discord 機器人專案。

## 🏗️ 技術棧與設計模式
- **核心語言**：TypeScript (嚴格模式 `strict: true`)
- **Discord 框架**：discord.ts / discordx / discord.js
- **快取與分散式鎖**：Redis (ioredis) — 提供 Sub-millisecond 高速快取與原子鎖 (SET NX PX)
- **資料庫**：Supabase (PostgreSQL) — 本專案中 DB 屬於邊緣輔助角色，不儲存使用者資料
- **架構模式**：嚴格的三層式架構 (Presentation Layer -> Service Layer -> Data Access Layer)
- **主要自動化功能**：
  - `/forum_poll`：論壇發帖自動發起投票（支持/反對/棄權），支援 `action: on/off` 與三種通知模式（私信每 5 分鐘發送 20 人防風控、指定文字頻道艾特發送、無通知）
  - `/welcome`：新成員加入時於指定頻道 @通知，提供打招呼互動按鈕，每人限按一次，支援 `action: on/off`，按鈕 3 天到期自動自刪並保留文字卡片
  - `/ticket channel`：工單系統申請面板，支援 `action: on/off`，點擊建立私人子區並通知相關身分組與開票人；限制單一使用者同時僅能開啟一筆工單、關閉後冷卻 3 天、超過 7 天未關閉自動結案並移出開票人
  - `/back_to_top`：快速定位至文字頻道、討論串或貼文的歷史訊息跳轉連結，支援進度百分比 (progress: 1-100%) 與指定目標頻道，採 Snowflake 時間軸插值演算法精準跳轉
  - `/election` & `/election_start` & `/election_file`：選舉自動化系統，支援多選舉獨立配置、`elector_number` 勝選名額設定、登記/投票階段暫時變更頻道名稱、精靈式發起公告與 `event_image` 自動建立伺服器活動、標籤自動登記候選人與多重防呆提醒、匿名投票、平票抽籤、勝選身分組自動替換與 Embed 歷史記錄歸檔（含管理員分頁查看投票名單）

---

## 📂 專案架構與開發指南

為了方便人類開發者與協同 AI 快速理解與遵循開發標準，請務必先閱讀以下設計文件：

1. 📖 **[開發規範文件 (docs/development_standards.md)](docs/development_standards.md)**
   - TypeScript 撰寫標準與命名風格。
   - 環境變數與數字參數安全規範（**嚴禁寫死身分組 ID 與頻道 ID**）。
   - 三層式架構的程式碼邊界職責。
   - 全域頂層錯誤捕獲 (`asyncHandler`)、自定義 `AppError` 與非關鍵旁路服務的 `Fail-Safe` 容錯設計。

2. 🏗️ **[架構設計文件 (docs/project_architecture.md)](docs/project_architecture.md)**
   - 三層式架構與 Discord Bot 事件/指令處理的對照映射。
   - 邊緣化資料庫 (Supabase Postgres) 設計原則。
   - 全域快取與 **Promise Collapsing (請求合併)** 機制。
   - 分散式鎖 (`LockService.runWithLock`) Postgres 實作防連點設計。
   - 配置化排程任務系統。

3. 🗄️ **資料庫獨立 Schema 管理與自動遷移 (database/schemas/)**
    - 本專案採用每個 Table 獨立 `.sql` 檔案的管理方式（如 `caches.sql`、`distributed_locks.sql`），存放在 `database/schemas/` 目錄中。
    - 整合自動建表機制（Auto-Migration）：機器人在開機啟動 Ready 的第一時間，會自動掃描該目錄，並利用原生 `pg` 連線至 `DATABASE_URL` 資料庫完成所有 Tables 與索引的偵測建表，實現開發人員「零手動、免網頁後台權限」的一鍵式初始化體驗。

---

## 🛠️ 開發與分支流程 (Development Workflow)

本專案實施嚴格的分支保護與協作規範：

### 1. AI 開發規範 (AI Guideline)
* **強制閱讀**：任何 AI 助理在開始產生或修改程式碼前，**必須完整閱讀本專案的 [開發規範文件](docs/development_standards.md) 與 [系統架構文件](docs/project_architecture.md)**，嚴禁憑空猜測或破壞三層架構與環境變數安全邊界。

### 2. Git 分支策略
* **開發分支 (Feature Branch)**：
  * 開發者禁止直接在 `dev` 或 `main` 分支上進行提交。
  * 請從最新的 `dev` 拉取個人專屬的分支（例如 `feature/your-name-task` 或 `bugfix/issue-name`）進行開發。
* **Dev 分支 (開發/測試)**：
  * **部署位置**：自動部署於 **3k 的本地伺服器**。
  * **指向目標**：連接 **Discord 測試伺服器**。
* **Main 分支 (正式/生產)**：
  * **部署位置**：自動部署於 **3k 的線上 EC2 伺服器**。
  * **指向目標**：連接 **大舞台正式伺服器**。

### 3. 合併與 PR 機制 (Merge & Review)
* **禁止直接合併**：`dev` 與 `main` 設為唯讀保護分支，**禁止直接執行 git merge 或 push 提交**。
* **提交 PR 流程**：
  * 開發完成後，向 `dev` 分支提交 Pull Request (PR)。
  * **必須由 3k 進行人工程式碼 Review**，審查通過後才可合併。
* **環境變數變更通報**：
  * 若本次開發有變更、新增環境變數（如 `.env` 中的新變數），**必須主動私訊並提供給 3k**。
  * 3k 會手動登入 Jenkins 憑證管理台進行更新，若未提供將導致 CI/CD 建置失敗或運行異常。

---

## 🚀 部署與 CI/CD 具體操作 (Deployment Setup)

本專案透過 `Jenkins` 與 `Docker 虛擬機` 進行全自動化 CI/CD。具體搭建與部署操作步驟如下：

```
                      [ Git Repository (GitHub/GitLab) ]
                                      │
                                      ▼ (Webhook 觸發)
                            ┌───────────────────┐
                            │ 1. Jenkins 伺服器  │ (專門處理 CI/CD 建置)
                            │   - Docker Build  │
                            │   - Credentials   │
                            └─────────┬─────────┘
                                      │
                         SSH 遠端操控 │ (或 Docker Context TCP)
                                      ▼
                            ┌───────────────────┐
                            │ 2. Docker 運行主機 │ (虛擬機 / AWS EC2)
                            │   - Running Bot   │
                            │   - Health Check  │
                            └───────────────────┘
```

### 第一步：搭建 Jenkins 伺服器 (CI/CD 執行器)
1. **系統準備**：準備一台獨立伺服器或在本機安裝 VM (建議使用 Ubuntu Server 20.04/22.04 LTS)。
2. **安裝軟體**：安裝 **Git**、**Docker Engine**，並安裝 **Jenkins**：
   * Jenkins 安裝後，**必須**將 jenkins 使用者加入 docker 群組，否則 Jenkins 執行 pipeline 時會因權限不足無法打包 Docker Image：
     ```bash
     sudo usermod -aG docker jenkins
     sudo systemctl restart jenkins
     ```
3. **安裝 Jenkins 外掛程式**：進入 Jenkins「管理系統」->「外掛程式管理」，搜尋並安裝：
   * `Pipeline`
   * `Credentials Binding Plugin` (用以安全讀取機密 .env)
   * `SSH Agent Plugin` (若 Jenkins 與運行虛擬機分屬不同機器，可用於 SSH 連線)

### 第二步：配置 Jenkins 環境變數憑證 (Credentials)
1. **建立憑證**：進入 Jenkins「系統管理」->「憑證 (Credentials)」->「全域」。
2. **新增密鑰憑證**：
   * 新增一個類型為 **Secret file** 的憑證。
   * **憑證 ID 設定**：
     * Dev 環境請填：`env-secret-dev` (內含指向 Discord 測試伺服器的金鑰與配置)
     * Main 環境請填：`env-secret-main` (內含指向大舞台正式伺服器的金鑰與配置)
   * **檔案內容**：將對應環境的 `.env` 檔案上傳（內含 `DISCORD_TOKEN`、`SUPABASE_KEY` 等）。

### 第三步：搭建 Docker 運行虛擬機 (Host)
1. **虛擬機準備**：
   * **開發/測試**：使用 3k 的本地 Linux 伺服器/虛擬機。
   * **正式生產**：使用 AWS EC2 虛擬機實例。
2. **軟體準備**：在虛擬機中安裝 Docker 與 Docker Compose：
   ```bash
   sudo apt-get update
   sudo apt-get install docker.io -y
   ```
3. **安全性群組/防火牆設定**：
   * 若採用「方案一 (本地健康檢查伺服器)」，Bot 會在容器內監聽本地的 `HEALTH_PORT` (如 5000)。由於健康檢查只需在伺服器本機內網執行（127.0.0.1），虛擬機的外網安全性群組**不需開放 5000 port**，確保系統安全。

### 第四步：CI/CD Pipeline 建置與遠端部署對接
依據 Jenkins 伺服器與 Docker 運行主機的實體關係，採用不同的對接操作：

* **情境 A：Jenkins 與 Docker 虛擬機在同一台機器上**
  * 舊專案 `Jenkinsfile` 所採用的模式。Jenkins 直接在本地執行 `docker build` 並透過 `docker run -d --network="host" --name container-name` 重啟容器即可。

* **情境 B：Jenkins 與 Docker 虛擬機為不同機器 (遠端部署，如 Jenkins 部署至 EC2)**
  * **操作步驟**：
    1. 在 Jenkins 憑證中新增 `SSH Username with private key`，儲存能登入運行虛擬機的 SSH Key（例如 `aws-ec2-key`）。
    2. 在 Jenkins 伺服器本地完成 `docker build` 後，將 Image 推送至私有 Registry (如 Docker Hub 或 AWS ECR)。
    3. 在 `Jenkinsfile` 的 Deploy 階段中，使用 `sshagent` 連線至目標 Docker 虛擬機，並拉取 Image 重啟：
       ```groovy
       stage('3. 遠端部署 (Deploy Remote)') {
           steps {
               sshagent(credentials: ['aws-ec2-key']) {
                   sh """
                   ssh -o StrictHostKeyChecking=no user@your-vm-ip "
                       docker login -u ... -p ... &&
                       docker pull your-repo/butaidcbot:${BRANCH_NAME} &&
                       docker rm -f butaidcbot-${BRANCH_NAME} || true &&
                       docker run -d \
                           --name butaidcbot-${BRANCH_NAME} \
                           --env-file ... \
                           --network='host' \
                           --restart unless-stopped \
                           your-repo/butaidcbot:${BRANCH_NAME}
                   "
                   """
               }
           }
       }
       ```
    4. 部署後，Jenkins 即可利用 SSH 進入虛擬機執行健康檢查。

---

## 🛠️ 表現層與權限模組工具

為簡化表現層 (Controller) 開發並統一回應邏輯，專案提供以下核心工具：

1. 🛡️ **`PermissionGuard.requireRole(target, requiredRoles, customErrorMessage?)`**
   - 1 行權限斷言守衛。若身分不相符，會直接拋出 `AppError(401)`。
   - 全域 `discordEventHandler` 會自動捕獲並發送隱密訊息 (`ephemeral: true`)，不觸發系統警報。

2. 📡 **`BaseResponse.send(interaction, payload, ephemeral?)`**
   - 1 行安全回應工具。全自動辨識 `interaction` 的 `deferred` / `replied` 狀態，自動切換 `reply()` / `editReply()` / `followUp()`，避免重複回應引發 API 崩潰。

3. 📖 **`/help` 智慧幫助說明與 Choices 動態映射**
   - 打 `/help` 可直接檢視頂層大類總覽卡片與按鈕；打 `/help category:<大類>` 可精準調閱該指令族內容。
   - 內建 10 行限制分頁與身份驗證按鈕導航。

4. 🤖 **開發者 CLI 指令預覽與配額統計工具 (`scripts/previewHelp.ts`)**
   - 提供可在開發階段獨立運行的 CLI 檢核腳本：
     ```bash
     npx ts-node scripts/previewHelp.ts         # 檢視全系統大中小類統計與展平說明
     npx ts-node scripts/previewHelp.ts role    # 檢視指定 role 指令族說明
     ```

5. **`/purge` 批次歷史發言清理系統 (技術公務員專用)**
   - **指令格式**：`/purge user_id:<Snowflake> start_date:<YYYY-MM-DD> end_date:<YYYY-MM-DD> [channel:<文字頻道>]`
   - **權限控制**：僅限技術公務員 (`config.roles.tech`) 執行與中斷。
   - **核心特性**：
     - **相容不在群成員**：使用純數字 Snowflake User ID 接收參數，即使該成員已退群亦能精準清除。
     - **Snowflake 時間跳轉定位**：利用 Discord Snowflake 毫秒時間戳換算，直接定位區間起始訊息，避免暴力遍歷兩百萬條歷史訊息。
     - **頻道生命週期剪枝**：自動排除建立時間晚於結束時間或最後發言時間早於起始時間的頻道，大幅縮減 API 請求。
     - **即時快取釋放 (0 記憶體堆積)**：每批次拉取訊息後立即從 `channel.messages.cache` 移除，杜絕 Node.js Heap 記憶體洩漏。
     - **可隨時中斷**：互動面板內嵌 `[中斷清理任務]` 按鈕，點擊即標記取消旗標安全退出並結算清理統計。
