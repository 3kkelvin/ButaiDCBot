/**
 * 選舉設定或操作動作：啟用/覆蓋 (on) 或 清除/終止 (off)
 */
export type ElectionAction = 'on' | 'off';

/**
 * 單一選舉的階段狀態
 */
export type ElectionPhase = 'scheduled' | 'registering' | 'voting' | 'tie_breaking' | 'ended';

/**
 * 單一選舉模板配置介面 (DAO / Entity)
 */
export interface IElectionConfig {
  /** 伺服器 Guild ID */
  guildId: string;
  /** 選舉名稱 (同伺服器內唯一) */
  electionName: string;
  /** 勝選者獲得的身分組 ID */
  electionRoleId: string;
  /** 進行投票與參選的身分組 ID */
  pollRoleId: string;
  /** 每位選民最多可投人數 (1~12) */
  voting: number;
  /** 勝選名額人數 (1~12，可獲得 election_role 的人數，預設同 voting) */
  electorNumber?: number;
  /** 進行選舉的論壇頻道 ID */
  electionChannelId: string;
  /** 選舉登記開啟時間 (東八區 HH:mm) */
  startTime: string;
  /** 選舉登記持續時長 (天) */
  electionDurationDays: number;
  /** 投票開啟時間 (東八區 HH:mm) */
  pollTime: string;
  /** 投票持續時長 (小時) */
  pollDurationHours: number;
  /** 管理此選舉的身分組 ID 陣列 */
  manageRoleIds: string[];
  /** 用於自動登記識別的論壇標籤名稱 (可選) */
  electionTag?: string;
  /** 登記階段暫時變更的論壇頻道名稱 (可選) */
  electionChannelName?: string;
  /** 投票階段暫時變更的論壇頻道名稱 (可選) */
  pollChannelName?: string;
  /** 更新時間 (ISO8601) */
  updatedAt: string;
}

/**
 * /election 指令傳入參數 (DTO)
 */
export interface IElectionSetupDTO {
  /** 伺服器 Guild ID */
  guildId: string;
  /** 選舉名稱 */
  electionName: string;
  /** 操作動作 */
  action: ElectionAction;
  /** 勝選者身分組 ID */
  electionRoleId?: string;
  /** 投票與參選身分組 ID */
  pollRoleId?: string;
  /** 可投人數 (1~12) */
  voting?: number;
  /** 勝選名額人數 (1~12) */
  electorNumber?: number;
  /** 選舉論壇頻道 ID */
  electionChannelId?: string;
  /** 登記開啟時間 (HH:mm) */
  startTime?: string;
  /** 登記持續天數 */
  electionDurationDays?: number;
  /** 投票開啟時間 (HH:mm) */
  pollTime?: string;
  /** 投票持續小時數 */
  pollDurationHours?: number;
  /** 管理身分組 ID 陣列 */
  manageRoleIds?: string[];
  /** 特定標籤名稱 */
  electionTag?: string;
  /** 登記階段暫時變更的論壇頻道名稱 */
  electionChannelName?: string;
  /** 投票階段暫時變更的論壇頻道名稱 */
  pollChannelName?: string;
}

/**
 * 選舉候選人紀錄介面 (DAO)
 */
export interface IElectionCandidate {
  /** 候選人編號 (1, 2, 3...) */
  candidateNumber: number;
  /** 候選人 User ID */
  userId: string;
  /** 候選人使用者名稱 */
  username: string;
  /** 候選人伺服器顯示名稱 */
  displayName: string;
  /** 參選貼文 Thread ID */
  threadId: string;
  /** 參選貼文連結 */
  threadUrl: string;
  /** 自動登記通知訊息 ID (供移除標籤時清理) */
  registrationMessageId?: string;
  /** 是否已撤銷登記 (退出選舉) */
  withdrawn: boolean;
}

/**
 * 單一選舉在專案中的執行狀態介面 (DAO)
 */
export interface IElectionInstanceState {
  /** 選舉配置快照 */
  config: IElectionConfig;
  /** 當前階段 */
  phase: ElectionPhase;
  /** 登記開始毫秒時間戳 */
  registrationStartAtMs: number;
  /** 投票開始毫秒時間戳 (亦即登記結束時間) */
  pollStartAtMs: number;
  /** 投票結束毫秒時間戳 */
  pollEndAtMs: number;
  /** 公告貼文 Thread ID */
  announcementThreadId?: string;
  /** 投票貼文 Thread ID */
  voteThreadId?: string;
  /** 投票互動訊息 ID */
  voteMessageId?: string;
  /** 候選人清單 */
  candidates: IElectionCandidate[];
  /** 已發送標籤提醒的貼文 ID 清單 (避免重複提醒) */
  remindedThreadIds: string[];
  /** 中途移除標籤後已發送二次提醒的貼文 ID 清單 (避免重複提醒) */
  removedTagRemindedThreadIds?: string[];
  /** 待清理的標籤提醒訊息 ID 對照表 (key: threadId, value: messageIds[]) */
  pendingReminderMessages?: Record<string, string[]>;
  /** 匿名選票記錄 (key: voterUserId, value: candidateNumbers[]) */
  votes: Record<string, number[]>;
  /** 平票候選人編號清單 */
  tiedCandidateNumbers?: number[];
  /** 已確定勝選的候選人編號清單 */
  confirmedWinnerNumbers?: number[];
  /** 平票抽籤互動訊息 ID */
  drawMessageId?: string;
  /** 平票抽籤同意截止時間戳 (毫秒，避免無限卡死) */
  drawDeadlineAtMs?: number;
  /** 已同意抽籤的候選人 User ID 清單 */
  drawAgreedUserIds?: string[];
  /** 最終勝選者 User ID 清單 */
  finalWinnerUserIds?: string[];
  /** 進入 ended 階段的時間戳 (毫秒，供重啟後補償排程判斷) */
  endedAtMs?: number;
  /** 是否已完成結果公告與身分組替換 */
  resultAnnounced?: boolean;
  /** 是否已完成 /election_file 歸檔 */
  archived?: boolean;
}

/**
 * 選舉專案執行總檔介面 (DAO)
 */
export interface IElectionProject {
  /** 伺服器 Guild ID */
  guildId: string;
  /** 選舉項目名稱 */
  projectName: string;
  /** 啟動日期 (東八區 YYYY-MM-DD) */
  startDay: string;
  /** 公告頻道 ID */
  announcementChannelId: string;
  /** 發起公告的文字內容 */
  announcementContent: string;
  /** 論壇公告貼文標題 */
  postTitle: string;
  /** 論壇公告貼文內容 */
  postContent: string;
  /** 發起公告與投票公告需艾特的身分組 ID 清單 */
  pingRoleIds: string[];
  /** 建立者 User ID */
  creatorId: string;
  /** 選舉活動封面圖片 URL (可選) */
  eventImageUrl?: string;
  /** 自動建立的 Discord 伺服器活動 ID (可選) */
  scheduledEventId?: string;
  /** 專案內包含的各選舉實例狀態 (key: electionName) */
  elections: Record<string, IElectionInstanceState>;
  /** 建立時間 (ISO8601) */
  createdAt: string;
}

/**
 * /election_start 精靈暫存狀態介面 (DAO)
 */
export interface IElectionWizardSession {
  /** 精靈 Session ID */
  sessionId: string;
  /** 伺服器 Guild ID */
  guildId: string;
  /** 操作者 User ID */
  userId: string;
  /** 選舉項目名稱 */
  projectName: string;
  /** 選擇的選舉名稱清單 */
  electionNames: string[];
  /** 啟動日期 (YYYY-MM-DD) */
  startDay: string;
  /** 公告頻道 ID */
  announcementChannelId: string;
  /** 發起公告內容 */
  announcementContent?: string;
  /** 公告貼標題 */
  postTitle?: string;
  /** 公告貼內容 */
  postContent?: string;
  /** 艾特身分組 ID 清單 */
  pingRoleIds?: string[];
  /** 選舉活動封面圖片 URL (可選) */
  eventImageUrl?: string;
}

/**
 * /election_file 歸檔頻道配置介面 (DAO)
 */
export interface IElectionFileConfig {
  /** 伺服器 Guild ID */
  guildId: string;
  /** 歸檔論壇頻道 ID */
  channelId: string;
  /** 是否啟用 */
  enabled: boolean;
  /** 更新時間 (ISO8601) */
  updatedAt: string;
}

/**
 * /election_file 指令傳入參數 (DTO)
 */
export interface IElectionFileSetupDTO {
  /** 伺服器 Guild ID */
  guildId: string;
  /** 操作動作 */
  action: ElectionAction;
  /** 歸檔論壇頻道 ID */
  channelId?: string;
}

/**
 * 計票統計結果介面 (DTO)
 */
export interface IElectionVoteTallyResult {
  /** 有效未退選的候選人清單 */
  activeCandidates: IElectionCandidate[];
  /** 各候選人得票數對照表 (key: candidateNumber, value: voteCount) */
  counts: Map<number, number>;
  /** 總有效票數 */
  totalVotes: number;
}

/**
 * 勝選者與平票拆解結果介面 (DTO)
 */
export interface IElectionWinnerResolution {
  /** 確定勝選（嚴格高於門檻或無平票）之候選人清單 */
  confirmedWinners: IElectionCandidate[];
  /** 於最後席次門檻平票、須進行抽籤的候選人清單 */
  tiedCandidates: IElectionCandidate[];
  /** 平票候選人競爭的剩餘席次數 */
  remainingSeats: number;
  /** 最後一席門檻票數 */
  cutoffVotes: number;
}

/**
 * 選舉歸檔貼文 Thread 與選舉專案對應關係 (DAO)
 */
export interface IElectionArchiveThreadMapping {
  /** 伺服器 Guild ID */
  guildId: string;
  /** 選舉項目名稱 */
  projectName: string;
  /** 選舉名稱 */
  electionName: string;
}
