import redis from '../utils/redis';
import { RedisKeys } from '../utils/redisKeys';
import {
  IElectionArchiveThreadMapping,
  IElectionConfig,
  IElectionFileConfig,
  IElectionProject,
  IElectionWizardSession,
} from '../models/election/electionDTO';

/**
 * 選舉自動化系統資料存取層 (DAL)
 */
export class ElectionRepository {
  /**
   * 儲存單一選舉配置並將名稱加入伺服器選舉索引 Set
   *
   * @param config 選舉配置實體
   */
  public async saveElectionConfig(config: IElectionConfig): Promise<void> {
    const configKey = RedisKeys.Cache.electionConfig(config.guildId, config.electionName);
    const setKey = RedisKeys.Data.electionNamesSet(config.guildId);
    const pipeline = redis.pipeline();
    pipeline.set(configKey, JSON.stringify(config));
    pipeline.sadd(setKey, config.electionName);
    await pipeline.exec();
  }

  /**
   * 取得特定選舉配置
   *
   * @param guildId 伺服器 ID
   * @param electionName 選舉名稱
   */
  public async getElectionConfig(guildId: string, electionName: string): Promise<IElectionConfig | null> {
    const key = RedisKeys.Cache.electionConfig(guildId, electionName);
    const raw = await redis.get(key);
    if (!raw) return null;

    try {
      return JSON.parse(raw) as IElectionConfig;
    } catch (err) {
      console.error(`[ElectionRepository] Failed to parse election config ${electionName}:`, err);
      return null;
    }
  }

  /**
   * 刪除特定選舉配置並自索引 Set 移除
   *
   * @param guildId 伺服器 ID
   * @param electionName 選舉名稱
   */
  public async deleteElectionConfig(guildId: string, electionName: string): Promise<void> {
    const configKey = RedisKeys.Cache.electionConfig(guildId, electionName);
    const setKey = RedisKeys.Data.electionNamesSet(guildId);
    const pipeline = redis.pipeline();
    pipeline.del(configKey);
    pipeline.srem(setKey, electionName);
    await pipeline.exec();
  }

  /**
   * 取得伺服器所有已儲存的選舉名稱清單
   *
   * @param guildId 伺服器 ID
   */
  public async getElectionNames(guildId: string): Promise<string[]> {
    const setKey = RedisKeys.Data.electionNamesSet(guildId);
    return await redis.smembers(setKey);
  }

  /**
   * 取得伺服器所有已儲存的選舉配置
   *
   * @param guildId 伺服器 ID
   */
  public async getAllElectionConfigs(guildId: string): Promise<IElectionConfig[]> {
    const names = await this.getElectionNames(guildId);
    if (names.length === 0) return [];

    const keys = names.map((name) => RedisKeys.Cache.electionConfig(guildId, name));
    const values = await redis.mget(...keys);

    const configs: IElectionConfig[] = [];
    for (const raw of values) {
      if (!raw) continue;
      try {
        configs.push(JSON.parse(raw) as IElectionConfig);
      } catch (err) {
        console.error('[ElectionRepository] Failed to parse election config in batch:', err);
      }
    }
    return configs;
  }

  /**
   * 儲存選舉專案狀態並登錄至進行中專案索引
   *
   * @param project 選舉專案實體
   */
  public async saveProject(project: IElectionProject): Promise<void> {
    const key = RedisKeys.Cache.electionProject(project.guildId, project.projectName);
    const activeSetKey = RedisKeys.Data.electionActiveProjectsSet();
    const compositeId = `${project.guildId}:${project.projectName}`;
    const pipeline = redis.pipeline();
    pipeline.set(key, JSON.stringify(project));
    pipeline.sadd(activeSetKey, compositeId);
    await pipeline.exec();
  }

  /**
   * 取得選舉專案狀態
   *
   * @param guildId 伺服器 ID
   * @param projectName 選舉項目名稱
   */
  public async getProject(guildId: string, projectName: string): Promise<IElectionProject | null> {
    const key = RedisKeys.Cache.electionProject(guildId, projectName);
    const raw = await redis.get(key);
    if (!raw) return null;

    try {
      return JSON.parse(raw) as IElectionProject;
    } catch (err) {
      console.error(`[ElectionRepository] Failed to parse election project ${projectName}:`, err);
      return null;
    }
  }

  /**
   * 刪除選舉專案並自進行中專案索引移除
   *
   * @param guildId 伺服器 ID
   * @param projectName 選舉項目名稱
   */
  public async deleteProject(guildId: string, projectName: string): Promise<void> {
    const key = RedisKeys.Cache.electionProject(guildId, projectName);
    const activeSetKey = RedisKeys.Data.electionActiveProjectsSet();
    const compositeId = `${guildId}:${projectName}`;
    const pipeline = redis.pipeline();
    pipeline.del(key);
    pipeline.srem(activeSetKey, compositeId);
    await pipeline.exec();
  }

  /**
   * 自進行中專案索引移除（保留專案資料供查詢）
   *
   * @param guildId 伺服器 ID
   * @param projectName 選舉項目名稱
   */
  public async removeActiveProjectIndex(guildId: string, projectName: string): Promise<void> {
    const activeSetKey = RedisKeys.Data.electionActiveProjectsSet();
    await redis.srem(activeSetKey, `${guildId}:${projectName}`);
  }

  /**
   * 取得所有進行中的選舉專案清單
   */
  public async getAllActiveProjects(): Promise<IElectionProject[]> {
    const activeSetKey = RedisKeys.Data.electionActiveProjectsSet();
    const compositeIds = await redis.smembers(activeSetKey);
    if (compositeIds.length === 0) return [];

    const keys = compositeIds.map((item) => {
      const separatorIdx = item.indexOf(':');
      const guildId = item.slice(0, separatorIdx);
      const projectName = item.slice(separatorIdx + 1);
      return RedisKeys.Cache.electionProject(guildId, projectName);
    });

    const values = await redis.mget(...keys);
    const projects: IElectionProject[] = [];
    for (const raw of values) {
      if (!raw) continue;
      try {
        projects.push(JSON.parse(raw) as IElectionProject);
      } catch (err) {
        console.error('[ElectionRepository] Failed to parse active election project:', err);
      }
    }
    return projects;
  }

  /**
   * 儲存 /election_start 精靈暫存 Session (有效期 30 分鐘)
   *
   * @param session 精靈暫存狀態
   */
  public async saveWizardSession(session: IElectionWizardSession): Promise<void> {
    const key = RedisKeys.Cache.electionWizard(session.sessionId);
    await redis.set(key, JSON.stringify(session), 'EX', 1800);
  }

  /**
   * 取得 /election_start 精靈暫存 Session
   *
   * @param sessionId Session ID
   */
  public async getWizardSession(sessionId: string): Promise<IElectionWizardSession | null> {
    const key = RedisKeys.Cache.electionWizard(sessionId);
    const raw = await redis.get(key);
    if (!raw) return null;

    try {
      return JSON.parse(raw) as IElectionWizardSession;
    } catch (err) {
      console.error(`[ElectionRepository] Failed to parse wizard session ${sessionId}:`, err);
      return null;
    }
  }

  /**
   * 刪除 /election_start 精靈暫存 Session
   *
   * @param sessionId Session ID
   */
  public async deleteWizardSession(sessionId: string): Promise<void> {
    const key = RedisKeys.Cache.electionWizard(sessionId);
    await redis.del(key);
  }

  /**
   * 儲存 /election_file 歸檔論壇頻道配置
   *
   * @param config 歸檔配置實體
   */
  public async saveFileConfig(config: IElectionFileConfig): Promise<void> {
    const key = RedisKeys.Cache.electionFileConfig(config.guildId);
    await redis.set(key, JSON.stringify(config));
  }

  /**
   * 取得 /election_file 歸檔論壇頻道配置
   *
   * @param guildId 伺服器 ID
   */
  public async getFileConfig(guildId: string): Promise<IElectionFileConfig | null> {
    const key = RedisKeys.Cache.electionFileConfig(guildId);
    const raw = await redis.get(key);
    if (!raw) return null;

    try {
      return JSON.parse(raw) as IElectionFileConfig;
    } catch (err) {
      console.error(`[ElectionRepository] Failed to parse election file config for ${guildId}:`, err);
      return null;
    }
  }

  /**
   * 刪除 /election_file 歸檔配置
   *
   * @param guildId 伺服器 ID
   */
  public async deleteFileConfig(guildId: string): Promise<void> {
    const key = RedisKeys.Cache.electionFileConfig(guildId);
    await redis.del(key);
  }

  /**
   * 儲存論壇頻道原始名稱（供選舉結束後還原）
   *
   * @param guildId 伺服器 ID
   * @param channelId 論壇頻道 ID
   * @param originName 原始頻道名稱
   */
  public async saveChannelOriginName(guildId: string, channelId: string, originName: string): Promise<void> {
    const key = RedisKeys.Cache.electionChannelOriginName(guildId, channelId);
    await redis.set(key, originName);
  }

  /**
   * 取得論壇頻道原始名稱
   *
   * @param guildId 伺服器 ID
   * @param channelId 論壇頻道 ID
   */
  public async getChannelOriginName(guildId: string, channelId: string): Promise<string | null> {
    const key = RedisKeys.Cache.electionChannelOriginName(guildId, channelId);
    return await redis.get(key);
  }

  /**
   * 刪除論壇頻道原始名稱暫存
   *
   * @param guildId 伺服器 ID
   * @param channelId 論壇頻道 ID
   */
  public async deleteChannelOriginName(guildId: string, channelId: string): Promise<void> {
    const key = RedisKeys.Cache.electionChannelOriginName(guildId, channelId);
    await redis.del(key);
  }

  /**
   * 儲存歸檔貼文 Thread 與選舉專案的對應關係
   *
   * @param threadId 歸檔貼文 Thread ID
   * @param mapping 對應關係實體
   */
  public async saveArchiveThreadMapping(threadId: string, mapping: IElectionArchiveThreadMapping): Promise<void> {
    const key = RedisKeys.Cache.electionArchiveThread(threadId);
    await redis.set(key, JSON.stringify(mapping));
  }

  /**
   * 取得歸檔貼文 Thread 對應的選舉專案資訊
   *
   * @param threadId 歸檔貼文 Thread ID
   */
  public async getArchiveThreadMapping(threadId: string): Promise<IElectionArchiveThreadMapping | null> {
    const key = RedisKeys.Cache.electionArchiveThread(threadId);
    const raw = await redis.get(key);
    if (!raw) return null;

    try {
      return JSON.parse(raw) as IElectionArchiveThreadMapping;
    } catch (err) {
      console.error(`[ElectionRepository] Failed to parse archive thread mapping ${threadId}:`, err);
      return null;
    }
  }
}

export const electionRepository = new ElectionRepository();
